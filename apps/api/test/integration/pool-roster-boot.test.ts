import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const marker = "SYNTHETIC_CREDENTIAL_DO_NOT_PRINT"
const pool = { name: "demo", members: ["primary", "overflow"], overflow: "overflow" }
const bootUrl = new URL("../../src/boot.ts", import.meta.url).href

async function run(script: string, path?: string) {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `import { readEnv } from ${JSON.stringify(bootUrl)};\n${script}`,
    ],
    {
      env: {
        DATABASE_URL: "postgres://router:router@localhost/router",
        ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
        ...(path === undefined ? {} : { POOL_ROSTER_PATH: path }),
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { exit, stdout, stderr }
}

function boot(path?: string, forbidRead = false) {
  return run(
    `${
      forbidRead
        ? 'const fs = await import("node:fs"); fs.default.readFileSync = () => { throw new Error("unexpected filesystem read") };'
        : ""
    }\n     process.stdout.write(JSON.stringify(readEnv().poolRoster));`,
    path,
  )
}

interface Refusal {
  readonly exit: number | null
  readonly stdout: string
  readonly stderr: string
}

/**
 * What `readEnv` does with each file, read in one child: loading the module graph is nearly all a
 * boot costs. Only the exit is held back, so the next file can be read; the text is what a real
 * boot writes, and the tests above it prove the process really ends.
 */
async function refusalsOf(paths: readonly string[]): Promise<Refusal[]> {
  const child = await run(`
    const exited = Symbol("exited");
    const print = process.stdout.write.bind(process.stdout);
    const results = [];
    for (const path of ${JSON.stringify(paths)}) {
      const result = { exit: null, stdout: "", stderr: "" };
      process.env.POOL_ROSTER_PATH = path;
      process.stdout.write = (text) => { result.stdout += text; return true };
      process.stderr.write = (text) => { result.stderr += text; return true };
      process.exit = (code) => { result.exit = code; throw exited };
      try { readEnv() } catch (error) { if (error !== exited) result.stderr += "threw: " + error }
      results.push(result);
    }
    print(JSON.stringify(results));`)
  expect(child.stderr).toBe("")
  return JSON.parse(child.stdout) as Refusal[]
}

async function fixture(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "pool-roster-"))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

function refused(result: Refusal, path: string, issue: string) {
  expect(result.exit).toBe(1)
  expect(result.stdout).toBe("")
  expect(result.stderr).toBe(
    `Invalid environment configuration:\n  POOL_ROSTER_PATH (${path}): ${issue}\n`,
  )
  expect(result.stderr).not.toContain(marker)
}

/**
 * Spawning the real boot module graph costs more than bun's default 5000 ms per-test budget
 * on a loaded box: two children one after the other measured 4121 ms and 4162 ms at rest, and
 * 12897 ms and 14607 ms under six CPU spinners, so they timed out at 5000 ms and left a
 * child the runner had to kill. A single child measured 1.5-2.5 s.
 *
 * The budget is raised for the spawn-based sites below alone, never globally: a
 * bunfig or `--timeout` change would hand every other suite in the repo 30 s of hang
 * slack, and hang detection is the only thing a per-test timeout is for. 30 s leaves about
 * twice the worst measured two-spawn total: headroom for a slower runner, still cheap enough
 * that a wedged child is noticed rather than swallowed.
 */
const SPAWN_TEST_TIMEOUT_MS = 30_000

/** A test that spends its budget on real boot-child spawns, not on its assertions. */
function bootTest(name: string, run: () => Promise<void>) {
  test(name, run, SPAWN_TEST_TIMEOUT_MS)
}

bootTest("actual readEnv skips filesystem reads when unset or blank", async () => {
  for (const result of await Promise.all([boot(undefined, true), boot(" \t", true)])) {
    expect(result).toEqual({ exit: 0, stdout: "null", stderr: "" })
  }
})

bootTest("actual readEnv loads valid mounted snapshot and a real read is detectable", async () => {
  await fixture(async (directory) => {
    const path = join(directory, "roster.json")
    const roster = { version: 1, pools: [pool] }
    await writeFile(path, JSON.stringify(roster))
    // Forbidding reads must fail the boot: a real roster read happened.
    const [normal, forbidden] = await Promise.all([boot(path), boot(path, true)])
    expect(normal.exit).toBe(0)
    expect(normal.stderr).toBe("")
    expect(JSON.parse(normal.stdout)).toEqual(roster)
    expect(forbidden.exit).toBe(1)
    expect(forbidden.stdout).toBe("")
    expect(forbidden.stderr).toContain("unexpected filesystem read")
  })
})

bootTest("missing file and directory refuse boot without relying on permission bits", async () => {
  await fixture(async (directory) => {
    const paths = [join(directory, "missing.json"), directory]
    const results = await Promise.all(paths.map(async (path) => ({ path, got: await boot(path) })))
    for (const { path, got } of results) refused(got, path, "cannot read roster file")
  })
})

bootTest("a refused roster ends the process, printing nothing of what the file held", async () => {
  await fixture(async (directory) => {
    const path = join(directory, "roster.json")
    await writeFile(path, `{${marker}`)
    refused(await boot(path), path, "invalid JSON")
  })
})

const refusals: Array<[string, string, string]> = [
  ["malformed", `{${marker}`, "invalid JSON"],
  ["version", JSON.stringify({ version: marker, pools: [] }), "version: version must be 1"],
  ["null", "null", "roster: invalid type or missing field"],
  ["missing", "{}", "version: version must be 1"],
  ["pools", JSON.stringify({ version: 1, pools: marker }), "pools: invalid type or missing field"],
  [
    "unknown-root",
    JSON.stringify({ version: 1, pools: [], [marker]: marker }),
    "roster: unknown fields are not allowed",
  ],
  ...(
    [
      ["unknown-pool", { ...pool, [marker]: marker }, "pools.0: unknown fields are not allowed"],
      ["blank-name", { ...pool, name: " " }, "pools.0.name: must be nonblank"],
      [
        "blank-member",
        { ...pool, members: [" ", "overflow"] },
        "pools.0.members.0: must be nonblank",
      ],
      ["blank-overflow", { ...pool, overflow: " " }, "pools.0.overflow: must be nonblank"],
      [
        "member-type",
        { ...pool, members: [false, "overflow"] },
        "pools.0.members.0: invalid type or missing field",
      ],
      ["empty", { ...pool, members: [] }, "pools.0.members: members must not be empty"],
      [
        "duplicates",
        { ...pool, members: ["overflow", "overflow"] },
        "pools.0.members: duplicate members",
      ],
      ["outsider", { ...pool, overflow: marker }, "pools.0.overflow: overflow must be a member"],
      [
        "sole",
        { ...pool, members: ["overflow"] },
        "pools.0.overflow: overflow must not be sole member",
      ],
    ] satisfies Array<[string, unknown, string]>
  ).map(([name, value, issue]): [string, string, string] => [
    name,
    JSON.stringify({ version: 1, pools: [value] }),
    issue,
  ]),
  [
    "duplicate-pools",
    JSON.stringify({ version: 1, pools: [pool, pool] }),
    "pools.1.name: duplicate pool name",
  ],
]

bootTest("actual readEnv refuses each bad roster with only a sanitized first issue", async () => {
  await fixture(async (directory) => {
    const cases = refusals.map(([name, contents, issue]) => ({
      path: join(directory, `${name}.json`),
      contents,
      issue,
    }))
    await Promise.all(cases.map(({ path, contents }) => writeFile(path, contents)))
    const results = await refusalsOf(cases.map(({ path }) => path))
    expect(results).toHaveLength(cases.length)
    // The refusal names its own file, so a failure here says which case it was.
    for (const [index, { path, issue }] of cases.entries()) {
      const result = results[index]
      if (result === undefined) throw new Error(`no result for ${path}`)
      refused(result, path, issue)
    }
  })
})

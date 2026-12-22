import { afterEach, describe, expect, test } from "bun:test"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

/**
 * `bin/test` and `bin/check`, run for real in a tree where everything they call is a stub.
 *
 * Two things here are properties of the shell the script happens to run under, which is why they
 * are executed rather than read:
 *
 * - **A run whose workers have no databases must fail, before it starts.** The helper is waited for
 *   in a `… || …` list, where errexit is off, so a swallowed failure would start workers that empty
 *   one another's tables, or skip every live-Postgres suite and exit green: the run that proved
 *   less looking like the run that proved more.
 * - **A signal must stop the script's own children and nothing else.** `kill 0` signals the
 *   process group, and under CI, `timeout` or an agent's tool runner that group is the caller's.
 *   This test process shares its group with the script it starts, so a group-wide signal would
 *   kill the test run itself; surviving to make the assertions is half the proof.
 */

const ROOT = fileURLToPath(new URL("../../", import.meta.url))
const BASE_URL = "postgres://router:router@127.0.0.1:1/router"

const trees: string[] = []
afterEach(() => {
  for (const tree of trees.splice(0)) rmSync(tree, { recursive: true, force: true })
})

function script(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
}

/** A checkout with the real scripts named, stubs for everything they call, and a fake `bun`. */
function tree(
  real: readonly ("test" | "check")[],
  fakeBun: string,
): { dir: string; env: Record<string, string> } {
  const dir = mkdtempSync(join(tmpdir(), "gate-scripts-"))
  trees.push(dir)
  mkdirSync(join(dir, "bin", "lib"), { recursive: true })
  mkdirSync(join(dir, "fake"))
  for (const name of real) {
    copyFileSync(join(ROOT, "bin", name), join(dir, "bin", name))
    chmodSync(join(dir, "bin", name), 0o755)
  }
  script(join(dir, "bin", "lib", "require-bun"), "exit 0")
  script(join(dir, "bin", "lib", "database-url"), `printf '%s' '${BASE_URL}'`)
  script(join(dir, "bin", "build-cli-owner"), "exit 0")
  copyFileSync(join(ROOT, "bin/lib/own-session.ts"), join(dir, "bin/lib/own-session.ts"))
  script(join(dir, "fake", "bun"), fakeBun)
  const {
    CI: _ci,
    // Set by the run this file is in; a plain `bun` that sees it reads other dotenv files.
    NODE_ENV: _mode,
    ROUTER_TEST_WORKERS: _workers,
    ROUTER_TEST_SHARDS: _shards,
    ROUTER_TEST_REQUIRE_DATABASE: _required,
    ROUTER_TEST_VERBOSE: _verbose,
    ROUTER_TEST_SLOWEST: _slowest,
    ...rest
  } = process.env as Record<string, string>
  return {
    dir,
    env: {
      ...rest,
      PATH: `${join(dir, "fake")}:${process.env.PATH ?? ""}`,
      OUT: dir,
      // Fixed, so what these assert does not depend on this machine's core count.
      ROUTER_TEST_WORKERS: "3",
    },
  }
}

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(20)
  }
}

/** A zombie has ended: whether anybody collects it is up to the host's PID 1. */
function alive(pid: number): boolean {
  const state = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)])
    .stdout.toString()
    .trim()
  return state !== "" && !state.startsWith("Z")
}

const pidIn = (path: string): number => Number(readFileSync(path, "utf8").trim())

/** Fake-`bun` case arms, shared by the fixtures below. `$OUT` is the tree; `$1` the subcommand. */
const ARMS = {
  /** The worker-database helper: records its argv and the URL it was given ON STDIN. */
  ensureOk: `bin/lib/ensure-test-database.ts) printf '%s\\n' "$*" >> "$OUT/ensure.argv"; cat > "$OUT/ensure.stdin"; exit 0 ;;`,
  /** `bun test` that records its pid, its flags and its database, then hangs. */
  hangingTest: `test) echo $$ > "$OUT/pid.suite"; exec sleep 60 ;;`,
  recordingTest: `test) shift; printf '%s\\n' "$*" > "$OUT/test.argv"
    printf '%s %s' "\${DATABASE_URL-unset}" "\${ROUTER_TEST_DATABASES-unset}" > "$OUT/test.env" ;;`,
} as const

const REAL_BUN = JSON.stringify(process.execPath)
const fakeBun = (...arms: string[]): string =>
  `case "$1" in
--no-env-file | --env-file=*) exec ${REAL_BUN} "$@" ;;
${arms.join("\n")}
esac
exit 0`

describe("bin/test workers", () => {
  const runTest = (dir: string, env: Record<string, string>, ...args: string[]) => {
    const run = Bun.spawnSync(["sh", "bin/test", ...args], {
      cwd: dir,
      env,
      stdout: "pipe",
      stderr: "pipe",
    })
    return { code: run.exitCode, out: run.stdout.toString() + run.stderr.toString() }
  }

  for (const shell of ["sh", "bash"]) {
    test(`under ${shell}, a run whose databases could not be prepared fails and never starts`, () => {
      const { dir, env } = tree(
        ["test"],
        fakeBun(
          `bin/lib/ensure-test-database.ts) echo "connection refused" >&2; exit 1 ;;`,
          ARMS.recordingTest,
        ),
      )
      const run = Bun.spawnSync([shell, "bin/test"], {
        cwd: dir,
        env,
        stdout: "pipe",
        stderr: "pipe",
      })

      expect(run.exitCode).not.toBe(0)
      expect(run.stderr.toString()).toContain("could not prepare the workers' databases")
      expect(existsSync(join(dir, "test.argv"))).toBe(false)
    })
  }

  test("an unreachable database stops the run before anything starts", () => {
    // No worker connects before its first live suite: a wrong database was ~80 timeouts.
    const { dir, env } = tree(
      ["test"],
      fakeBun(
        `bin/lib/probe-test-database.ts) cat > "$OUT/probe.stdin"; echo "bin/test: refused" >&2; exit 1 ;;`,
        ARMS.ensureOk,
        ARMS.recordingTest,
      ),
    )
    const { code, out } = runTest(dir, env)

    expect(code).toBe(1)
    expect(out).toContain("bin/test: refused")
    // The URL went in on stdin, and nothing after the probe ran.
    expect(readFileSync(join(dir, "probe.stdin"), "utf8").trim()).toBe(BASE_URL)
    expect(existsSync(join(dir, "ensure.argv"))).toBe(false)
    expect(existsSync(join(dir, "test.argv"))).toBe(false)
  })

  test("a bare run prepares a database per worker, then starts that many workers", () => {
    const { dir, env } = tree(["test"], fakeBun(ARMS.ensureOk, ARMS.recordingTest))
    expect(runTest(dir, env).code).toBe(0)

    // The URL carries a password, and an argument is in the process list for anyone to read.
    expect(readFileSync(join(dir, "ensure.argv"), "utf8")).toBe(
      "bin/lib/ensure-test-database.ts 3\n",
    )
    expect(readFileSync(join(dir, "ensure.stdin"), "utf8").trim()).toBe(BASE_URL)
    expect(readFileSync(join(dir, "test.argv"), "utf8")).toContain("--parallel=3 --no-isolate")
    // What bin/lib/test-worker-preload.ts turns into each worker's own database.
    expect(readFileSync(join(dir, "test.env"), "utf8")).toBe(`${BASE_URL} 3`)
  })

  test("a pattern, or ROUTER_TEST_WORKERS=1, is one process on the caller's database", () => {
    for (const { args, workers } of [
      { args: ["routing"], workers: "3" },
      { args: [], workers: "1" },
    ]) {
      const { dir, env } = tree(["test"], fakeBun(ARMS.ensureOk, ARMS.recordingTest))
      expect(runTest(dir, { ...env, ROUTER_TEST_WORKERS: workers }, ...args).code).toBe(0)
      expect(existsSync(join(dir, "ensure.argv"))).toBe(false)
      expect(readFileSync(join(dir, "test.argv"), "utf8").trim()).toBe(
        ["--only-failures", ...args].join(" "),
      )
    }
  })

  test("the runner's old name for one process is still honoured", () => {
    // A role without CREATEDB runs with it set; ignored, that run would fail making databases.
    const { dir, env } = tree(["test"], fakeBun(ARMS.ensureOk, ARMS.recordingTest))
    const { ROUTER_TEST_WORKERS: _workers, ...old } = env
    expect(runTest(dir, { ...old, ROUTER_TEST_SHARDS: "1" }).code).toBe(0)
    expect(existsSync(join(dir, "ensure.argv"))).toBe(false)
  })

  test("a timings table cut short by a killed run is dropped, not handed to bun", () => {
    const { dir, env } = tree(["test"], fakeBun(`-e) exit 1 ;;`, ARMS.ensureOk, ARMS.recordingTest))
    const cache = join(dir, "node_modules", ".cache", "router")
    mkdirSync(cache, { recursive: true })
    writeFileSync(join(cache, "test-timings.json"), '{"version":1,"fil')
    expect(runTest(dir, env).code).toBe(0)
    expect(existsSync(join(cache, "test-timings.json"))).toBe(false)
  })

  test("the suite's exit is the run's exit, whatever the slowest-files report does", () => {
    const { dir, env } = tree(
      ["test"],
      fakeBun(
        ARMS.ensureOk,
        `bin/lib/slowest-tests.ts) echo "no table" >&2; exit 1 ;;`,
        `test) exit 3 ;;`,
      ),
    )
    const { code, out } = runTest(dir, { ...env, ROUTER_TEST_SLOWEST: "1" })
    expect(code).toBe(3)
    expect(out).toContain("no slowest-files report")
  })

  for (const { label, args, arms, pid } of [
    { label: "the workers", args: [], arms: [ARMS.ensureOk, ARMS.hangingTest], pid: "pid.suite" },
    // `bin/test <pattern>` and `--changed`: the same child, started without databases.
    {
      label: "a single-process run",
      args: ["--changed=origin/main"],
      arms: [ARMS.hangingTest],
      pid: "pid.suite",
    },
    // The helper runs SQL (CREATE DATABASE): it must not outlive the script that reported.
    {
      label: "the database helper",
      args: [],
      arms: [`bin/lib/ensure-test-database.ts) echo $$ > "$OUT/pid.helper"; exec sleep 60 ;;`],
      pid: "pid.helper",
    },
  ]) {
    test(`a signal stops and reaps ${label}, and leaves the caller's process group alone`, async () => {
      const { dir, env } = tree(["test"], fakeBun(...arms))
      // A sibling in this process's group: what `kill 0` would have taken down with the suite.
      const bystander = Bun.spawn(["sleep", "60"])
      const run = Bun.spawn(["sh", "bin/test", ...args], {
        cwd: dir,
        env,
        stdout: "ignore",
        stderr: "ignore",
      })
      try {
        await until(() => existsSync(join(dir, pid)) && pidIn(join(dir, pid)) > 0, label)
        const child = pidIn(join(dir, pid))
        expect(alive(child)).toBe(true)

        run.kill("SIGTERM")
        expect(await run.exited).toBe(130)
        // Reaped before the script exits, not merely signalled: nothing of the run outlives it.
        expect(alive(child)).toBe(false)
        expect(alive(bystander.pid)).toBe(true)
      } finally {
        bystander.kill()
        run.kill("SIGKILL")
      }
    })
  }
})

describe("bin/test on the real bun", () => {
  // A stub is one process. The real coordinator has workers, each in a process group of its own, and
  // the worker's test starts one more, which ignores the signal the others die of.
  type Run = { kill(signal: NodeJS.Signals): void }
  test.each<[string, number, number, (run: Run, coordinator: number) => unknown]>([
    ["a signal", 1, 130, (run) => run.kill("SIGTERM")],
    ["a signal, and a member that never leaves", 60, 130, (run) => run.kill("SIGTERM")],
    [
      "a second signal while the first is being honoured",
      60,
      130,
      async (run) => {
        run.kill("SIGTERM")
        await Bun.sleep(500)
        run.kill("SIGTERM")
      },
    ],
    // Out of memory: the kernel picks one process, and nobody signalled the script.
    [
      "the coordinator killed alone",
      60,
      137,
      (_, coordinator) => process.kill(coordinator, "SIGKILL"),
    ],
  ])(
    "%s leaves no worker behind, nor what a worker's test started",
    async (_, seconds, code, strike) => {
      const { dir, env } = tree(["test"], fakeBun(ARMS.ensureOk, `test) exec ${REAL_BUN} "$@" ;;`))
      script(join(dir, "stubborn"), `trap '' TERM; echo $$ > "$1"; exec sleep ${seconds}`)
      const names = ["a", "b"]
      for (const name of names) {
        writeFileSync(
          join(dir, `${name}.test.ts`),
          `import { test } from "bun:test"
import { writeFileSync } from "node:fs"
test("hangs", async () => {
  Bun.spawn([${JSON.stringify(join(dir, "stubborn"))}, ${JSON.stringify(join(dir, `pid.${name}.started`))}])
  writeFileSync(${JSON.stringify(join(dir, "pid.coordinator"))}, String(process.ppid))
  writeFileSync(${JSON.stringify(join(dir, `pid.${name}`))}, String(process.pid))
  await Bun.sleep(60_000)
}, 60_000)
`,
        )
      }
      const run = Bun.spawn(["sh", "bin/test"], {
        cwd: dir,
        env: { ...env, ROUTER_TEST_WORKERS: "2" },
        stdout: "ignore",
        stderr: "ignore",
      })
      const files = names.flatMap((name) => [`pid.${name}`, `pid.${name}.started`])
      const paths = files.map((name) => join(dir, name))
      try {
        await until(
          () => paths.every((file) => existsSync(file) && pidIn(file) > 0),
          "both workers",
        )
        const started = paths.map(pidIn)
        expect(new Set(started).size).toBe(4)

        await strike(run, pidIn(join(dir, "pid.coordinator")))
        expect(await run.exited).toBe(code)
        expect(started.filter(alive)).toEqual([])
      } finally {
        run.kill("SIGKILL")
      }
    },
    20_000,
  )

  // The suites empty the database they are given, so it has to be the one that was asked about. A
  // plain `bun` reads `.env` where `bun test` reads `.env.test`, and what it read would win.
  test.each([
    ["a pattern", ["seen"], "3", "postgres://dotenv/test test"],
    ["one worker", [], "1", "postgres://dotenv/test test"],
    ["`--env-file`", ["--env-file=.env", "seen"], "3", "postgres://dotenv/plain plain"],
    ["a space in it", ["--env-file=my own.env", "seen"], "3", "postgres://dotenv/own own"],
    // Somebody who opts out of the files must not be handed the database they name, nor refused
    // because it is down.
    ["`--no-env-file`", ["--no-env-file", "seen"], "3", "undefined undefined"],
  ])("with %s, the suite reads what `bun test` alone would", (_, args, workers, seen) => {
    const { dir, env } = tree(
      ["test"],
      fakeBun(
        `bin/lib/probe-test-database.ts) cat > "$OUT/asked" ;;`,
        `-e) exec ${REAL_BUN} "$@" ;;`,
        `test) exec ${REAL_BUN} "$@" ;;`,
      ),
    )
    copyFileSync(join(ROOT, "bin/lib/database-url"), join(dir, "bin/lib/database-url"))
    for (const [file, mode] of [
      [".env", "plain"],
      [".env.test", "test"],
      ["my own.env", "own"],
    ] as const)
      writeFileSync(
        join(dir, file),
        `DATABASE_URL=postgres://dotenv/${mode}\nDOTENV_MODE=${mode}\n`,
      )
    writeFileSync(
      join(dir, "seen.test.ts"),
      `import { test } from "bun:test"
import { writeFileSync } from "node:fs"
test("seen", () => writeFileSync("seen", process.env.DATABASE_URL + " " + process.env.DOTENV_MODE))
`,
    )
    const { DATABASE_URL: _url, ...bare } = env
    const run = Bun.spawnSync(["sh", "bin/test", ...args], {
      cwd: dir,
      env: { ...bare, ROUTER_TEST_WORKERS: workers },
      stdout: "ignore",
      stderr: "ignore",
    })

    expect(run.exitCode).toBe(0)
    const asked = join(dir, "asked")
    expect(existsSync(asked) ? readFileSync(asked, "utf8").trim() : "undefined").toBe(
      seen.split(" ")[0] ?? "",
    )
    expect(readFileSync(join(dir, "seen"), "utf8")).toBe(seen)
  })
})

describe("bin/check", () => {
  /** `bun run typecheck` that records its pid and hangs; every other `bun run`/`install` passes. */
  const HANGING_TYPECHECK = `run) [ "$2" = typecheck ] || exit 0; echo $$ > "$OUT/pid.typecheck"; exec sleep 60 ;;`

  for (const mode of [[], ["--fast"]] as const) {
    const label = mode.length === 0 ? "the gate" : "--fast"
    const suitePids = ["pid.suite"]

    test(`${label}: a signal stops typecheck and the real bin/test's bun processes, and nothing else`, async () => {
      // The real wrapper under the real gate: a stub `bin/test` that is itself the sleeper cannot
      // show a wrapper dying while the bun it started keeps using the database.
      const { dir, env } = tree(
        ["check", "test"],
        fakeBun(ARMS.ensureOk, ARMS.hangingTest, HANGING_TYPECHECK),
      )
      const bystander = Bun.spawn(["sleep", "60"])
      const run = Bun.spawn(["sh", "bin/check", ...mode], {
        cwd: dir,
        env,
        stdout: "ignore",
        stderr: "ignore",
      })
      const files = ["pid.typecheck", ...suitePids].map((name) => join(dir, name))
      try {
        await until(() => files.every((file) => existsSync(file)), "typecheck and every bun test")
        const children = files.map(pidIn)
        expect(children.every(alive)).toBe(true)

        run.kill("SIGTERM")
        expect(await run.exited).toBe(130)
        expect(children.some(alive)).toBe(false)
        expect(alive(bystander.pid)).toBe(true)
      } finally {
        bystander.kill()
        run.kill("SIGKILL")
      }
    })

    test(`${label}: a type error is reported at once, and the suite it stopped is reaped`, async () => {
      const { dir, env } = tree(
        ["check", "test"],
        fakeBun(
          ARMS.ensureOk,
          ARMS.hangingTest,
          // Fails only once the suite is demonstrably running, so "at once" means "without it".
          `run) [ "$2" = typecheck ] || exit 0
    while ${suitePids.map((name) => `[ ! -e "$OUT/${name}" ]`).join(" || ")}; do sleep 0.02; done
    echo "src/x.ts(3,1): error TS2322: nope"; exit 2 ;;`,
        ),
      )
      const started = Date.now()
      const run = Bun.spawn(["sh", "bin/check", ...mode], {
        cwd: dir,
        env,
        stdout: "pipe",
        stderr: "pipe",
      })
      try {
        const [code, out, err] = await Promise.all([
          run.exited,
          new Response(run.stdout).text(),
          new Response(run.stderr).text(),
        ])
        const lines = (out + err).trim().split("\n")

        expect(code).toBe(1)
        // The suite sleeps for a minute; the verdict did not wait for it.
        expect(Date.now() - started).toBeLessThan(20_000)
        expect(lines.join("\n")).toContain("error TS2322: nope")
        expect(lines.at(-1)).toContain("typecheck")
        expect(lines.at(-1)).toContain("bin/check stopped here")
        expect(suitePids.map((name) => pidIn(join(dir, name))).some(alive)).toBe(false)
      } finally {
        run.kill("SIGKILL")
      }
    })
  }

  test("a second signal does not cut short the wait for what the first one stopped", async () => {
    const { dir, env } = tree(
      ["check"],
      fakeBun(
        `run) [ "$2" = typecheck ] || exit 0; trap '' TERM; echo $$ > "$OUT/pid.typecheck"; exec sleep 2 ;;`,
      ),
    )
    script(join(dir, "bin", "test"), "exec sleep 60")
    const run = Bun.spawn(["sh", "bin/check"], {
      cwd: dir,
      env,
      stdout: "ignore",
      stderr: "ignore",
    })
    const file = join(dir, "pid.typecheck")
    try {
      await until(() => existsSync(file) && pidIn(file) > 0, "typecheck")
      run.kill("SIGTERM")
      await Bun.sleep(300)
      run.kill("SIGTERM")
      expect(await run.exited).toBe(130)
      expect(alive(pidIn(file))).toBe(false)
    } finally {
      run.kill("SIGKILL")
    }
  })

  test("a signal after typecheck has finished still waits for the suite", async () => {
    const { dir, env } = tree(["check"], fakeBun())
    script(
      join(dir, "bin", "test"),
      `sleep 60 & trap 'kill $!; sleep 1; touch "$OUT/cleaned"; exit 130' TERM; touch "$OUT/started"; wait`,
    )
    const run = Bun.spawn(["sh", "bin/check", "--verbose"], {
      cwd: dir,
      env,
      stdout: "pipe",
      stderr: "ignore",
    })
    try {
      let printed = ""
      const decoder = new TextDecoder()
      for await (const chunk of run.stdout) {
        printed += decoder.decode(chunk, { stream: true })
        if (printed.includes("typecheck — exit 0")) break
      }
      await until(() => existsSync(join(dir, "started")), "the suite")
      // The subshell that printed the verdict has to be gone too, for its pid to be a stale one.
      await Bun.sleep(200)
      run.kill("SIGTERM")
      expect(await run.exited).toBe(130)
      expect(existsSync(join(dir, "cleaned"))).toBe(true)
    } finally {
      run.kill("SIGKILL")
    }
  })

  test("--verbose streams the suite while it runs and prints typecheck when it finishes, not after", async () => {
    const { dir, env } = tree(
      ["check", "test"],
      fakeBun(
        ARMS.ensureOk,
        `test) echo "progress from the suite"; while [ ! -e "$OUT/release" ]; do sleep 0.05; done ;;`,
        `run) [ "$2" = typecheck ] && echo "typecheck: 0 errors"; exit 0 ;;`,
      ),
    )
    const run = Bun.spawn(["sh", "bin/check", "--verbose"], {
      cwd: dir,
      env,
      stdout: "pipe",
      stderr: "ignore",
    })
    const reader = run.stdout.getReader()
    const decoder = new TextDecoder()
    let seen = ""
    try {
      while (!(seen.includes("progress from the suite") && seen.includes("typecheck: 0 errors"))) {
        const { done, value } = await reader.read()
        if (done) throw new Error(`bin/check --verbose ended before it streamed: ${seen}`)
        seen += decoder.decode(value, { stream: true })
      }
      // The suite is still blocked: both the test output and typecheck's arrived live.
      expect(existsSync(join(dir, "release"))).toBe(false)
      writeFileSync(join(dir, "release"), "")
      for (;;) {
        const { done } = await reader.read()
        if (done) break
      }
      expect(await run.exited).toBe(0)
    } finally {
      writeFileSync(join(dir, "release"), "")
      run.kill("SIGKILL")
    }
  })

  test("says so when it could not lint the shell scripts", () => {
    // The lint stage passes without shellcheck, and a passing stage's output is not shown.
    const { dir, env } = tree(["check"], fakeBun())
    script(join(dir, "bin", "test"), "exit 0")
    const tools = join(dir, "tools")
    mkdirSync(tools)
    for (const tool of ["sh", "dirname", "date", "mktemp", "rm", "cat", "kill"]) {
      const path = Bun.which(tool)
      if (path !== null) symlinkSync(path, join(tools, tool))
    }
    const check = (path: string) =>
      Bun.spawnSync(["sh", "bin/check"], {
        cwd: dir,
        env: { ...env, PATH: `${join(dir, "fake")}:${path}` },
        stdout: "pipe",
        stderr: "pipe",
      }).stdout.toString()

    expect(check(tools)).toContain("shellcheck is not installed")
    script(join(tools, "shellcheck"), "exit 0")
    expect(check(tools)).not.toContain("shellcheck is not installed")
  })

  // 75 is "this machine cannot grade the change"; 1 is "the change is red". Whoever runs the gate
  // for a change throws the change away on the second and fixes the machine on the first.
  test.each<[string, { bun?: string; url?: string; probe?: string }, string]>([
    ["the wrong Bun", { bun: "echo 'found another Bun' >&2; exit 1" }, "found another Bun"],
    ["no database", { url: "exit 0" }, "DATABASE_URL is not set"],
    ["a database that refuses", { probe: `echo "it refused" >&2; exit 1` }, "it refused"],
  ])("%s is exit 75 with the reason, before any stage runs", (_, broken, reason) => {
    const { dir, env } = tree(
      ["check"],
      fakeBun(
        `bin/lib/probe-test-database.ts) ${broken.probe ?? "exit 0"} ;;`,
        `install) touch "$OUT/ran" ;;`,
      ),
    )
    if (broken.bun !== undefined) script(join(dir, "bin", "lib", "require-bun"), broken.bun)
    if (broken.url !== undefined) script(join(dir, "bin", "lib", "database-url"), broken.url)
    script(join(dir, "bin", "test"), "exit 0")
    const run = Bun.spawnSync(["sh", "bin/check"], {
      cwd: dir,
      env,
      stdout: "pipe",
      stderr: "pipe",
    })

    expect(run.exitCode).toBe(75)
    expect(run.stderr.toString()).toContain(reason)
    expect(existsSync(join(dir, "ran"))).toBe(false)
  })

  // Printed by the pinned Bun: a refused connection, a name that does not resolve, a 5xx.
  const UNREACHABLE = [
    "error: ConnectionRefused downloading tarball is-odd@3.0.1",
    "error: DNSResolveFailed downloading package manifest is-odd",
    "error: GET https://registry.npmjs.org/is-odd/-/is-odd-3.0.1.tgz - 503",
  ]
  test.each<[string, number, readonly string[]]>([
    ["a registry that does not answer", 75, UNREACHABLE],
    ["a stale lockfile", 1, ["error: lockfile had changes, but lockfile is frozen"]],
    ["a version nobody published", 1, ["error: GET https://registry.npmjs.org/x.tgz - 404"]],
    [
      "a stale lockfile while the registry is down",
      1,
      [...UNREACHABLE, "error: lockfile had changes, but lockfile is frozen"],
    ],
    ["an install that says nothing", 1, []],
    ["an install killed before it said anything", 75, []],
    ["an install interrupted halfway", 75, ["error: lockfile had changes, but lockfile is frozen"]],
  ])("%s: the install stage exits %i with its output", (label, code, errors) => {
    const said = errors.map((line) => `echo ${JSON.stringify(line)} >&2;`).join(" ")
    const status = label.includes("killed") ? 137 : label.includes("interrupted") ? 143 : 1
    const { dir, env } = tree(["check"], fakeBun(`install) ${said} exit ${status} ;;`))
    for (const args of [[], ["--verbose"]]) {
      const run = Bun.spawnSync(["sh", "bin/check", ...args], {
        cwd: dir,
        env,
        stdout: "pipe",
        stderr: "pipe",
      })
      const printed = run.stdout.toString() + run.stderr.toString()

      expect(run.exitCode).toBe(code)
      // Once each: neither hidden, nor repeated under --verbose.
      for (const line of errors) expect(printed.split(line).length - 1).toBe(1)
    }
  })

  test("the database that is asked is the one the suite is given", () => {
    const { dir, env } = tree(
      ["check", "test"],
      fakeBun(
        `bin/lib/probe-test-database.ts) cat >> "$OUT/asked" ;;`,
        `-e) exec ${REAL_BUN} "$@" ;;`,
        ARMS.ensureOk,
        ARMS.recordingTest,
      ),
    )
    // The real resolver, on the two files `bun test` and a plain `bun` read differently.
    copyFileSync(join(ROOT, "bin/lib/database-url"), join(dir, "bin/lib/database-url"))
    writeFileSync(join(dir, ".env"), "DATABASE_URL=postgres://dotenv/plain\n")
    writeFileSync(join(dir, ".env.test"), "DATABASE_URL=postgres://dotenv/test\n")
    const { DATABASE_URL: _url, ...bare } = env
    const run = Bun.spawnSync(["sh", "bin/check"], { cwd: dir, env: bare, stdout: "ignore" })

    expect(run.exitCode).toBe(0)
    // Once by the gate, once by bin/test.
    expect(readFileSync(join(dir, "asked"), "utf8").trim().split("\n")).toEqual([
      "postgres://dotenv/test",
      "postgres://dotenv/test",
    ])
    expect(readFileSync(join(dir, "ensure.stdin"), "utf8").trim()).toBe("postgres://dotenv/test")
    expect(readFileSync(join(dir, "test.env"), "utf8")).toBe("postgres://dotenv/test 3")
  })

  test.each(["lint", "typecheck", "test"])(
    "a %s stage that was killed is not a red change",
    (name) => {
      const { dir, env } = tree(["check"], fakeBun(`run) [ "$2" != ${name} ] || exit 137 ;;`))
      script(join(dir, "bin", "test"), name === "test" ? "exit 137" : "exit 0")
      const run = Bun.spawnSync(["sh", "bin/check"], {
        cwd: dir,
        env,
        stdout: "ignore",
        stderr: "pipe",
      })

      expect(run.exitCode).toBe(75)
      expect(run.stderr.toString()).toContain(`${name} was killed before it finished`)
    },
  )

  test("a failing stage prints its own output and names itself last", () => {
    const { dir, env } = tree(
      ["check"],
      fakeBun(`run) [ "$2" = lint ] || exit 0; echo "lint: 3 problems in src/x.ts"; exit 1 ;;`),
    )
    script(join(dir, "bin", "test"), "exit 0")
    const run = Bun.spawnSync(["sh", "bin/check"], {
      cwd: dir,
      env,
      stdout: "pipe",
      stderr: "pipe",
    })
    const lines = (run.stdout.toString() + run.stderr.toString()).trim().split("\n")

    expect(run.exitCode).toBe(1)
    expect(lines.join("\n")).toContain("lint: 3 problems in src/x.ts")
    expect(lines.at(-1)).toContain("lint")
    expect(lines.at(-1)).toContain("bin/check stopped here")
  })
})

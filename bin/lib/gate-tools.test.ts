import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { SQL } from "bun"
import { bareSpecifiers } from "./assert-bundles-self-contained"
import {
  OWNERSHIP_MARK,
  quoteIdentifier,
  workerDatabaseName,
  workerDatabaseUrl,
} from "./ensure-test-database"
import { diagnose, targetOf } from "./probe-test-database"
import { slowest } from "./slowest-tests"

const HERE = fileURLToPath(new URL(".", import.meta.url))

function run(script: string, args: readonly string[] = [], stdin?: string) {
  const child = Bun.spawnSync(["bun", join(HERE, script), ...args], {
    stdout: "pipe",
    stderr: "pipe",
    ...(stdin === undefined ? {} : { stdin: Buffer.from(stdin) }),
  })
  return {
    status: child.exitCode,
    stdout: child.stdout.toString(),
    stderr: child.stderr.toString(),
  }
}

async function scratch(use: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "gate-tools-"))
  try {
    await use(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("assert-bundles-self-contained", () => {
  test("a bundle that still imports a package by name fails, and names it", () =>
    scratch((dir) => {
      const bundle = join(dir, "index.js")
      writeFileSync(
        bundle,
        'import a from "left-pad"; const b = require("ajv/dist/core"); await import("hono")',
      )
      const result = run("assert-bundles-self-contained.ts", [bundle])
      expect(result.status).toBe(1)
      expect(result.stderr).toContain("ajv/dist/core, hono, left-pad")
    }))

  test("builtins, bun modules and paths are what a bundle may import", async () => {
    await scratch(async (dir) => {
      const bundle = join(dir, "index.js")
      writeFileSync(
        bundle,
        [
          'import { join } from "node:path"',
          'import fs from "fs"',
          'import { SQL } from "bun"',
          'import { Database } from "bun:sqlite"',
          'import "./chunk.js"',
          // Generated code quoted in a string is not an import of this module.
          'const generated = "require(\\"ajv/dist/runtime/equal\\")"',
        ].join("\n"),
      )
      expect(await bareSpecifiers(bundle)).toEqual([])
      expect(run("assert-bundles-self-contained.ts", [bundle]).status).toBe(0)
    })
  })

  test("no bundle named is a usage error, not a pass", () => {
    expect(run("assert-bundles-self-contained.ts").status).toBe(64)
  })
})

describe("ensure-test-database", () => {
  const BASE = "postgres://router:router@127.0.0.1:1/router"

  test("one worker needs no second database, and nothing is dialled for it", () => {
    // Port 1 refuses connections: an exit 0 proves nothing was dialled.
    const result = run("ensure-test-database.ts", ["1"], BASE)
    expect(result.status).toBe(0)
    expect(result.stdout).toBe("")
  })

  test("the URL is read from stdin; one passed as an argument is a usage error", () => {
    // It carries a password, and an argument sits in the process list.
    const result = run("ensure-test-database.ts", [BASE, "1"])
    expect(result.status).toBe(64)
    expect(result.stderr).toContain("stdin")
    expect(run("ensure-test-database.ts", ["1"], "").status).toBe(64)
  })

  test("a missing or non-numeric worker count is a usage error", () => {
    expect(run("ensure-test-database.ts", [], BASE).status).toBe(64)
    expect(run("ensure-test-database.ts", ["two"], BASE).status).toBe(64)
  })

  test("any base name is allowed, because the derived one is quoted", () => {
    // `router-dev` ran under the single-process runner; a worker must not be the thing that breaks it.
    expect(workerDatabaseName("router-dev", 1)).toEqual({ ok: true, name: "router-dev" })
    expect(workerDatabaseName("router-dev", 2)).toEqual({ ok: true, name: "router-dev_shard2" })
    expect(quoteIdentifier("router-dev_shard2")).toBe('"router-dev_shard2"')
    expect(quoteIdentifier('ro"uter')).toBe('"ro""uter"')
  })

  test("a derived name PostgreSQL would truncate is refused, by its byte length", () => {
    // 63 bytes is the limit, and truncation is silent: two workers could land in one database.
    expect(workerDatabaseName("a".repeat(56), 2)).toEqual({
      ok: true,
      name: `${"a".repeat(56)}_shard2`,
    })
    expect(workerDatabaseName("a".repeat(57), 2).ok).toBe(false)
    // Bytes, not characters: 28 two-byte letters and the suffix are 63 bytes, 29 are 65.
    expect(workerDatabaseName("é".repeat(28), 2).ok).toBe(true)
    expect(workerDatabaseName("é".repeat(29), 2).ok).toBe(false)
    expect(workerDatabaseName("", 2).ok).toBe(false)
  })

  test("a worker's URL differs from the caller's in the database alone", () => {
    const base = "postgres://us%40er:p%2Fw@db.test:5433/router?sslmode=require"
    expect(workerDatabaseUrl(base, 1)).toBe(base)
    expect(workerDatabaseUrl(base, 3)).toBe(base.replace("/router?", "/router_shard3?"))
  })

  const liveUrl = process.env.DATABASE_URL
  test.skipIf(!liveUrl)(
    "a worker database is created stamped, reused only with the stamp, and never adopted by name",
    async () => {
      const live = new URL(liveUrl ?? "")
      const sql = new SQL(live.toString())
      // Provisioning needs CREATEDB, and a role that merely owns its test database is a supported
      // way to run this suite (`ROUTER_TEST_WORKERS=1`). CI's role has it, so it runs there.
      const [role] =
        await sql`SELECT (rolcreatedb OR rolsuper) AS able FROM pg_roles WHERE rolname = current_user`
      if (role?.able !== true) {
        await sql.close()
        return
      }
      // A base name nothing else uses, so this cannot meet a real run's database. The tool only
      // connects to it to ask about the others, so it has to exist.
      const base = `gate_tools_${process.pid}_${Math.floor(Math.random() * 1e9)}`
      const second = `${base}_shard2`
      const url = Object.assign(new URL(live), { pathname: `/${base}` }).toString()
      // Only what this test made is dropped at the end: a name already taken is somebody's data.
      const created = new Set<string>()
      const create = async (name: string) => {
        await sql.unsafe(`CREATE DATABASE ${quoteIdentifier(name)}`)
        created.add(name)
      }
      const mark = async () =>
        (
          await sql`SELECT shobj_description(oid, 'pg_database') AS mark FROM pg_database WHERE datname = ${second}`
        )[0]?.mark
      try {
        await create(base)
        // Somebody else's database that happens to have the name: the suites would truncate it.
        await create(second)
        const refused = run("ensure-test-database.ts", ["2"], url)
        expect(refused.status).toBe(1)
        expect(refused.stderr).toContain("bin/test did not create it")
        expect(await mark()).toBeNull()

        // Absent — a fresh server, as in CI: created and stamped. Until the stamp is read, the name
        // is not this test's to drop.
        await sql.unsafe(`DROP DATABASE ${quoteIdentifier(second)}`)
        created.delete(second)
        expect(run("ensure-test-database.ts", ["2"], url).status).toBe(0)
        expect(await mark()).toBe(OWNERSHIP_MARK)
        created.add(second)

        // Its own, from an earlier run: reused.
        expect(run("ensure-test-database.ts", ["2"], url).status).toBe(0)
      } finally {
        for (const name of created) {
          await sql.unsafe(`DROP DATABASE IF EXISTS ${quoteIdentifier(name)}`)
        }
        await sql.close()
      }
    },
    20_000,
  )
})

describe("test-worker-preload", () => {
  const PRELOAD = join(HERE, "test-worker-preload.ts")

  /** A real `bun test --parallel=2` over two files that record the database they were given. */
  function parallel(dir: string, env: Record<string, string>) {
    for (const name of ["a", "b"]) {
      writeFileSync(
        join(dir, `${name}.test.ts`),
        `import { test } from "bun:test"
import { writeFileSync } from "node:fs"
writeFileSync(${JSON.stringify(join(dir, `${name}.entered`))}, "")
test("records", async () => {
  // Long enough that one worker cannot take both files.
  await Bun.sleep(500)
  const { DATABASE_URL, BUN_TEST_WORKER_ID, ROUTER_TEST_DATABASES } = process.env
  writeFileSync(${JSON.stringify(join(dir, `${name}.json`))},
    JSON.stringify({ url: DATABASE_URL, worker: BUN_TEST_WORKER_ID, databases: ROUTER_TEST_DATABASES }))
})
`,
      )
    }
    const inherited = { ...process.env } as Record<string, string>
    delete inherited.ROUTER_TEST_DATABASES
    return Bun.spawnSync(
      ["bun", "test", "--parallel=2", "--no-isolate", "--parallel-delay=0", "--preload", PRELOAD],
      { cwd: dir, env: { ...inherited, ...env }, stdout: "pipe", stderr: "pipe" },
    )
  }
  const recorded = (dir: string) =>
    ["a", "b"].map((name) => JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8")))

  test("each worker gets its own database, and nothing of it leaks into a nested run", () =>
    scratch((dir) => {
      const base = "postgres://router:router@127.0.0.1:1/router"
      const result = parallel(dir, { DATABASE_URL: base, ROUTER_TEST_DATABASES: "2" })
      expect(result.exitCode).toBe(0)
      expect(
        recorded(dir)
          .map(({ url }) => url)
          .sort(),
      ).toEqual([base, `${base}_shard2`])
      for (const { worker, databases } of recorded(dir)) {
        expect(worker).toBeUndefined()
        expect(databases).toBeUndefined()
      }
    }))

  test.each([
    ["no count", {}],
    ["a count that is not a number", { ROUTER_TEST_DATABASES: "false" }],
    ["a fraction", { ROUTER_TEST_DATABASES: "2.5" }],
    ["one database for two workers", { ROUTER_TEST_DATABASES: "1" }],
  ])("a parallel run nobody prepared databases for is refused: %s", (_, prepared) =>
    scratch((dir) => {
      const result = parallel(dir, {
        DATABASE_URL: "postgres://router@127.0.0.1:1/router",
        ...prepared,
      })
      expect(result.exitCode).not.toBe(0)
      expect(result.stderr.toString() + result.stdout.toString()).toContain("Use bin/test")
      // Neither worker may load a file: the first one would be on the caller's own database.
      expect(["a", "b"].filter((name) => existsSync(join(dir, `${name}.entered`)))).toEqual([])
    }),
  )
})

describe("probe-test-database", () => {
  /** Port 1 refuses connections on every host this runs on. */
  const REFUSING = "postgres://router:s3cret@127.0.0.1:1/router"
  const target = targetOf(new URL(REFUSING))

  test("a refused password names the host and the way out, never the password", () => {
    // Prod-of-dev 2026-12-07: another project's Postgres held 5433 and refused `router`.
    const said = diagnose(target, {
      code: "ERR_POSTGRES_SERVER_ERROR",
      errno: "28P01",
      message: 'password authentication failed for user "router"',
    })
    expect(said).toContain('127.0.0.1:1 refused user "router"')
    expect(said).toContain("DEV_DB_PORT")
    expect(said).not.toContain("s3cret")
  })

  test("a missing database and an unreachable server each say what they are", () => {
    expect(diagnose(target, { errno: "3D000", message: "x" })).toContain('no database "router"')
    expect(
      diagnose(target, { code: "ERR_POSTGRES_CONNECTION_REFUSED", message: "Failed to connect" }),
    ).toContain("nothing is accepting connections at 127.0.0.1:1")
  })

  test("an unreachable database fails in one line, before any suite runs", () => {
    const result = run("probe-test-database.ts", [], REFUSING)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain("nothing is accepting connections at 127.0.0.1:1")
    expect(result.stderr).not.toContain("s3cret")
  })

  test("the URL is read from stdin; an empty one is a usage error", () => {
    expect(run("probe-test-database.ts", [], "").status).toBe(64)
    expect(run("probe-test-database.ts", [], "not a url").status).toBe(64)
  })

  const live = process.env.DATABASE_URL
  test.skipIf(!live)("a reachable database passes", () => {
    expect(run("probe-test-database.ts", [], live ?? "").status).toBe(0)
  })
})

describe("auto-install-probe", () => {
  // Loopback only: the probe is its own registry. `tar` is the one external tool it needs.
  test("passes for the bunfig the image ships: fetched by default, refused with it", () =>
    scratch((dir) => {
      const bunfig = join(dir, "bunfig.toml")
      writeFileSync(bunfig, '[install]\nauto = "disable"\n')
      const result = run("auto-install-probe.ts", [bunfig])
      expect(result.stderr).toBe("")
      expect(result.status).toBe(0)
      expect(result.stdout).toContain("0 fetched, import failed")
    }))

  test("fails a bunfig that says the words in a place bun does not read", () =>
    scratch((dir) => {
      // The text check alone would pass this file. The import is what catches it: auto-install is
      // still on, and the probe's registry is reachable, so the package arrives.
      const bunfig = join(dir, "bunfig.toml")
      writeFileSync(bunfig, '[run]\nauto = "disable"\n')
      const result = run("auto-install-probe.ts", [bunfig])
      expect(result.status).toBe(1)
      expect(result.stderr).toContain("the import SUCCEEDED")
    }))

  test("fails a bunfig bun cannot parse, though it says the words and the import fails", () =>
    scratch((dir) => {
      // Bun exits non-zero on the config and never reaches the import or the registry — the two
      // things a weaker probe checked. That is not the setting working.
      const bunfig = join(dir, "bunfig.toml")
      writeFileSync(bunfig, '[install]\nauto = "disable"\nregistry = = broken\n')
      const result = run("auto-install-probe.ts", [bunfig])
      expect(result.status).toBe(1)
      expect(result.stderr).not.toContain("0 fetched")
    }))

  test("fails a bunfig that leaves auto-install on", () =>
    scratch((dir) => {
      const bunfig = join(dir, "bunfig.toml")
      writeFileSync(bunfig, '[install]\nauto = "fallback"\n')
      expect(run("auto-install-probe.ts", [bunfig]).status).toBe(1)
    }))
})

describe("slowest-tests", () => {
  test("orders by time and keeps only the slowest", () => {
    expect(slowest({ a: 1, b: 30, c: 20 }, 2)).toEqual([
      ["b", 30],
      ["c", 20],
    ])
  })

  test("prints the table and adds it to the job summary", () =>
    scratch((dir) => {
      const timings = join(dir, "timings.json")
      const summary = join(dir, "summary.md")
      writeFileSync(timings, JSON.stringify({ version: 1, files: { "slow.test.ts": 52_340 } }))
      const child = Bun.spawnSync(["bun", join(HERE, "slowest-tests.ts"), timings], {
        env: { ...process.env, GITHUB_STEP_SUMMARY: summary },
        stdout: "pipe",
      })
      expect(child.exitCode).toBe(0)
      expect(child.stdout.toString()).toContain("52.3s  slow.test.ts")
      expect(readFileSync(summary, "utf8")).toContain("| 52.3s | `slow.test.ts` |")
    }))
})

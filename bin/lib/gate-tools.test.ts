import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { SQL } from "bun"
import { bareSpecifiers } from "./assert-bundles-self-contained"
import { OWNERSHIP_MARK, quoteIdentifier, shardDatabaseName } from "./ensure-test-database"
import { diagnose, targetOf } from "./probe-test-database"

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

  test("the first shard keeps the database the caller named, without connecting", () => {
    // Port 1 refuses connections: an exit 0 proves nothing was dialled.
    const result = run("ensure-test-database.ts", ["1"], BASE)
    expect(result.status).toBe(0)
    expect(result.stdout).toBe(BASE)
  })

  test("the URL is read from stdin; one passed as an argument is a usage error", () => {
    // It carries a password, and an argument sits in the process list.
    const result = run("ensure-test-database.ts", [BASE, "1"])
    expect(result.status).toBe(64)
    expect(result.stderr).toContain("stdin")
    expect(run("ensure-test-database.ts", ["1"], "").status).toBe(64)
  })

  test("a missing or non-numeric shard is a usage error", () => {
    expect(run("ensure-test-database.ts", [], BASE).status).toBe(64)
    expect(run("ensure-test-database.ts", ["two"], BASE).status).toBe(64)
  })

  test("any base name is allowed, because the derived one is quoted", () => {
    // `router-dev` ran under the single-process runner; a shard must not be the thing that breaks it.
    expect(shardDatabaseName("router-dev", 2)).toEqual({ ok: true, name: "router-dev_shard2" })
    expect(quoteIdentifier("router-dev_shard2")).toBe('"router-dev_shard2"')
    expect(quoteIdentifier('ro"uter')).toBe('"ro""uter"')
  })

  test("a derived name PostgreSQL would truncate is refused, by its byte length", () => {
    // 63 bytes is the limit, and truncation is silent: two shards could land in one database.
    expect(shardDatabaseName("a".repeat(56), 2)).toEqual({
      ok: true,
      name: `${"a".repeat(56)}_shard2`,
    })
    expect(shardDatabaseName("a".repeat(57), 2).ok).toBe(false)
    // Bytes, not characters: 28 two-byte letters and the suffix are 63 bytes, 29 are 65.
    expect(shardDatabaseName("é".repeat(28), 2).ok).toBe(true)
    expect(shardDatabaseName("é".repeat(29), 2).ok).toBe(false)
    expect(shardDatabaseName("", 2).ok).toBe(false)
  })

  const liveUrl = process.env.DATABASE_URL
  test.skipIf(!liveUrl)(
    "a shard database is created stamped, reused only with the stamp, and never adopted by name",
    async () => {
      const base = liveUrl ?? ""
      // A shard number nothing else uses, so this cannot meet a real run's database.
      const shard = 900_000 + Math.floor(Math.random() * 90_000)
      const named = shardDatabaseName(decodeURIComponent(new URL(base).pathname.slice(1)), shard)
      if (!named.ok) throw new Error(named.reason)
      const quoted = quoteIdentifier(named.name)
      const sql = new SQL(base)
      // Provisioning needs CREATEDB, and a role that merely owns its test database is a supported
      // way to run this suite (`ROUTER_TEST_SHARDS=1`). CI's role has it, so it runs there.
      const [role] =
        await sql`SELECT (rolcreatedb OR rolsuper) AS able FROM pg_roles WHERE rolname = current_user`
      if (role?.able !== true) {
        await sql.close()
        return
      }
      // Dropped at the end only if THIS test made it: a name that already exists is somebody's.
      let owned = false
      const mark = async () =>
        (
          await sql`SELECT shobj_description(oid, 'pg_database') AS mark FROM pg_database WHERE datname = ${named.name}`
        )[0]?.mark
      try {
        // Somebody else's database that happens to have the name: the suites would truncate it.
        await sql.unsafe(`CREATE DATABASE ${quoted}`)
        owned = true
        const refused = run("ensure-test-database.ts", [String(shard)], base)
        expect(refused.status).toBe(1)
        expect(refused.stderr).toContain("bin/test did not create it")
        expect(refused.stdout).toBe("")
        expect(await mark()).toBeNull()

        // Absent — a fresh server, as in CI: created, stamped, and its URL printed.
        await sql.unsafe(`DROP DATABASE ${quoted}`)
        owned = false
        const created = run("ensure-test-database.ts", [String(shard)], base)
        owned = created.status === 0
        expect(created.status).toBe(0)
        expect(new URL(created.stdout).pathname).toBe(`/${encodeURIComponent(named.name)}`)
        expect(await mark()).toBe(OWNERSHIP_MARK)

        // Its own, from an earlier run: reused.
        expect(run("ensure-test-database.ts", [String(shard)], base).status).toBe(0)
      } finally {
        if (owned) await sql.unsafe(`DROP DATABASE IF EXISTS ${quoted}`)
        await sql.close()
      }
    },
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

describe("merge-test-timings", () => {
  test("merges the shards' files, sorted, replacing the committed table", () =>
    scratch((dir) => {
      const target = join(dir, "timings.json")
      writeFileSync(target, JSON.stringify({ version: 1, files: { "gone.test.ts": 9 } }))
      writeFileSync(join(dir, "1.json"), JSON.stringify({ version: 1, files: { "b.test.ts": 2 } }))
      writeFileSync(join(dir, "2.json"), JSON.stringify({ version: 1, files: { "a.test.ts": 1 } }))

      expect(
        run("merge-test-timings.ts", [target, join(dir, "1.json"), join(dir, "2.json")]).status,
      ).toBe(0)
      expect(readFileSync(target, "utf8")).toBe(
        `${JSON.stringify({ version: 1, files: { "a.test.ts": 1, "b.test.ts": 2 } }, null, 2)}\n`,
      )
    }))

  test("shards that measured nothing leave the committed table alone", () =>
    scratch((dir) => {
      const target = join(dir, "timings.json")
      const before = JSON.stringify({ version: 1, files: { "kept.test.ts": 5 } })
      writeFileSync(target, before)
      writeFileSync(join(dir, "1.json"), JSON.stringify({ version: 1, files: {} }))

      expect(run("merge-test-timings.ts", [target, join(dir, "1.json")]).status).not.toBe(0)
      expect(readFileSync(target, "utf8")).toBe(before)
    }))
})

import { SQL } from "bun"

/**
 * Creates the databases a parallel `bin/test` needs: one for each worker after the first.
 *
 *   printf '%s' "$DATABASE_URL" | bun bin/lib/ensure-test-database.ts <workers>
 *
 * `bin/test` runs the suite on several workers at once, and the live-Postgres suites were written to
 * own the database they are pointed at: they truncate, they count rows, they contend on advisory
 * locks (which are scoped to a database). Two workers in one database would be two suites deleting
 * each other's rows, so every worker after the first gets a sibling database on the same server —
 * `router` → `router_shard2` — and the first keeps the one the caller named. Migrations are not run
 * here: the suites migrate the database they connect to, the same way they always have.
 * `test-worker-preload.ts` is the other half: it points each worker at its own.
 *
 * THE URL ARRIVES ON STDIN, never as an argument: it carries a password, and an argument is
 * readable by every user on the machine for as long as the process lives (`ps`).
 *
 * A WORKER DATABASE IS ONLY EVER ONE THIS TOOL MADE. The suites truncate tables, so adopting a
 * database because its name matched would hand somebody's `router_shard2` to a run that empties it.
 * The database is created here and stamped with a comment saying so; one that already exists is
 * used only if it carries that stamp, and anything else is refused with the two ways out. A fresh
 * server — CI's service container — has no such database, so it is created and stamped there too.
 *
 * Uses Bun's built-in client so this tool needs no package from the workspace.
 */

/** The stamp `COMMENT ON DATABASE` carries. Changing it orphans every existing worker database. */
export const OWNERSHIP_MARK = "multi-ai-router test shard: created and emptied by bin/test"

/** PostgreSQL truncates an identifier to this many bytes, silently: two names could then collide. */
const MAX_IDENTIFIER_BYTES = 63

/** A PostgreSQL identifier, quoted: any name is legal inside quotes once the quotes are doubled. */
export function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

export type WorkerDatabase = { ok: true; name: string } | { ok: false; reason: string }

/** `router` → `router_shard2`. Any base name is allowed; only what PostgreSQL cannot hold is not. */
export function workerDatabaseName(base: string, worker: number): WorkerDatabase {
  if (base === "") return { ok: false, reason: "the DATABASE_URL names no database" }
  if (worker === 1) return { ok: true, name: base }
  const name = `${base}_shard${worker}`
  if (name.includes("\0")) return { ok: false, reason: "a database name cannot contain NUL" }
  const bytes = new TextEncoder().encode(name).length
  if (bytes > MAX_IDENTIFIER_BYTES) {
    return {
      ok: false,
      reason: `${JSON.stringify(name)} is ${bytes} bytes; PostgreSQL would truncate it to ${MAX_IDENTIFIER_BYTES}`,
    }
  }
  return { ok: true, name }
}

/** The caller's URL, naming the worker's own database. Throws on a name PostgreSQL cannot hold. */
export function workerDatabaseUrl(base: string, worker: number): string {
  const url = new URL(base)
  const named = workerDatabaseName(decodeURIComponent(url.pathname.slice(1)), worker)
  if (!named.ok) throw new Error(named.reason)
  url.pathname = `/${encodeURIComponent(named.name)}`
  return url.toString()
}

function fail(message: string, code = 1): never {
  process.stderr.write(`ensure-test-database: ${message}\n`)
  process.exit(code)
}

async function ensure(sql: SQL, name: string): Promise<void> {
  const existing = await sql`
    SELECT shobj_description(oid, 'pg_database') AS mark FROM pg_database WHERE datname = ${name}`
  if (existing.length === 0) {
    await sql.unsafe(`CREATE DATABASE ${quoteIdentifier(name)}`)
    // The mark is a literal, not a parameter: COMMENT takes no bind values. It is a constant
    // of this file with no quote in it.
    await sql.unsafe(`COMMENT ON DATABASE ${quoteIdentifier(name)} IS '${OWNERSHIP_MARK}'`)
  } else if (existing[0]?.mark !== OWNERSHIP_MARK) {
    fail(
      `a database named ${JSON.stringify(name)} already exists and bin/test did not create it.\n` +
        "  The test suites TRUNCATE the database they run in, so it will not be used.\n" +
        `  If it is disposable:  DROP DATABASE ${quoteIdentifier(name)};  (bin/test recreates it)\n` +
        "  If it is not:         ROUTER_TEST_WORKERS=1 bin/test   runs the suite in one database",
    )
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const workers = Number(args[0])
  if (args.length !== 1 || !Number.isInteger(workers) || workers < 1) {
    process.stderr.write(
      "usage: printf '%s' \"$DATABASE_URL\" | ensure-test-database.ts <workers>\n" +
        "  (the URL is read from stdin: it carries a password and must not be an argument)\n",
    )
    process.exit(64)
  }

  const base = (await Bun.stdin.text()).trim()
  if (base === "") fail("no DATABASE_URL on stdin", 64)
  if (!URL.canParse(base)) fail("the DATABASE_URL on stdin is not a URL")
  const database = decodeURIComponent(new URL(base).pathname.slice(1))

  const names: string[] = []
  for (let worker = 2; worker <= workers; worker += 1) {
    const named = workerDatabaseName(database, worker)
    if (!named.ok) fail(named.reason)
    names.push(named.name)
  }
  if (names.length === 0) return

  const sql = new SQL(base)
  try {
    // One at a time: CREATE DATABASE copies template1, and two at once refuse each other.
    for (const name of names) await ensure(sql, name)
  } finally {
    await sql.close()
  }
}

if (import.meta.main) await main()

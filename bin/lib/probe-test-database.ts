import { SQL } from "bun"

/**
 * Answers "can the suite reach the database it was pointed at?" once, before any shard starts.
 *
 *   printf '%s' "$DATABASE_URL" | bun bin/lib/probe-test-database.ts
 *
 * Without it a wrong database is found by the suites themselves: shard 1 never connects before it
 * runs, so a Postgres that refuses the password (another project's container sitting on the dev
 * port, 2026-12-07) surfaced as ~80 unrelated timeouts in one shard and a raw `PostgresError` stack
 * in the other. This turns that into one line naming the host, the cause and the way out.
 *
 * THE URL ARRIVES ON STDIN, never as an argument (it carries a password), and the message names
 * host, port, user and database only — never the password.
 */

/** Long enough for a cold container, short enough that a black-holed host is not a hung gate. */
const CONNECT_TIMEOUT_SECONDS = 5

export interface ProbeTarget {
  readonly host: string
  readonly port: string
  readonly user: string
  readonly database: string
}

export function targetOf(url: URL): ProbeTarget {
  return {
    host: url.hostname,
    port: url.port === "" ? "5432" : url.port,
    user: decodeURIComponent(url.username),
    database: decodeURIComponent(url.pathname.slice(1)),
  }
}

const MOVE_PORT =
  "  If another project's Postgres owns that port (docker ps), run ours on a free one:\n" +
  "    DEV_DB_PORT=5455 docker compose -f docker-compose.dev.yml up -d --wait\n" +
  "  and point DATABASE_URL in .env at that port (DEV_DB_PORT=5455 in .env keeps bin/db in step)."

/** What went wrong, in words, from the driver's error. Pure: the error's code and message only. */
export function diagnose(
  target: ProbeTarget,
  error: { code?: unknown; errno?: unknown; message?: unknown },
): string {
  const where = `${target.host}:${target.port}`
  // Bun's client carries the SQLSTATE in `errno` and its own class in `code`.
  const sqlState = typeof error.errno === "string" ? error.errno : ""
  const code = typeof error.code === "string" ? error.code : ""
  const message = typeof error.message === "string" ? error.message : String(error)
  if (sqlState === "28P01" || sqlState === "28000")
    return `the Postgres at ${where} refused user ${JSON.stringify(target.user)} (${sqlState}).\n${MOVE_PORT}`
  if (sqlState === "3D000")
    return `the Postgres at ${where} has no database ${JSON.stringify(target.database)}: is it the wrong server?\n${MOVE_PORT}`
  if (/ECONNREFUSED|CONNECTION_REFUSED|connection refused/i.test(`${code} ${message}`))
    return `nothing is accepting connections at ${where}. Start the dev database: docker compose -f docker-compose.dev.yml up -d --wait`
  if (/timeout|timed out/i.test(`${code} ${message}`))
    return `no answer from ${where} within ${CONNECT_TIMEOUT_SECONDS}s. Is the host right, and the database up?`
  return `could not query the database at ${where}: ${code === "" ? "" : `${code} `}${message}`
}

async function main(): Promise<void> {
  const raw = (await Bun.stdin.text()).trim()
  if (raw === "") {
    process.stderr.write("probe-test-database: no DATABASE_URL on stdin\n")
    process.exit(64)
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    process.stderr.write("probe-test-database: the DATABASE_URL on stdin is not a URL\n")
    process.exit(64)
  }
  const sql = new SQL({ url: raw, connectionTimeout: CONNECT_TIMEOUT_SECONDS, max: 1 })
  try {
    await sql`SELECT 1`
  } catch (error) {
    const facts = error !== null && typeof error === "object" ? error : { message: String(error) }
    process.stderr.write(`bin/test: ${diagnose(targetOf(url), facts)}\n`)
    process.exit(1)
  } finally {
    await sql.close()
  }
}

if (import.meta.main) await main()

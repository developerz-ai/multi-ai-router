/**
 * `bunfig.toml` preload: gives each `bun test --parallel` worker its own database.
 *
 * The live-Postgres suites truncate the database they are pointed at, so two workers sharing one
 * delete each other's rows. `bin/test` creates a sibling per worker (`ensure-test-database.ts`) and
 * says how many in `ROUTER_TEST_DATABASES`; this runs once in each worker, before its first file,
 * and rewrites the `DATABASE_URL` the suites read. A `--parallel` run nobody prepared databases for
 * is refused by every worker, the first included: that one would otherwise truncate the caller's
 * database while another worker was still being refused.
 *
 * Both variables are removed afterwards. A suite that starts its own `bun test` hands that run this
 * environment, and it must see a plain single process with the URL the suite chose.
 */
import { workerDatabaseUrl } from "./ensure-test-database"

/** Set by `bun test --parallel` in each worker, and by nothing else. */
const id = process.env.BUN_TEST_WORKER_ID
const base = process.env.DATABASE_URL ?? ""

if (id !== undefined && base !== "") {
  const worker = Number(id)
  const prepared = Number(process.env.ROUTER_TEST_DATABASES ?? "0")
  // `bin/test` runs workers from two up; any other count (`false` is NaN, above nothing and below
  // nothing) is not one it prepared.
  if (!Number.isInteger(prepared) || prepared < 2 || worker > prepared) {
    process.stderr.write(
      "\n\x1b[0;31m✘\x1b[0m  `bun test --parallel` would run these suites in one database, and they truncate it.\n" +
        "   Use bin/test: it gives each worker its own (ROUTER_TEST_WORKERS=N sets how many).\n\n",
    )
    process.exit(1)
  }
  process.env.DATABASE_URL = workerDatabaseUrl(base, worker)
}
delete process.env.BUN_TEST_WORKER_ID
delete process.env.ROUTER_TEST_DATABASES

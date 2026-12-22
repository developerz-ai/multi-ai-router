import { describe, expect, test } from "bun:test"
import { createDatabase } from "@multi-ai-router/db"
import { createLogger } from "../../src/logging/logger"
import { createDatabaseProbe } from "../../src/services/health/databaseProbe"

/**
 * The one test in this app that wants a real PostgreSQL. It skips when `DATABASE_URL` is unset, so
 * the suite still runs on a laptop with no database — but the skip is never silent: `bin/test`
 * names this file on the way out and `bin/check` refuses to run at all, so the probe is always
 * proven against a real database before anything is committed.
 */

const databaseUrl = process.env.DATABASE_URL
const silent = createLogger({ level: "error", write: () => {} })

describe("createDatabaseProbe", () => {
  test.skipIf(databaseUrl === undefined)("pings a reachable database", async () => {
    const database = createDatabase({ url: databaseUrl ?? "", maxConnections: 1 })

    try {
      expect(await createDatabaseProbe({ handle: database, log: silent })()).toBe(true)
    } finally {
      await database.close()
    }
  })

  // The driver pipelines the probe behind a running statement when every connection is busy, and
  // closes the connection they share 5 s after a cancel the server has not answered.
  test.skipIf(databaseUrl === undefined)(
    "a timed-out probe never ends the statement it queued behind",
    async () => {
      const database = createDatabase({ url: databaseUrl ?? "", maxConnections: 1 })
      try {
        const running = database.sql`select pg_sleep(5.5)`.then(
          () => "finished",
          (error: Error) => error.message,
        )
        const probe = createDatabaseProbe({ handle: database, log: silent, timeoutMs: 50 })
        expect(await probe()).toBe(false)
        expect(await running).toBe("finished")
        expect(await probe()).toBe(true)
      } finally {
        await database.close()
      }
    },
    15_000,
  )

  test("reports false — never throws — when the database is unreachable", async () => {
    const database = createDatabase({
      url: "postgres://router:router@127.0.0.1:1/router",
      maxConnections: 1,
      connectTimeoutSeconds: 1,
    })
    const probe = createDatabaseProbe({ handle: database, log: silent, timeoutMs: 500 })

    try {
      expect(await probe()).toBe(false)
    } finally {
      await database.close()
    }
  })
})

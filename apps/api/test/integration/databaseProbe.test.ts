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

  // Sharing a connection, the cancel would reach the statement ahead: the driver closes a connection
  // that stays silent for 5 s after one.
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

  test.skipIf(databaseUrl === undefined)(
    "timed-out probes leave nothing behind, even with no statement timeout",
    async () => {
      const database = createDatabase({
        url: databaseUrl ?? "",
        maxConnections: 1,
        statementTimeoutMs: 0,
      })
      try {
        const running = database.sql`select pg_sleep(1)`
        const probe = createDatabaseProbe({ handle: database, log: silent, timeoutMs: 20 })
        for (let poll = 0; poll < 5; poll++) expect(await probe()).toBe(false)
        expect(database.poolStats()).toEqual({ inUse: 1, idle: 0, waiting: 0, max: 1 })
        await running
        expect(await probe()).toBe(true)
      } finally {
        await database.close()
      }
    },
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

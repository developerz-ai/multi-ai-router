import { expect, test } from "bun:test"
import { parseEnv } from "../../../src/config/env"
import { refresherFromEnv } from "../../../src/services/accounts"
import { silentLogger } from "../../support/silent-logger"
import { accountRow, CIPHER, fakeAccounts } from "./refresh-fixtures"

test("shutdown waits for a refresh as long as for other background work, not as for HTTP", async () => {
  const env = parseEnv({
    DATABASE_URL: "postgres://router:router@localhost/router",
    ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    // An hour, as a deployment that keeps long streams through a release may set it.
    SHUTDOWN_DRAIN_MS: "3600000",
    BACKGROUND_SHUTDOWN_DRAIN_MS: "20",
  })
  const waiting = Promise.withResolvers<void>()
  const refresher = refresherFromEnv({
    accounts: fakeAccounts([accountRow()]),
    cipher: CIPHER,
    audit: { record: async () => undefined },
    env,
    logger: silentLogger(),
    now: () => new Date(),
    catalog: { refreshAfterMutation: async () => undefined },
    // A database that never answers: only the bound ends this refresh.
    refreshLock: {
      tryRun: () => {
        waiting.resolve()
        return new Promise(() => undefined)
      },
    },
  })
  void refresher.refreshNow("acct-1")
  await waiting.promise
  await refresher.stop()
  // Reaching this line is the assertion: the test's own timeout is far below the HTTP drain.
  expect(env.shutdownDrainMs).toBe(3_600_000)
})

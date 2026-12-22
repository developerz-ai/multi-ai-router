import { afterEach, describe, expect, mock, setDefaultTimeout, spyOn, test } from "bun:test"
import { createAccountRepository } from "@multi-ai-router/db"
import {
  ownDatabaseFixture,
  ownDatabaseUrl,
} from "../../../../packages/db/test/integration/own-database-fixture"
import { createRuntime } from "../../src/composition"
import { parseEnv } from "../../src/config/env"
import { createLogger } from "../../src/logging/logger"
import { writeStoredOAuth } from "../../src/services/accounts"
import { cipher } from "../unit/dataplane/fixtures"

/**
 * An operator's edit re-arms the account's refresh timer, through the production composition root:
 * the refresher arms timers at boot and after a login, so a wire missing here reads as nothing at
 * all until the token expires. The issuer is a mocked `fetch`.
 */
setDefaultTimeout(30_000)
const fixture = ownDatabaseFixture("oauth_refresh_rearm", 6)
afterEach(() => mock.restore())

async function harness(status: "disabled" | "exhausted", issuer: () => Response) {
  let calls = 0
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : String(input)
        if (!url.includes("/oauth/token")) return new Response(null, { status: 503 })
        calls += 1
        return issuer()
      },
      { preconnect: fetch.preconnect },
    ),
  )
  const database = fixture.get()
  const accounts = createAccountRepository(database.db)
  const account = await accounts.create({
    label: `rearm-${status}`,
    provider: "openai-oauth",
    billing: "subscription",
    status,
    authMaterial: cipher().encrypt(
      writeStoredOAuth({
        accessToken: "old-access",
        refreshToken: "old-refresh",
        providerAccountId: `identity-${status}`,
      }),
    ),
    tokenExpiresAt: new Date(Date.now() + 1_000),
  })
  const runtime = createRuntime({
    env: parseEnv({
      DATABASE_URL: fixture.url(),
      ADMIN_OIDC_ISSUER_URL: "https://sso.test",
      ADMIN_OIDC_CLIENT_ID: "multi-ai-router-test",
      ADMIN_OIDC_REDIRECT_URI: "https://router.test/api/admin/auth/oidc/callback",
      ADMIN_OIDC_ADMIN_EMAIL: "admin@test",
      ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
      OAUTH_REFRESH_MIN_DELAY_SECONDS: "1",
      OAUTH_REFRESH_MAX_ATTEMPTS: "1",
    }),
    database: database.db,
    sql: database.sql,
    dbPoolStats: database.poolStats,
    logger: createLogger({ level: "error", write: () => undefined }),
  })
  /** Waits until the issuer was asked `count` times, or a few refresh delays have passed. */
  const asked = async (count: number): Promise<number> => {
    const deadline = Date.now() + 5_000
    while (calls < count && Date.now() < deadline) await Bun.sleep(50)
    return calls
  }
  return { runtime, account, asked }
}

describe.skipIf(ownDatabaseUrl === "")("the refresh timer follows an operator's edit", () => {
  test("enabling a disabled OAuth account refreshes its token without waiting for a 401", async () => {
    const { runtime, account, asked } = await harness("disabled", () =>
      Response.json({ access_token: "new", refresh_token: "new-refresh", expires_in: 864_000 }),
    )
    try {
      const enabled = await runtime.admin.accounts.update(account.id, { status: "active" })
      expect(enabled.ok && enabled.value.status).toBe("active")
      expect(await asked(1)).toBe(1)
    } finally {
      await runtime.admin.accounts.disable(account.id)
      await runtime.stop()
    }
  })

  test("re-checking an exhausted account restarts a refresh that had given up", async () => {
    const { runtime, account, asked } = await harness(
      "exhausted",
      () => new Response(null, { status: 503 }),
    )
    try {
      // Any edit arms the timer here, as boot does; its one attempt fails and the timer pauses.
      await runtime.admin.accounts.update(account.id, { label: "rearm-paused" })
      expect(await asked(1)).toBe(1)
      await Bun.sleep(1_500)
      expect(await asked(1)).toBe(1)

      const rechecked = await runtime.admin.recheck.recheck(account.id)
      expect(rechecked.ok && rechecked.value.clearedStatus).toBe("exhausted")
      expect(await asked(2)).toBe(2)
    } finally {
      await runtime.admin.accounts.disable(account.id)
      await runtime.stop()
    }
  })
})

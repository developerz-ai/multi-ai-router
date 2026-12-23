import { afterAll, describe, expect, test } from "bun:test"
import {
  createAdminCredentialRepository,
  createAdminLoginThrottleRepository,
  createAdminSessionRepository,
  createDatabase,
} from "@multi-ai-router/db"
import { Hono } from "hono"
import type { AdminOidcConfig } from "../../src/config/env-admin-types"
import { createLogger } from "../../src/logging/logger"
import { adminAuth } from "../../src/middleware/adminAuth"
import { errorHandler } from "../../src/middleware/errorHandler"
import { ADMIN_AUTH_BASE_PATH, adminAuthRoutes } from "../../src/routes/admin/auth"
import { createLocalAdminCredentials } from "../../src/services/admin-auth"
import { resolveAdminAuthConfig } from "../../src/services/admin-auth/config"
import { createPostgresSessionStore } from "../../src/services/admin-auth/postgresSessionStore"
import { createAdminAuthService } from "../../src/services/admin-auth/service"
import {
  deriveSessionSigningKey,
  mintSessionId,
  signSessionId,
} from "../../src/services/admin-auth/sessionToken"
import { createSharedThrottle } from "../../src/services/admin-auth/shared-throttle"
import type { AppEnv } from "../../src/types"

/**
 * The whole admin plane while Postgres does not answer: the real service and repositories over a
 * port nothing listens on. docs/idea/04-api-keys-and-access.md promises a `503` with `Retry-After`
 * there, because "could not be judged" is neither a wrong credential nor a router defect.
 */
const ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64")
const database = createDatabase({
  url: "postgres://u:p@127.0.0.1:1/none",
  connectTimeoutSeconds: 2,
  closeTimeoutSeconds: 0,
})
afterAll(() => database.close())

const OIDC: AdminOidcConfig = {
  issuerUrl: "https://idp.test",
  clientId: "router",
  clientSecret: null,
  redirectUri: "https://router.test/api/admin/auth/oidc/callback",
  adminEmails: ["operator@test"],
  requiredClaims: [],
  adminSubject: null,
  scopes: ["openid", "email"],
  clockSkewSeconds: 60,
  requestTimeoutMs: 1_000,
}

function mount(oidc: AdminOidcConfig | null = OIDC) {
  const lines: Record<string, unknown>[] = []
  const log = createLogger({
    level: "debug",
    write: (line) => void lines.push(JSON.parse(line) as Record<string, unknown>),
  })
  const service = createAdminAuthService({
    env: { adminOidc: oidc, encryptionKey: ENCRYPTION_KEY },
    oidc:
      oidc === null
        ? null
        : {
            start: async () => ({ authorizeUrl: "https://idp.test/authorize", state: "s" }),
            complete: async () => ({ email: "operator@test", subject: "sub" }),
          },
    local: createLocalAdminCredentials({
      repository: createAdminCredentialRepository(database.db),
    }),
    store: createPostgresSessionStore({
      repository: createAdminSessionRepository(database.db),
      logger: log,
      cacheMaxEntries: 16,
    }),
    throttle: createSharedThrottle(
      createAdminLoginThrottleRepository(database.db),
      resolveAdminAuthConfig(undefined),
    ),
  })
  const app = new Hono<AppEnv>()
  app.use("*", async (c, next) => {
    c.set("log", log)
    await next()
  })
  app.onError(errorHandler(log))
  app.route(
    ADMIN_AUTH_BASE_PATH,
    adminAuthRoutes({ service, trustProxy: false, sessionCookieInsecure: true }),
  )
  app.get("/api/admin/keys", adminAuth(service, true, null, 0), (c) => c.json({ keys: [] }))
  return { app, lines }
}

/** A cookie this router signed, so only the store can say whether its session is live. */
const cookie = `mar_admin_session=${signSessionId(mintSessionId(), deriveSessionSigningKey(ENCRYPTION_KEY))}`

describe("the admin plane while Postgres does not answer", () => {
  for (const [path, headers] of [
    ["/api/admin/keys", { cookie }],
    [`${ADMIN_AUTH_BASE_PATH}/session`, { cookie }],
    [`${ADMIN_AUTH_BASE_PATH}/methods`, {}],
    [`${ADMIN_AUTH_BASE_PATH}/oidc/start`, {}],
  ] as const) {
    test(`GET ${path} is a 503 a client may retry, and the line names the cause`, async () => {
      const { app, lines } = mount()
      const res = await app.request(path, { headers })
      expect(res.status).toBe(503)
      expect(res.headers.get("retry-after")).toBe("5")
      expect(await res.json()).toMatchObject({
        error: {
          code: "admin_auth_unavailable",
          router: { wall: "clock", retryable: true, retry_after_s: 5 },
        },
      })
      expect(JSON.stringify(lines)).toContain("ECONNREFUSED")
    })
  }

  test("GET /oidc/callback is a 503 page that asks for a new sign-in", async () => {
    const { app } = mount()
    const res = await app.request(`${ADMIN_AUTH_BASE_PATH}/oidc/callback?code=c&state=s`)
    expect(res.status).toBe(503)
    expect(await res.text()).toContain("start a new sign-in")
  })

  test("a door that is not configured is still a 404: no query decides that", async () => {
    const { app } = mount(null)
    expect((await app.request(`${ADMIN_AUTH_BASE_PATH}/oidc/start`)).status).toBe(404)
  })

  test("a request without a credential is still a 401", async () => {
    const { app } = mount()
    expect((await app.request("/api/admin/keys")).status).toBe(401)
    const forged = { cookie: "mar_admin_session=forged.value" }
    expect((await app.request("/api/admin/keys", { headers: forged })).status).toBe(401)
  })
})

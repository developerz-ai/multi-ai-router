import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gunzipSync, gzipSync } from "node:zlib"
import type { Database, PendingClaudeLoginToken } from "@multi-ai-router/db"
import { type AppDeps, createApp } from "../../src/app"
import { readEgressProxyEnv } from "../../src/config/egress-proxy"
import { createLogger } from "../../src/logging/logger"
import { CONSOLE_PATHS } from "../../src/routes/console-paths"
import {
  type AccountModelsService,
  createAccountsService,
  createClaudeConnectService,
  createConnectService,
  createDeviceConnectService,
  createEgressProxyService,
  createOAuthConnectService,
  createRecheckService,
  type DiscoverModelsService,
  type TestNowService,
} from "../../src/services/accounts"
import { createAuditRecorder } from "../../src/services/admin"
import type { OIDCFlow } from "../../src/services/admin-auth/oidc/flow"
import { createAdminAuthService } from "../../src/services/admin-auth/service"
import { createCredentialCipher } from "../../src/services/crypto/cipher"
import {
  createDispatcher,
  createHealthStore,
  createRouterKeyVerifier,
  repositoryCandidateLoader,
} from "../../src/services/dataplane"
import { createKeysService } from "../../src/services/keys"
import { createPoolReaper, createPoolsService } from "../../src/services/pools"
import { createSettingsService } from "../../src/services/settings"
import { createUsageService } from "../../src/services/usage-read"
import { accountDeletionFixture } from "../support/account-deletion"
import { createMemoryConfigDirs } from "../support/config-dirs"
import { memoryEgress } from "../support/memory-egress"
import { createMemoryStore } from "../support/memory-store"
import { silentLogger } from "../support/silent-logger"
import { testSupportedModelsWriter } from "../support/supported-models-writer"
import {
  unreachableReportDelivery,
  unreachableUsageReports,
} from "../support/unreachable-usage-reports"
import {
  account,
  cipher as accountCipher,
  apiKeyRow,
  catalog,
  keyRepository,
  newRouterKey,
} from "../unit/dataplane/fixtures"
import {
  INTERVALS,
  memoryAuditLog,
  memoryPrices,
  memoryTasks,
  RETENTION,
  USAGE_REPORT_CONFIG,
} from "../unit/settings/fixtures"
import { historyFixture } from "../unit/usage/history-fixture"

/**
 * The image ships `dist/web/` and the router serves it: `GET /` is the console, not a JSON 404.
 *
 * A real directory on disk, because the thing under test is a static file server — a fake
 * filesystem would only assert that the stub was called. Nothing else here touches I/O: no
 * database, no upstream, and the readiness probes are injected.
 */

const INDEX_HTML = "<!doctype html><html><head><title>multi-ai-router</title></head></html>"
const BUNDLE_JS = 'export const version = "test"\n'
const ASSET_PATH = "/assets/index-abc123.js"

/** Stands in for anything on the host that is not the console — `ENCRYPTION_KEY`, a token file. */
const SECRET = "ENCRYPTION_KEY=must-never-be-served\n"

let root: string
/** A sibling of the web root, so escaping the root by one segment is enough to reach it. */
let secretDir: string
let secretPath: string

function harness(options: { readonly webRoot?: string; readonly routerName?: string } = {}) {
  const deps: AppDeps = {
    logger: createLogger({ level: "debug", write: () => {} }),
    probes: {
      database: () => Promise.resolve(true),
      accounts: () => Promise.resolve("ok"),
      claudeCli: () => Promise.resolve("platform_package"),
      shuttingDown: () => false,
    },
    webRoot: "webRoot" in options ? options.webRoot : root,
    ...(options.routerName === undefined ? {} : { routerName: options.routerName }),
  }
  return createApp(deps)
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "router-web-"))
  mkdirSync(join(root, "assets"))
  writeFileSync(join(root, "index.html"), INDEX_HTML)
  writeFileSync(join(root, ASSET_PATH.slice(1)), BUNDLE_JS)
  writeFileSync(join(root, `${ASSET_PATH.slice(1)}.gz`), gzipSync(BUNDLE_JS))

  secretDir = mkdtempSync(join(tmpdir(), "router-secret-"))
  secretPath = join(secretDir, "env")
  writeFileSync(secretPath, SECRET)
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
  rmSync(secretDir, { recursive: true, force: true })
})

describe("the built console", () => {
  test("answers GET / with the shell rather than a JSON 404", async () => {
    const res = await harness().request("/")

    expect(res.status).toBe(200)
    expect(res.headers.get("Content-Type")).toContain("text/html")
    expect(await res.text()).toBe(INDEX_HTML)
  })

  test("carries the operator's name for the router, as text, and an ETag of its own", async () => {
    const page = '<title>multi-ai-router</title><meta name="application-name" content="x">'
    const built = join(root, "index.html")
    writeFileSync(built, page)
    try {
      const plain = await harness().request("/login")
      expect(await plain.text()).toBe(page)

      const app = harness({ routerName: 'R&D &copy; "B" <script>' })
      const res = await app.request("/login")
      expect(res.headers.get("Content-Type")).toContain("text/html")
      expect(res.headers.get("Cache-Control")).toBe("no-cache")
      // What a browser makes of these bytes: `apps/web/test/unit/router-name.test.ts`.
      expect(await res.text()).toBe(
        '<title>R&amp;D &amp;copy; "B" &lt;script&gt;</title><meta name="application-name" content="R&amp;D &amp;copy; &quot;B&quot; <script>">',
      )

      const etag = res.headers.get("ETag") ?? ""
      expect(etag).not.toBe(plain.headers.get("ETag"))
      const seen = { headers: { "If-None-Match": etag } }
      expect((await app.request("/login", seen)).status).toBe(304)
      expect((await app.request("/login", { method: "HEAD" })).status).toBe(200)

      // Renamed: a browser that kept the old page gets the new one.
      const renamed = await harness({ routerName: "Another" }).request("/login", seen)
      expect(renamed.status).toBe(200)
      expect(renamed.headers.get("ETag")).not.toBe(etag)
      expect(await renamed.text()).toBe(
        '<title>Another</title><meta name="application-name" content="Another">',
      )
    } finally {
      writeFileSync(built, INDEX_HTML)
    }
  })

  test("serves a hashed asset from disk with its own type", async () => {
    const res = await harness().request(ASSET_PATH)

    expect(res.status).toBe(200)
    expect(res.headers.get("Content-Type")).toContain("javascript")
    expect(await res.text()).toBe(BUNDLE_JS)
  })

  test("caches hashed assets forever and never the shell — a stale index is a white screen", async () => {
    const app = harness()

    expect((await app.request(ASSET_PATH)).headers.get("Cache-Control")).toBe(
      "public, max-age=31536000, immutable",
    )
    expect((await app.request("/")).headers.get("Cache-Control")).toBe("no-cache")
  })

  test("sends the compressed copy the build wrote to a client that takes it", async () => {
    const res = await harness().request(ASSET_PATH, { headers: { "Accept-Encoding": "gzip, br" } })

    expect(res.status).toBe(200)
    // Only `.gz` exists here: a missing `.br` is passed over, never an error.
    expect(res.headers.get("Content-Encoding")).toBe("gzip")
    expect(res.headers.get("Content-Type")).toContain("javascript")
    expect(gunzipSync(await res.arrayBuffer()).toString()).toBe(BUNDLE_JS)
  })

  test("tells a shared cache that the encoding varies, on the plain copy too", async () => {
    const app = harness()
    for (const encoding of ["identity", "gzip"]) {
      const res = await app.request(ASSET_PATH, { headers: { "Accept-Encoding": encoding } })
      expect(res.headers.get("Vary")).toBe("Accept-Encoding")
    }
  })

  test("revalidates the shell with a 304 until its bytes change", async () => {
    const app = harness()
    const etag = (await app.request("/accounts")).headers.get("ETag") ?? ""
    expect(etag).not.toBe("")

    const same = await app.request("/usage", { headers: { "If-None-Match": etag } })
    expect(same.status).toBe(304)
    expect(await same.text()).toBe("")

    const other = await app.request("/usage", { headers: { "If-None-Match": '"older"' } })
    expect(other.status).toBe(200)
  })

  test("is absent entirely when no webRoot is configured", async () => {
    const res = await harness({ webRoot: undefined }).request("/")

    expect(res.status).toBe(404)
    expect(await res.json()).toMatchObject({ error: { type: "invalid_request_error" } })
  })
})

describe("history-API fallback", () => {
  // `apps/web/test/unit/routes.test.ts` holds this list equal to the console's own route tree.
  test("returns the shell for every console screen, its query and a trailing slash", async () => {
    const app = harness()
    for (const path of CONSOLE_PATHS) {
      for (const url of [path, `${path}?window=30d`, path === "/" ? path : `${path}/`]) {
        const res = await app.request(url)
        expect({ url, status: res.status }).toEqual({ url, status: 200 })
        expect(await res.text()).toBe(INDEX_HTML)
      }
    }
  })

  test("answers HEAD as it answers GET", async () => {
    const app = harness()
    expect((await app.request("/accounts", { method: "HEAD" })).status).toBe(200)
    expect((await app.request("/env", { method: "HEAD" })).status).toBe(404)
  })

  // Every one of these answered 200 with the console's page in production: to a scanner, a hit.
  test("returns the shell by its own filename", async () => {
    const res = await harness().request("/index.html")
    expect(res.status).toBe(200)
    expect(await res.text()).toBe(INDEX_HTML)
  })

  test("a path that is no console screen is a 404, never the shell", async () => {
    const app = harness()
    for (const path of [
      "/actuator/env",
      "/env",
      "/config.json",
      "/credentials.json",
      "/gcp-service-account.json",
      "/wp-config.php~",
      "/wp-content/debug.log",
      "/favicon.ico",
      "/index.htm",
      "/accounts/x",
      "/usage/by-key/key-1",
      "/settings.json",
      "/login.php",
    ]) {
      const res = await app.request(path, { headers: { Accept: "text/html" } })
      expect({ path, status: res.status }).toEqual({ path, status: 404 })
      expect(res.headers.get("Content-Type")).toContain("application/json")
    }
  })

  test("returns the shell for the page a client's login sends a person to", async () => {
    const res = await harness().request("/connect?code=WDJB-MJHT")

    expect(res.status).toBe(200)
    expect(await res.text()).toBe(INDEX_HTML)
  })

  test("does not answer a non-document method — a wrong-method API call still gets JSON", async () => {
    const res = await harness().request("/accounts", { method: "POST" })

    expect(res.status).toBe(404)
    expect(res.headers.get("Content-Type")).toContain("application/json")
  })
})

/**
 * The asset route reads a file named by the URL, so it is the one handler an unauthenticated caller
 * can aim at the disk. Two ways that goes wrong, and both are asserted below rather than assumed
 * from the middleware's documentation:
 *
 * - It reads a file outside the web root, which on this host is a credential.
 * - It is handed a path the filesystem cannot name and *throws*, which reaches the client as a
 *   `500` with a stack in the error log — a log flood and a fingerprinting oracle, one URL at a
 *   time. A path that cannot name a file is a missing file.
 */
describe("a path that could never be a client route", () => {
  /** Every spelling of "leave the web root" a proxy or a browser might not normalise away. */
  function traversals(): readonly string[] {
    const secretBase = secretDir.split("/").filter(Boolean).slice(-1)[0] ?? ""
    return [
      "/../../etc/passwd",
      "/%2e%2e/%2e%2e/etc/passwd",
      "/..%2f..%2fetc%2fpasswd",
      "/%2e%2e%2f%2e%2e%2fetc%2fpasswd",
      "/%252e%252e%252f%252e%252e%252fetc%252fpasswd",
      "/..\\..\\etc\\passwd",
      "/%5c..%5c..%5cetc%5cpasswd",
      "/....//....//etc/passwd",
      "/assets/%2e%2e/%2e%2e/etc/passwd",
      // Aimed at the real file this test wrote, one directory up from the root.
      `/../${secretBase}/env`,
      `/%2e%2e%2f${secretBase}%2fenv`,
      `/assets/..%2f..%2f${secretBase}%2fenv`,
      `/assets/%2e%2e%2f%2e%2e%2f${secretBase}%2fenv`,
      `/assets/..%2f..%2f..%2f${secretBase}%2fenv`,
      // Absolute, on the chance the join treats it as one and discards the root.
      `${secretPath}`,
    ]
  }

  // `new Request` resolves some of these itself, so what is left may be a console path.
  test("hands out the shell or a 404, never a file outside the root, for every traversal spelling", async () => {
    const app = harness()

    for (const path of traversals()) {
      const res = await app.request(path)
      const body = await res.text()

      expect(body).not.toContain(SECRET)
      expect({
        path,
        ok: res.status === 404 || (res.status === 200 && body === INDEX_HTML),
      }).toEqual({ path, ok: true })
    }
  })

  test("answers 404 for a path the filesystem cannot name, never a 500", async () => {
    const app = harness()
    const unnameable = [
      // A NUL byte: `Bun.file` rejects the argument outright rather than reporting a miss.
      "/%00",
      "/config%00",
      // NUL truncation — a server that passed this through would open `index.html` and mislabel it.
      "/index.html%00.js",
      "/assets/%00.js",
      // Past PATH_MAX: the open fails with ENAMETOOLONG before any lookup happens.
      `/${"a".repeat(5_000)}`,
      `/assets/${"b".repeat(5_000)}.js`,
    ]

    for (const path of unnameable) {
      const res = await app.request(path)
      expect({ path, status: res.status }).toEqual({ path, status: 404 })
    }
  })

  // 09.2: a tab left open across a release imports a hashed bundle that no longer exists. The shell
  // as `text/html` fails the module load in a way the console cannot tell from a broken build.
  test("a missing hashed asset is a 404, never the shell", async () => {
    const res = await harness().request("/assets/UsageRoute-0ldh4sh.js")

    expect(res.status).toBe(404)
    expect(await res.text()).not.toBe(INDEX_HTML)
  })

  // 12.15: `GET /.git/config` answered 200, telling every scanner the file exists.
  test("a dot-path is a 404, never the shell", async () => {
    const app = harness()
    for (const path of ["/.git/config", "/.git/HEAD", "/.env", "/x/.well-known/y"]) {
      const res = await app.request(path)
      expect({ path, status: res.status }).toEqual({ path, status: 404 })
    }
  })

  test("keeps a malformed API path on the API's error shape, not the shell", async () => {
    const app = harness()

    for (const path of ["/api/admin/%00", "/v1/messages%00", `/v1/${"a".repeat(5_000)}`]) {
      const res = await app.request(path)

      expect({ path, status: res.status }).toEqual({ path, status: 404 })
      expect(res.headers.get("Content-Type")).toContain("application/json")
    }
  })
})

describe("the API is never shadowed", () => {
  test("leaves the health endpoints alone", async () => {
    const app = harness()

    expect(await (await app.request("/healthz")).json()).toMatchObject({ status: "ok" })
    expect((await app.request("/readyz")).status).toBe(200)
  })

  test("an unknown admin path is a JSON 404, not a page of HTML", async () => {
    const res = await harness().request("/api/admin/nope")

    expect(res.status).toBe(404)
    expect(res.headers.get("Content-Type")).toContain("application/json")
    expect(await res.json()).toMatchObject({ error: { code: "not_found" } })
  })

  test("an unknown data-plane path answers in its own dialect, not with the shell", async () => {
    const res = await harness().request("/v1/messages/nope")

    expect(res.status).toBe(404)
    expect(await res.json()).toMatchObject({ error: { code: "not_found" } })
  })

  test("/metrics stays a 404 when it is not mounted — never the console", async () => {
    const res = await harness().request("/metrics")

    expect(res.status).toBe(404)
    expect(res.headers.get("Content-Type")).toContain("application/json")
  })
})

/**
 * The suites above mount the SPA alone, which proves the *fallback* never answers for a claimed
 * prefix — but every check above sees an unauthenticated admin/data-plane request land as a 404,
 * because nothing above actually mounts those planes. That leaves the one gap this PR exists to close
 * unproven: a real deployment runs all three planes in the same process (`main.ts`), and the
 * failure mode "the SPA fallback swallows a real, mounted, but unauthenticated API request and
 * hands back HTML" only shows up once the admin and data-plane routers are the genuine article —
 * real guards, real `routerKeyAuth` — sitting next to the static mount, not a stand-in.
 *
 * So this builds the whole `createApp` graph once: real admin services over in-memory
 * repositories (the house pattern, `test/support/memory-store.ts`), a real data-plane dispatcher
 * with a stubbed upstream, and the same webRoot fixture the suites above use. No cookie, no router
 * key — the unauthenticated case is the only one this file needs.
 */
describe("the full app, mounted end to end", () => {
  function fullApp() {
    const now = () => new Date("2026-07-25T12:00:00.000Z")

    const routingCipher = accountCipher()
    const routableAccounts = [account("acct-1", { apiKey: "sk-one", cipher: routingCipher })]
    const routingCatalog = catalog(routableAccounts, [])
    const health = createHealthStore()
    const verifier = createRouterKeyVerifier({
      loadCandidates: repositoryCandidateLoader(
        keyRepository([apiKeyRow(newRouterKey(), routingCipher, { scope: "all" })]),
      ),
      cipher: routingCipher,
      now,
    })
    const dispatcher = createDispatcher({
      catalog: routingCatalog,
      health,
      cipher: routingCipher,
      usage: { record: () => {} },
      // Never reached: an unauthenticated request is rejected by `routerKeyAuth` first.
      fetch: () => Promise.reject(new Error("no upstream in this harness")),
      clock: { now, elapsed: () => 0 },
      onRequest: () => {},
      options: { failover: { maxAttempts: 3 } },
    })

    const store = createMemoryStore()
    const adminCipher = createCredentialCipher({ key: new Uint8Array(32).fill(7) })
    const audit = createAuditRecorder(store.audit, silentLogger())
    const spaOAuthDeps = {
      accounts: store.accounts,
      states: store.oauthStates,
      cipher: adminCipher,
      audit,
      stateMinutes: 10,
      fetch: () => Promise.reject(new Error("no upstream in this harness")),
      exchangeTimeoutMs: 1_000,
      refreshCatalogAfterMutation: async () => {},
      now,
    }
    const configDirs = createMemoryConfigDirs()
    // Never reached: every admin route below is hit with no session cookie, so the guard rejects
    // before a single service method runs.
    const unreached = () => Promise.reject(new Error("not exercised by an unauthenticated request"))

    const deps: AppDeps = {
      logger: createLogger({ level: "error", write: () => {} }),
      probes: {
        database: () => Promise.resolve(true),
        accounts: () => Promise.resolve("ok"),
        claudeCli: () => Promise.resolve("platform_package"),
        shuttingDown: () => false,
      },
      webRoot: root,
      dataPlane: {
        verifier,
        dispatcher,
        catalog: routingCatalog,
        health,
        serverIdleTimeoutSeconds: 60,
      },
      admin: {
        auth: createAdminAuthService({
          env: {
            adminOidc: {
              issuerUrl: "https://idp.test",
              clientId: "router-test",
              clientSecret: null,
              redirectUri: "https://router.test/api/admin/auth/oidc/callback",
              adminEmails: ["admin@test"],
              adminSubject: null,
              scopes: ["openid", "profile", "email"],
              clockSkewSeconds: 60,
              requiredClaims: [],
              requestTimeoutMs: 10_000,
            },
            encryptionKey: Buffer.alloc(32, 7).toString("base64"),
          },
          oidc: {
            start: () => Promise.reject(new Error("not exercised by an unauthenticated request")),
            complete: () =>
              Promise.reject(new Error("not exercised by an unauthenticated request")),
          } satisfies OIDCFlow,
          config: {},
          now: () => now().getTime(),
        }),
        // Mounted, never driven: every request in this file is unauthenticated.
        egressProxies: createEgressProxyService({
          accounts: { ...store.accounts, ...memoryEgress(store.rows.accounts).methods },
          database: {} as Database,
          cipher: adminCipher,
          audit,
          now,
          coherence: { refreshCatalog: async () => {} },
          webshare: { apiKey: null, timeoutMs: 1000 },
          iproyal: { token: null, timeoutMs: 1000 },
          decodo: { apiKey: null, username: null, password: null, timeoutMs: 1000 },
          env: { ...readEgressProxyEnv({}), accountTestNowCooldownSeconds: 0 },
        }),
        accounts: createAccountsService({
          accounts: store.accounts,
          supportedModels: testSupportedModelsWriter(store.accounts),
          keys: store.keys,
          pools: store.pools,
          cipher: adminCipher,
          configDirs: configDirs.dirs,
          ...accountDeletionFixture(configDirs.dirs),
          audit,
          now,
        }),
        pools: createPoolsService({
          logger: silentLogger(),
          mutations: store.mutations,
          onCommitted: () => {},
          pools: store.pools,
          accounts: store.accounts,
          now,
        }),
        poolReaper: createPoolReaper({
          logger: silentLogger(),
          mutations: store.mutations,
          now,
          coherence: {
            refreshCatalog: async () => {},
            forgetKey: () => {},
            invalidateKey: () => {},
          },
        }),
        keys: createKeysService({
          logger: silentLogger(),
          mutations: store.mutations,
          onCommitted: () => {},
          keys: store.keys,
          cipher: adminCipher,
          audit,
          now,
        }),
        deviceGrants: {
          start: () => {
            throw new Error("not exercised by an unauthenticated request")
          },
          poll: unreached,
          find: unreached,
          approve: unreached,
          deny: unreached,
        },
        usage: createUsageService({
          exportMaxRows: 50_000,
          history: historyFixture(
            {
              totals: unreached,
              latency: unreached,
              series: unreached,
              seriesByDimension: unreached,
              breakdown: unreached,
              outcomes: unreached,
              tokensSince: unreached,
            },
            now(),
          ),
          recent: { recent: unreached },
          labels: async () => ({ keys: new Map(), accounts: new Map(), pools: new Map() }),
          now,
        }),
        usageReports: unreachableUsageReports(),
        usageReportDelivery: unreachableReportDelivery(),
        testNow: {
          test: () => Promise.reject(new Error("not exercised by an unauthenticated request")),
          lastCheckedAt: () => null,
        } as TestNowService,
        discoverModels: {
          discover: () => Promise.reject(new Error("not exercised by an unauthenticated request")),
        } as DiscoverModelsService,
        models: {} as AccountModelsService,
        settings: createSettingsService({
          claudeTransport: { fastMode: true, fastOnly: true, profile: "checksum" },
          prices: memoryPrices(),
          scheduledTasks: memoryTasks(),
          auditEvents: memoryAuditLog([]),
          audit,
          usageReports: { lastDeliveredAt: async () => null },
          env: {
            retention: RETENTION,
            logLevel: "warn",
            janitorIntervalMinutes: 42,
            publicUrl: null,
            usageReport: USAGE_REPORT_CONFIG,
          },
          intervals: INTERVALS,
          now,
        }),
        recheck: createRecheckService({
          accounts: store.accounts,
          recovery: {
            reserveOperatorCheck: () =>
              Promise.reject(new Error("not exercised by an unauthenticated request")),
            finalizeOperatorCheck: () =>
              Promise.reject(new Error("not exercised by an unauthenticated request")),
            releaseOperatorCheck: () =>
              Promise.reject(new Error("not exercised by an unauthenticated request")),
            beginOperatorRecovery: () =>
              Promise.reject(new Error("not exercised by an unauthenticated request")),
          },
          audit,
          refreshCatalog: async () => {},
          cooldownSeconds: 60,
        }),
        connect: createConnectService({
          accounts: store.accounts,
          claude: createClaudeConnectService({
            accounts: store.accounts,
            claims: {
              claim: async (_token: PendingClaudeLoginToken, _expiresAt: Date) => true,
              find: async () => undefined,
              clear: async (_token: PendingClaudeLoginToken) => true,
            },
            owner: () => "11111111-1111-4111-8111-111111111111",
            leaseToken: (accountId) => ({
              accountId,
              owner: "11111111-1111-4111-8111-111111111111",
              generation: 1n,
            }),
            configDirs: configDirs.dirs,
            login: { start: unreached },
            credentials: { settle: async () => "compact" },
            audit,
            pendingLoginMinutes: 10,
            logger: createLogger({ level: "error", write: () => {} }),
            now,
          }),
          oauth: createOAuthConnectService(spaOAuthDeps),
          device: createDeviceConnectService(spaOAuthDeps),
        }),
      },
    }

    return createApp(deps)
  }

  test("GET / is the console shell, admin and data planes mounted alongside it", async () => {
    const res = await fullApp().request("/")

    expect(res.status).toBe(200)
    expect(res.headers.get("Content-Type")).toContain("text/html")
    expect(await res.text()).toBe(INDEX_HTML)
  })

  test("GET /accounts, a client route, still falls back to the shell", async () => {
    const res = await fullApp().request("/accounts")

    expect(res.status).toBe(200)
    expect(res.headers.get("Content-Type")).toContain("text/html")
    expect(await res.text()).toBe(INDEX_HTML)
  })

  test("GET /api/admin/keys with no session is a real 401, not the shell", async () => {
    const res = await fullApp().request("/api/admin/keys")

    expect(res.status).toBe(401)
    expect(res.headers.get("Content-Type")).toContain("application/json")
    expect(await res.json()).toMatchObject({ error: { code: "admin_auth_failed" } })
  })

  test("POST /v1/messages with no router key is a real 401, not the shell", async () => {
    const res = await fullApp().request("/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })

    expect(res.status).toBe(401)
    expect(res.headers.get("Content-Type")).toContain("application/json")
    expect(await res.json()).toMatchObject({ error: { type: "authentication_error" } })
  })

  test("POST /v1/embeddings is mounted too, and answers 401 rather than the shell", async () => {
    // The newest data-plane path, asserted against the real composition root rather than the
    // suite-local harness: a route registered only in the harness would 404 into the SPA fallback
    // here and reach a client as HTML with a 200 on it.
    const res = await fullApp().request("/v1/embeddings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    })

    expect(res.status).toBe(401)
    expect(res.headers.get("Content-Type")).toContain("application/json")
    expect(await res.json()).toMatchObject({ error: { type: "authentication_error" } })
  })

  test("GET /healthz answers JSON alongside a fully mounted app", async () => {
    const res = await fullApp().request("/healthz")

    expect(res.status).toBe(200)
    expect(res.headers.get("Content-Type")).toContain("application/json")
    expect(await res.json()).toMatchObject({ status: "ok" })
  })
})

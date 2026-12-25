import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test"
import {
  createAccountRepository,
  createAdminCredentialRepository,
  createApiKeyRepository,
  createAuditRepository,
} from "@multi-ai-router/db"
import type { Server } from "bun"
import {
  ownDatabaseFixture,
  ownDatabaseUrl,
} from "../../../../packages/db/test/integration/own-database-fixture"
import { createApp } from "../../src/app"
import { createRuntime, type Runtime } from "../../src/composition"
import { parseEnv } from "../../src/config/env"
import { createLogger } from "../../src/logging/logger"
import { hashLocalPassword } from "../../src/services/admin-auth"
import { adminFixture, authService, probes, logger as quiet } from "./admin-body-fixtures"

/**
 * A client that holds only the router's URL gets a key by an operator's console login: OAuth 2.0's
 * device grant, driven over real HTTP against the production composition and a real Postgres, with
 * a real password sign-in on the operator's side.
 */
setDefaultTimeout(30_000)
const fixture = ownDatabaseFixture("connect_client", 6)

const PASSWORD = "correct horse battery staple"
const API_TOKEN = "c".repeat(48)
const GRANT = "urn:ietf:params:oauth:grant-type:device_code"

interface Started {
  readonly device_code: string
  readonly user_code: string
  readonly verification_uri: string
  readonly verification_uri_complete: string
  readonly expires_in: number
  readonly interval: number
}
type Json = Record<string, unknown>

/** The router as `main.ts` serves it, minus the upstreams. */
function boot(overrides: Record<string, string> = {}) {
  const lines: string[] = []
  const database = fixture.get()
  const logger = createLogger({ level: "debug", write: (line) => void lines.push(line) })
  const env = parseEnv({
    DATABASE_URL: fixture.url(),
    ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    SESSION_COOKIE_INSECURE: "true",
    ADMIN_API_TOKEN: API_TOKEN,
    TRUST_PROXY: "true",
    // One second, so a test polls twice without a pause that matters.
    CONNECT_POLL_INTERVAL_SECONDS: "1",
    ...overrides,
  })
  const runtime: Runtime = createRuntime({
    env,
    logger,
    database: database.db,
    sql: database.sql,
    dbPoolStats: database.poolStats,
  })
  const app = createApp({
    logger,
    probes,
    admin: runtime.admin,
    dataPlane: {
      verifier: runtime.verifier,
      dispatcher: runtime.dispatcher,
      catalog: runtime.catalog,
      health: runtime.health,
      serverIdleTimeoutSeconds: 60,
    },
    publicUrl: env.publicUrl,
    trustProxy: env.trustProxy,
    trustProxyHops: env.trustProxyHops,
    sessionCookieInsecure: env.adminAuth.sessionCookieInsecure,
    adminApiToken: env.adminApiToken,
    adminBodies: env.adminBodies,
  })
  const server: Server<unknown> = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch })
  return { base: server.url.origin, server, runtime, lines }
}

let router: ReturnType<typeof boot>
let operator: { readonly cookie: string; readonly csrf: string }

/** Every key value a test saw, for the one assertion that matters most: it leaked nowhere. */
const handedOut: string[] = []

beforeAll(async () => {
  if (ownDatabaseUrl === "") return
  await createAdminCredentialRepository(fixture.db()).upsertHash({
    passwordHash: await hashLocalPassword(PASSWORD),
    now: new Date(),
  })
  router = boot()
  const login = await fetch(`${router.base}/api/admin/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: PASSWORD }),
  })
  expect(login.status).toBe(200)
  operator = {
    cookie: login.headers.getSetCookie()[0]?.split(";", 1)[0] ?? "",
    csrf: String(((await login.json()) as Json).csrfToken),
  }
}, 60_000)

afterAll(async () => {
  if (ownDatabaseUrl === "") return
  router.server.stop(true)
  await router.runtime.stop()
}, 30_000)

/** A client's POST, form-encoded as the RFC has it, from an address of its own. */
function send(path: string, params: Record<string, string>, address = "203.0.113.7") {
  return fetch(`${router.base}${path}`, {
    method: "POST",
    headers: { "x-forwarded-for": address, "user-agent": "lol/1.7" },
    body: new URLSearchParams(params),
  })
}

let clients = 0

/** Each from its own address unless the test names one, so no test spends another's cap. */
async function start(
  params: Record<string, string> = {},
  address = `192.0.2.${(clients++ % 250) + 1}`,
): Promise<Started> {
  const response = await send(
    "/v1/connect/device",
    { client_id: "lol", client_name: "lol 1.7", device_name: "seb@devbox", ...params },
    address,
  )
  expect(response.status).toBe(200)
  return (await response.json()) as Started
}

async function poll(deviceCode: string, clientId = "lol"): Promise<{ status: number; body: Json }> {
  const response = await send("/v1/connect/token", {
    grant_type: GRANT,
    device_code: deviceCode,
    client_id: clientId,
  })
  expect(response.headers.get("cache-control")).toBe("no-store")
  const body = (await response.json()) as Json
  if (typeof body.access_token === "string") handedOut.push(body.access_token)
  return { status: response.status, body }
}

/** The signed-in operator's browser. */
async function admin(method: string, path: string, body?: unknown) {
  const response = await fetch(`${router.base}/api/admin${path}`, {
    method,
    headers: {
      cookie: operator.cookie,
      "x-csrf-token": operator.csrf,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  return { status: response.status, body: (await response.json()) as Json }
}

const approve = (userCode: string, body: unknown) =>
  admin("POST", `/connect/${userCode}/approve`, body)
const EVERYTHING = { kind: "all" }
const bearerHeaders = (key: string) => new Headers({ authorization: `Bearer ${key}` })
const unique = (name: string) => `${name}-${crypto.randomUUID().slice(0, 8)}`
const auditOf = (subjectId: string) =>
  createAuditRepository(fixture.db()).listForSubject(subjectId, 20)

describe("a router nobody can sign in to", () => {
  const app = createApp({ logger: quiet, probes, admin: adminFixture(authService()) })

  test("answers 404 on all three paths, as an older router does", async () => {
    for (const [method, path] of [
      ["GET", "/.well-known/oauth-authorization-server"],
      ["POST", "/v1/connect/device"],
      ["POST", "/v1/connect/token"],
    ] as const) {
      const response = await app.request(path, { method })
      expect({ path, status: response.status }).toEqual({ path, status: 404 })
    }
  })
})

describe.skipIf(ownDatabaseUrl === "")("what the client is refused", () => {
  const errorOf = async (response: Response) => ({
    status: response.status,
    error: ((await response.json()) as Json).error,
  })

  test("a request that does not say who asks, or hides text from the approver, is a 400", async () => {
    for (const params of [
      {},
      { client_id: "Not A Slug" },
      { client_id: "lol", client_name: "x".repeat(81) },
      // A right-to-left override reorders what stands beside it on the approval page.
      { client_id: "lol", device_name: "seb@\u202Exobved" },
      { client_id: "lol", device_name: "seb\nApproved by security" },
      { client_id: "lol", profile: "work\nApproved by security" },
      { client_id: "lol", profile: "x".repeat(81) },
    ] as Record<string, string>[])
      expect(await errorOf(await send("/v1/connect/device", params))).toEqual({
        status: 400,
        error: "invalid_request",
      })
  })

  test("nor does text no store can hold, or that shows as nothing", async () => {
    for (const device_name of ["seb\ud800", "\u3164", "\u2800", "seb\u200b"])
      expect(
        await errorOf(
          await fetch(`${router.base}/v1/connect/device`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ client_id: "lol", device_name }),
          }),
        ),
      ).toEqual({ status: 400, error: "invalid_request" })
  })

  test("a parameter sent twice, or a body over the anonymous ceiling, is refused", async () => {
    const post = (body: string) =>
      fetch(`${router.base}/v1/connect/device`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
      })
    expect(await errorOf(await post("client_id=lol&client_id=codex"))).toEqual({
      status: 400,
      error: "invalid_request",
    })
    expect((await post(`client_id=lol&x=${"y".repeat(9_000)}`)).status).toBe(413)
  })

  test("a poll that is not this grant's is refused without a word about any login", async () => {
    const { device_code } = await start()
    const token = (params: Record<string, string>) => send("/v1/connect/token", params)
    expect(await errorOf(await token({ grant_type: GRANT, client_id: "lol" }))).toEqual({
      status: 400,
      error: "invalid_request",
    })
    expect(
      await errorOf(await token({ grant_type: "password", device_code, client_id: "lol" })),
    ).toEqual({ status: 400, error: "unsupported_grant_type" })
    expect(await poll("no-such-code")).toMatchObject({
      status: 400,
      body: { error: "invalid_grant" },
    })
    expect(await poll(device_code, "codex")).toMatchObject({
      status: 400,
      body: { error: "invalid_grant" },
    })
  })

  test("one address may keep only so many waiting; another address is not held back", async () => {
    const flood = "198.51.100.9"
    for (let count = 0; count < 10; count += 1) await start({}, flood)
    const refused = await send("/v1/connect/device", { client_id: "lol" }, flood)
    expect(refused.status).toBe(429)
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0)
    expect(await refused.json()).toMatchObject({ error: "slow_down" })
    await start({}, "198.51.100.10")
  })
})

describe.skipIf(ownDatabaseUrl === "")("the operator's side", () => {
  test("nothing answers without a sign-in, nor to a router key", async () => {
    const { user_code } = await start()
    for (const [method, path] of [
      ["GET", `/api/admin/connect/${user_code}`],
      ["POST", `/api/admin/connect/${user_code}/approve`],
      ["POST", `/api/admin/connect/${user_code}/deny`],
    ] as const)
      for (const headers of [new Headers(), bearerHeaders(`mar_live_${"a".repeat(32)}`)]) {
        const response = await fetch(`${router.base}${path}`, { method, headers })
        expect({ path, status: response.status }).toEqual({ path, status: 401 })
      }
    const forged = await fetch(`${router.base}/api/admin/connect/${user_code}/approve`, {
      method: "POST",
      headers: { cookie: operator.cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: unique("forged"), scope: EVERYTHING }),
    })
    expect(forged.status).toBe(403)
    expect((await admin("GET", `/connect/${user_code}`)).status).toBe(200)
  })

  test("an unknown, a mistyped and a decided code are one and the same 404", async () => {
    const { user_code } = await start()
    expect((await admin("POST", `/connect/${user_code}/deny`)).status).toBe(200)
    for (const code of ["ZZZZ-ZZZZ", "not-a-code", user_code])
      for (const answer of [
        await admin("GET", `/connect/${code}`),
        await admin("POST", `/connect/${code}/deny`),
        await approve(code, { name: unique("late"), scope: EVERYTHING }),
      ])
        expect(answer).toMatchObject({
          status: 404,
          body: { error: { code: "connect_request_not_found" } },
        })
  })

  test("an approval must state its scope: leaving it out never means everything", async () => {
    const { user_code } = await start()
    const name = unique("unscoped")
    expect((await approve(user_code, { name })).status).toBe(400)
    expect((await admin("GET", `/connect/${user_code}`)).status).toBe(200)
    expect(
      (await createApiKeyRepository(fixture.db()).list()).map((key) => key.name),
    ).not.toContain(name)
  })

  test("a lifetime of nothing, of a fraction or past ten years is refused", async () => {
    const { user_code } = await start()
    const body = { name: unique("lifetime"), scope: EVERYTHING }
    for (const lifetimeDays of [0, 1.5, 3_651, "90"])
      expect((await approve(user_code, { ...body, lifetimeDays })).status).toBe(400)
    // An instant is read off the approver's clock, so the end is a length alone.
    const expiresAt = "2099-01-01T00:00:00.000Z"
    expect((await approve(user_code, { ...body, expiresAt })).status).toBe(400)
    expect((await approve(user_code, body)).status).toBe(200)
  })

  test("a taken name is a 409 that leaves the request waiting for another one", async () => {
    const { user_code, device_code } = await start()
    const taken = unique("taken")
    expect((await admin("POST", "/keys", { name: taken })).status).toBe(201)
    expect((await approve(user_code, { name: taken, scope: EVERYTHING })).status).toBe(409)
    expect((await poll(device_code)).body.error).toBe("authorization_pending")
    expect((await approve(user_code, { name: unique("free"), scope: EVERYTHING })).status).toBe(200)
  })

  test("two approvals at once mint one key", async () => {
    const { user_code } = await start()
    const names = [unique("twice"), unique("twice")]
    const answers = await Promise.all(
      names.map((name) => approve(user_code, { name, scope: EVERYTHING })),
    )
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 404])
    const minted = (await createApiKeyRepository(fixture.db()).list()).filter(({ name }) =>
      names.includes(name),
    )
    expect(minted).toHaveLength(1)
  })
})

describe.skipIf(ownDatabaseUrl === "")("a login, end to end", () => {
  test("denied: the client is told, and the refusal is on the audit log", async () => {
    const { device_code, user_code } = await start()
    expect(await admin("POST", `/connect/${user_code}/deny`)).toEqual({
      status: 200,
      body: { denied: true },
    })
    expect((await poll(device_code)).body.error).toBe("access_denied")
    expect(await auditOf(user_code)).toEqual([
      expect.objectContaining({
        kind: "connect.denied",
        subjectType: "connect_request",
        actor: "local-admin",
        actorKind: "session",
      }),
    ])
  })

  test("discovered, approved for one account, fetched once, and the key works", async () => {
    const account = await createAccountRepository(fixture.db()).create({
      label: unique("sub"),
      provider: "zai",
    })
    const discovery = await fetch(`${router.base}/.well-known/oauth-authorization-server`)
    expect(discovery.status).toBe(200)
    expect(await discovery.json()).toEqual({
      issuer: router.base,
      device_authorization_endpoint: `${router.base}/v1/connect/device`,
      token_endpoint: `${router.base}/v1/connect/token`,
      grant_types_supported: [GRANT],
      token_endpoint_auth_methods_supported: ["none"],
      response_types_supported: [],
      service_documentation: "https://github.com/developerz-ai/multi-ai-router",
    })

    // `future` is a field this router does not know: a newer client's request still works.
    const asked = await start({ profile: "work", future: "1" }, "203.0.113.7")
    expect(asked).toMatchObject({
      verification_uri: `${router.base}/connect`,
      verification_uri_complete: `${router.base}/connect?code=${asked.user_code}`,
      expires_in: 600,
      interval: 1,
    })
    expect((await poll(asked.device_code)).body.error).toBe("authorization_pending")
    expect((await poll(asked.device_code)).body.error).toBe("slow_down")

    // Typed by hand: lower case, no dash.
    const typed = asked.user_code.replace("-", "").toLowerCase()
    const shown = await admin("GET", `/connect/${typed}`)
    expect(shown).toMatchObject({
      status: 200,
      body: {
        userCode: asked.user_code,
        clientId: "lol",
        clientName: "lol 1.7",
        deviceName: "seb@devbox",
        profile: "work",
        address: "203.0.113.7",
        suggestedName: "admin/lol/work@devbox",
        defaultLifetimeDays: 90,
      },
    })

    // The body's own `tool` is not the client's to be renamed by.
    const approved = await approve(typed, {
      name: shown.body.suggestedName,
      scope: { kind: "accounts", accountIds: [account.id] },
      tool: "something-else",
      lifetimeDays: 30,
    })
    expect(approved).toMatchObject({
      status: 200,
      body: { name: "admin/lol/work@devbox", tool: "lol", revoked: false },
    })
    expect(approved.body).not.toHaveProperty("value")
    const keyId = String(approved.body.id)

    // Two polls racing for it: one gets the key.
    const answers = await Promise.all([poll(asked.device_code), poll(asked.device_code)])
    const granted = answers.filter(({ status }) => status === 200)
    expect(granted.map(({ body }) => body)).toEqual([
      {
        access_token: expect.stringMatching(/^mar_live_/),
        token_type: "Bearer",
        expires_in: expect.any(Number),
        scope: "accounts",
        key_name: "admin/lol/work@devbox",
      },
    ])
    const left = 30 * 86_400 - Number(granted[0]?.body.expires_in)
    expect(left).toBeGreaterThanOrEqual(0)
    expect(left).toBeLessThan(60)
    expect((await poll(asked.device_code)).body.error).toBe("invalid_grant")

    const key = String(granted[0]?.body.access_token)
    const models = (bearer: string) =>
      fetch(`${router.base}/v1/models`, { headers: bearerHeaders(bearer) })
    expect((await models(key)).status).toBe(200)
    expect((await models(`${key.slice(0, -1)}!`)).status).toBe(401)

    // An ordinary key: listed, and its next suggestion makes room for it.
    const listed = await admin("GET", `/keys/${keyId}`)
    expect(listed.body).toMatchObject({ scope: { kind: "accounts", accountIds: [account.id] } })
    const again = await start({ profile: "work" })
    expect((await admin("GET", `/connect/${again.user_code}`)).body.suggestedName).toBe(
      "admin/lol/work@devbox-2",
    )

    const trail = await auditOf(keyId)
    expect(trail.map(({ kind, actor, actorKind }) => ({ kind, actor, actorKind }))).toEqual([
      { kind: "key.delivered", actor: "anonymous", actorKind: "anonymous" },
      { kind: "key.created", actor: "local-admin", actorKind: "session" },
    ])
    expect(trail[0]).toMatchObject({ clientIp: "203.0.113.7", userAgent: "lol/1.7" })
    expect(trail[1]?.detail).toMatchObject({
      tool: "lol",
      requestedBy: {
        clientName: "lol 1.7",
        profile: "work",
        deviceName: "seb@devbox",
        address: "203.0.113.7",
      },
    })
    expect(await createApiKeyRepository(fixture.db()).findById(keyId)).toMatchObject({
      viaConnect: true,
    })
  })

  test("a key that never expires says so by no `expires_in`", async () => {
    const { device_code, user_code } = await start()
    const approved = await approve(user_code, {
      name: unique("forever"),
      scope: EVERYTHING,
      lifetimeDays: null,
    })
    expect(approved.body.expiresAt).toBeNull()
    const { status, body } = await poll(device_code)
    expect(status).toBe(200)
    expect(body).not.toHaveProperty("expires_in")
  })

  test("a key whose time is over is a 401 that says so", async () => {
    const { device_code, user_code } = await start()
    const approved = await approve(user_code, { name: unique("over"), scope: EVERYTHING })
    const { body } = await poll(device_code)
    await createApiKeyRepository(fixture.db()).update(
      String(approved.body.id),
      { expiresAt: new Date("2026-01-01T00:00:00.000Z") },
      new Date(),
    )
    const answer = await fetch(`${router.base}/v1/models`, {
      headers: bearerHeaders(String(body.access_token)),
    })
    expect(answer.status).toBe(401)
    expect(JSON.stringify(await answer.json())).toContain("expired on 2026-01-01")
  })

  test("a key revoked before the client fetched it is not handed out", async () => {
    const { device_code, user_code } = await start()
    const approved = await approve(user_code, { name: unique("regret"), scope: EVERYTHING })
    await admin("POST", `/keys/${String(approved.body.id)}/revoke`)
    expect((await poll(device_code)).body.error).toBe("access_denied")
    expect((await auditOf(String(approved.body.id))).map(({ kind }) => kind)).not.toContain(
      "key.delivered",
    )
  })

  test("JSON works where a client would rather not form-encode", async () => {
    const post = (path: string, body: unknown) =>
      fetch(`${router.base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.80" },
        body: JSON.stringify(body),
      })
    const asked = (await (await post("/v1/connect/device", { client_id: "lol" })).json()) as Started
    const polled = await post("/v1/connect/token", {
      grant_type: GRANT,
      device_code: asked.device_code,
      client_id: "lol",
    })
    expect(await polled.json()).toMatchObject({ error: "authorization_pending" })
  })

  test("no key value and no device code reached a log line or an audit row", async () => {
    expect(handedOut.length).toBeGreaterThan(0)
    const audit = JSON.stringify(await createAuditRepository(fixture.db()).list(500))
    const { device_code } = await start()
    await poll(device_code)
    const log = router.lines.join("\n")
    expect(log).toContain("/v1/connect/token")
    for (const secret of [...handedOut, device_code]) {
      expect(log.includes(secret)).toBe(false)
      expect(audit.includes(secret)).toBe(false)
    }
  })
})

describe.skipIf(ownDatabaseUrl === "")("the address a client is sent to", () => {
  const issuerOf = async (base: string, headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}/.well-known/oauth-authorization-server`, { headers })
    return ((await response.json()) as Json).issuer
  }

  test("PUBLIC_URL's origin when set, whatever the request's Host says", async () => {
    const published = boot({ PUBLIC_URL: "http://localhost:9443/router/" })
    try {
      expect(await issuerOf(published.base, { host: "evil.example" })).toBe("http://localhost:9443")
    } finally {
      published.server.stop(true)
      await published.runtime.stop()
    }
  })

  test("else the address it was reached by, https when the proxy in front says so", async () => {
    const host = { host: "router.example.com" }
    expect(await issuerOf(router.base, host)).toBe("http://router.example.com")
    expect(await issuerOf(router.base, { ...host, "x-forwarded-proto": "https, http" })).toBe(
      "https://router.example.com",
    )
  })
})

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AdminAuthError } from "@multi-ai-router/core"
import { Hono } from "hono"
import { createApp } from "../../src/app"
import { createLogger } from "../../src/logging/logger"
import { ADMIN_AUTH_BASE_PATH, adminAuthRoutes } from "../../src/routes/admin/auth"
import { oauthCallbackRoutes } from "../../src/routes/admin/oauth-callback"
import { type AdminAuthService, AdminLoginThrottledError } from "../../src/services/admin-auth"
import type { AppEnv } from "../../src/types"
import { silentLogger } from "../support/silent-logger"
import { bearer, harness, MESSAGE, post } from "./harness"

/**
 * What a browser is told about the pages this router renders: load only your own files, never be
 * framed, never pass the URL on. The data plane and the admin API render nothing and say nothing.
 */
const PAGE_HEADERS = {
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
}
const headersOf = (res: Response) =>
  Object.fromEntries(Object.keys(PAGE_HEADERS).map((name) => [name, res.headers.get(name)]))
const policyOf = (res: Response) => res.headers.get("content-security-policy")
const around = "object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"

let root: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "console-headers-"))
  mkdirSync(join(root, "assets"))
  writeFileSync(join(root, "index.html"), "<!doctype html><title>console</title>")
  writeFileSync(join(root, "assets/index-abc.js"), "export {}\n")
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

const app = () =>
  createApp({
    logger: createLogger({ level: "error", write: () => {} }),
    probes: {
      database: async () => true,
      accounts: async () => "ok",
      claudeCli: async () => "platform_package",
      shuttingDown: () => false,
    },
    webRoot: root,
  })

describe("the console", () => {
  test("the shell, a deep link and an asset carry the policy and forbid framing", async () => {
    for (const path of ["/", "/accounts", "/assets/index-abc.js"]) {
      const res = await app().request(path)
      expect(res.status).toBe(200)
      expect(headersOf(res)).toEqual(PAGE_HEADERS)
      expect(policyOf(res)).toBe(`default-src 'self'; img-src 'self' data:; ${around}`)
    }
  })

  test("the shipped shell holds no inline script or style the policy would block", () => {
    const html = readFileSync(join(import.meta.dir, "../../../web/index.html"), "utf8")
    expect(html).not.toMatch(/<style|\sstyle=|\son[a-z]+=/i)
    for (const [tag] of html.matchAll(/<script[^>]*>/g)) expect(tag).toContain(" src=")
  })
})

describe("the callback pages", () => {
  const signIn = (completeLogin: AdminAuthService["completeLogin"]) => {
    const routes = new Hono<AppEnv>()
    routes.use("*", async (c, next) => {
      c.set("log", silentLogger())
      await next()
    })
    const service = { oidcConfigured: true, completeLogin } as AdminAuthService
    routes.route(
      ADMIN_AUTH_BASE_PATH,
      adminAuthRoutes({ service, trustProxy: false, sessionCookieInsecure: true }),
    )
    return routes.request(`${ADMIN_AUTH_BASE_PATH}/oidc/callback?code=c&state=s`)
  }
  const signedIn: AdminAuthService["completeLogin"] = async () => ({
    session: {
      id: "id",
      username: "operator@test",
      csrfToken: "csrf",
      createdAtMs: 0,
      lastSeenAtMs: 0,
      idleExpiryMs: 1,
      absoluteExpiryMs: 1,
    },
    cookieValue: "value",
    cookieMaxAgeSeconds: 60,
  })
  const refused = (error: Error) => () => Promise.reject(error)

  test("every outcome of the sign-in callback carries them", async () => {
    for (const [status, complete] of [
      [200, signedIn],
      [401, refused(new AdminAuthError("no"))],
      [429, refused(new AdminLoginThrottledError(7))],
      [503, refused(new Error("down"))],
    ] as const) {
      const res = await signIn(complete)
      expect(res.status).toBe(status)
      expect(headersOf(res)).toEqual(PAGE_HEADERS)
      expect(policyOf(res)).toContain("default-src 'none'")
      expect(policyOf(res)).toContain(around)
    }
  })

  test("the provider callback carries them too", async () => {
    for (const result of [
      { ok: true },
      { ok: false, failure: { status: 400, message: "expired" } },
    ]) {
      const routes = oauthCallbackRoutes({ connect: { redeem: async () => result as never } })
      const res = await routes.request("/admin/accounts/oauth/callback?code=c&state=s")
      expect(headersOf(res)).toEqual(PAGE_HEADERS)
    }
  })

  test("the policy admits the page's own style and script, and nothing by keyword", async () => {
    const res = await signIn(signedIn)
    const html = await res.text()
    for (const [tag, directive] of [
      ["style", "style-src"],
      ["script", "script-src"],
    ]) {
      const source = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(html)?.[1] ?? ""
      const hash = createHash("sha256").update(source, "utf8").digest("base64")
      expect(policyOf(res)).toContain(`${directive} 'sha256-${hash}'`)
    }
    expect(policyOf(res)).not.toContain("unsafe")
  })
})

test("the data plane, the admin API and the health checks carry none of them", async () => {
  const answer = () => Response.json({ type: "message", content: [] })
  const plane = harness({ responses: [answer] }).app
  const answers = [
    await plane.request("/v1/messages", post(MESSAGE, bearer())),
    await plane.request("/v1/messages", { method: "POST" }),
    await app().request("/v1/nope"),
    await app().request("/api/admin/nope"),
    await app().request("/healthz"),
  ]
  expect(answers.map((res) => res.status)).toEqual([200, 401, 404, 404, 200])
  for (const res of answers) {
    expect(policyOf(res)).toBeNull()
    expect(Object.values(headersOf(res))).toEqual([null, null, null])
  }
})

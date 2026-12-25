import { expect, test } from "bun:test"
import { ROUTER_KEY_PREFIX, routerKeyDisplayPrefix } from "@multi-ai-router/core"
import { Hono } from "hono"
import { createLogger } from "../../src/logging/logger"
import { errorHandler } from "../../src/middleware/errorHandler"
import { requestLogger } from "../../src/middleware/logger"
import { requestId } from "../../src/middleware/requestId"
import { type RouterKeyEnv, routerKeyAuth } from "../../src/middleware/routerKeyAuth"
import { createRouterKeyVerifier, repositoryCandidateLoader } from "../../src/services/dataplane"
import type { AppEnv } from "../../src/types"
import {
  apiKeyRow,
  cipher,
  clock,
  keyRepository,
  NOW,
  newRouterKey,
} from "../unit/dataplane/fixtures"

/**
 * A client that keeps calling with a dead key is only findable when the refusal says which key. The
 * log names it by what the console's key list shows; the client is told no more than before.
 */
const revoked = newRouterKey()
const expired = newRouterKey()

function world() {
  const lines: Record<string, unknown>[] = []
  const logger = createLogger({
    level: "info",
    write: (line) => void lines.push(JSON.parse(line) as Record<string, unknown>),
  })
  const verifier = createRouterKeyVerifier({
    loadCandidates: repositoryCandidateLoader(
      keyRepository([
        apiKeyRow(revoked, cipher(), { revoked: true, revokedAt: NOW }),
        apiKeyRow(expired, cipher(), {
          id: "22222222-2222-4222-8222-222222222222",
          name: "ci-agent",
          expiresAt: new Date(NOW.getTime() - 1_000),
        }),
      ]),
    ),
    cipher: cipher(),
    now: clock().now,
  })
  const app = new Hono<AppEnv>()
  app.use("*", requestId())
  app.use("*", requestLogger(logger))
  app.onError(errorHandler(logger))
  const routes = new Hono<RouterKeyEnv>()
  routes.post("/v1/messages", routerKeyAuth(verifier), (c) => c.json({ ok: true }))
  app.route("/", routes)
  return async (key: string) => {
    const response = await app.request("/v1/messages", {
      method: "POST",
      headers: { authorization: `Bearer ${key}` },
    })
    const body = await response.text()
    const line = lines.pop()
    expect(lines.splice(0)).toEqual([])
    return { status: response.status, body, line }
  }
}

/** The eight characters after the fixed `mar_live_`, which is what tells two keys apart. */
const shown = (key: string) => routerKeyDisplayPrefix(key)?.slice(ROUTER_KEY_PREFIX.length)

test("a refused key is named on the request's log line by its public prefix", async () => {
  const call = world()
  // Twice: the second refusal is answered from memory, and the line must not lose the key there.
  for (let time = 0; time < 2; time += 1) {
    const { status, body, line } = await call(revoked)
    expect(status).toBe(401)
    expect(line).toMatchObject({ msg: "request failed", keyPrefix: shown(revoked) })
    // Nothing past the prefix is logged, and the client learns nothing it did not present.
    expect(JSON.stringify(line)).not.toContain(revoked.slice(ROUTER_KEY_PREFIX.length, 18))
    expect(JSON.stringify(line)).not.toContain(revoked.slice(17))
    expect(body).not.toContain(String(shown(revoked)))
    expect(JSON.parse(body).error.message).toBe(
      "The presented router API key is unknown, revoked, or expired",
    )
  }
})

test("an expired key matched its row, so the line carries its id and name too", async () => {
  const call = world()
  for (let time = 0; time < 2; time += 1) {
    const { body, line } = await call(expired)
    expect(line).toMatchObject({
      keyPrefix: shown(expired),
      keyId: "22222222-2222-4222-8222-222222222222",
      keyName: "ci-agent",
    })
    expect(body).not.toContain("ci-agent")
  }
})

test("a value that is no router key has no prefix to show, and none of it is logged", async () => {
  const { status, line } = await world()("sk-somebody-elses-credential")
  expect(status).toBe(401)
  expect(line).not.toHaveProperty("keyPrefix")
  expect(JSON.stringify(line)).not.toContain("somebody")
})

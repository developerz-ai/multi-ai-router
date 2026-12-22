import { expect, test } from "bun:test"
import { databaseUrl, expireCooldown, routerProbeFixture, until } from "./router-probe-fixture"

/**
 * Prod, 2026-12-22: an account declaring 35 models was out of rotation for 16.5 hours. The router's
 * own probe asked its first declared model, which hangs, 93 times in a row for 300 s each, and held
 * the account's one permit all that time. 235 requests for another model it serves were answered a
 * router-made `429`; the first one that got a permit was served in 10 s.
 */
const HANGS = "first-hangs"
const WORKS = "glm-4.6"

/** The upstream: one model never answers, every other does. */
function upstream() {
  const asked: string[] = []
  let aborted = 0
  const fetch = async (request: Request): Promise<Response> => {
    const { model } = (await request.json()) as { model: string }
    asked.push(model)
    if (model !== HANGS)
      return Response.json({
        id: "fixture",
        type: "message",
        role: "assistant",
        model,
        content: [{ type: "text", text: "ok" }],
        stop_reason: "end_turn",
      })
    return new Promise((_resolve, reject) => {
      request.signal.addEventListener(
        "abort",
        () => {
          aborted++
          reject(request.signal.reason)
        },
        { once: true },
      )
    })
  }
  return { fetch, asked, aborted: () => aborted }
}

test.skipIf(!databaseUrl)(
  "a client asking for a model that works is served while the router's probe hangs on another",
  async () => {
    const provider = upstream()
    const f = await routerProbeFixture(provider.fetch, {
      supportedModels: [HANGS, WORKS],
      graceMs: 300,
      waitMs: { request: 1_000, probe: 5_000 },
    })
    try {
      expireCooldown(f)
      f.components.coordinator.start()
      await until("the router's probe to hang", () => provider.asked.includes(HANGS))

      const response = await f.dispatch({ model: WORKS })
      expect(response.status).toBe(200)
      await response.text()
      expect(provider.asked).toEqual([HANGS, WORKS])
      expect(provider.aborted()).toBe(1)
      expect(f.health.stateOf(f.account.id).breaker.status).toBe("active")
    } finally {
      await f.close()
    }
  },
  60_000,
)

test.skipIf(!databaseUrl)(
  "with no client, the next probe asks the next declared model and the account is back",
  async () => {
    const provider = upstream()
    const f = await routerProbeFixture(provider.fetch, {
      supportedModels: [HANGS, WORKS],
      waitMs: { request: 0, probe: 400 },
    })
    try {
      expireCooldown(f)
      const before = f.health.stateOf(f.account.id).breaker.consecutiveFailures
      f.components.coordinator.start()
      await until("the hanging model to be asked", () => provider.asked.length === 1)
      // Bounded by what a client rides, not by the 10 s an ordinary attempt may take here.
      await until("the hanging probe to be cut off", () => provider.aborted() === 1, 2_000)
      // One model's silence, with another untried, is not another strike on the account.
      expect(f.health.stateOf(f.account.id).breaker.consecutiveFailures).toBe(before)
      await until(
        "the account to be back",
        () => f.health.stateOf(f.account.id).breaker.status === "active",
      )
      expect(provider.asked).toEqual([HANGS, WORKS])
    } finally {
      await f.close()
    }
  },
  60_000,
)

test.skipIf(!databaseUrl)(
  "the model a client was last served is the one the router's probe asks",
  async () => {
    const provider = upstream()
    const f = await routerProbeFixture(provider.fetch, { supportedModels: [HANGS, WORKS] })
    try {
      expect((await f.dispatch({ model: WORKS })).status).toBe(200)
      expireCooldown(f)
      f.components.coordinator.start()
      await until("the router's probe", () => provider.asked.length === 2)
      expect(provider.asked).toEqual([WORKS, WORKS])
    } finally {
      await f.close()
    }
  },
  60_000,
)

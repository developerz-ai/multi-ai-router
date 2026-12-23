import { describe, expect, test } from "bun:test"
import { account } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, harness, post } from "./harness"

/**
 * Prod, 2026-11-28: a free NVIDIA key was the only account serving the models a coding lane pinned,
 * and the vendor's soft throttle answered a third of its `/v1/messages` with a bare `429` (no
 * `Retry-After`). Each reached the client in ~350 ms, the hold it took lapsed a second later and
 * forgot its strikes, and the client came back ~30 s on to the same lottery. Now the request waits
 * the model's hold out and asks again, before any byte is on the wire. Upstream mocked.
 */

const MODEL = "vendor/free-model"

const chat = () =>
  JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "fix the bug" }] })

function ok(): Response {
  return Response.json({
    id: "chatcmpl_1",
    object: "chat.completion",
    created: 1,
    model: MODEL,
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 11, completion_tokens: 1, total_tokens: 12 },
  })
}

/** NVIDIA's throttle: RFC 7807 problem details, no `Retry-After`. */
function throttle(): Response {
  return Response.json({ status: 429, title: "Too Many Requests" }, { status: 429 })
}

function setup(responses: (() => Response)[], modelThrottleWaitMs: number) {
  // The harness clock stands still; each upstream answer moves it one step, as real time would
  // across a pause, so a retry after its hold is not read as a sibling inside it.
  let advance = (_ms: number) => {}
  const h = harness({
    accounts: [account("nv", { provider: "nvidia", cipher: CRYPTOR })],
    responses: responses.map((respond) => () => {
      advance(100)
      return respond()
    }),
    // Millisecond steps so the suite does not sleep for real seconds; the rule is the same.
    health: { baseBackoffMs: 20, maxBackoffMs: 1_000 },
    failover: { modelThrottleWaitMs },
  })
  advance = (ms) => h.clock.advance(ms)
  return h
}

describe("a model throttle on the only account, failure case first", () => {
  test("the request waits the hold out and is served by the same account", async () => {
    const { app, upstream, health } = setup([throttle, throttle, ok], 5_000)
    const started = performance.now()
    const served = await app.request("/v1/chat/completions", post(chat(), bearer()))
    expect(served.status).toBe(200)
    // The retries really waited the holds out: 20 ms, then 40 ms.
    expect(performance.now() - started).toBeGreaterThanOrEqual(55)
    await served.text()
    expect(upstream.calls).toHaveLength(3)
    // The account itself never cooled: only the model was held, and its strikes are kept.
    expect(health.stateOf("nv").breaker.status).toBe("active")
    expect(health.stateOf("nv").refusedModels?.get(MODEL)?.strikes).toBe(2)
  })

  test("past the budget the client hears the 429 with a Retry-After", async () => {
    const { app, upstream } = setup([throttle, throttle, throttle, ok], 30)
    const refused = await app.request("/v1/chat/completions", post(chat(), bearer()))
    expect(refused.status).toBe(429)
    expect(refused.headers.get("retry-after")).not.toBeNull()
    await refused.text()
    // 20 ms waited, then a 40 ms hold that would overrun the 30 ms budget.
    expect(upstream.calls).toHaveLength(2)
  })

  test("with no budget the 429 is the answer at once, as before", async () => {
    const { app, upstream } = setup([throttle, ok], 0)
    const refused = await app.request("/v1/chat/completions", post(chat(), bearer()))
    expect(refused.status).toBe(429)
    await refused.text()
    expect(upstream.calls).toHaveLength(1)
  })
})

describe("a served reply whose model limiter reads spent", () => {
  test("holds that model to the vendor's refill before the next request draws a 429", async () => {
    const spent = () => {
      const answer = ok()
      answer.headers.set("x-ratelimit-limit-requests", "40")
      answer.headers.set("x-ratelimit-remaining-requests", "0")
      answer.headers.set("x-ratelimit-reset-requests", "20s")
      return answer
    }
    const { app, health, clock, upstream } = setup([spent, ok], 0)
    const served = await app.request("/v1/chat/completions", post(chat(), bearer()))
    expect(served.status).toBe(200)
    await served.text()
    // With waiting off, the next request is refused on the stored refill, never sent upstream.
    const next = await app.request("/v1/chat/completions", post(chat(), bearer()))
    expect(next.status).toBe(429)
    expect(next.headers.get("retry-after")).toBe("20")
    await next.text()
    expect(upstream.calls).toHaveLength(1)
    const held = health.stateOf("nv").refusedModels?.get(MODEL)
    expect(held?.until).toEqual(new Date(clock.now().getTime() + 20_000))
    expect(held?.strikes).toBe(0)
    // The account itself is untouched: only the model's own limiter was spent.
    expect(health.stateOf("nv").breaker.status).toBe("active")
  })
})

describe("a learned pace longer than the wait budget, failure case first", () => {
  test("the learning 429 is answered with the pace's Retry-After and no upstream retry", async () => {
    // A 429 starts the count; a minute later the vendor refuses again after two successes in the
    // trailing minute. The backoff step for that second strike (40 ms) fits the 5 s budget; the
    // learned hold (the older of the two leaving the minute, ~25 s) does not, so the chain must not
    // retry on the shorter backoff.
    const { app, upstream, health, clock } = setup([throttle, ok, ok, ok, throttle, ok], 5_000)
    const send = async () => {
      const answer = await app.request("/v1/chat/completions", post(chat(), bearer()))
      await answer.clone().text()
      return answer
    }
    // The first 429's 20 ms hold is waited out inside the budget: a success that has left the minute
    // by the second 429.
    expect((await send()).status).toBe(200)
    clock.advance(30_000)
    expect((await send()).status).toBe(200)
    const oldestInMinute = clock.now().getTime()
    clock.advance(10_000)
    expect((await send()).status).toBe(200)
    clock.advance(25_000)
    const refused = await send()
    expect(refused.status).toBe(429)
    // No retry on the 40 ms backoff: the sixth answer was never asked for.
    expect(upstream.calls).toHaveLength(5)
    const held = health.stateOf("nv").refusedModels?.get(MODEL)
    expect(held?.pace).toBe(2)
    expect(held?.until.getTime()).toBe(oldestInMinute + 60_000)
    const retryAfter = Number(refused.headers.get("retry-after"))
    // The learned deadline, ~25 s out, not the 40 ms backoff step.
    expect(retryAfter).toBeGreaterThanOrEqual(24)
    expect(retryAfter).toBeLessThanOrEqual(26)
  })

  test("two quick 429s after a busy minute refuse nobody: the second is waited out too (#772)", async () => {
    const busy = Array.from({ length: 20 }, () => ok)
    const { app, upstream, clock } = setup([...busy, throttle, ok, throttle, ok], 5_000)
    const send = async () => {
      const answer = await app.request("/v1/chat/completions", post(chat(), bearer()))
      await answer.text()
      return answer.status
    }
    for (const _ of busy) {
      expect(await send()).toBe(200)
      clock.advance(2_500)
    }
    // Each draws a 429, waits its backoff step out and is served by the same account.
    expect(await send()).toBe(200)
    clock.advance(1_000)
    expect(await send()).toBe(200)
    expect(upstream.calls).toHaveLength(24)
  })
})

import { describe, expect, test } from "bun:test"
import { createLogger } from "../../src/logging/logger"
import type { PoolSnapshot } from "../../src/services/routing"
import { account, jsonResponse, type UpstreamCall } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, type HarnessOptions, harness, post, settle } from "./harness"

/**
 * Prod, 2026-12-19 to 2026-12-26: an account of seven priority-failover pools aliased `free` to a model
 * whose host accepted every request and never sent a byte. 307 attempts hung, 861 minutes, not one
 * answer: 268 ended when the client hung up (mostly at 120 or 180 s), 30 on the gateway's own `504` at
 * 302 s, 9 on the router's deadline. Nothing counted the first kind, so the next request asked again.
 */

const HUNG = "vendor/hung-model"
const OTHER = "vendor/other-model"
const BACKUP = "backup/free-model"
const SECOND = 1_000
const MINUTE = 60 * SECOND

type Behaviour = (call: UpstreamCall) => Response | Promise<Response>

const answer = (model: string) =>
  jsonResponse(200, {
    id: "c",
    object: "chat.completion",
    model,
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  })

/** Accepts the request and says nothing until whoever waits on it gives up. */
const hang: Behaviour = ({ signal }) =>
  new Promise<Response>((_, reject) => {
    if (signal.aborted) reject(signal.reason)
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true })
  })

const modelOf = (call: UpstreamCall) => (JSON.parse(call.body) as { model: string }).model

const pool: PoolSnapshot = {
  id: "app",
  name: "app",
  policy: "priority-failover",
  kind: "inference",
  members: [
    { accountId: "nim", priority: 0 },
    { accountId: "backup", priority: 1 },
  ],
}

function setup(first: Behaviour, more: Partial<HarnessOptions> = {}) {
  let behaviour = first
  const lines: Record<string, unknown>[] = []
  const h = harness({
    accounts: [
      account("nim", {
        provider: "nvidia",
        cipher: CRYPTOR,
        baseUrl: "https://nim.test/v1",
        modelAliases: { free: HUNG },
      }),
      account("backup", {
        provider: "openai-compatible",
        cipher: CRYPTOR,
        baseUrl: "https://backup.test/v1",
        modelAliases: { free: BACKUP },
        snapshot: { supportedModels: [BACKUP] },
      }),
    ],
    pools: [pool],
    scope: "pools",
    poolIds: ["app"],
    logger: createLogger({
      level: "warn",
      write: (line) => void lines.push(JSON.parse(line) as Record<string, unknown>),
    }),
    ...more,
    responses: [
      () => {
        const call = h.upstream.calls.at(-1)
        if (call === undefined) throw new Error("no upstream call")
        return modelOf(call) === HUNG ? behaviour(call) : answer(modelOf(call))
      },
    ],
  })
  const chat = (model = "free", signal?: AbortSignal, stream = false) =>
    h.app.request("/v1/chat/completions", {
      ...post(
        JSON.stringify({ model, stream, messages: [{ role: "user", content: "hi" }] }),
        bearer(),
      ),
      ...(signal === undefined ? {} : { signal }),
    })
  /** One upstream call the test can wait for: the chain reaches it a few microtasks in. */
  const reached = async (calls: number) => {
    while (h.upstream.calls.length < calls) await Bun.sleep(1)
  }
  /** A client that waits `ms` for a byte and hangs up. */
  const hangsUpAfter = async (ms: number, model = "free") => {
    const client = new AbortController()
    const before = h.upstream.calls.length
    const pending = chat(model, client.signal)
    await reached(before + 1)
    h.clock.advance(ms)
    client.abort(new DOMException("client gone", "AbortError"))
    const response = await Promise.resolve(pending).catch(() => undefined)
    await response?.text()
    await settle()
  }
  /** The models the upstreams were asked for since `from`. */
  const asked = (from = 0) => h.upstream.calls.slice(from).map(modelOf)
  return {
    ...h,
    lines,
    chat,
    reached,
    hangsUpAfter,
    asked,
    become: (next: Behaviour) => {
      behaviour = next
    },
  }
}

describe("a model that takes requests and never answers, failure case first", () => {
  test("three clients hung up on it: the fourth request goes to the next account", async () => {
    const router = setup(hang)
    for (const wait of [120, 180, 120]) await router.hangsUpAfter(wait * SECOND)
    expect(router.asked()).toEqual([HUNG, HUNG, HUNG])

    const served = await router.chat()
    expect(served.status).toBe(200)
    expect(((await served.json()) as { model: string }).model).toBe(BACKUP)
    expect(router.asked(3)).toEqual([BACKUP])
    // The rows still say what happened: the client left, no upstream status.
    expect(router.usage.rows.slice(0, 3).map((row) => [row.errorClass, row.httpStatus])).toEqual([
      ["client_cancelled", null],
      ["client_cancelled", null],
      ["client_cancelled", null],
    ])
  })

  test("the account's other models keep serving, at once", async () => {
    const router = setup(hang)
    for (let i = 0; i < 3; i += 1) await router.hangsUpAfter(2 * MINUTE)
    const served = await router.chat(OTHER)
    expect(served.status).toBe(200)
    await served.text()
    expect(router.asked(3)).toEqual([OTHER])
    expect(router.health.stateOf("nim").breaker.status).toBe("active")
  })

  test("a client that hangs up quickly is never counted", async () => {
    const router = setup(hang)
    for (let i = 0; i < 6; i += 1) await router.hangsUpAfter(20 * SECOND)
    expect(router.asked()).toEqual(Array(6).fill(HUNG))
    expect(router.health.stateOf("nim").hungModels).toBeUndefined()
  })

  test("a gateway's 504 after five minutes counts, and each request still fails over", async () => {
    const router = setup(() => {
      router.clock.advance(302 * SECOND)
      return jsonResponse(504, { status: 504, title: "Gateway Timeout" })
    })
    for (let i = 0; i < 3; i += 1) {
      const served = await router.chat()
      expect(served.status).toBe(200)
      await served.text()
    }
    const served = await router.chat()
    await served.text()
    expect(router.asked()).toEqual([HUNG, BACKUP, HUNG, BACKUP, HUNG, BACKUP, BACKUP])
    expect(router.health.stateOf("nim").breaker.status).toBe("active")
  })

  test("a gateway's 504 that came back at once is the account's failure, as before", async () => {
    const router = setup(() => jsonResponse(504, { status: 504, title: "Gateway Timeout" }))
    const served = await router.chat()
    await served.text()
    expect(router.health.stateOf("nim").hungModels).toBeUndefined()
    expect(router.health.stateOf("nim").breaker.consecutiveFailures).toBe(1)
  })

  test("the router's own deadline counts, whether or not headers came first", async () => {
    const silentStream = () =>
      new Response(new ReadableStream({}), { headers: { "content-type": "text/event-stream" } })
    for (const behaviour of [hang, silentStream]) {
      const router = setup(behaviour, {
        upstreamStream: {
          firstByteMs: 30,
          idleMs: 30,
          totalMs: 60_000,
          wallHoldMs: 10,
          wallPreambleMaxBytes: 2_097_152,
        },
      })
      for (let i = 0; i < 4; i += 1) await (await router.chat("free", undefined, true)).text()
      expect(router.asked().filter((model) => model === HUNG)).toHaveLength(3)
      expect(router.health.stateOf("nim").breaker.status).toBe("active")
    }
  })

  test("a stream that stalls after a byte is the account's failure, as before", async () => {
    const stalls = () =>
      new Response(
        new ReadableStream({ start: (body) => body.enqueue(new TextEncoder().encode('data: {"')) }),
        { headers: { "content-type": "text/event-stream" } },
      )
    const router = setup(stalls, {
      upstreamStream: {
        firstByteMs: 30,
        idleMs: 30,
        totalMs: 60_000,
        wallHoldMs: 1_000,
        wallPreambleMaxBytes: 2_097_152,
      },
    })
    await (await router.chat("free", undefined, true)).text()
    expect(router.asked()).toEqual([HUNG, BACKUP])
    expect(router.health.stateOf("nim").hungModels).toBeUndefined()
    expect(router.health.stateOf("nim").breaker.consecutiveFailures).toBe(1)
  })

  test("a client that leaves a stream which sent headers counts, if it waited and no byte came", async () => {
    const encoder = new TextEncoder()
    const streaming = (first?: string) => () =>
      new Response(
        new ReadableStream({
          start: (body) => (first === undefined ? undefined : body.enqueue(encoder.encode(first))),
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    const router = setup(streaming())
    const strikes = () => router.health.stateOf("nim").hungModels?.get(HUNG)?.strikes ?? 0
    const leavesAfter = async (ms: number) => {
      const client = new AbortController()
      const before = router.upstream.calls.length
      const pending = router.chat("free", client.signal, true)
      await router.reached(before + 1)
      // Past the headers: the router now holds the open, empty body (`success-wall.ts`).
      await Bun.sleep(5)
      router.clock.advance(ms)
      client.abort(new DOMException("client gone", "AbortError"))
      await (await pending).text()
      await settle()
    }
    await leavesAfter(5 * SECOND)
    expect(strikes()).toBe(0)
    router.become(streaming('data: {"id":'))
    await leavesAfter(2 * MINUTE)
    expect(strikes()).toBe(0)

    router.become(streaming())
    for (let i = 0; i < 3; i += 1) await leavesAfter(2 * MINUTE)
    const before = router.upstream.calls.length
    await (await router.chat()).text()
    expect(router.asked(before)).toEqual([BACKUP])
    expect(router.health.stateOf("nim").breaker).toMatchObject({ consecutiveFailures: 0 })
  })

  test("a 429 between two hangs neither counts nor forgives", async () => {
    const router = setup(hang)
    await router.hangsUpAfter(2 * MINUTE)
    await router.hangsUpAfter(2 * MINUTE)
    router.become(() => jsonResponse(429, { status: 429, title: "Too Many Requests" }))
    await (await router.chat()).text()
    router.clock.advance(5 * MINUTE)
    router.become(hang)
    await router.hangsUpAfter(2 * MINUTE)
    const before = router.upstream.calls.length
    await (await router.chat()).text()
    expect(router.asked(before)).toEqual([BACKUP])
  })

  test("an answer forgives the hangs before it", async () => {
    const router = setup(hang)
    await router.hangsUpAfter(2 * MINUTE)
    await router.hangsUpAfter(2 * MINUTE)
    router.become(() => answer(HUNG))
    await (await router.chat()).text()
    router.become(hang)
    await router.hangsUpAfter(2 * MINUTE)
    const before = router.upstream.calls.length
    await router.hangsUpAfter(2 * MINUTE)
    expect(router.asked(before)).toEqual([HUNG])
  })
})

describe("after the hold", () => {
  test("one request probes, the ones beside it do not wait on it, and a hung probe doubles the hold", async () => {
    const router = setup(hang)
    for (let i = 0; i < 3; i += 1) await router.hangsUpAfter(2 * MINUTE)

    router.clock.advance(2 * MINUTE)
    const client = new AbortController()
    const probe = router.chat("free", client.signal)
    await router.reached(4)
    expect(router.asked(3)).toEqual([HUNG])
    await (await router.chat()).text()
    expect(router.asked(4)).toEqual([BACKUP])

    router.clock.advance(2 * MINUTE)
    client.abort(new DOMException("client gone", "AbortError"))
    await Promise.resolve(probe).catch(() => undefined)
    // Four minutes now, not two.
    router.clock.advance(3 * MINUTE)
    await (await router.chat()).text()
    expect(router.asked(5)).toEqual([BACKUP])
    router.clock.advance(1 * MINUTE)
    router.become(() => answer(HUNG))
    await (await router.chat()).text()
    await (await router.chat()).text()
    expect(router.asked(6)).toEqual([HUNG, HUNG])
  })

  test("a probe whose client leaves quickly gives its turn back", async () => {
    const router = setup(hang)
    for (let i = 0; i < 3; i += 1) await router.hangsUpAfter(2 * MINUTE)
    router.clock.advance(2 * MINUTE)
    await router.hangsUpAfter(5 * SECOND)
    router.become(() => answer(HUNG))
    const served = await router.chat()
    expect(((await served.json()) as { model: string }).model).toBe(HUNG)
  })
})

describe("with no other account", () => {
  const alone: Partial<HarnessOptions> = {
    pools: [{ ...pool, members: [{ accountId: "nim", priority: 0 }] }],
  }

  test("the client hears 429 with the hold's end, not another five silent minutes", async () => {
    const router = setup(hang, alone)
    for (let i = 0; i < 3; i += 1) await router.hangsUpAfter(2 * MINUTE)
    const refused = await router.chat()
    expect(refused.status).toBe(429)
    expect(refused.headers.get("retry-after")).toBe("120")
    await refused.text()
    expect(router.asked()).toHaveLength(3)
  })

  test("while the probe is out nobody knows when it ends, so the wait is the unknown-reset one", async () => {
    const router = setup(hang, alone)
    for (let i = 0; i < 3; i += 1) await router.hangsUpAfter(2 * MINUTE)
    router.clock.advance(2 * MINUTE)
    const client = new AbortController()
    const probe = router.chat("free", client.signal)
    await router.reached(4)
    const refused = await router.chat()
    expect(refused.status).toBe(429)
    expect(refused.headers.get("retry-after")).toBe("30")
    await refused.text()
    client.abort(new DOMException("client gone", "AbortError"))
    await Promise.resolve(probe).catch(() => undefined)
  })
})

test("the model `free` walks past a held model to the next one on the same account", async () => {
  const [first, second] = ["nvidia/nemotron-3.5-super-vl:free", "particle-ai/particle-1:free"]
  let hung = true
  const h = harness({
    accounts: [
      account("kilo", {
        provider: "kilo",
        cipher: CRYPTOR,
        snapshot: { supportedModels: [first, second] },
      }),
    ],
    responses: [
      () => {
        const call = h.upstream.calls.at(-1)
        if (call === undefined) throw new Error("no upstream call")
        if (modelOf(call) !== first || !hung) return answer(modelOf(call))
        h.clock.advance(302 * SECOND)
        return jsonResponse(504, { error: { message: "timeout" } })
      },
    ],
  })
  const chat = async () => {
    const body = JSON.stringify({ model: "free", messages: [{ role: "user", content: "hi" }] })
    const res = await h.app.request("/v1/chat/completions", post(body, bearer()))
    return ((await res.json()) as { model: string }).model
  }
  for (let i = 0; i < 3; i += 1) expect(await chat()).toBe(second)
  const before = h.upstream.calls.length
  expect(await chat()).toBe(second)
  expect(h.upstream.calls.slice(before).map(modelOf)).toEqual([second])
  // And back, once it answers.
  hung = false
  h.clock.advance(2 * MINUTE)
  expect(await chat()).toBe(first)
})

test("a held model still counts tokens: that is another endpoint", async () => {
  const h = harness({
    accounts: [account("a", { apiKey: "sk-a", cipher: CRYPTOR })],
    responses: [
      () => {
        if (h.upstream.calls.at(-1)?.url.endsWith("/count_tokens"))
          return jsonResponse(200, { input_tokens: 7 })
        h.clock.advance(302 * SECOND)
        return jsonResponse(504, { type: "error", error: { type: "timeout", message: "late" } })
      },
    ],
  })
  const ask = (path: string) => h.app.request(path, post(undefined, bearer()))
  for (let i = 0; i < 3; i += 1) await (await ask("/v1/messages")).text()
  expect((await ask("/v1/messages")).status).toBe(429)
  const counted = await ask("/v1/messages/count_tokens")
  expect(counted.status).toBe(200)
  expect(await counted.json()).toEqual({ input_tokens: 7 })
})

test("the hold is one warn line naming the account, the model and when it ends", async () => {
  const router = setup(hang)
  for (let i = 0; i < 3; i += 1) await router.hangsUpAfter(2 * MINUTE)
  const held = router.lines.filter((line) => line.event === "model_hung")
  expect(held).toHaveLength(1)
  expect(held[0]).toMatchObject({
    accountId: "nim",
    provider: "nvidia",
    upstreamModel: HUNG,
    strikes: 3,
    heldUntil: new Date(router.clock.now().getTime() + 2 * MINUTE).toISOString(),
  })
})

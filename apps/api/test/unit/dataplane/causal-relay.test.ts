import { describe, expect, test } from "bun:test"
import type { Dialect } from "@multi-ai-router/core"
import { createDispatcher, createHealthStore } from "../../../src/services/dataplane"
import { createActiveRequestRegistry } from "../../../src/services/dataplane/active-requests"
import type { UsageRecord } from "../../../src/services/usage"
import { account, catalog, cipher } from "./fixtures"

const encoder = new TextEncoder()
const OPEN = ": open\n\n"
const usage =
  'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":7}}}\n\n'
const failure =
  'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"offline"}}\n\n'
async function fixture(ingress: Dialect = "anthropic", upstream = account("a")) {
  let source: ReadableStreamDefaultController<Uint8Array> | undefined
  const rows: UsageRecord[] = []
  const health = createHealthStore({ jitter: () => 0 })
  const registry = createActiveRequestRegistry({ maximumEntries: 10 })
  const requestAbort = new AbortController()
  const routing = catalog([upstream])
  const finished: string[] = []
  let started = false
  const dispatcher = createDispatcher({
    catalog: routing,
    recovery: {
      catalog: routing,
      quotaStaleAfterMs: 1000,
      currentSnapshot: () => routing.accounts()[0]?.snapshot,
      hint: () => {},
      forget: () => {},
      prepare: () => ({
        designated: true,
        started: () => started,
        beforeUpstreamStart: () => {
          started = true
        },
        finish: (state) => {
          finished.push(state)
        },
      }),
    },
    cipher: cipher(),
    health,
    activeRequests: registry,
    usage: {
      record: (row) => {
        rows.push(row)
      },
    },
    fetch: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            source = controller
            // A keepalive comment commits the response (`success-wall.ts`), so these tests reach
            // the relay with the stream still open — the post-commit phase they pin.
            controller.enqueue(encoder.encode(OPEN))
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  })
  const response = await dispatcher.dispatch({
    ingress,
    requestId: crypto.randomUUID(),
    key: {
      id: "key",
      name: "offline",
      prefix: "offline",
      scope: { kind: "accounts", accountIds: ["a"] },
      rateLimitRequests: null,
      rateLimitWindowSeconds: null,
      expiresAt: null,
    },
    request: new Request("http://router.test/v1/messages", {
      method: "POST",
      signal: requestAbort.signal,
      body: JSON.stringify({
        model: "claude",
        max_tokens: 1,
        [ingress === "openai-responses" ? "input" : "messages"]: [
          { role: "user", content: "offline" },
        ],
      }),
    }),
  })
  if (source === undefined || response.body === null) throw new Error("missing stream")
  const reader = response.body.getReader()
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(OPEN)
  return { source, reader, response, rows, health, registry, requestAbort, finished }
}

test("explicit HTTP200 error remains provider failure after later caller cancellation", async () => {
  const f = await fixture()
  f.source.enqueue(encoder.encode(usage + failure))
  const chunk = await f.reader.read()
  expect(new TextDecoder().decode(chunk.value)).toBe(usage + failure)
  f.requestAbort.abort()
  await f.reader.read().catch(() => {})
  await Promise.resolve()
  expect(f.rows).toHaveLength(1)
  expect(f.rows[0]).toMatchObject({
    outcome: "upstream_error",
    errorClass: "upstream_protocol_error",
    tokensIn: 7,
    httpStatus: 200,
    responseStatus: 200,
  })
  expect(f.health.stateOf("a").breaker.consecutiveFailures).toBe(1)
  expect(f.registry.size).toBe(0)
  expect(f.finished).toEqual(["failed"])
})

test("caller cancellation observed first wins over later read failure without account strike", async () => {
  const f = await fixture()
  f.source.enqueue(encoder.encode(usage))
  await f.reader.read()
  f.requestAbort.abort()
  await f.reader.read().catch(() => {})
  expect(f.rows).toHaveLength(1)
  expect(f.rows[0]).toMatchObject({
    outcome: "client_error",
    errorClass: "client_cancelled",
    tokensIn: 7,
  })
  expect(f.health.stateOf("a").breaker.consecutiveFailures).toBe(0)
})

/** The model the router's own probe would ask first (`recovery-probe-model.ts`). */
describe("the model remembered as the last to answer", () => {
  test("a stream that opened and broke is not one", async () => {
    const f = await fixture()
    f.source.error(new Error("socket hang up"))
    await f.reader.read().catch(() => {})
    expect(f.finished).toEqual(["failed"])
    expect(f.health.probeHistory("a").answered).toBeUndefined()
  })

  test("one the upstream ended with an error is not", async () => {
    const f = await fixture()
    f.source.enqueue(encoder.encode(usage + failure))
    f.source.close()
    await f.reader.read()
    await f.reader.read()
    expect(f.health.probeHistory("a").answered).toBeUndefined()
  })

  test("a whole answer is", async () => {
    const f = await fixture()
    f.source.enqueue(
      encoder.encode(`${usage}event: message_stop\ndata: {"type":"message_stop"}\n\n`),
    )
    f.source.close()
    await f.reader.read()
    await f.reader.read()
    expect(f.health.probeHistory("a").answered).toBe("claude")
  })
})

test("clean completion settles once and later abort cannot relabel success", async () => {
  const f = await fixture()
  const bytes = `${usage}event: message_stop\ndata: {"type":"message_stop"}\n\n`
  f.source.enqueue(encoder.encode(bytes))
  f.source.close()
  expect(new TextDecoder().decode((await f.reader.read()).value)).toBe(bytes)
  await f.reader.read()
  f.requestAbort.abort()
  expect(f.rows).toHaveLength(1)
  expect(f.rows[0]?.outcome).toBe("success")
  expect(f.finished).toEqual(["succeeded"])
})

describe.each([
  ["passthrough", "anthropic", 'data: {"type":"message_stop"}\n\n'],
  ["translated", "openai-chat", "data: [DONE]\n\n"],
] as const)("after the whole answer, %s", (_path, ingress, last) => {
  /** Relays one complete answer, with the upstream still holding its socket open. */
  async function answered() {
    const f = await fixture(ingress)
    f.source.enqueue(
      encoder.encode(
        `${usage}event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\nevent: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`,
      ),
    )
    const chunk = await f.reader.read()
    expect(new TextDecoder().decode(chunk.value)).toEndWith(last)
    return f
  }
  const expectSuccess = (f: Awaited<ReturnType<typeof answered>>) => {
    expect(f.rows).toHaveLength(1)
    expect(f.rows[0]).toMatchObject({ outcome: "success", errorClass: null, tokensOut: 3 })
    expect(f.health.stateOf("a")).toMatchObject({ inFlight: 0 })
    expect(f.health.stateOf("a").breaker.consecutiveFailures).toBe(0)
    expect(f.finished).toEqual(["succeeded"])
    expect(f.registry.size).toBe(0)
  }

  test("a client that hangs up is a success", async () => {
    const f = await answered()
    f.requestAbort.abort()
    await f.reader.read().catch(() => {})
    expectSuccess(f)
  })

  test("a reader that cancels is a success", async () => {
    const f = await answered()
    await f.reader.cancel()
    expectSuccess(f)
  })

  test("an upstream reset is a success, and the client hears nothing more", async () => {
    const f = await answered()
    f.source.error(new TypeError("socket closed"))
    expect(await f.reader.read()).toEqual({ done: true, value: undefined })
    expectSuccess(f)
  })

  test("a router shutdown is a success", async () => {
    const f = await answered()
    await f.registry.stop()
    expect(await f.reader.read()).toEqual({ done: true, value: undefined })
    expectSuccess(f)
  })
})

describe.each([
  ["passthrough", "openai-responses", "response.incomplete"],
  ["to anthropic", "anthropic", "message_stop"],
  ["to openai-chat", "openai-chat", "[DONE]"],
] as const)("an answer its output limit ended, %s", (_path, ingress, last) => {
  test("is whole: an upstream reset behind it adds no error event", async () => {
    const f = await fixture(
      ingress,
      account("a", { provider: "openai-api", dialect: "openai-responses" }),
    )
    const response = {
      id: "resp_1",
      object: "response",
      model: "claude",
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      output: [],
      usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
    }
    const events = [
      { type: "response.output_text.delta", item_id: "m", output_index: 0, delta: "hi" },
      { type: "response.incomplete", response },
    ]
    const bytes = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    f.source.enqueue(encoder.encode(bytes.join("")))
    let heard = ""
    while (!heard.includes(last)) {
      const { done, value } = await f.reader.read()
      if (done) throw new Error(`closed before ${last}`)
      heard += new TextDecoder().decode(value)
    }
    f.source.error(new TypeError("socket closed"))

    expect(await f.reader.read()).toEqual({ done: true, value: undefined })
    expect(f.rows).toHaveLength(1)
    expect(f.rows[0]).toMatchObject({
      outcome: "upstream_error",
      errorClass: "upstream_incomplete",
      tokensOut: 3,
    })
    expect(f.health.stateOf("a").breaker.consecutiveFailures).toBe(0)
  })
})

test("shutdown settles partial counts before abort and releases the active lease", async () => {
  const f = await fixture()
  f.source.enqueue(encoder.encode(usage))
  await f.reader.read()
  await f.registry.stop()
  expect(f.rows).toHaveLength(1)
  expect(f.rows[0]).toMatchObject({
    outcome: "router_error",
    errorClass: "router_shutdown",
    tokensIn: 7,
  })
  expect(f.health.stateOf("a").breaker.consecutiveFailures).toBe(0)
  expect(f.health.stateOf("a").inFlight).toBe(0)
  expect(f.registry.size).toBe(0)
  await f.reader.read().catch(() => {})
  expect(f.rows).toHaveLength(1)
})

test("an answer told to the client as cut short is not a success once the wire breaks", async () => {
  const f = await fixture("openai-chat")
  // `message_stop` with no `message_delta`: the answer never stated how it finished.
  f.source.enqueue(encoder.encode(`${usage}event: message_stop\ndata: {"type":"message_stop"}\n\n`))
  let heard = ""
  while (!heard.includes("upstream_incomplete")) {
    const { done, value } = await f.reader.read()
    if (done) throw new Error("closed without a word")
    heard += new TextDecoder().decode(value)
  }
  f.source.error(new TypeError("socket closed"))
  await f.reader.read()

  expect(f.rows).toHaveLength(1)
  expect(f.rows[0]).toMatchObject({
    outcome: "upstream_error",
    errorClass: "upstream_incomplete",
    tokensIn: 7,
  })
  expect(f.health.stateOf("a").breaker.consecutiveFailures).toBe(0)
  expect(f.registry.size).toBe(0)
})

test.each(["anthropic", "openai-chat", "openai-responses"] as const)(
  "a shutdown mid-answer is said to the client as one event, %s",
  async (ingress) => {
    const f = await fixture(ingress)
    f.source.enqueue(encoder.encode(usage))
    await f.registry.stop()

    let heard = ""
    for (let read = await f.reader.read(); !read.done; read = await f.reader.read())
      heard += new TextDecoder().decode(read.value)
    expect(heard.match(/"signal":"router_shutdown"/g)).toHaveLength(1)
    expect(f.rows).toHaveLength(1)
    expect(f.rows[0]).toMatchObject({ outcome: "router_error", errorClass: "router_shutdown" })
  },
)

test("transport error settles before a later request abort", async () => {
  const f = await fixture()
  f.source.enqueue(encoder.encode(usage))
  await f.reader.read()
  f.source.error(new Error("offline socket failure"))
  await f.reader.read().catch(() => {})
  f.requestAbort.abort()
  expect(f.rows).toHaveLength(1)
  expect(f.rows[0]).toMatchObject({
    outcome: "upstream_error",
    errorClass: "upstream_error",
    tokensIn: 7,
  })
  expect(f.finished).toEqual(["failed"])
})

test("downstream reader cancellation is observed even without request abort", async () => {
  const f = await fixture()
  f.source.enqueue(encoder.encode(usage))
  await f.reader.read()
  await f.reader.cancel()
  expect(f.requestAbort.signal.aborted).toBe(false)
  expect(f.rows).toHaveLength(1)
  expect(f.rows[0]).toMatchObject({ outcome: "client_error", errorClass: "client_cancelled" })
  expect(f.finished).toEqual(["abandoned"])
  expect(f.health.stateOf("a").breaker.consecutiveFailures).toBe(0)
})

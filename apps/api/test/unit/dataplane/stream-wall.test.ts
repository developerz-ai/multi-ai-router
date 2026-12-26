/**
 * A wall in a **streaming** client's `2xx` (developerz.ai plan 101 slice 07).
 *
 * Before content: the status line is held until the stream's first event that is not a preamble,
 * bounded by `UPSTREAM_STREAM_WALL_HOLD_MS`. A wall there fails over to a healthy sibling in the same
 * call; with nobody left the client hears the real `429`/`402`/`503`, never a `200`.
 *
 * After content: failover is over (bytes are on the wire). An upstream that breaks then ends the
 * client's stream with one router error event carrying `router`, never a cut connection.
 */
import { describe, expect, test } from "bun:test"
import type { Dialect } from "@multi-ai-router/core"
import { opaqueAccountRef } from "../../../src/errors/account-ref"
import { toErrorResponse } from "../../../src/errors/render"
import { httpDriver } from "../../../src/providers"
import {
  createDispatcher,
  createHealthStore,
  type RoutableAccount,
} from "../../../src/services/dataplane"
import { peekSuccess } from "../../../src/services/dataplane/success-wall"
import type { DeadlineClock } from "../../../src/services/dataplane/upstream-deadline"
import { account, catalog, cipher, mockUpstream } from "./fixtures"

const CRYPTOR = cipher()
const encoder = new TextEncoder()

const START = `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "m", content: [], usage: { input_tokens: 3, output_tokens: 0 } } })}\n\n`
const PING = 'event: ping\ndata: {"type":"ping"}\n\n'
const BLOCK = `event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n`
const DELTA = `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"served"}}\n\n`
const END = `event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`
const STREAM = START + PING + BLOCK + DELTA + END
const RATE_LIMITED =
  'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}\n\n'

function sse(text: string): () => Response {
  return () => new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } })
}

/** An SSE body handed out in exact byte slices, so a line or frame can span reads. */
function splitBytes(text: string, sizes: readonly number[]): Response {
  const bytes = encoder.encode(text)
  let offset = 0
  let index = 0
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const size = sizes[index++]
        if (size === undefined || offset === bytes.length) {
          controller.close()
          return
        }
        controller.enqueue(bytes.subarray(offset, offset + size))
        offset += size
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  )
}

/** An SSE body handed out one part per read, then a transport fault: content, then a reset. */
function breaksAfter(parts: readonly string[]): () => Response {
  return () => {
    let index = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const part = parts[index]
        index += 1
        if (part === undefined) controller.error(new Error("connection reset by peer"))
        else controller.enqueue(encoder.encode(part))
      },
    })
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
  }
}

function driverOf(provider: "anthropic-api" | "openai-oauth") {
  const driver = httpDriver(provider)
  if (driver === null || driver === undefined) throw new Error(`${provider} has no HTTP driver`)
  return driver
}

function accountOf(headers: Headers): string {
  return (headers.get("x-api-key") ?? "").replace(/^sk-/, "")
}

const REQUEST_ID = "req-stream-wall"

async function stream(
  ids: readonly string[],
  responses: readonly (() => Response)[],
  dialect: Dialect = "anthropic",
) {
  const accounts: RoutableAccount[] = ids.map((id) =>
    account(id, { provider: "anthropic-api", cipher: CRYPTOR }),
  )
  const health = createHealthStore()
  const upstream = mockUpstream(responses)
  const dispatcher = createDispatcher({
    catalog: catalog(accounts),
    cipher: CRYPTOR,
    health,
    usage: { record: () => {} },
    fetch: upstream.fetch,
  })
  const path = dialect === "anthropic" ? "/v1/messages" : "/v1/chat/completions"
  const body =
    dialect === "anthropic"
      ? { model: "m", max_tokens: 8, stream: true, messages: [{ role: "user", content: "hi" }] }
      : { model: "m", stream: true, messages: [{ role: "user", content: "hi" }] }
  let status: number
  let text: string
  try {
    const response = await dispatcher.dispatch({
      ingress: dialect,
      requestId: REQUEST_ID,
      key: {
        id: "key",
        name: "wall",
        prefix: "wall",
        scope: { kind: "all" },
        rateLimitRequests: null,
        rateLimitWindowSeconds: null,
        expiresAt: null,
      },
      request: new Request(`http://router.test${path}`, {
        method: "POST",
        body: JSON.stringify(body),
      }),
    })
    status = response.status
    text = await response.text()
  } catch (error) {
    const rendered = toErrorResponse(error, dialect)
    status = rendered.status
    text = JSON.stringify(rendered.body)
  }
  return { status, text, calls: upstream.calls.map((call) => accountOf(call.headers)), health }
}

describe("a streaming client, wall before any content", () => {
  test("a ping is a preamble: an error after message_start + ping still fails over", async () => {
    const result = await stream(["a", "b"], [sse(START + PING + RATE_LIMITED), sse(STREAM)])

    expect(result.calls).toEqual(["a", "b"])
    expect(result.status).toBe(200)
    expect(result.text).toBe(STREAM)
  })

  test("with nobody left to walk to, the wall is a 429 carrying router.wall, never a 200", async () => {
    const result = await stream(["a"], [sse(RATE_LIMITED)])

    expect(result.status).toBe(429)
    const body = JSON.parse(result.text) as { error: { router: { wall: string } } }
    expect(body.error.router.wall).toBe("clock")
  })
})

describe("an upstream that is silent past the hold", () => {
  const DRIVER = driverOf("anthropic-api")
  /** A clock whose hold has already expired. */
  const EXPIRED: DeadlineClock = {
    after: (_ms, fn) => {
      queueMicrotask(fn)
      return () => {}
    },
    now: () => 0,
  }
  const silentFor = (
    ticks: number,
    end: (c: ReadableStreamDefaultController<Uint8Array>) => void,
  ) =>
    new Response(
      new ReadableStream<Uint8Array>({
        async start(controller) {
          for (let i = 0; i < ticks; i++) await Bun.sleep(1)
          end(controller)
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    )

  test("no byte at all is not committed: the idle clock's error fails the attempt over", async () => {
    const idle = new DOMException("upstream stream went silent", "TimeoutError")
    const peek = peekSuccess(
      silentFor(5, (c) => c.error(idle)),
      { dialect: "anthropic", driver: DRIVER, maxBytes: 4096, hold: { ms: 1, clock: EXPIRED } },
    )

    await expect(peek).rejects.toBe(idle)
  })

  test("a first byte past the hold still decides a wall, and preamble alone then commits", async () => {
    const wall = await peekSuccess(
      silentFor(3, (c) => {
        c.enqueue(encoder.encode(RATE_LIMITED))
        c.close()
      }),
      { dialect: "anthropic", driver: DRIVER, maxBytes: 4096, hold: { ms: 1, clock: EXPIRED } },
    )
    expect(wall.kind).toBe("wall")

    const clear = await peekSuccess(
      silentFor(3, (c) => {
        c.enqueue(encoder.encode(START))
      }),
      { dialect: "anthropic", driver: DRIVER, maxBytes: 4096, hold: { ms: 1, clock: EXPIRED } },
    )
    expect(clear.kind).toBe("clear")
  })
})

test("codex metadata is a preamble: the overload behind it is a wall, not a committed stream", async () => {
  const frame = (type: string, extra: object = {}) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...extra })}\n\n`
  for (const name of ["response.metadata", "codex.response.metadata"]) {
    const peek = await peekSuccess(
      sse(
        frame("response.created", { response: {} }) +
          frame(name) +
          frame("response.failed", { response: { error: { code: "server_is_overloaded" } } }),
      )(),
      { dialect: "openai-responses", driver: driverOf("openai-oauth"), maxBytes: 4096 },
    )
    if (peek.kind !== "wall") throw new Error(`${name} committed the stream`)
    // Overloaded is the provider's shared backend: read as anything else it would strike the account.
    expect(peek.classification.kind).toBe("overloaded")
  }
})

describe("preamble read past is bounded apart from the deciding event", () => {
  const frame = (type: string, extra: object = {}) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...extra })}\n\n`
  /** One frame per read, as a network hands a slow upstream over. */
  const perFrame = (frames: readonly string[]) => {
    let index = 0
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          const next = frames[index]
          index += 1
          if (next === undefined) controller.close()
          else controller.enqueue(encoder.encode(next))
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    )
  }
  const echo = { response: { instructions: "i".repeat(3_000) } }
  const base = {
    dialect: "openai-responses" as const,
    driver: driverOf("openai-oauth"),
    maxBytes: 4096,
  }
  const overloaded = frame("error", { code: "server_is_overloaded", message: "busy" })

  test("without a preamble budget all split preamble bytes count toward maxBytes", async () => {
    const created = frame("response.created", { response: { instructions: "i".repeat(6000) } })
    for (const first of [3000, 10]) {
      const peek = await peekSuccess(
        perFrame([
          created.slice(0, first),
          created.slice(first, 5000),
          created.slice(5000),
          overloaded,
        ]),
        base,
      )
      if (peek.kind !== "clear") throw new Error("preamble escaped the whole-body cap")
      expect(peek.commit.trigger).toBe("cap")
      expect(peek.commit.bytes).toBe(5000)
      await peek.response.body?.cancel()
    }
  })

  test("without a preamble budget pending bytes count alongside earlier preamble", async () => {
    const created = frame("response.created", echo)
    const pending = `event: ${"x".repeat(1500)}`
    const peek = await peekSuccess(perFrame([created, pending, overloaded]), base)
    if (peek.kind !== "clear") throw new Error("pending bytes escaped the whole-body cap")
    expect(peek.commit.trigger).toBe("cap")
    expect(peek.commit.bytes).toBe(created.length + pending.length)
    await peek.response.body?.cancel()
  })

  test("pending bytes share the remaining combined budget with completed preamble", async () => {
    const empty = frame("response.created", { response: { instructions: "" } })
    const preamble = frame("response.created", {
      response: { instructions: "i".repeat(4090 - empty.length) },
    })
    const pending = `event: ${"x".repeat(5000)}`
    const peek = await peekSuccess(perFrame([preamble, pending, overloaded]), {
      ...base,
      preambleMaxBytes: 4096,
    })
    if (peek.kind !== "clear") throw new Error("pending frame escaped the combined cap")
    expect(peek.commit.trigger).toBe("cap")
    expect(peek.commit.bytes).toBe(preamble.length + pending.length)
    await peek.response.body?.cancel()
  })

  // The two boundaries below shared one root cause: a commit taken from bytes the framing had not
  // classified yet, so the overload behind them never got its verdict. Both are deterministic per
  // read boundary, not timing races.
  test("a keepalive comment split across reads does not commit before the overload classifies", async () => {
    const comment = ": OPENROUTER PROCESSING\n\n"
    const error = frame("error", { code: "server_is_overloaded", message: "busy" })
    // The first read holds only the head of the comment line; the second completes both lines.
    const peek = await peekSuccess(
      splitBytes(comment + error, [6, comment.length + error.length]),
      {
        ...base,
        preambleMaxBytes: 1_000_000,
      },
    )

    expect(peek.kind).toBe("wall")
    if (peek.kind === "wall") expect(peek.classification.kind).toBe("overloaded")
  })

  test("an overload frame starting just below the preamble cap is not charged as excess preamble", async () => {
    // A preamble frame lands just below its cap. The overload frame opens with a comment line and a
    // `data:` payload split across reads, so its name is still pending when its bytes cross the cap.
    // Those bytes must not commit `preamble-cap` before the payload classifies as a wall.
    const preamble = frame("response.created", {
      type: "response.created",
      response: { id: "r", status: "in_progress" },
    })
    const payload = JSON.stringify({
      type: "response.failed",
      response: { status: "failed", error: { code: "server_is_overloaded" } },
    })
    const error = `: keepalive\ndata: ${payload}\n\n`
    const preambleMaxBytes = preamble.length + 8
    const firstRead = preamble.length + 8

    const peek = await peekSuccess(
      splitBytes(preamble + error, [firstRead, preamble.length + error.length]),
      {
        ...base,
        preambleMaxBytes,
      },
    )

    expect(peek.kind).toBe("wall")
    if (peek.kind === "wall") expect(peek.classification.kind).toBe("overloaded")
  })

  test("preamble past maxBytes still lets the wall behind it decide", async () => {
    const peek = await peekSuccess(
      perFrame([frame("response.created", echo), frame("response.in_progress", echo), overloaded]),
      { ...base, preambleMaxBytes: 1_000_000 },
    )
    expect(peek.kind).toBe("wall")
  })

  // Review of #632: the prod shape is a large preamble frame arriving across reads, and a chunk that
  // ends one frame and starts the next. Neither may be charged to the wrong bound.
  test("a preamble frame split across reads is read past while it is still arriving", async () => {
    const created = frame("response.created", { response: { instructions: "i".repeat(6_000) } })
    const peek = await peekSuccess(
      perFrame([created.slice(0, 4_500), created.slice(4_500), overloaded]),
      { ...base, preambleMaxBytes: 1_000_000 },
    )
    expect(peek.kind).toBe("wall")
  })

  test("Codex's shape: an 80 KiB response.created split after 70 KiB, then the overload", async () => {
    const created = frame("response.created", { response: { instructions: "i".repeat(80_000) } })
    const peek = await peekSuccess(
      perFrame([created.slice(0, 70_000), created.slice(70_000), overloaded]),
      { ...base, maxBytes: 65_536, preambleMaxBytes: 2_097_152 },
    )
    expect(peek.kind).toBe("wall")
  })

  // Round 3 of #632: a frame whose name is not known yet counts toward the preamble bound, not the
  // deciding-event cap, whatever order its members come in.
  for (const [order, body] of [
    ["type first", { type: "response.created", response: { instructions: "i".repeat(80_000) } }],
    [
      "response before type",
      { response: { instructions: "i".repeat(80_000) }, type: "response.created" },
    ],
  ] as const) {
    test(`a data-only 80 KiB response.created (${order}) split at 70 KiB still lets the wall decide`, async () => {
      const created = `data: ${JSON.stringify(body)}\n\n`
      const peek = await peekSuccess(
        perFrame([created.slice(0, 70_000), created.slice(70_000), overloaded]),
        { ...base, maxBytes: 65_536, preambleMaxBytes: 2_097_152 },
      )
      expect(peek.kind).toBe("wall")
    })
  }

  test("a 2 MiB line across 32 reads is scanned once, not from its start on every read", async () => {
    const line = `event: response.created\ndata: {"type":"response.created","x":"${"i".repeat(2_097_152)}`
    const reads = Array.from({ length: 32 }, (_, k) =>
      line.slice((k * line.length) / 32, ((k + 1) * line.length) / 32),
    )
    let examined = 0
    const split = String.prototype.split
    const indexOf = Uint8Array.prototype.indexOf
    String.prototype.split = function (this: string, ...args: Parameters<typeof split>) {
      examined += this.length
      return split.apply(this, args)
    } as typeof split
    Uint8Array.prototype.indexOf = function (this: Uint8Array, value: number, from = 0) {
      const at = indexOf.call(this, value, from)
      examined += (at === -1 ? this.length : at + 1) - from
      return at
    }
    try {
      const peek = await peekSuccess(perFrame(reads), { ...base, preambleMaxBytes: 4_194_304 })
      if (peek.kind === "clear") await peek.response.body?.cancel()
    } finally {
      String.prototype.split = split
      Uint8Array.prototype.indexOf = indexOf
    }
    // Linear: a few passes over the 2 MiB (meter, framing, salvage), never one per read.
    expect(examined).toBeLessThan(6 * line.length)
  })

  test("the preamble bound does not depend on read boundaries", async () => {
    const frames = Array.from({ length: 7 }, () => frame("response.in_progress", echo))
    const options = { ...base, preambleMaxBytes: 20_000 }
    for (const reads of [[...frames, overloaded], [frames.join("") + overloaded]]) {
      const peek = await peekSuccess(perFrame(reads), options)
      if (peek.kind !== "clear") throw new Error(`${reads.length} reads: the wall outran the cap`)
      expect(peek.commit.trigger).toBe("preamble-cap")
      await peek.response.body?.cancel()
    }
  })

  test("a chunk ending a preamble and starting the wall charges each to its own bound", async () => {
    const created = frame("response.created", { response: { instructions: "i".repeat(2_900) } })
    const error = frame("error", { code: "server_is_overloaded", message: "m".repeat(2_900) })
    const peek = await peekSuccess(
      perFrame([created + error.slice(0, 2_048), error.slice(2_048)]),
      { ...base, preambleMaxBytes: 4_096 },
    )
    expect(peek.kind).toBe("wall")
  })

  // An overload frame whose `event:` line arrives in a later read starts with its name pending. Its
  // own bytes, even past the preamble cap, must not commit a preamble-cap 200 before the error frame
  // is classified: the wall behind them decides.
  test("an overload frame starting just below the preamble cap is a wall, not a preamble-cap commit", async () => {
    const payload = JSON.stringify({
      type: "error",
      error: { code: "server_is_overloaded", message: "b".repeat(6_000) },
    })
    // Data before `event:`: the first read crosses the preamble cap with the frame's name still
    // pending, so its bytes must not be charged to the preamble bound before the error is read.
    const frame = `data: ${payload}\nevent: error\n\n`
    const cap = 3_000
    const head = frame.slice(0, cap + 100)
    const peek = await peekSuccess(perFrame([head, frame.slice(head.length)]), {
      ...base,
      preambleMaxBytes: cap,
    })
    if (peek.kind === "clear") throw new Error(`committed as ${peek.commit.trigger}`)
    expect(peek.kind).toBe("wall")
  })

  test("a 4090 byte preamble followed by a split event name admits a small overload", async () => {
    const empty = frame("response.created", { response: { instructions: "" } })
    const preamble = frame("response.created", {
      response: { instructions: "i".repeat(4090 - empty.length) },
    })
    expect(encoder.encode(preamble).length).toBe(4090)
    const peek = await peekSuccess(
      perFrame([preamble + overloaded.slice(0, 9), overloaded.slice(9)]),
      {
        ...base,
        preambleMaxBytes: 4096,
      },
    )
    if (peek.kind !== "wall") throw new Error(`not a wall: ${peek.kind}`)
    expect(peek.classification.kind).toBe("overloaded")
  })

  test("unclosed comment lines cannot hold unbounded bytes", async () => {
    const reads = Array.from({ length: 100 }, () => ": keepalive\n".repeat(100))
    const peek = await peekSuccess(perFrame(reads), { ...base, preambleMaxBytes: 4096 })
    if (peek.kind !== "clear") throw new Error("expected bounded commit")
    expect(peek.commit.bytes).toBeLessThanOrEqual(9600)
    await peek.response.body?.cancel()
  })

  test("preamble alone past its own bound commits, and says so", async () => {
    const frames = Array.from({ length: 50 }, () => frame("response.in_progress", echo))
    const peek = await peekSuccess(perFrame([...frames, overloaded]), {
      ...base,
      preambleMaxBytes: 20_000,
    })
    if (peek.kind !== "clear") throw new Error("an endless preamble held the peek")
    expect(peek.commit.trigger).toBe("preamble-cap")
    expect(peek.commit.bytes).toBeLessThan(30_000)
    await peek.response.body?.cancel()
  })

  test("the deciding event itself is still held to maxBytes", async () => {
    const big = frame("response.output_text.delta", { delta: "x".repeat(10_000) })
    const peek = await peekSuccess(
      perFrame([frame("response.created", echo), big.slice(0, 5_000), big.slice(5_000)]),
      {
        ...base,
        preambleMaxBytes: 1_000_000,
      },
    )
    if (peek.kind !== "clear") throw new Error("expected clear")
    expect(peek.commit.trigger).toBe("cap")
    await peek.response.body?.cancel()
  })
})

describe("a keepalive comment split across reads", () => {
  const driver = driverOf("anthropic-api")
  const base = { dialect: "anthropic" as const, driver, maxBytes: 65_536 }

  test("a closed keepalive followed by a preamble in the same read commits", async () => {
    const wire = `: open\n\n${START}`
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(wire))
      },
    })
    const clock = fakeClock()
    const peek = peekSuccess(
      new Response(body, { headers: { "content-type": "text/event-stream" } }),
      { ...base, hold: { ms: 5_000, clock } },
    )
    await tick()
    clock.advance(5_000)
    const result = await peek
    if (result.kind !== "clear") throw new Error("expected clear")
    expect(result.commit.trigger).toBe("comment")
    await result.response.body?.cancel()
  })

  // The comment's first byte arrives in one read; the overload completes in the next. The peek must
  // not commit on the partial comment before the next read classifies the wall.
  test("a partial comment does not commit before the overload behind it is read", async () => {
    const keepalive = ": OPENROUTER PROCESSING\n\n"
    const overloaded =
      'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n'
    const parts = [keepalive.slice(0, 4), keepalive.slice(4) + overloaded]
    let index = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = parts[index]
        index += 1
        if (next === undefined) controller.close()
        else controller.enqueue(encoder.encode(next))
      },
    })
    const result = await peekSuccess(
      new Response(body, { headers: { "content-type": "text/event-stream" } }),
      base,
    )
    if (result.kind !== "wall") throw new Error(`not a wall: ${result.kind}`)
    expect(result.classification.kind).toBe("overloaded")
  })

  test("a comment inside a preamble frame is not a keepalive", async () => {
    const overloaded =
      'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n'
    const parts = [START.replace("\n\n", "\n: keepalive\n\n"), overloaded]
    let index = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const part = parts[index++]
        if (part === undefined) controller.close()
        else controller.enqueue(encoder.encode(part))
      },
    })
    const result = await peekSuccess(
      new Response(body, { headers: { "content-type": "text/event-stream" } }),
      base,
    )
    if (result.kind !== "wall") throw new Error(`not a wall: ${result.kind}`)
    expect(result.classification.kind).toBe("overloaded")
  })
})

describe("a streaming client, upstream breaks after content", () => {
  test("anthropic: the stream ends with one error event carrying router, not a reset", async () => {
    const result = await stream(["a", "b"], [breaksAfter([START, BLOCK, DELTA]), sse(STREAM)])

    expect(result.calls).toEqual(["a"])
    expect(result.status).toBe(200)
    expect(result.text.startsWith(START + BLOCK + DELTA)).toBe(true)
    const tail = result.text.slice((START + BLOCK + DELTA).length)
    expect(tail.startsWith("\n\nevent: error\ndata: ")).toBe(true)
    const event = JSON.parse(tail.slice("\n\nevent: error\ndata: ".length).trim()) as {
      type: string
      error: { type: string; message: string; router: unknown }
    }
    expect(event.type).toBe("error")
    expect(event.error.type).toBe("api_error")
    expect(event.error.router).toEqual({
      wall: "capacity",
      scope: "account",
      retryable: true,
      reset_at: null,
      reset_source: null,
      retry_after_s: null,
      accounts: [
        {
          account: opaqueAccountRef("a"),
          // The event's sentence names no account, so neither does this.
          label: null,
          provider: "anthropic-api",
          state: "upstream_error",
          reset_at: null,
        },
      ],
      pools: [],
      signal: "upstream_error",
      attempts: 1,
      request_id: REQUEST_ID,
      reconnect: [],
    })
  })
})

/** Timers a test fires by hand. */
function fakeClock(): DeadlineClock & { advance(ms: number): void; armed(): number } {
  let now = 0
  const timers: { at: number; fn: () => void; live: boolean }[] = []
  return {
    now: () => now,
    after(delayMs, fn) {
      const timer = { at: now + delayMs, fn, live: true }
      timers.push(timer)
      return () => {
        timer.live = false
      }
    },
    advance(ms) {
      now += ms
      for (const timer of timers) {
        if (!timer.live || timer.at > now) continue
        timer.live = false
        timer.fn()
      }
    },
    armed: () => timers.filter((timer) => timer.live).length,
  }
}

/** An upstream body the test writes to by hand. */
function handFed() {
  const pipe = new TransformStream<Uint8Array, Uint8Array>()
  const writer = pipe.writable.getWriter()
  return {
    response: new Response(pipe.readable, { headers: { "content-type": "text/event-stream" } }),
    write: (text: string) => void writer.write(encoder.encode(text)),
    close: () => void writer.close(),
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("the hold on a streaming client's status line", () => {
  const driver = httpDriver("anthropic-api")
  if (driver == null) throw new Error("missing anthropic-api driver")
  const base = { dialect: "anthropic" as const, driver, maxBytes: 65_536 }

  test("an upstream silent past the hold is committed, and nothing it sends later is lost", async () => {
    const clock = fakeClock()
    const upstream = handFed()
    let settled = false
    const peek = peekSuccess(upstream.response, { ...base, hold: { ms: 5_000, clock } }).finally(
      () => {
        settled = true
      },
    )
    upstream.write(START)
    await tick()
    expect(settled).toBe(false)

    clock.advance(5_000)
    const peeked = await peek
    if (peeked.kind !== "clear") throw new Error(`expected clear, got ${peeked.kind}`)

    upstream.write(BLOCK + DELTA)
    upstream.write(END)
    upstream.close()
    expect(await peeked.response.text()).toBe(START + BLOCK + DELTA + END)
  })

  test("a wall inside the hold is a wall, and the hold's timer is released", async () => {
    const clock = fakeClock()
    const upstream = handFed()
    const peek = peekSuccess(upstream.response, { ...base, hold: { ms: 5_000, clock } })
    upstream.write(START)
    await tick()
    clock.advance(4_999)
    upstream.write(RATE_LIMITED)

    const peeked = await peek
    expect(peeked.kind).toBe("wall")
    expect(peeked.kind === "wall" ? peeked.status : 0).toBe(429)
    expect(clock.armed()).toBe(0)
  })

  test("a first content event commits at once: the hold adds nothing to time to first token", async () => {
    const clock = fakeClock()
    const upstream = handFed()
    const peek = peekSuccess(upstream.response, { ...base, hold: { ms: 5_000, clock } })
    upstream.write(START + BLOCK)

    const peeked = await peek
    expect(peeked.kind).toBe("clear")
    expect(clock.armed()).toBe(0)
    upstream.close()
  })
})

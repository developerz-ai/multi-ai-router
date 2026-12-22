import { describe, expect, test } from "bun:test"
import { createDispatcher, createHealthStore } from "../../../src/services/dataplane"
import type { UsageRecord } from "../../../src/services/usage"
import { account, catalog, cipher, jsonResponse, mockUpstream } from "./fixtures"

/**
 * Once a byte has reached the client nothing is retried, whatever the failure behind it. No flag
 * guards that: `chain.ts` returns on its first success and never plans again, so this is the proof.
 * Each failure below walks to the next account when it arrives before any byte.
 */
const event = (type: string, body: object) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`
const OPENING =
  event("message_start", { message: { id: "msg", role: "assistant", content: [] } }) +
  event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
  event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "partial" } })

/** `failure` arrives in the stream after the opening; `null` breaks the connection there. */
function brokenStream(failure: string | null): Response {
  const chunks = [OPENING, ...(failure === null ? [] : [failure])]
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = chunks.shift()
        if (next !== undefined) controller.enqueue(new TextEncoder().encode(next))
        else if (failure === null) controller.error(new Error("socket hang up"))
        else controller.close()
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  )
}

async function dispatched(first: () => Response | Promise<Response>) {
  const rows: UsageRecord[] = []
  const upstream = mockUpstream([first, () => jsonResponse(200, { served: "by the sibling" })])
  const dispatcher = createDispatcher({
    catalog: catalog([
      account("a", { snapshot: { priority: 0 } }),
      account("b", { snapshot: { priority: 1 } }),
    ]),
    cipher: cipher(),
    health: createHealthStore({ jitter: () => 0 }),
    usage: { record: (row) => void rows.push(row) },
    options: { selection: { unpooledPolicy: "priority-failover" } },
    fetch: upstream.fetch,
  })
  const response = await dispatcher.dispatch({
    ingress: "anthropic",
    requestId: "caller",
    key: {
      id: "key",
      name: "offline",
      prefix: "offline",
      scope: { kind: "all" },
      rateLimitRequests: null,
      rateLimitWindowSeconds: null,
      expiresAt: null,
    },
    request: new Request("http://router.test/v1/messages", {
      method: "POST",
      body: JSON.stringify({ model: "claude", max_tokens: 1, stream: true, messages: [] }),
    }),
  })
  const text = await response.text().catch(() => "")
  return { text, rows, calls: upstream.calls.length }
}

describe("a failure after the first byte is the client's to hear, never another account's to serve", () => {
  for (const [type, status] of [
    ["rate_limit_error", 429],
    ["billing_error", 402],
    ["authentication_error", 401],
    ["api_error", 500],
    ["overloaded_error", 529],
  ] as const) {
    const error = { type, message: type }

    test(`${type} in the stream`, async () => {
      const { text, rows, calls } = await dispatched(() => brokenStream(event("error", { error })))
      expect(text).toContain("partial")
      expect(text).not.toContain("by the sibling")
      expect(calls).toBe(1)
      expect(rows.map((row) => row.accountId)).toEqual(["a"])
    })

    test(`${type} before it is served by the next account`, async () => {
      const { text, calls } = await dispatched(() => jsonResponse(status, { type: "error", error }))
      expect(text).toContain("by the sibling")
      expect(calls).toBe(2)
    })
  }

  test("a connection that drops mid-stream", async () => {
    const { rows, calls } = await dispatched(() => brokenStream(null))
    expect(calls).toBe(1)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ accountId: "a", streamed: true })
  })
})

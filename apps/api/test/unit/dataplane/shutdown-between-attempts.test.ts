import { expect, test } from "bun:test"
import { toErrorResponse } from "../../../src/errors/render"
import { createDispatcher, createHealthStore } from "../../../src/services/dataplane"
import { createActiveRequestRegistry } from "../../../src/services/dataplane/active-requests"
import type { UsageRecord, UsageRequestTerminal } from "../../../src/services/usage"
import { account, catalog, cipher, jsonResponse } from "./fixtures"

/** The request is asleep between two asks: no attempt is in flight for the shutdown to abandon. */
test("a shutdown during an overload pause settles the request without a second attempt row", async () => {
  const rows: UsageRecord[] = []
  const terminals: UsageRequestTerminal[] = []
  const registry = createActiveRequestRegistry({ maximumEntries: 1 })
  const health = createHealthStore()
  const answered = Promise.withResolvers<void>()
  let calls = 0
  const dispatcher = createDispatcher({
    catalog: catalog([account("a")]),
    cipher: cipher(),
    health,
    activeRequests: registry,
    usage: {
      record: (row) => void rows.push(row),
      recordTerminal: (terminal) => void terminals.push(terminal),
    },
    options: { failover: { overloadRetries: 1, overloadRetryBaseMs: 60_000 } },
    fetch: async () => {
      calls += 1
      answered.resolve()
      return jsonResponse(529, { type: "error", error: { type: "overloaded_error", message: "x" } })
    },
  })
  const pending = dispatcher
    .dispatch({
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
        body: JSON.stringify({ model: "claude", max_tokens: 1, messages: [] }),
      }),
    })
    .then(
      () => {
        throw new Error("expected the shutdown to end the request")
      },
      (error: unknown) => toErrorResponse(error, "anthropic").status,
    )
  await answered.promise
  // The attempt has ended once its account is no longer in flight; the pause follows at once.
  while (health.stateOf("a").inFlight > 0) await Bun.sleep(1)
  await registry.stop()

  expect(await pending).toBe(503)
  expect(calls).toBe(1)
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ accountId: "a", httpStatus: 529, responseStatus: 503 })
  expect(terminals).toHaveLength(1)
  expect(terminals[0]).toMatchObject({
    outcome: "router_error",
    errorClass: "router_shutdown",
    responseStatus: 503,
    attributionKind: "abandoned",
  })
})

/** The first model's chain ended the request's lease with it, so the answer was nobody's to settle. */
test("a shutdown while a later `free` model streams settles that answer", async () => {
  const rows: UsageRecord[] = []
  const terminals: UsageRequestTerminal[] = []
  const registry = createActiveRequestRegistry({ maximumEntries: 1 })
  const encoder = new TextEncoder()
  let calls = 0
  const dispatcher = createDispatcher({
    catalog: catalog([
      account("kilo", {
        provider: "kilo",
        snapshot: {
          supportedModels: [
            "nvidia/nemotron-3.5-super-vl:free",
            "nvidia/nemotron-3-ultra-550b-a55b:free",
          ],
        },
      }),
    ]),
    cipher: cipher(),
    health: createHealthStore(),
    activeRequests: registry,
    usage: {
      record: (row) => void rows.push(row),
      recordTerminal: (terminal) => void terminals.push(terminal),
    },
    fetch: async () => {
      calls += 1
      if (calls === 1) return jsonResponse(500, { error: { message: "x" } })
      const chunk = { id: "c", choices: [{ index: 0, delta: { content: "h" } }] }
      return new Response(
        new ReadableStream<Uint8Array>({
          start: (source) => source.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`)),
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  const response = await dispatcher.dispatch({
    ingress: "openai-chat",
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
    request: new Request("http://router.test/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "free", stream: true, messages: [] }),
    }),
  })
  const reader = response.body?.getReader()
  await reader?.read()
  expect(registry.size).toBe(1)
  await registry.stop()

  expect(rows.map((row) => [row.attempt, row.httpStatus, row.errorClass])).toEqual([
    [1, 500, null],
    [2, 200, "router_shutdown"],
  ])
  expect(terminals).toHaveLength(1)
  expect(terminals[0]).toMatchObject({ accountId: "kilo", errorClass: "router_shutdown" })
  expect(new TextDecoder().decode((await reader?.read())?.value)).toContain("router_shutdown")
})

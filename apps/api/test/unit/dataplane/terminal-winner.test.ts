import { expect, test } from "bun:test"
import { type ErrorResponse, toErrorResponse } from "../../../src/errors/render"
import { createDispatcher, createHealthStore } from "../../../src/services/dataplane"
import type { UsageRecord, UsageRequestTerminal } from "../../../src/services/usage"
import { account, catalog, cipher, clock, jsonResponse, mockUpstream } from "./fixtures"

for (const statuses of [
  [429, 500],
  [402, 500],
  [429, 429],
] as const) {
  test(`terminal owner follows winning ${statuses.join(" then ")} verdict`, async () => {
    const rows: UsageRecord[] = []
    const terminals: UsageRequestTerminal[] = []
    const timer = clock(new Date("2026-01-01T23:59:59Z"))
    let calls = 0
    const dispatcher = createDispatcher({
      catalog: catalog(
        [account("a"), account("b")],
        [
          {
            id: "pool",
            name: "pool",
            policy: "round-robin",
            members: [{ accountId: "a" }, { accountId: "b" }],
            kind: "inference",
          },
        ],
      ),
      clock: timer,
      cipher: cipher(),
      health: createHealthStore(),
      usage: {
        record: (event) => void rows.push(event),
        recordTerminal: (event) => void terminals.push(event),
      },
      fetch: async () => {
        const status = statuses[calls++] ?? 500
        timer.advance(1_000)
        return new Response(
          JSON.stringify({
            error: { type: status === 429 ? "rate_limit_error" : "api_error", message: "offline" },
          }),
          {
            status,
            headers: {
              "content-type": "application/json",
              "retry-after": calls === 1 ? "60" : "10",
            },
          },
        )
      },
    })
    let response: Response | ErrorResponse | undefined
    try {
      response = await dispatcher.dispatch({
        ingress: "anthropic",
        requestId: "caller",
        key: {
          id: "key",
          name: "offline",
          prefix: "offline",
          scope: { kind: "pools", poolIds: ["pool"] },
          rateLimitRequests: null,
          rateLimitWindowSeconds: null,
          expiresAt: null,
        },
        request: new Request("http://router.test/v1/messages", {
          method: "POST",
          body: JSON.stringify({
            model: "claude",
            messages: [{ role: "user", content: "offline" }],
          }),
        }),
      })
    } catch (error) {
      response = toErrorResponse(error, "anthropic")
    }
    expect(calls).toBe(2)
    if (response === undefined) throw new Error("no response")
    expect(response.status).toBe(statuses[0])
    expect(rows).toHaveLength(2)
    expect(terminals).toHaveLength(1)
    const winner = statuses[1] === 429 ? rows[1] : rows[0]
    expect(terminals[0]).toMatchObject({
      winnerEventId: winner?.eventId,
      accountId: winner?.accountId,
      poolId: "pool",
      responseStatus: statuses[0],
      attributionKind: "winning-attempt",
      startedAt: new Date("2026-01-01T23:59:59Z"),
      settledAt: new Date("2026-01-02T00:00:01Z"),
    })
    if (statuses[1] !== 429) expect(rows[1]?.responseStatus).toBeNull()
  })
}

const refusals = [
  {
    name: "known upstream",
    message: "property 'reasoning' is unsupported",
    errorClass: "groq:unsupported-field",
  },
  { name: "generic upstream", message: "value must be a string", errorClass: null },
  { name: "local malformed JSON", message: null, errorClass: "InvalidRequestError" },
]

test.each(refusals)(
  "$name 400 settles once with its own refusal class",
  async ({ message, errorClass }) => {
    const rows: UsageRecord[] = []
    const terminals: UsageRequestTerminal[] = []
    const upstreamModel = "llama-3.3-70b-versatile"
    const upstream = mockUpstream([
      () => jsonResponse(400, { error: { type: "invalid_request_error", message } }),
    ])
    const dispatcher = createDispatcher({
      catalog: catalog([
        account("a", { provider: "groq", modelAliases: { friendly: upstreamModel } }),
      ]),
      cipher: cipher(),
      health: createHealthStore(),
      usage: {
        record: (event) => void rows.push(event),
        recordTerminal: (event) => void terminals.push(event),
      },
      fetch: upstream.fetch,
    })
    const local = message === null
    const response = await dispatcher
      .dispatch({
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
          body: local
            ? '{"model":"friendly",'
            : JSON.stringify({
                model: "friendly",
                messages: [{ role: "user", content: "offline" }],
              }),
        }),
      })
      .catch((error: unknown) => toErrorResponse(error, "openai-chat"))

    expect(response.status).toBe(400)
    expect(upstream.calls).toHaveLength(local ? 0 : 1)
    if (!local) {
      if (!(response instanceof Response)) throw new Error("expected a relayed upstream Response")
      expect(response.headers.get("x-router-attempts")).toBe("1")
      expect(response.headers.get("x-router-served-model")).toBe(upstreamModel)
      expect(await response.json()).toMatchObject({ error: { message } })
    }
    expect(rows).toHaveLength(1)
    expect(terminals).toHaveLength(1)
    expect(terminals[0]).toMatchObject({
      errorClass,
      attributionKind: local ? "unstarted" : "winning-attempt",
      winnerEventId: local ? null : rows[0]?.eventId,
      accountId: local ? null : "a",
      provider: local ? null : "groq",
      ...(local ? {} : { model: "friendly", upstreamModel }),
      outcome: "client_error",
      httpStatus: local ? null : 400,
      responseStatus: 400,
    })
    expect(rows[0]).toMatchObject({
      errorClass,
      tokensIn: null,
      tokensOut: null,
      costEstimate: null,
      costBasis: "unknown",
    })
  },
)

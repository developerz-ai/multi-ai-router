import { expect, test } from "bun:test"
import { createDispatcher, createHealthStore } from "../../../src/services/dataplane"
import { account, catalog, cipher, jsonResponse, mockUpstream } from "./fixtures"

/** Which account the chain asks again, end to end: the one that gave the last answer. */
const answers = {
  busy: () => jsonResponse(529, { type: "error", error: { type: "overloaded_error" } }),
  drained: () => jsonResponse(402, { type: "error", error: { type: "billing_error" } }),
  dropped: () => new Response("reset before headers", { status: 503 }),
  served: () => jsonResponse(200, { type: "message", content: [{ type: "text", text: "ok" }] }),
}

async function asked(overloadRetries: number, script: readonly (keyof typeof answers)[]) {
  const upstream = mockUpstream(script.map((name) => answers[name]))
  const dispatcher = createDispatcher({
    catalog: catalog([
      account("a", { snapshot: { priority: 0 } }),
      account("b", { snapshot: { priority: 1 } }),
    ]),
    cipher: cipher(),
    health: createHealthStore({ jitter: () => 0 }),
    usage: { record: () => {} },
    options: {
      selection: { unpooledPolicy: "priority-failover" },
      failover: {
        overloadRetries,
        overloadRetryBaseMs: 0,
        connectionRetries: 1,
        connectionRetryMs: 0,
        gatewayRetryWithinMs: 60_000,
      },
    },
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
      body: JSON.stringify({ model: "claude", max_tokens: 1, messages: [] }),
    }),
  })
  await response.text()
  return {
    status: response.status,
    accounts: upstream.calls.map((call) => call.headers.get("x-api-key")),
  }
}

test("a connection dropped on an overload retry goes back to that account, not the drained one", async () => {
  expect(await asked(1, ["busy", "drained", "dropped", "served"])).toEqual({
    status: 200,
    accounts: ["sk-a", "sk-b", "sk-a", "sk-a"],
  })
})

test("a connection dropped behind a busy account is asked again when no overload retry is left", async () => {
  expect(await asked(0, ["busy", "dropped", "served"])).toEqual({
    status: 200,
    accounts: ["sk-a", "sk-b", "sk-b"],
  })
})

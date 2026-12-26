import { describe, expect, test } from "bun:test"
import { createSdkConcurrency, createSdkInvoker, type SdkInvocation } from "../../src/providers"
import { subscriptionAccount } from "../unit/dataplane/fixtures"
import { bearer, harness, post, settle } from "./harness"

/**
 * The Agent-SDK half of developerz-ai/multi-ai-router#508. `invocationFailure` is where an
 * Agent-SDK refusal enters the chain, and it used to drop the classifier token, so the request wall
 * answered `error.router.signal: null` on this transport; and its `529` rule was `server-error`, an
 * envelope-less `529` where an HTTP driver's overload answers `503 upstream_overloaded`.
 */

type Failure = { readonly result: string | readonly string[] } | "structured"

/** A list answers one sentence per account asked, in order. */
function fleetAnswering(failure: Failure) {
  let asked = 0
  const real = createSdkInvoker({
    concurrency: createSdkConcurrency({ global: 4, perAccount: 1 }),
    resolveCli: () => ({ ok: true, source: "env_override", path: "/offline/claude", bytes: 1 }),
    runQuery: ({ prompt }) => {
      const turn = asked++
      void (async () => {
        for await (const _ of prompt) {
        }
      })()
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "system", subtype: "init", session_id: "sess_1" }
          yield {
            type: "assistant",
            uuid: "uuid-1",
            parent_tool_use_id: null,
            message: { role: "assistant", content: [] },
          }
          if (failure === "structured") return
          const result = typeof failure.result === "string" ? failure.result : failure.result[turn]
          yield { type: "result", subtype: "success", is_error: true, result }
        },
      }
    },
  })
  return (invocation: SdkInvocation): Promise<Response> => real(invocation)
}

function router(failure: Failure, accounts = 1) {
  return harness({
    accounts: Array.from({ length: accounts }, (_, index) =>
      subscriptionAccount(`sub-${index}`, { snapshot: { priority: index } }),
    ),
    responses: [],
    maxAttempts: 3,
    failover: { overloadRetries: 0 },
    selection: { unpooledPolicy: "priority-failover" },
    invokeSdk: fleetAnswering(failure),
  })
}

const ask = async (h: ReturnType<typeof router>, extra: Record<string, unknown> = {}) => {
  const response = await h.app.request(
    "/v1/messages",
    post(
      JSON.stringify({
        model: "claude-opus-5",
        max_tokens: 64,
        messages: [{ role: "user", content: "hello" }],
        ...extra,
      }),
      bearer(),
    ),
  )
  await settle()
  const body = (await response.json()) as { error: { message: string; router: unknown } }
  return { response, error: body.error }
}

describe("an Agent-SDK overloaded failure", () => {
  test("answers 503 upstream_overloaded and leaves the breaker active", async () => {
    const h = router({ result: "API Error: 529 overloaded_error: Overloaded" })
    const { response, error } = await ask(h)
    expect(response.status).toBe(503)
    expect(error.message).toBe("upstream overloaded (claude-sdk:overloaded)")
    expect(error.router).toMatchObject({
      wall: "clock",
      scope: "account",
      signal: "claude-sdk:overloaded",
      retryable: true,
      reset_at: null,
    })
    expect(response.headers.get("retry-after")).not.toBeNull()
    expect(h.health.stateOf("sub-0").breaker.status).toBe("active")
  })
})

describe("an Agent-SDK chain that ends as the request wall names its signal", () => {
  for (const [name, signal, extra] of [
    [
      "structured output",
      "claude-sdk:structured-output-unsupported",
      { output_config: { format: { type: "json_schema", schema: { type: "object" } } } },
    ],
    [
      "a server tool",
      "claude-sdk:server-tool-unsupported",
      { tools: [{ type: "web_search_20250305", name: "web_search" }] },
    ],
  ] as const) {
    test(`${name} the transport cannot carry`, async () => {
      const h = router("structured")
      const { response, error } = await ask(h, extra)
      expect(response.status).toBe(400)
      expect(response.headers.get("retry-after")).toBeNull()
      expect(error.router).toMatchObject({
        wall: "request",
        scope: "request",
        signal,
        retryable: false,
        reset_at: null,
        retry_after_s: null,
      })
    })
  }

  test("the permanent extra-usage refusal", async () => {
    const h = router({
      result:
        "Third-party apps now draw from your extra usage, not your plan limits. Add more at claude.ai/settings/usage",
    })
    const { response, error } = await ask(h)
    expect(response.status).toBe(400)
    expect(error.router).toMatchObject({
      wall: "request",
      signal: "claude-sdk:extra-usage-gated",
      retryable: false,
      retry_after_s: null,
    })
    expect(h.health.stateOf("sub-0").breaker.status).toBe("active")
  })

  // Prod 2026-12-26: read as two different conditions, one body cooled the first account and ended as
  // a retryable `429 quota_exhausted` naming the extended-context variant it never asked for.
  test("one body metered against Extra Usage by two accounts, each in its own words", async () => {
    const h = router(
      {
        result: [
          "API Error: 400 You're out of extra usage. Ask your workspace admin to add more so you can keep going.",
          "API Error: 400 Third-party apps now draw from your extra usage, not your plan limits. Add more at claude.ai/settings/usage and keep going.",
        ],
      },
      2,
    )
    const { response, error } = await ask(h)
    expect(response.status).toBe(400)
    expect(response.headers.get("retry-after")).toBeNull()
    expect(error.router).toMatchObject({
      wall: "request",
      scope: "request",
      signal: "claude-sdk:extra-usage-gated",
      retryable: false,
    })
    expect(h.usage.rows).toHaveLength(2)
    for (const id of ["sub-0", "sub-1"])
      expect(h.health.stateOf(id).breaker).toMatchObject({
        status: "active",
        consecutiveFailures: 0,
      })
  })
})

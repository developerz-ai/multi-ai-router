import { describe, expect, test } from "bun:test"
import type { CliResolution, SdkQueryFn } from "../../../src/providers"
import { classifySdkFailure, createSdkConcurrency, createSdkInvoker } from "../../../src/providers"
import { createFastInvoker } from "../../../src/providers/claude-fast/invoker"
import type { SdkInvocation } from "../../../src/providers/claude-sdk/invoke"
import { readSdkRequest } from "../../../src/providers/claude-sdk/request"
import { failoverKind } from "../../../src/services/dataplane/attempt"

/**
 * Claude Code declares Anthropic *server tools* (`web_search_20250305`, the advisor, …) in
 * `/v1/messages`. The Agent-SDK transport never registers or executes one — the tool allowlist
 * (CLAUDE.md non-negotiable 2) is untouched — but it used to answer them with a plain
 * `InvalidRequestError`: a `400` with no failover, although fast mode and API-key accounts relay
 * them natively. So a Claude Code session with WebSearch on failed whenever its account fell back
 * to the SDK.
 *
 * The refusal now mirrors structured output (`structured-output-refusal.test.ts`): thrown before a
 * slot is taken, classified `claude-sdk:server-tool-unsupported` — retryable, request-attributable,
 * permanent for the request — so the chain tries the next account and strikes none.
 */

const CLI: CliResolution = {
  ok: true,
  source: "platform_package",
  path: "/opt/claude/claude",
  bytes: 1,
}

function invocation(tools: readonly Record<string, unknown>[]): SdkInvocation {
  return {
    accountId: "sub-1",
    configDir: "/data/claude/sub-1",
    apiKeyId: "key",
    model: "claude-opus-5",
    body: new TextEncoder().encode(
      JSON.stringify({
        model: "claude-opus-5",
        max_tokens: 64,
        messages: [{ role: "user", content: "search the web" }],
        tools,
      }),
    ),
    signal: new AbortController().signal,
    session: { kind: "fresh", reason: "no-session" },
  }
}

function sdk() {
  let launches = 0
  const runQuery: SdkQueryFn = () => {
    launches++
    throw new Error("a server-tool turn must never launch the SDK")
  }
  const invoke = createSdkInvoker({
    concurrency: createSdkConcurrency({ global: 2, perAccount: 2 }),
    runQuery,
    resolveCli: () => CLI,
  })
  return {
    invoke,
    get launches() {
      return launches
    },
  }
}

async function refusal(run: Promise<Response>): Promise<Error> {
  const outcome = await run.then(
    (response) => response,
    (error: unknown) => error,
  )
  if (!(outcome instanceof Error))
    throw new Error("the turn launched and answered instead of refusing")
  return outcome
}

const CLIENT_TOOL = { name: "read_file", input_schema: { type: "object", properties: {} } }

const SERVER_TOOLS: readonly [string, Record<string, unknown>[]][] = [
  ["web_search_20250305", [{ type: "web_search_20250305", name: "web_search", max_uses: 5 }]],
  ["the advisor", [{ type: "advisor_20260301", name: "advisor" }]],
  ["a server tool after a client tool", [CLIENT_TOOL, { type: "web_fetch_20250910", name: "f" }]],
]

describe("server tools on the Agent-SDK transport", () => {
  for (const [name, tools] of SERVER_TOOLS) {
    test(`${name} is refused before a subprocess launches, typed and retryable`, async () => {
      const h = sdk()
      const error = await refusal(h.invoke(invocation(tools)))

      expect(h.launches).toBe(0)
      expect(error.message).toContain(`tools[${tools.length - 1}].type`)
      const { classification, clientMessage } = classifySdkFailure(error)
      expect(classification.signal).toBe("claude-sdk:server-tool-unsupported")
      expect(classification.retryable).toBe(true)
      expect(classification.requestAttributable).toBe(true)
      expect(classification.permanentForRequest).toBe(true)
      expect(classification.status).toBe(400)
      expect(failoverKind(classification.kind, classification.status)).toBe("server-error")
      expect(clientMessage).toContain("server tools")
    })
  }

  test("a fast-mode fallback carries the refusal instead of launching", async () => {
    const h = sdk()
    const fast = createFastInvoker({
      concurrency: createSdkConcurrency({ global: 2, perAccount: 2 }),
      errorMaxBytes: 4096,
      credential: async () => null,
      resolveModel: () => null,
      sdk: h.invoke,
      fetch: async () => {
        throw new Error("fast mode must not dial for an unresolved alias")
      },
    })
    const error = await refusal(fast(invocation(SERVER_TOOLS[0]?.[1] ?? [])))

    expect(h.launches).toBe(0)
    expect(classifySdkFailure(error).classification.signal).toBe(
      "claude-sdk:server-tool-unsupported",
    )
  })

  test("client tools, untyped or typed custom, still pass", () => {
    for (const tools of [[CLIENT_TOOL], [{ ...CLIENT_TOOL, type: "custom" }]]) {
      expect(readSdkRequest(invocation(tools).body).tools).toHaveLength(1)
    }
  })
})

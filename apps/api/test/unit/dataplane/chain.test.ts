import { describe, expect, test } from "bun:test"
import { NoHealthyAccountError, TranslationError } from "@multi-ai-router/core"
import { createLogger, type Logger } from "../../../src/logging/logger"
import { UpstreamAdmissionRefused } from "../../../src/providers/upstream-admission"
import {
  createHealthStore,
  planCandidates,
  SESSION_RESTART_HEADER,
} from "../../../src/services/dataplane"
import { type ChainContext, runChain } from "../../../src/services/dataplane/chain"
import type { ServableCandidate } from "../../../src/services/dataplane/plan"
import { createRuntime, type RuntimeInput } from "../../../src/services/dataplane/runtime"
import type { TranslatedRequestBody } from "../../../src/services/dataplane/translate-body"
import type { UsageRecord } from "../../../src/services/usage"
import { candidate } from "../routing/fixtures"
import {
  account,
  catalog,
  cipher,
  clock,
  jsonResponse,
  subscriptionAccount,
  type TestClock,
} from "./fixtures"

/**
 * Where the upstream span opens, and what that costs the one number it decides.
 *
 * `routerOverheadMs` is `totalMs - upstreamMs`, so every millisecond charged to `upstreamMs` is a
 * millisecond subtracted from the router's own budget. The chain therefore has to be exact about
 * *when this attempt started waiting*: it starts when the transport is handed the request, not when
 * the attempt began. Between those two points the router **works** — it converts the client's body
 * for a translated candidate, rewrites the model for a renamed one, and reads the account's
 * credential — and none of that is a wait.
 *
 * Getting it wrong is invisible in every other test, because it does not change a status, a body, a
 * header, or a row's existence. It changes one integer, in the direction that makes the router look
 * faster than it is. So the clock here is driven by hand and the conversion is *made* expensive:
 * these assert exact millisecond attribution, not an ordering.
 *
 * `../../integration/overhead.test.ts` is the other half — the drain of a live stream is a wait, and
 * has to land on the other side of the same subtraction.
 */

const TRANSLATE_MS = 30
const UPSTREAM_MS = 400
const DECRYPT_MS = 12
const SLOT_WAIT_MS = 800

const CRYPTOR = cipher()

const BODY = JSON.stringify({
  model: "claude-opus-5",
  max_tokens: 64,
  messages: [{ role: "user", content: "hello" }],
})

const CHAT_REPLY = {
  id: "chatcmpl-1",
  model: "gpt-4o",
  choices: [{ index: 0, message: { role: "assistant", content: "hi" } }],
  usage: { prompt_tokens: 3, completion_tokens: 4 },
}

/**
 * A conversion that costs real time on the harness clock — the fact production has and a test
 * otherwise cannot, since `bodyFor` is the only router work inside the window under test.
 */
function costlyTranslation(testClock: TestClock, ms: number): TranslatedRequestBody {
  return {
    includeUsage: () => false,
    clientStreams: () => false,
    structuredOutput: () => false,
    promptCacheKey: () => undefined,
    surfaceDropped: () => [],
    bodyFor: () => {
      testClock.advance(ms)
      return new TextEncoder().encode(JSON.stringify({ model: "gpt-4o", messages: [] }))
    },
  }
}

interface Chain {
  context: ChainContext
  readonly rows: readonly UsageRecord[]
}

/**
 * One anthropic-speaking client against one openai-chat account: the chain's translate path, built
 * through the real planner so the candidate carries the driver, URL, and translation pair a
 * deployment would give it.
 */
function chain(options: {
  readonly clock: TestClock
  readonly translated: TranslatedRequestBody
  readonly call: (request: Request) => Promise<Response>
  readonly decrypt?: (value: string) => string
  readonly log?: Logger
}): Chain {
  const upstream = account("or-1", { provider: "openrouter", apiKey: "sk-or", cipher: CRYPTOR })
  const plan = planCandidates(
    [candidate(upstream.snapshot)],
    catalog([upstream]),
    "anthropic",
    "messages",
  )
  const rows: UsageRecord[] = []

  const runtime = createRuntime({
    health: createHealthStore({ jitter: () => 0 }),
    cipher: options.decrypt === undefined ? CRYPTOR : { decrypt: options.decrypt },
    call: options.call,
    sessionKeySource: "fingerprint",
    clock: options.clock,
    timeoutMs: 30_000,
    record: (row) => void rows.push(row),
    correlationId: "11111111-1111-4111-8111-111111111111",
    clientRequestId: null,
    apiKeyId: "22222222-2222-4222-8222-222222222222",
    sessionKey: "session-1",
    model: "claude-opus-5",
    ingressDialect: "anthropic",
    operation: "messages",
    requestStarted: options.clock.elapsed(),
  })

  return {
    rows,
    context: {
      runtime,
      plan: plan.servable,
      request: new Request("http://router.test/v1/messages", { method: "POST", body: BODY }),
      bodyBytes: new TextEncoder().encode(BODY),
      modelSpan: null,
      translation: { created: 0, model: "claude-opus-5", fallbackId: "msg_test" },
      translated: options.translated,
      failover: undefined,
      log: options.log,
    },
  }
}

/** A logger whose lines a test can read back, exactly as they would be written. */
function capturedLogger(): { readonly log: Logger; readonly lines: Record<string, unknown>[] } {
  const lines: Record<string, unknown>[] = []
  const log = createLogger({
    level: "debug",
    write: (line) => void lines.push(JSON.parse(line) as Record<string, unknown>),
  })
  return { log, lines }
}

/** An upstream that charges the clock for its own time before answering, exactly as one does. */
function answersAfter(testClock: TestClock, ms: number, make: () => Response) {
  return (): Promise<Response> => {
    testClock.advance(ms)
    return Promise.resolve(make())
  }
}

describe("the upstream span opens when the transport is called, not when the attempt is", () => {
  test("a successful attempt charges the conversion to the router and the wait to the upstream", async () => {
    const testClock = clock()
    const it = chain({
      clock: testClock,
      translated: costlyTranslation(testClock, TRANSLATE_MS),
      call: answersAfter(testClock, UPSTREAM_MS, () => jsonResponse(200, CHAT_REPLY)),
    })

    await (await runChain(it.context)).text()

    const row = it.rows[0]
    expect(row?.outcome).toBe("success")
    expect(row?.egressMode).toBe("translate")
    // The attempt's wall time is both halves; only one of them is the router's.
    expect(row?.latencyMs).toBe(TRANSLATE_MS + UPSTREAM_MS)
    expect(row?.routerOverheadMs).toBe(TRANSLATE_MS)
  })

  test("a failed attempt is measured the same way — the row changes, the subtraction does not", async () => {
    const testClock = clock()
    const it = chain({
      clock: testClock,
      translated: costlyTranslation(testClock, TRANSLATE_MS),
      call: answersAfter(testClock, UPSTREAM_MS, () => jsonResponse(500, { error: "nope" })),
    })

    // The upstream answered, so its own answer is what the client gets — relayed, not thrown.
    expect((await runChain(it.context)).status).toBe(500)

    const row = it.rows[0]
    expect(row?.outcome).toBe("upstream_error")
    expect(row?.routerOverheadMs).toBe(TRANSLATE_MS)
  })

  test("an attempt that never reached a transport charges nothing to the upstream", async () => {
    const testClock = clock()
    const it = chain({
      clock: testClock,
      translated: costlyTranslation(testClock, TRANSLATE_MS),
      call: () => Promise.reject(new Error("the upstream must never be called")),
      // A credential the router cannot read. Both transports answer their own transport failures
      // with an outcome, so a throw out of the dispatch happened before a byte was sent — and the
      // time it took is the router's, however it is spent.
      decrypt: () => {
        testClock.advance(DECRYPT_MS)
        throw new Error("credential envelope rejected")
      },
    })

    await expect(runChain(it.context)).rejects.toMatchObject({ status: 503 })

    const row = it.rows[0]
    expect(row?.outcome).toBe("no_healthy_account")
    expect(row?.accountId).toBeNull()
    expect(row?.provider).toBeNull()
    expect(row?.httpStatus).toBeNull()
    // Direct chain fixture has no ingress accounting finalizer to stamp the client status.
    expect(row?.responseStatus).toBeNull()
    expect(row?.latencyMs).toBe(TRANSLATE_MS + DECRYPT_MS)
    expect(row?.routerOverheadMs).toBe(TRANSLATE_MS + DECRYPT_MS)
    expect(it.context.runtime.health.stateOf("or-1").breaker.consecutiveFailures).toBe(0)
    expect(it.context.runtime.health.stateOf("or-1").inFlight).toBe(0)
  })

  test("a body with no faithful conversion charges its refusal to the router", async () => {
    const testClock = clock()
    const it = chain({
      clock: testClock,
      translated: {
        includeUsage: () => false,
        clientStreams: () => false,
        structuredOutput: () => false,
        promptCacheKey: () => undefined,
        surfaceDropped: () => [],
        bodyFor: () => {
          testClock.advance(TRANSLATE_MS)
          throw new TranslationError("no representation")
        },
      },
      call: () => Promise.reject(new Error("the upstream must never be called")),
    })

    await expect(runChain(it.context)).rejects.toThrow()

    const row = it.rows[0]
    expect(row?.outcome).toBe("client_error")
    expect(row?.routerOverheadMs).toBe(TRANSLATE_MS)
  })
})

describe("a chain whose only attempt hit its deadline answers 504, not the empty-pool 503", () => {
  test("the timeout is the verdict the client hears", async () => {
    const testClock = clock()
    const it = chain({
      clock: testClock,
      translated: costlyTranslation(testClock, TRANSLATE_MS),
      call: () => {
        const error = new Error("deadline")
        error.name = "TimeoutError"
        return Promise.reject(error)
      },
    })

    await expect(runChain(it.context)).rejects.toMatchObject({
      code: "upstream_timeout",
      status: 504,
    })
    expect(it.rows[0]?.outcome).toBe("upstream_timeout")
  })
})

/**
 * What the failed-attempt line says. Production read `status 502 failureKind server-error` and
 * nothing else while a Claude-subscription pool failed every request; the classifier's signal and
 * the upstream's own complaint are what an operator needs, scrubbed and bounded.
 */
describe("the failed-attempt log line names the why", () => {
  test("carries the classifier's signal, the router's sentence, and the upstream's words", async () => {
    const testClock = clock()
    const { log, lines } = capturedLogger()
    const it = chain({
      clock: testClock,
      log,
      translated: costlyTranslation(testClock, 0),
      call: answersAfter(testClock, 1, () =>
        jsonResponse(401, { error: { message: "key sk-live-abcdefghijklmnop was rejected" } }),
      ),
    })

    await expect(runChain(it.context)).rejects.toMatchObject({ code: "upstream_auth_failed" })

    const line = lines.find((entry) => entry.msg === "upstream attempt failed")
    expect(line).toBeDefined()
    expect(line?.failureKind).toBe("auth")
    expect(typeof line?.signal).toBe("string")
    expect(typeof line?.reason).toBe("string")
    expect(line?.upstreamMessage).toContain("was rejected")
    // The redactor is the only thing between an upstream's echo and the log.
    expect(JSON.stringify(line)).not.toContain("sk-live-abcdefghijklmnop")
  })

  test("the upstream's words are bounded by the configured ceiling", async () => {
    const testClock = clock()
    const { log, lines } = capturedLogger()
    const it = chain({
      clock: testClock,
      log,
      translated: costlyTranslation(testClock, 0),
      call: answersAfter(testClock, 1, () =>
        jsonResponse(401, { error: { message: "x".repeat(2_000) } }),
      ),
    })
    it.context = { ...it.context, reasonMaxChars: 40 }

    await expect(runChain(it.context)).rejects.toThrow()

    const line = lines.find((entry) => entry.msg === "upstream attempt failed")
    expect(String(line?.upstreamMessage).length).toBeLessThanOrEqual(40)
  })
})

/**
 * The mid-chain half of "surfaced, never silently truncated" (`session-restart.ts`): failover off
 * the account a session is bound to answers from a fresh upstream session, and the response says so.
 */
describe("leaving a bound account mid-chain is surfaced", () => {
  function mixedChain(options: {
    readonly boundAccountId?: string
    readonly clock?: TestClock
    readonly invokeSdk?: RuntimeInput["invokeSdk"]
  }): {
    readonly context: ChainContext
    readonly rows: readonly UsageRecord[]
  } {
    const testClock = options.clock ?? clock()
    const sub = subscriptionAccount("sub")
    const api = account("api-1", { provider: "anthropic-api", cipher: CRYPTOR })
    const plan = planCandidates(
      [candidate(sub.snapshot, 0), candidate(api.snapshot, 1)],
      catalog([sub, api]),
      "anthropic",
      "messages",
    )
    const rows: UsageRecord[] = []

    const runtime = createRuntime({
      health: createHealthStore({ jitter: () => 0 }),
      cipher: CRYPTOR,
      // HTTP answers after the started subscription attempt fails.
      call: () => Promise.resolve(jsonResponse(200, { type: "message", content: [] })),
      // This fixture represents an actual provider failure after a physical SDK start.
      invokeSdk:
        options.invokeSdk ??
        (async (input) => {
          input.beforeUpstreamStart?.()
          input.onUpstreamStarted?.()
          throw new Error("offline provider subprocess crashed after start")
        }),
      sessionKeySource: "header",
      clock: testClock,
      timeoutMs: 30_000,
      record: (row) => void rows.push(row),
      correlationId: "11111111-1111-4111-8111-111111111111",
      clientRequestId: null,
      apiKeyId: "22222222-2222-4222-8222-222222222222",
      sessionKey: "session-1",
      model: "claude-opus-5",
      ingressDialect: "anthropic",
      operation: "messages",
      requestStarted: testClock.elapsed(),
    })

    return {
      rows,
      context: {
        runtime,
        plan: plan.servable,
        request: new Request("http://router.test/v1/messages", { method: "POST", body: BODY }),
        bodyBytes: new TextEncoder().encode(BODY),
        modelSpan: null,
        translation: { created: 0, model: "claude-opus-5", fallbackId: "msg_test" },
        translated: {
          includeUsage: () => false,
          clientStreams: () => false,
          structuredOutput: () => false,
          promptCacheKey: () => undefined,
          surfaceDropped: () => [],
          bodyFor: () => new TextEncoder().encode(BODY),
        },
        failover:
          options.boundAccountId === undefined
            ? undefined
            : { boundAccountId: options.boundAccountId },
        log: undefined,
      },
    }
  }

  test("the hop off a bound subscription account stamps the session-restart header", async () => {
    const it = mixedChain({ boundAccountId: "sub" })
    const response = await runChain(it.context)

    expect(response.status).toBe(200)
    expect(response.headers.get(SESSION_RESTART_HEADER)).toBe("failover")
    // Both attempts still wrote their rows — the failed subscription one included. The success
    // row settles at the last relayed byte, so the body is drained first.
    await response.text()
    expect(it.rows).toHaveLength(2)
  })

  test("the same hop with no binding in play stamps nothing", async () => {
    const it = mixedChain({})
    const response = await runChain(it.context)

    expect(response.status).toBe(200)
    expect(response.headers.get(SESSION_RESTART_HEADER)).toBeNull()
  })

  // Refused admission or failed preparation: neither started, and both had waited for a slot first.
  test.each([
    ["is refused admission", () => new UpstreamAdmissionRefused()],
    ["cannot be prepared", () => new NoHealthyAccountError("no config directory")],
  ])(
    "a subscription turn that waited for a slot and then %s was a wait, not work",
    async (_, error) => {
      const testClock = clock()
      const it = mixedChain({
        clock: testClock,
        invokeSdk: async () => {
          testClock.advance(SLOT_WAIT_MS)
          throw error()
        },
      })
      await (await runChain(it.context)).text()

      expect(it.rows).toHaveLength(1)
      expect(it.rows[0]).toMatchObject({ accountId: "api-1", routerOverheadMs: 0 })
    },
  )
})

describe("an attempt that throws after the upstream answered (02.7)", () => {
  test("is attributed to its account, struck on the breaker, and failed over", async () => {
    const testClock = clock()
    const drifted = account("drifted", { provider: "openrouter", apiKey: "sk-a", cipher: CRYPTOR })
    const healthy = account("healthy", { provider: "openrouter", apiKey: "sk-b", cipher: CRYPTOR })
    const plan = planCandidates(
      [candidate(drifted.snapshot), candidate(healthy.snapshot)],
      catalog([drifted, healthy]),
      "anthropic",
      "messages",
    )
    // Provider drift: the driver meets a header shape it did not expect, after a real `200`.
    const servable = plan.servable.map(
      (entry): ServableCandidate =>
        entry.kind === "http" && entry.account.id === "drifted"
          ? {
              ...entry,
              driver: {
                ...entry.driver,
                parseRateLimit: () => {
                  throw new TypeError("unexpected header shape")
                },
              },
            }
          : entry,
    )
    const rows: UsageRecord[] = []
    const health = createHealthStore({ jitter: () => 0 })
    const runtime = createRuntime({
      health,
      cipher: CRYPTOR,
      call: async () => jsonResponse(200, CHAT_REPLY),
      sessionKeySource: "fingerprint",
      clock: testClock,
      timeoutMs: 30_000,
      record: (row) => void rows.push(row),
      correlationId: "11111111-1111-4111-8111-111111111111",
      clientRequestId: null,
      apiKeyId: "22222222-2222-4222-8222-222222222222",
      sessionKey: "session-1",
      model: "claude-opus-5",
      ingressDialect: "anthropic",
      operation: "messages",
      requestStarted: testClock.elapsed(),
    })

    const response = await runChain({
      runtime,
      plan: servable,
      request: new Request("http://router.test/v1/messages", { method: "POST", body: BODY }),
      bodyBytes: new TextEncoder().encode(BODY),
      modelSpan: null,
      translation: { created: 0, model: "claude-opus-5", fallbackId: "msg_test" },
      translated: costlyTranslation(testClock, 0),
      failover: undefined,
      log: undefined,
    })
    await response.text()

    expect(response.status).toBe(200)
    expect(rows[0]).toMatchObject({
      accountId: "drifted",
      outcome: "upstream_error",
      errorClass: "TypeError",
    })
    expect(rows.at(-1)).toMatchObject({ accountId: "healthy", outcome: "success" })
    expect(health.stateOf("drifted").breaker.consecutiveFailures).toBe(1)
    expect(health.stateOf("drifted").inFlight).toBe(0)
  })
})

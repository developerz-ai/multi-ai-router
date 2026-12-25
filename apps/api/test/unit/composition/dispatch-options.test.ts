import { describe, expect, test } from "bun:test"
import { dispatchOptionsFromEnv } from "../../../src/composition/dispatch-options"
import { EnvValidationError, parseEnv } from "../../../src/config/env"
import { priceCeilingFor } from "../../../src/services/dataplane/price-ceiling"

/**
 * Parsed env -> dispatcher behavior, without booting a server.
 *
 * The integration harness builds its dispatcher with stubs and never crosses this line, so until
 * this file existed nothing asserted that `ROUTING_BOUND_ACCOUNT_COOLING_DOWN` — or any of its
 * siblings — actually reached selection. `ROUTING_FAILURE_THRESHOLD` was once parsed at boot and
 * read by nothing; this is the regression gate against the same shape here.
 */

const ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64")

const base: Record<string, string | undefined> = {
  DATABASE_URL: "postgres://router:router@postgres:5432/router",
  ADMIN_OIDC_ISSUER_URL: "https://sso.test",
  ADMIN_OIDC_CLIENT_ID: "multi-ai-router-test",
  ADMIN_OIDC_REDIRECT_URI: "https://router.test/api/admin/auth/oidc/callback",
  ADMIN_OIDC_ADMIN_EMAIL: "admin@test",
  ENCRYPTION_KEY,
}

describe("dispatchOptionsFromEnv", () => {
  test("the default env dispatches with fail-mode bindings and the documented defaults", () => {
    const options = dispatchOptionsFromEnv(parseEnv(base))

    expect(options.selection?.boundAccountCoolingDown).toBe("fail")
    // Absent by default: the routing layer reads no ceiling as "every eligible account", and this
    // file must not invent a pool size for it.
    expect(options.failover?.maxAttempts).toBeUndefined()
    expect(options.upstreamTimeoutMs).toBe(600_000)
    expect(options.translation?.defaultMaxTokens).toBe(4_096)
    // Unset env still dispatches the documented default: the env layer owns it
    // (ROUTING_UNKNOWN_RESET_RETRY_AFTER_SECONDS ?? 30), so the value the router
    // runs with is visible in one place rather than falling through to a
    // routing-layer constant.
    expect(options.selection?.unknownResetRetryAfterSeconds).toBe(30)
  })

  test("the gate wait budget reaches the dispatcher: 60 s by default, CLAUDE_SDK_QUEUE_WAIT_MS when set", () => {
    expect(dispatchOptionsFromEnv(parseEnv(base)).claudeQueueWaitMs).toBe(60_000)
    expect(
      dispatchOptionsFromEnv(parseEnv({ ...base, CLAUDE_SDK_QUEUE_WAIT_MS: "1234" }))
        .claudeQueueWaitMs,
    ).toBe(1234)
  })

  test("the reported-reset ceiling reaches what a client is told, not only the hold", () => {
    expect(dispatchOptionsFromEnv(parseEnv(base)).maxReportedResetSeconds).toBe(691_200)
    const env = parseEnv({ ...base, ROUTING_MAX_REPORTED_RESET_SECONDS: "3600" })
    expect(dispatchOptionsFromEnv(env).maxReportedResetSeconds).toBe(3_600)
  })

  test("what a conversation's last turn may hold reaches translation, and 0 keeps nothing", () => {
    const reuse = (extra: Record<string, string>) =>
      dispatchOptionsFromEnv(parseEnv({ ...base, ...extra })).translation?.reuse

    expect(reuse({})).toEqual({ maxBytes: 67_108_864, idleMs: 600_000 })
    expect(
      reuse({ TRANSLATION_REUSE_MAX_BYTES: "1024", TRANSLATION_REUSE_IDLE_SECONDS: "5" }),
    ).toEqual({ maxBytes: 1_024, idleMs: 5_000 })
    expect(reuse({ TRANSLATION_REUSE_MAX_BYTES: "0" })).toBeUndefined()
  })

  test("the dropped-connection retry reaches the chain, its gateway bound included", () => {
    expect(dispatchOptionsFromEnv(parseEnv(base)).failover).toMatchObject({
      connectionRetries: 1,
      connectionRetryMs: 250,
      gatewayRetryWithinMs: 3_000,
    })
    const off = parseEnv({ ...base, ROUTING_GATEWAY_RETRY_WITHIN_MS: "0" })
    expect(dispatchOptionsFromEnv(off).failover?.gatewayRetryWithinMs).toBe(0)
  })

  test("ROUTING_BOUND_ACCOUNT_COOLING_DOWN=rebind reaches selection", () => {
    const options = dispatchOptionsFromEnv(
      parseEnv({ ...base, ROUTING_BOUND_ACCOUNT_COOLING_DOWN: "rebind" }),
    )

    expect(options.selection?.boundAccountCoolingDown).toBe("rebind")
  })

  test("session carry reaches selection: on by default, off with CLAUDE_SDK_SESSION_CARRY=false", () => {
    expect(dispatchOptionsFromEnv(parseEnv(base)).selection?.carryBoundSessions).toBe(true)
    expect(
      dispatchOptionsFromEnv(parseEnv({ ...base, CLAUDE_SDK_SESSION_CARRY: "false" })).selection
        ?.carryBoundSessions,
    ).toBe(false)
  })

  test("the operator's failover numbers reach the dispatcher", () => {
    const options = dispatchOptionsFromEnv(
      parseEnv({
        ...base,
        ROUTING_MAX_ATTEMPTS: "5",
        UPSTREAM_TIMEOUT_MS: "120000",
        MAX_REQUEST_BODY_BYTES: "1048576",
      }),
    )

    expect(options.failover?.maxAttempts).toBe(5)
    expect(options.upstreamTimeoutMs).toBe(120_000)
    expect(options.body?.maxBytes).toBe(1_048_576)
  })

  describe("the OpenRouter price ceiling", () => {
    const DEV = "11111111-1111-4111-8111-111111111111"
    const APP = "22222222-2222-4222-8222-222222222222"
    const capped = {
      ...base,
      OPENROUTER_MAX_PRICE_KEYS: ` ${DEV} ,`,
      OPENROUTER_MAX_PRICE_PROMPT: "1",
      OPENROUTER_MAX_PRICE_COMPLETION: "5",
    }

    test("unset is today's behaviour: no rule reaches any request", () => {
      const options = dispatchOptionsFromEnv(parseEnv(base))
      expect(priceCeilingFor(options.priceCeiling, { id: DEV })).toBeUndefined()
    })

    test("a listed key is capped, an unlisted one is not", () => {
      const options = dispatchOptionsFromEnv(parseEnv(capped))
      expect(priceCeilingFor(options.priceCeiling, { id: DEV })).toEqual({
        prompt: 1,
        completion: 5,
      })
      expect(priceCeilingFor(options.priceCeiling, { id: APP })).toBeUndefined()
      expect(priceCeilingFor(options.priceCeiling, { id: APP, viaConnect: false })).toBeUndefined()
    })

    test("a key the console login handed out is capped unlisted, and only where a ceiling is set", () => {
      const handedOut = { id: APP, viaConnect: true }
      const on = dispatchOptionsFromEnv(parseEnv(capped))
      expect(priceCeilingFor(on.priceCeiling, handedOut)).toEqual({ prompt: 1, completion: 5 })
      const off = dispatchOptionsFromEnv(parseEnv(base))
      expect(priceCeilingFor(off.priceCeiling, handedOut)).toBeUndefined()
    })

    test("one half of the ceiling alone is a ceiling on that half", () => {
      const env = parseEnv({
        ...base,
        OPENROUTER_MAX_PRICE_KEYS: DEV,
        OPENROUTER_MAX_PRICE_PROMPT: "0.25",
      })
      expect(env.openRouterPriceCeiling?.ceiling).toEqual({ prompt: 0.25 })
      expect(
        parseEnv({ ...capped, OPENROUTER_MAX_PRICE_PROMPT: "0" }).openRouterPriceCeiling?.ceiling,
      ).toEqual({ prompt: 0, completion: 5 })
    })

    test.each([
      ["a ceiling with no key", { OPENROUTER_MAX_PRICE_PROMPT: "1" }],
      [
        "a ceiling with only blank keys",
        { OPENROUTER_MAX_PRICE_KEYS: " , ", OPENROUTER_MAX_PRICE_COMPLETION: "5" },
      ],
      ["keys with no ceiling", { OPENROUTER_MAX_PRICE_KEYS: DEV }],
    ])("%s is refused at boot", (_, extra) => {
      expect(() => parseEnv({ ...base, ...extra })).toThrow(EnvValidationError)
    })

    test.each([
      { OPENROUTER_MAX_PRICE_PROMPT: "-1" },
      { OPENROUTER_MAX_PRICE_PROMPT: "1e3" },
      { OPENROUTER_MAX_PRICE_COMPLETION: "five" },
      { OPENROUTER_MAX_PRICE_KEYS: "dev/alice" },
    ])("a malformed value is refused at boot: %p", (extra) => {
      expect(() => parseEnv({ ...capped, ...extra })).toThrow(EnvValidationError)
    })
  })
})

import { describe, expect, test } from "bun:test"
import type { ProviderId } from "@multi-ai-router/core"
import { httpDriver } from "../../../src/providers"
import { fastRefusal } from "../../../src/providers/claude-fast/response"
import { wordingOf } from "../../../src/providers/failure/wording"
import { fastestMs } from "../../support/fastest"
import { kimiQuotaBody, response } from "./fixtures"

/**
 * Sweep 101, 04.1 + 10.1. Upstream `4xx` messages echo client-chosen text — a model name, a block
 * `type` — and wording rules that read any status turned that echo into a dead balance: one request
 * parked a healthy account `exhausted`, and the chain offered it to the next account and parked that
 * too. Every echo body below is a failure case first; the genuine bodies after them still classify.
 */

function classify(provider: ProviderId, status: number, body: unknown) {
  const driver = httpDriver(provider)
  if (driver === null) throw new Error(`${provider} is not an HTTP driver`)
  return driver.classifyFailure(response(status, { body }))
}

const anthropicError = (type: string, message: string) => ({
  type: "error",
  error: { type, message },
})
const openAiError = (message: string, extra: Record<string, string> = {}) => ({
  error: { message, ...extra },
})

/**
 * Prod, developerz-ai, 2026-11-09 19:04Z..11-10 12:38Z (kimi account `80dfa451`, redacted): five
 * `upstream attempt failed status=429 failureKind=credits-exhausted
 * signal=kimi:exceeded_current_quota_error`, five parks at `exhausted`, 28 client `402`s — while the
 * account's own `seven_day` plan window read `utilization=1.000, resets_at=2026-11-12 14:31`.
 */
const kimiWeekly429 = anthropicError(
  "exceeded_current_quota_error",
  "You've reached your weekly (7-day) usage limit. Your quota will reset when the current 7-day window ends. To continue now, purchase extra usage or upgrade your plan: https://www.kimi.com/membership/subscription",
)

describe("10.1 — Kimi's weekly window on a 429 is a cooldown, never a dead balance", () => {
  test("the prod body: rate-limited, carrying the long-window re-test as an estimate", () => {
    const result = classify("kimi", 429, kimiWeekly429)

    expect(result?.kind).toBe("rate-limited")
    expect(result?.signal).toBe("kimi:usage-limit-weekly")
    expect(result?.retryable).toBe(true)
    expect(result?.rateLimit?.resetSource).toBe("estimated")
    expect(result?.rateLimit?.retryAfterSeconds).toBe(60 * 60)
  })

  test("the 5-hour phrasing under the same type is a cooldown too", () => {
    const result = classify(
      "kimi",
      429,
      anthropicError(
        "exceeded_current_quota_error",
        "You've reached your 5-hour usage limit. Your quota will reset when the current 5-hour window ends.",
      ),
    )

    expect(result?.kind).toBe("rate-limited")
    expect(result?.signal).toBe("kimi:usage-limit-5-hour")
  })

  test("the type still means a drained balance when no window sentence is present", () => {
    const result = classify("kimi", 429, kimiQuotaBody)

    expect(result?.kind).toBe("credits-exhausted")
    expect(result?.signal).toBe("kimi:exceeded_current_quota_error")
  })
})

describe("04.1 — an echoed name is never a verdict", () => {
  test("anthropic-api: 404 `model: credit balance is too low` is not a dead balance", () => {
    const result = classify(
      "anthropic-api",
      404,
      anthropicError("not_found_error", "model: credit balance is too low"),
    )

    expect(result?.kind).not.toBe("credits-exhausted")
    expect(result?.kind).toBe("invalid-request")
  })

  test("anthropic-api: a 400 quoting the phrase as a block tag is not a dead balance", () => {
    const result = classify(
      "anthropic-api",
      400,
      anthropicError(
        "invalid_request_error",
        "Input tag 'credit balance is too low' found using 'type' does not match any of the expected tags",
      ),
    )

    expect(result?.kind).toBe("invalid-request")
  })

  test("anthropic-api: the genuine spent balance still parks the key", () => {
    const result = classify(
      "anthropic-api",
      400,
      anthropicError(
        "invalid_request_error",
        "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
      ),
    )

    expect(result?.kind).toBe("credits-exhausted")
    expect(result?.signal).toBe("anthropic:credit-balance-too-low")
  })

  test("kimi: a 403 model refusal ending in balance words stays auth", () => {
    const result = classify(
      "kimi",
      403,
      anthropicError("permission_error", "You do not have access to model insufficient balance"),
    )

    expect(result?.kind).toBe("auth")
    expect(result?.signal).toBe("kimi:model-access-denied")
  })

  test("kimi: a 403 model refusal ending in limit words is not a spent window", () => {
    const result = classify(
      "kimi",
      403,
      anthropicError(
        "permission_error",
        "You do not have access to model reached your usage limit. Quota will reset",
      ),
    )

    expect(result?.kind).toBe("auth")
  })

  test("kimi: a 404 echoing limit words is a bad request, never a cooldown", () => {
    const result = classify(
      "kimi",
      404,
      anthropicError("not_found_error", "model reached your usage limit not found"),
    )

    expect(result?.kind).toBe("invalid-request")
    expect(result?.rateLimit?.resetSource).not.toBe("estimated")
  })

  for (const provider of ["groq", "xai", "openai-compatible", "anthropic-compatible"] as const) {
    test(`${provider}: 404 model-not-found echoing balance words is not a dead balance`, () => {
      for (const message of [
        "The model `insufficient balance` does not exist or you do not have access to it.",
        "The model insufficient balance does not exist",
      ]) {
        const result = classify(provider, 404, openAiError(message, { code: "model_not_found" }))
        // Groq publishes the code, so its refusal is the model's and the next account is asked.
        const kind = provider === "groq" ? "model-unsupported" : "invalid-request"
        expect({ message, kind: result?.kind }).toEqual({ message, kind })
      }
    })

    test(`${provider}: a 400 whose code names a missing model is not a dead balance`, () => {
      const result = classify(
        provider,
        400,
        openAiError("model insufficient credits not found", { code: "model_not_found" }),
      )

      expect(result?.kind).not.toBe("credits-exhausted")
    })

    test(`${provider}: genuine balance wording on a 400 still parks the account`, () => {
      const result = classify(provider, 400, openAiError("Insufficient balance on this account"))

      expect(result?.kind).toBe("credits-exhausted")
    })
  }

  for (const provider of ["deepseek", "zai"] as const) {
    test(`${provider}: a 400 quoting the model name is not a dead balance`, () => {
      const result = classify(
        provider,
        400,
        openAiError("Model 'insufficient balance' does not exist", {
          type: "invalid_request_error",
        }),
      )

      expect(result?.kind).toBe("invalid-request")
    })
  }

  test("deepseek: an unquoted echo is not anchored at the start, so it is no verdict", () => {
    const result = classify("deepseek", 400, openAiError("Model Not Exist: insufficient balance"))

    expect(result?.kind).toBe("invalid-request")
  })

  test("deepseek: the published 402 still names its signal", () => {
    const result = classify("deepseek", 402, openAiError("Insufficient Balance"))

    expect(result?.kind).toBe("credits-exhausted")
    expect(result?.signal).toBe("deepseek:insufficient-balance")
  })

  test("zai: a bare 'account balance' description is not a drained balance", () => {
    const result = classify(
      "zai",
      400,
      openAiError("Invalid parameter. Please check your account balance page for plan details."),
    )

    expect(result?.kind).toBe("invalid-request")
  })

  test("opencode-go: a 400 echoing the overload tag is not the backend being busy", () => {
    const result = classify("opencode-go", 400, openAiError("Model is unavailable: [overloaded]"))

    expect(result?.kind).toBe("model-unsupported")
  })
})

describe("10.7 — an opencode-go team key the plan does not cover needs a human, not a re-probe", () => {
  for (const message of [
    "Go Teams covers workspace members, not service accounts. Use a personal API key to call Go models.",
    "This API key belongs to the team workspace. Use a personal API key to call Go models.",
  ]) {
    test(message.slice(0, 40), () => {
      const result = classify("opencode-go", 403, openAiError(message))

      expect(result?.kind).toBe("credits-exhausted")
      expect(result?.signal).toBe("opencode-go:plan-not-entitled")
    })
  }

  test("any other Go 403 stays a rejected credential", () => {
    expect(classify("opencode-go", 403, openAiError("Invalid API key"))?.kind).toBe("auth")
  })
})

describe("10.16 — a model OpenRouter delisted fails over and strikes nothing", () => {
  test("404 `is no longer available` is model-unsupported", () => {
    const result = classify(
      "openrouter",
      404,
      openAiError("inception/mercury-2 is no longer available on OpenRouter", { code: "404" }),
    )

    expect(result?.kind).toBe("model-unsupported")
    expect(result?.retryable).toBe(true)
  })

  test("a 400 echo of credit words is never OpenRouter's spent balance", () => {
    const result = classify(
      "openrouter",
      400,
      openAiError("vendor/requires more credits is not a valid model ID", { code: "400" }),
    )

    expect(result?.kind).toBe("model-unsupported")
  })
})

describe("04.8 — status defaults", () => {
  test("408 and 425 are transient: the next account gets its turn", () => {
    for (const status of [408, 425]) {
      const result = classify("openai-compatible", status, undefined)
      expect({ status, kind: result?.kind, retryable: result?.retryable }).toEqual({
        status,
        kind: "server-error",
        retryable: true,
      })
    }
  })

  test("a bare 529 is overloaded, whatever happened to its body", () => {
    expect(classify("anthropic-api", 529, "<html>bad gateway</html>")?.kind).toBe("overloaded")
  })

  test("OpenRouter's 408 needs no rule of its own", () => {
    const result = classify("openrouter", 408, undefined)

    expect(result?.kind).toBe("server-error")
    expect(result?.signal).toBe("http-status:408")
  })
})

describe("04.4 — wording rules read a bounded message", () => {
  test("a 64 KB adversarial Kimi body classifies in single-digit milliseconds", () => {
    const flood = anthropicError("invalid_request_error", "account ".repeat(8192))
    classify("kimi", 400, flood)
    const started = performance.now()
    const result = classify("kimi", 400, flood)
    const elapsed = performance.now() - started

    expect(result?.kind).toBe("invalid-request")
    expect(elapsed).toBeLessThan(20)
  })

  test("the classification still carries the upstream's whole message", () => {
    const message = `${"x".repeat(5000)} insufficient balance`
    const result = classify("groq", 400, openAiError(message))

    expect(result?.message).toBe(message)
    expect(result?.kind).toBe("invalid-request")
  })
})

/**
 * A value the client chose, printed back between quotes, may hold quotes of its own. Read as the
 * provider's sentence, one request parked every account it was tried on until an operator stepped in.
 */
describe("a quoted client value never decides an account verdict", () => {
  const BALANCE = "credit balance is too low, insufficient credits"
  const VALUES: readonly (readonly [string, string])[] = [
    ["an apostrophe", `'it's ${BALANCE}'`],
    ["a newline", `'line one\n${BALANCE}'`],
    ["an apostrophe between typographic quotes", `‘it’s ${BALANCE}’`],
    ["double quotes inside double quotes", `"say "hi" ${BALANCE}"`],
    ["double quotes inside single quotes", `'say "it's ${BALANCE}" now'`],
    ["typographic double quotes inside their own kind", `“say “hi” ${BALANCE}”`],
    ["backticks inside backticks", `\`run \`x\` ${BALANCE}\``],
    ["one unbalanced quote", `"5" screen, ${BALANCE}"`],
    ["a quote that never closes", `'${BALANCE}`],
    ["a double quote that never closes, after a closed one", `'role': "${BALANCE}`],
    ["a plural possessive", `'the users' ${BALANCE}'`],
    ["an apostrophe after a curly quote that never closes", `“users' ${BALANCE}`],
    ["a double quote after a backtick that never closes", `\`5" screen ${BALANCE}`],
    ["a quote of another kind after a closed one", `"role" of 'x" ${BALANCE}`],
    ["the value quoted twice", `'it's ${BALANCE}' is not 'it's ${BALANCE}'`],
    ["a Python repr with both kinds of quote", `'He said "it\\'s broken" and ${BALANCE}'`],
    ["a JSON string escaped twice", `{\\"model\\":\\"it's ${BALANCE}\\"}`],
    ["a value longer than the cap", `'${"word ".repeat(300)}${BALANCE} ${"word ".repeat(300)}'`],
    ["a possessive in a value the cap cuts", `'the users' ${BALANCE} ${"word ".repeat(500)}'`],
    ["a value the cap cuts after a closed one", `'role': 'it's ${BALANCE} ${"word ".repeat(500)}'`],
  ]

  test.each(VALUES)("%s", (_, value) => {
    const message = `messages.0.content: Invalid value: ${value}`

    expect(wordingOf(message)).not.toMatch(/credit/)
    for (const [provider, body] of [
      ["anthropic-api", anthropicError("invalid_request_error", message)],
      ["openai-compatible", openAiError(message)],
      ["together", openAiError(message, { type: "BadRequestError" })],
      ["xai", openAiError(message)],
    ] as const) {
      const result = classify(provider, 400, body)
      expect(result?.kind).toBe("invalid-request")
      expect(result?.message).toBe(message)
    }
    const fast = fastRefusal(
      new Response(null, { status: 400 }),
      JSON.stringify(anthropicError("invalid_request_error", message)),
    )
    expect(fast.failure.classification.kind).toBe("invalid-request")
  })
})

test("a quoted value never sets a reset either", () => {
  const zai = classify("zai", 500, openAiError("failed on 'it's resets at 2099-01-01 00:00:00'"))
  expect(zai?.rateLimit).toBeNull()

  const spent = classify(
    "anthropic-api",
    429,
    anthropicError(
      "rate_limit_error",
      'You have reached your API usage limits: "You will regain access on 2126-09-01 at 00:00 UTC"',
    ),
  )
  expect(spent?.signal).toBe("anthropic:spend-limit")
  expect(spent?.rateLimit?.resetsAt).toBeUndefined()

  const quoted = "no model 'it's quota exhausted. The quota will reset at 11-20 00:00:00 UTC.'"
  const compatible = httpDriver("openai-compatible")?.classifyFailure(
    response(429, {
      body: openAiError(quoted),
      headers: { date: "Thu, 19 Nov 2026 00:00:00 GMT" },
    }),
  )
  expect(compatible?.signal).toBe("http-status:429")
  expect(compatible?.rateLimit?.resetsAt).toBeUndefined()
})

/** The other half: a provider's own sentence still decides, with a quoted value before or after it. */
describe("the provider's own wording around a quoted value still decides", () => {
  test.each([
    ["openai-compatible", 400, "Insufficient credits for model 'x'.", "credits-exhausted"],
    ["openai-compatible", 402, "Key 'my team's key' has insufficient balance", "credits-exhausted"],
    ["gemini", 403, "Consumer 'api_key:x' has been suspended.", "credits-exhausted"],
    [
      "openai-oauth",
      400,
      "The 'gpt-6' model is not supported when using Codex with a ChatGPT account.",
      "model-unsupported",
    ],
  ] as const)("%s %d: %s", (provider, status, message, kind) => {
    expect(classify(provider, status, openAiError(message))?.kind).toBe(kind)
  })

  test("Anthropic's drained balance and spent limit, on the key and on fast mode", () => {
    const drained =
      "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."
    const limit =
      "You have reached your specified API usage limits. You will regain access on 2126-09-01 at 00:00 UTC."
    const body = anthropicError("invalid_request_error", drained)
    const fast = fastRefusal(new Response(null, { status: 400 }), JSON.stringify(body))

    expect(classify("anthropic-api", 400, body)?.kind).toBe("credits-exhausted")
    expect(fast.failure.classification.kind).toBe("credits-exhausted")
    expect(
      classify("anthropic-api", 400, anthropicError("invalid_request_error", limit))?.kind,
    ).toBe("rate-limited")
  })
})

describe("wordingOf", () => {
  test("strips quoted and backticked spans, keeps apostrophes", () => {
    expect(wordingOf("You've reached the 'x' limit")).toBe("You've reached the   limit")
    for (const quoted of ['"a b"', "`c`", "“d”", "‘e’"])
      expect(wordingOf(`model ${quoted} end`)).toBe("model   end")
    expect(wordingOf("it’s the users' quota")).toBe("it’s the users' quota")
    expect(wordingOf(`the users' key "a" isn't funded`)).toBe("the users' key   isn't funded")
  })

  test("with a second quote anywhere, everything after the first is the client's", () => {
    for (const quoted of ['"a" or "b"', "“a” or 'b'", `"a", the users'`, "“a'", "'a”"])
      expect(wordingOf(`model ${quoted} end`)).toBe("model")
  })

  test("caps the text a rule reads", () => {
    expect(wordingOf("a".repeat(10_000))?.length).toBe(2048)
    expect(wordingOf(undefined)).toBeUndefined()
  })

  test("a hostile message is read in linear time", () => {
    for (const unit of [`'`, `"`, " '", "'a ", "“", "‘a", `\\"`, `x' `]) {
      const flood = unit.repeat(100_000)
      const elapsed = fastestMs(() => {
        for (let round = 0; round < 10; round += 1) wordingOf(flood)
      })
      expect(elapsed).toBeLessThan(20)
    }
  })

  test("a span the cap cuts open is dropped with it", () => {
    for (const quote of ["'", '"', "`"])
      expect(wordingOf(`input ${quote}${"x ".repeat(2000)}${quote}`)).toBe("input")
    expect(wordingOf(`You've reached ${"the ".repeat(1000)}`)).toStartWith("You've reached the the")
  })
})

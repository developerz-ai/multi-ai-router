import { describe, expect, test } from "bun:test"
import { createLogger } from "../../src/logging/logger"
import type { RoutableAccount } from "../../src/services/dataplane"
import { FREE_MODEL_RANKING } from "../../src/services/models"
import type { PoolSnapshot } from "../../src/services/routing"
import { type AccountOptions, account, jsonResponse } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, harness, post, settle } from "./harness"

/**
 * The `free` model over real HTTP: the smartest free model first, the next one when it cannot
 * answer, and every other model name untouched. The failing case comes first throughout, because the
 * fingerprint is production's: 2026-11-23, `ling-3.2-flash:free` refused 84% of 344 requests with an
 * upstream throttle while another free model on the same key would have answered.
 */

/** The nth id Kilo and OpenRouter both give away, in ranking order: the table is re-judged weekly. */
const shared = (nth: number): string => {
  const both = FREE_MODEL_RANKING.flatMap(
    ({ ids }) => ids.kilo?.filter((id) => ids.openrouter?.includes(id)) ?? [],
  )
  const id = both[nth]
  if (id === undefined) throw new Error(`the ranking has no shared free id ${nth}`)
  return id
}

const FIRST = shared(0)
const SECOND = shared(1)
const THIRD = shared(2)
/** One provider's alone, and ranked above them all. */
const NIM = "qwen/qwen4-35b-a3b"

const seat = (
  id: string,
  provider: NonNullable<AccountOptions["provider"]>,
  supportedModels: readonly string[],
  more: Partial<AccountOptions> = {},
): RoutableAccount =>
  account(id, {
    provider,
    apiKey: `sk-${id}`,
    cipher: CRYPTOR,
    baseUrl: `https://${id}.test/v1`,
    ...more,
    snapshot: { supportedModels, ...more.snapshot },
  })

const pool = (...accountIds: readonly string[]): PoolSnapshot => ({
  id: "free",
  name: "free",
  policy: "priority-failover",
  kind: "inference",
  members: accountIds.map((accountId, priority) => ({ accountId, priority })),
})

const chat = (model: string, more: Record<string, unknown> = {}) =>
  post(JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], ...more }), bearer())

const answer = (model: string) => () =>
  jsonResponse(200, {
    id: "c",
    object: "chat.completion",
    model,
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  })

const throttled = () =>
  jsonResponse(429, {
    error: {
      message: "Provider returned error",
      code: 429,
      metadata: { raw: "temporarily rate-limited upstream" },
    },
  })

const asked = (calls: readonly { readonly url: string; readonly body: string }[]) =>
  calls.map(({ url, body }) => [
    new URL(url).hostname.replace(".test", ""),
    (JSON.parse(body) as { model: string }).model,
  ])

describe("model `free`", () => {
  test("a throttled model walks to the same model elsewhere, then to the next smartest", async () => {
    const { app, upstream, usage } = harness({
      accounts: [
        seat("kilo", "kilo", [THIRD, FIRST, SECOND]),
        seat("or", "openrouter", [THIRD, FIRST, SECOND]),
      ],
      pools: [pool("kilo", "or")],
      scope: "pools",
      poolIds: ["free"],
      responses: [throttled, throttled, answer(SECOND)],
    })

    const res = await app.request("/v1/chat/completions", chat("free"))
    expect(res.status).toBe(200)
    expect(((await res.json()) as { model: string }).model).toBe(SECOND)
    await settle()

    expect(asked(upstream.calls)).toEqual([
      ["kilo", FIRST],
      ["or", FIRST],
      ["kilo", SECOND],
    ])
    // Every attempt is on the record: `free` is what was asked, `upstream_model` what was tried.
    // The number runs on across models, so the last attempt is the one that answered.
    expect(
      usage.rows.map((row) => [row.attempt, row.model, row.upstreamModel, row.outcome]),
    ).toEqual([
      [1, "free", FIRST, "quota_exhausted"],
      [2, "free", FIRST, "quota_exhausted"],
      [3, "free", SECOND, "success"],
    ])
  })

  test("a failure line names the attempt its usage row names, on every model walked", async () => {
    const lines: Record<string, unknown>[] = []
    const { app, usage } = harness({
      accounts: [seat("kilo", "kilo", [FIRST, SECOND, THIRD])],
      responses: [throttled, throttled, answer(THIRD)],
      logger: createLogger({
        level: "warn",
        write: (line) => void lines.push(JSON.parse(line) as Record<string, unknown>),
      }),
    })
    const res = await app.request("/v1/chat/completions", chat("free"))
    expect(res.status).toBe(200)
    await res.text()
    await settle()

    const logged = lines.filter((line) => line.msg === "upstream attempt failed")
    expect(logged.map((line) => line.attempt)).toEqual([1, 2])
    expect(usage.rows.map((row) => row.attempt)).toEqual([1, 2, 3])
  })

  test("a stream that breaks on a later model says how many attempts the request made", async () => {
    const { app, usage } = harness({
      accounts: [seat("kilo", "kilo", [FIRST, SECOND])],
      responses: [
        throttled,
        () => {
          let sent = false
          const body = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent) controller.error(new TypeError("socket closed"))
              else
                controller.enqueue(
                  new TextEncoder().encode(
                    `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: SECOND, choices: [{ index: 0, delta: { content: "h" }, finish_reason: null }] })}\n\n`,
                  ),
                )
              sent = true
            },
          })
          return new Response(body, { headers: { "content-type": "text/event-stream" } })
        },
      ],
    })

    const text = await (await app.request("/v1/chat/completions", chat("free"))).text()
    await settle()

    expect(text).toContain('"attempts":2')
    expect(usage.rows.map((row) => row.attempt)).toEqual([1, 2])
  })

  test("the smartest model is asked first, wherever its account sits in the pool", async () => {
    const { app, upstream } = harness({
      accounts: [seat("kilo", "kilo", [FIRST]), seat("nim", "nvidia", [NIM])],
      pools: [pool("kilo", "nim")],
      scope: "pools",
      poolIds: ["free"],
      responses: [answer(NIM)],
    })

    expect((await app.request("/v1/chat/completions", chat("free"))).status).toBe(200)
    expect(asked(upstream.calls)).toEqual([["nim", NIM]])
  })

  test("a held model is skipped by the next request, and its account still serves the rest", async () => {
    const { app, upstream } = harness({
      accounts: [seat("kilo", "kilo", [FIRST, SECOND])],
      responses: [throttled, answer(SECOND), answer(SECOND)],
    })

    await app.request("/v1/chat/completions", chat("free"))
    await settle()
    expect((await app.request("/v1/chat/completions", chat("free"))).status).toBe(200)
    expect(asked(upstream.calls)).toEqual([
      ["kilo", FIRST],
      ["kilo", SECOND],
      ["kilo", SECOND],
    ])
  })

  test("an allowance that is the account's is not walked model by model", async () => {
    const { app, upstream } = harness({
      accounts: [seat("kilo", "kilo", [FIRST, SECOND, THIRD]), seat("or", "openrouter", [THIRD])],
      pools: [pool("kilo", "or")],
      scope: "pools",
      poolIds: ["free"],
      responses: [
        () =>
          jsonResponse(429, {
            error: {
              message: "Rate limit exceeded for free models. Please try again later.",
              code: 429,
            },
          }),
        answer(THIRD),
      ],
    })

    expect((await app.request("/v1/chat/completions", chat("free"))).status).toBe(200)
    expect(asked(upstream.calls)).toEqual([
      ["kilo", FIRST],
      ["or", THIRD],
    ])
  })

  test("nothing a key pays for is ever asked, even when every free model failed", async () => {
    const { app, upstream } = harness({
      accounts: [
        seat("kilo", "kilo", [FIRST]),
        seat("or", "openrouter", [FIRST, "deepseek/deepseek-v4.1-flash"]),
        seat("compat", "openai-compatible", [], { snapshot: { supportedModels: [] } }),
        seat("renamed", "openrouter", ["anthropic/claude-opus-5.5"], {
          modelAliases: { [FIRST]: "anthropic/claude-opus-5.5" },
        }),
      ],
      pools: [pool("kilo", "or", "compat", "renamed")],
      scope: "pools",
      poolIds: ["free"],
      responses: [throttled],
    })

    const res = await app.request("/v1/chat/completions", chat("free"))
    expect(res.status).toBe(429)
    expect(asked(upstream.calls)).toEqual([
      ["kilo", FIRST],
      ["or", FIRST],
    ])
  })

  test("a request two models refuse for its own content stops there", async () => {
    const refuse = () =>
      jsonResponse(400, { error: { message: "messages: must not be empty", code: 400 } })
    const { app, upstream } = harness({
      accounts: [seat("kilo", "kilo", [FIRST, SECOND, THIRD])],
      responses: [refuse],
    })

    expect((await app.request("/v1/chat/completions", chat("free"))).status).toBe(400)
    expect(upstream.calls).toHaveLength(2)
  })

  test("a pool with nothing free answers an unserved model, not a paid reply", async () => {
    const { app, upstream } = harness({
      accounts: [seat("or", "openrouter", ["deepseek/deepseek-v4.1-flash"])],
      responses: [answer("x")],
    })

    const res = await app.request("/v1/chat/completions", chat("free"))
    expect(res.status).toBe(404)
    expect(upstream.calls).toHaveLength(0)
  })

  test("that refusal names `free`, the model the client asked for, not a ranked id", async () => {
    // Slice 17 model sweep: the 404 read `no account serves model "<the last ranked id>"`, a
    // model the client never named, so the client change it asked for was not one it could make.
    const { app } = harness({
      accounts: [seat("or", "openrouter", ["deepseek/deepseek-v4.1-flash"])],
      responses: [answer("x")],
    })

    const res = await app.request("/v1/chat/completions", chat("free"))
    const { error } = (await res.json()) as { error: { message: string } }
    expect(error.message).toContain('no account serves model "free"')
    expect(error.message).not.toContain(":free")
  })

  test("GET /v1/models/free answers what a request for it would be served", async () => {
    // Slice 17 model sweep: the probe ran an ordinary selection on the literal name, so a
    // passthrough metered account answered `200`, `billing_class: metered` — a route `free` never
    // takes — while a key reaching a free model heard `404`.
    const passthrough = seat("compat", "openai-compatible", [], {
      snapshot: { supportedModels: [] },
    })
    const reaching = harness({
      accounts: [passthrough, seat("kilo", "kilo", [FIRST])],
      responses: [answer(FIRST)],
    })
    const served = await reaching.app.request("/v1/models/free", { headers: bearer() })
    expect(served.status).toBe(200)
    expect(await served.json()).toMatchObject({
      id: "free",
      resolved_model: FIRST,
      billing_class: "free",
      billing_classes: ["free"],
    })

    const paidOnly = harness({ accounts: [passthrough], responses: [answer("x")] })
    expect((await paidOnly.app.request("/v1/models/free", { headers: bearer() })).status).toBe(404)
  })

  test("an operator's own alias for `free` is theirs", async () => {
    const { app, upstream } = harness({
      accounts: [
        seat("or", "openrouter", ["z-ai/glm-5.3"], { modelAliases: { free: "z-ai/glm-5.3" } }),
        seat("kilo", "kilo", [FIRST]),
      ],
      responses: [answer("z-ai/glm-5.3")],
    })

    expect((await app.request("/v1/chat/completions", chat("free"))).status).toBe(200)
    expect(asked(upstream.calls)).toEqual([["or", "z-ai/glm-5.3"]])
  })

  test("an alias for `free` on an account outside the key's scope does not change what `free` means for it", async () => {
    // #742: the alias check read every account in the snapshot, so an operator alias on an
    // account this key cannot reach turned `free` into an ordinary name for the key: no account
    // in its scope serves that literal name, and the request was refused.
    const options = {
      accounts: [
        seat("or", "openrouter", ["z-ai/glm-5.3"], { modelAliases: { free: "z-ai/glm-5.3" } }),
        seat("kilo", "kilo", [FIRST]),
      ],
      pools: [pool("kilo")],
      scope: "pools" as const,
      poolIds: ["free"],
      responses: [answer(FIRST)],
    }
    const { app, upstream } = harness(options)

    expect((await app.request("/v1/chat/completions", chat("free"))).status).toBe(200)
    expect(asked(upstream.calls)).toEqual([["kilo", FIRST]])

    const probe = harness(options)
    const served = await probe.app.request("/v1/models/free", { headers: bearer() })
    expect(served.status).toBe(200)
    expect(await served.json()).toMatchObject({ id: "free", resolved_model: FIRST })
  })

  test("a named model is never moved onto a free one", async () => {
    const { app, upstream } = harness({
      accounts: [seat("kilo", "kilo", [FIRST, SECOND])],
      responses: [throttled],
    })

    expect((await app.request("/v1/chat/completions", chat(FIRST))).status).toBe(429)
    expect(asked(upstream.calls)).toEqual([["kilo", FIRST]])
  })
})

describe("GET /v1/free-models", () => {
  test("lists what the key reaches for nothing, smartest first", async () => {
    const { app } = harness({
      accounts: [
        seat("kilo", "kilo", [THIRD, FIRST]),
        seat("or", "openrouter", ["deepseek/deepseek-v4.1-flash", FIRST]),
        seat("nim", "nvidia", [NIM]),
      ],
      responses: [answer("x")],
      models: { describe: () => null, modelsOf: () => [] },
    })

    const res = await app.request("/v1/free-models", { headers: bearer() })
    const body = (await res.json()) as {
      readonly ranking_as_of: string
      readonly data: readonly { id: string; rank: number; providers: readonly string[] }[]
    }

    expect(body.data.map(({ id, rank }) => [rank, id])).toEqual([
      [1, NIM],
      [2, FIRST],
      [3, THIRD],
    ])
    expect([...(body.data[1]?.providers ?? [])].sort()).toEqual(["kilo", "openrouter"])
    expect(body.ranking_as_of).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })

  test("takes a router key like every other data-plane path", async () => {
    const { app } = harness({ responses: [answer("x")] })
    expect((await app.request("/v1/free-models")).status).toBe(401)
  })
})

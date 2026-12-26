import { describe, expect, test } from "bun:test"
import { opaqueAccountRef } from "../../src/errors/account-ref"
import type { RouterErrorObject } from "../../src/errors/router-object"
import { account, jsonResponse, slowStream, subscriptionAccount } from "../unit/dataplane/fixtures"
import { bearer, CRYPTOR, harness, MESSAGE, post, STREAMED_MESSAGE, settle } from "./harness"

/**
 * The router's machine-readable contract on the wire, end to end: `error.router` in every ingress
 * dialect and the `x-router-*` headers on every answer. developerz.ai reads these instead of the
 * sentences (docs/idea/06-protocol-translation.md#the-router-error-object).
 */

const twoAccounts = [
  account("acct-1", { apiKey: "sk-one", cipher: CRYPTOR }),
  account("acct-2", { apiKey: "sk-two", cipher: CRYPTOR }),
]

const CHAT = JSON.stringify({
  model: "claude-opus-5",
  max_tokens: 64,
  messages: [{ role: "user", content: "hello" }],
})

const RESPONSES = JSON.stringify({ model: "claude-opus-5", input: "hello" })

/** One request per ingress dialect, each served by Anthropic-dialect accounts. */
const INGRESS = [
  { path: "/v1/messages", body: MESSAGE, dialect: "anthropic" },
  { path: "/v1/chat/completions", body: CHAT, dialect: "openai-chat" },
  { path: "/v1/responses", body: RESPONSES, dialect: "openai-responses" },
] as const

const rateLimited = () =>
  jsonResponse(
    429,
    { type: "error", error: { type: "rate_limit_error", message: "slow down" } },
    { "retry-after": "42" },
  )

async function routerOf(res: Response): Promise<RouterErrorObject> {
  const body = (await res.json()) as { error: { router: RouterErrorObject } }
  return body.error.router
}

describe("error.router — every ingress dialect", () => {
  for (const ingress of INGRESS) {
    describe(ingress.dialect, () => {
      test("an exhausted chain of 429s: clock wall, the attempts, the accounts, the wait", async () => {
        const { app } = harness({
          accounts: twoAccounts,
          selection: { unpooledPolicy: "priority-failover" },
          responses: [rateLimited, rateLimited],
        })

        const res = await app.request(ingress.path, post(ingress.body, bearer()))
        await settle()

        expect(res.status).toBe(429)
        const router = await routerOf(res)
        expect(router).toEqual({
          wall: "clock",
          scope: "account",
          retryable: true,
          reset_at: router.reset_at,
          reset_source: router.reset_source,
          retry_after_s: Number(res.headers.get("retry-after")),
          // "upstream rate limited (…)" names no account, so the labels stay back.
          accounts: ["acct-1", "acct-2"].map((id) => ({
            account: opaqueAccountRef(id),
            label: null,
            provider: "anthropic-api",
            state: "quota_exhausted",
            reset_at: null,
          })),
          pools: [],
          signal: "anthropic:rate_limit_error",
          attempts: 2,
          request_id: res.headers.get("x-request-id"),
          reconnect: [],
        })
        expect(router.retry_after_s).toBe(42)
        expect(router.reset_at).not.toBeNull()
        expect(res.headers.get("x-router-attempts")).toBe("2")
        expect(res.headers.get("x-router-request-id")).toBe(router.request_id)
      })

      test("a pool already cooling: pool scope, each member by its filter reason", async () => {
        const { app } = harness({
          accounts: [
            account("acct-1", { cipher: CRYPTOR, snapshot: { label: "team-a" } }),
            // Outside the key's scope: neither the sentence nor the object may name it.
            account("acct-2", {
              cipher: CRYPTOR,
              snapshot: { label: "team-b", status: "disabled" },
            }),
          ],
          scope: "accounts",
          accountIds: ["acct-1"],
          responses: [rateLimited],
        })
        await app.request(ingress.path, post(ingress.body, bearer()))
        await settle()

        const res = await app.request(ingress.path, post(ingress.body, bearer()))
        const text = await res.clone().text()

        expect(res.status).toBe(429)
        const { error } = JSON.parse(text) as { error: { message: string } }
        expect(error.message).toContain("(team-a)")
        expect(text).not.toContain("team-b")
        const router = await routerOf(res)
        expect(router).toMatchObject({
          wall: "clock",
          scope: "pool",
          retryable: true,
          reset_source: "provider-reported",
          signal: "cooling-down",
          attempts: 0,
          accounts: [
            {
              account: opaqueAccountRef("acct-1"),
              label: "team-a",
              provider: "anthropic-api",
              state: "cooling-down",
              reset_at: router.reset_at,
            },
          ],
        })
        expect(router.reset_at).not.toBeNull()
        expect(res.headers.get("x-router-attempts")).toBe("0")
      })

      test("a drained balance: human wall, no wait, no reset", async () => {
        const { app } = harness({
          responses: [
            () =>
              jsonResponse(400, {
                type: "error",
                error: { type: "invalid_request_error", message: "Your credit balance is too low" },
              }),
          ],
        })

        const res = await app.request(ingress.path, post(ingress.body, bearer()))

        expect(res.status).toBe(402)
        expect(await routerOf(res)).toMatchObject({
          wall: "human",
          scope: "account",
          retryable: false,
          reset_at: null,
          reset_source: null,
          retry_after_s: null,
          attempts: 1,
        })
      })

      test("an empty key scope: scope wall at 403", async () => {
        const { app, upstream } = harness({ responses: [], scope: "accounts", accountIds: [] })

        const res = await app.request(ingress.path, post(ingress.body, bearer()))

        expect(res.status).toBe(403)
        expect(await routerOf(res)).toMatchObject({
          wall: "scope",
          scope: "key",
          retryable: false,
          signal: "no-account-in-scope",
          attempts: 0,
        })
        expect(upstream.calls).toHaveLength(0)
      })

      test("a revoked key still names its request id", async () => {
        const { app } = harness({ responses: [] })

        const res = await app.request(ingress.path, post(ingress.body))

        expect(res.status).toBe(401)
        const router = await routerOf(res)
        expect(router).toMatchObject({ wall: "human", scope: "key", retryable: false })
        expect(router.request_id).toBe(res.headers.get("x-router-request-id"))
        // Refused before the dispatcher: still counted, as zero.
        expect(res.headers.get("x-router-attempts")).toBe("0")
      })
    })
  }

  test("the sentence beside it is unchanged", async () => {
    const { app } = harness({ responses: [rateLimited] })

    const res = await app.request("/v1/messages", post(MESSAGE, bearer()))
    const body = (await res.json()) as { error: { type: string; message: string } }

    expect(body.error.type).toBe("rate_limit_error")
    expect(body.error.message).toBe("upstream rate limited (anthropic:rate_limit_error)")
  })
})

describe("x-router-* headers on every answer", () => {
  test("an unknown route counts zero attempts too", async () => {
    const { app } = harness({ responses: [] })

    const res = await app.request("/v1/nope")

    expect(res.status).toBe(404)
    expect(res.headers.get("x-router-attempts")).toBe("0")
    expect(res.headers.get("x-router-request-id")).not.toBeNull()
  })

  test("a served answer names its model, provider, account and attempts", async () => {
    const { app } = harness({ responses: [() => jsonResponse(200, { ok: true })] })

    const res = await app.request("/v1/messages", post(MESSAGE, bearer()))

    expect(res.status).toBe(200)
    expect(res.headers.get("x-router-served-model")).toBe("claude-opus-5")
    expect(res.headers.get("x-router-provider")).toBe("anthropic-api")
    expect(res.headers.get("x-router-account")).toBe(opaqueAccountRef("acct-1"))
    expect(res.headers.get("x-router-attempts")).toBe("1")
    expect(res.headers.get("x-router-request-id")).toBe(res.headers.get("x-request-id"))
    expect(res.headers.get("x-request-id")).not.toBeNull()
  })

  test("a stream carries them at its headers, with the first byte, still unbuffered", async () => {
    const slow = slowStream(["data: one\n\n"])
    // The head waits for the first upstream byte (`success-wall.ts`).
    slow.release(0)
    const { app } = harness({ responses: [() => slow.response] })

    const res = await app.request("/v1/messages", post(STREAMED_MESSAGE, bearer()))

    expect(res.headers.get("x-router-account")).toBe(opaqueAccountRef("acct-1"))
    expect(res.headers.get("x-router-attempts")).toBe("1")
    expect(res.headers.get("x-router-request-id")).not.toBeNull()
    if (res.body === null) throw new Error("expected a body")
    const reader = res.body.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: one\n\n")
    slow.finish()
    await reader.read()
  })

  test("a failover names the account that answered, and counts both attempts", async () => {
    const { app } = harness({
      accounts: twoAccounts,
      selection: { unpooledPolicy: "priority-failover" },
      responses: [rateLimited, () => jsonResponse(200, { ok: true })],
    })

    const res = await app.request("/v1/messages", post(MESSAGE, bearer()))

    expect(res.status).toBe(200)
    expect(res.headers.get("x-router-account")).toBe(opaqueAccountRef("acct-2"))
    expect(res.headers.get("x-router-attempts")).toBe("2")
  })

  test("the served model is the one the upstream was asked for, after the alias map", async () => {
    const { app, upstream } = harness({
      accounts: [
        account("acct-1", {
          apiKey: "sk-one",
          cipher: CRYPTOR,
          modelAliases: { "claude-opus-5": "claude-opus-5-20261101" },
        }),
      ],
      responses: [() => jsonResponse(200, { ok: true })],
    })

    const res = await app.request("/v1/messages", post(MESSAGE, bearer()))

    expect(upstream.calls).toHaveLength(1)
    expect(res.headers.get("x-router-served-model")).toBe("claude-opus-5-20261101")
  })

  describe("a model name a header cannot carry as it is", () => {
    const named = (model: string) =>
      JSON.stringify({ model, max_tokens: 64, messages: [{ role: "user", content: "hello" }] })

    test("a served answer reaches the client, percent-encoded in the header and accounted for", async () => {
      const { app, usage, health } = harness({
        responses: [
          () =>
            jsonResponse(200, {
              type: "message",
              content: [{ type: "text", text: "hi" }],
              usage: { input_tokens: 7, output_tokens: 3 },
            }),
        ],
      })

      const res = await app.request("/v1/messages", post(named("通义 qwen-3"), bearer()))
      await res.text()
      await settle()

      expect(res.status).toBe(200)
      expect(res.headers.get("x-router-served-model")).toBe("%E9%80%9A%E4%B9%89 qwen-3")
      expect(usage.rows).toHaveLength(1)
      expect(usage.rows[0]).toMatchObject({
        outcome: "success",
        accountId: "acct-1",
        upstreamModel: "通义 qwen-3",
        tokensOut: 3,
      })
      expect(health.stateOf("acct-1").inFlight).toBe(0)
    })

    test("the upstream's own 404 for a pasted U+2011 hyphen is relayed, never a 500", async () => {
      const { app } = harness({
        responses: [() => jsonResponse(404, { type: "error", error: { type: "not_found_error" } })],
      })

      const res = await app.request("/v1/messages", post(named("claude\u2011opus-5"), bearer()))

      expect(res.status).toBe(404)
      expect(res.headers.get("x-router-served-model")).toBe("claude%E2%80%91opus-5")
    })

    test("a name that already holds an escape is told apart from the name it spells", async () => {
      const names = ["通义", "%E9%80%9A%E4%B9%89", "100%"]
      const { app } = harness({ responses: names.map(() => () => jsonResponse(200, { ok: true })) })

      const served: string[] = []
      for (const name of names) {
        const res = await app.request("/v1/messages", post(named(name), bearer()))
        served.push(res.headers.get("x-router-served-model") ?? "")
      }

      expect(new Set(served).size).toBe(names.length)
      expect(served.map(decodeURIComponent)).toEqual(names)
    })

    test("half a surrogate pair is replaced, not thrown on", async () => {
      const { app } = harness({ responses: [() => jsonResponse(200, { ok: true })] })

      const res = await app.request("/v1/messages", post(named("m\ud800"), bearer()))

      expect(res.status).toBe(200)
      expect(res.headers.get("x-router-served-model")).toBe("m%EF%BF%BD")
    })
  })

  test("an upstream's own error, relayed, names the account that said it", async () => {
    const { app } = harness({
      responses: [
        () =>
          jsonResponse(400, {
            type: "error",
            error: { type: "invalid_request_error", message: "messages: field required" },
          }),
      ],
    })

    const res = await app.request("/v1/messages", post(MESSAGE, bearer()))

    expect(res.status).toBe(400)
    expect(res.headers.get("x-router-account")).toBe(opaqueAccountRef("acct-1"))
    expect(res.headers.get("x-router-provider")).toBe("anthropic-api")
    expect(res.headers.get("x-router-attempts")).toBe("1")
    expect(res.headers.get("x-router-request-id")).not.toBeNull()
  })

  test("a router-authored error names no account but still counts its attempts", async () => {
    const { app } = harness({ responses: [rateLimited] })

    const res = await app.request("/v1/messages", post(MESSAGE, bearer()))

    expect(res.status).toBe(429)
    expect(res.headers.get("x-router-account")).toBeNull()
    expect(res.headers.get("x-router-attempts")).toBe("1")
  })

  describe("x-router-attempts counts upstream attempts, one source on success and failure", () => {
    const STALE = "No conversation found with session ID: sdk-1"
    const sdkAnswer = () =>
      new Response(
        JSON.stringify({
          id: "msg_01",
          type: "message",
          role: "assistant",
          model: "claude-opus-5",
          content: [{ type: "text", text: "hi" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 7, output_tokens: 3 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )

    test("a stale session replayed in place, then served, is two attempts", async () => {
      let calls = 0
      const { app, usage } = harness({
        accounts: [subscriptionAccount("sub")],
        responses: [],
        invokeSdk: (invocation) => {
          invocation.onUpstreamStarted?.()
          calls += 1
          return calls === 1 ? Promise.reject(new Error(STALE)) : Promise.resolve(sdkAnswer())
        },
      })

      const res = await app.request("/v1/messages", post(MESSAGE, bearer()))
      await res.text()
      await settle()

      expect(res.status).toBe(200)
      expect(usage.rows).toHaveLength(2)
      expect(res.headers.get("x-router-attempts")).toBe("2")
    })

    test("an answer the router wrote itself, with no upstream asked, is zero", async () => {
      const { app } = harness({ accounts: [subscriptionAccount("sub")], responses: [] })

      const res = await app.request(
        "/v1/messages/count_tokens",
        post(JSON.stringify({ model: "claude-opus-5", messages: [] }), bearer()),
      )

      expect(res.status).toBe(200)
      expect(res.headers.get("x-router-attempts")).toBe("0")
    })

    test("the same replay, failing again, is also two attempts", async () => {
      const { app, usage } = harness({
        accounts: [subscriptionAccount("sub")],
        responses: [],
        invokeSdk: (invocation) => {
          invocation.onUpstreamStarted?.()
          return Promise.reject(new Error(STALE))
        },
      })

      const res = await app.request("/v1/messages", post(MESSAGE, bearer()))
      await res.text()
      await settle()

      // The SDK's own failure, relayed (502): no `error.router`, but the header still counts.
      expect(res.status).toBe(502)
      expect(usage.rows).toHaveLength(2)
      expect(res.headers.get("x-router-attempts")).toBe("2")
    })
  })
})

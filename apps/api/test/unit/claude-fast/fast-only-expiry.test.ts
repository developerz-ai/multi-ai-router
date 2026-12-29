import { describe, expect, test } from "bun:test"
import type { FastCredential } from "../../../src/providers/claude-fast/credential"
import { createFastCredentialCache } from "../../../src/providers/claude-fast/credential-cache"
import { createFastInvoker } from "../../../src/providers/claude-fast/invoker"
import { createSdkConcurrency } from "../../../src/providers/claude-sdk/concurrency"
import type { SdkFailure } from "../../../src/providers/claude-sdk/errors"
import type { SdkInvocation } from "../../../src/providers/claude-sdk/invoke"

/**
 * The end of an access token's life. With an SDK fallback the token is left alone from the CLI's
 * refresh lead on, because the fallback's turn renews it. In fast-only mode nothing on the request
 * path renews it, so it serves until just before it expires: prod 2026-12-28 dropped requests for
 * the two minutes before each ordinary renewal, with a token that was still valid.
 */

const NOW = Date.parse("2026-12-28T12:00:00.000Z")
const SECOND = 1_000
const MIN = 60 * SECOND
const token = (accessToken: string, expiresAt: number): FastCredential => ({
  accessToken,
  expiresAt,
  deviceId: "a".repeat(64),
  accountUuid: "11111111-1111-4111-8111-111111111111",
})
const request = {
  model: "claude-opus-5",
  max_tokens: 64,
  stream: true,
  messages: [{ role: "user", content: "hello" }],
}
const input = (failures: SdkFailure[] = [], body: object = request): SdkInvocation => ({
  accountId: "account",
  configDir: "/isolated/account",
  model: "claude-opus-5",
  body: Buffer.from(JSON.stringify(body)),
  signal: new AbortController().signal,
  session: { kind: "fresh", reason: "no-session" },
  onRefusal: (failure) => failures.push(failure),
})

function setup(options: { expiresInMs: number; sdk?: boolean; upstream?: () => Response }) {
  const sent: (string | null)[] = []
  let fallbacks = 0
  const invoke = createFastInvoker({
    concurrency: createSdkConcurrency({ global: 1, perAccount: 1 }),
    errorMaxBytes: 4_096,
    now: () => NOW,
    credential: async () => token("current", NOW + options.expiresInMs),
    resolveModel: (_, model) => model,
    ...(options.sdk === true
      ? {
          sdk: async () => {
            fallbacks++
            return new Response("sdk")
          },
        }
      : {}),
    fetch: async (request) => {
      sent.push(request.headers.get("authorization"))
      return (
        options.upstream?.() ??
        new Response("data: {}\n\n", { headers: { "content-type": "text/event-stream" } })
      )
    },
  })
  return { invoke, sent, fallbacks: () => fallbacks }
}

describe("a token inside the CLI's refresh lead", () => {
  test("serves in fast-only mode, where refusing it only loses the request", async () => {
    const h = setup({ expiresInMs: 2 * MIN })
    expect((await h.invoke(input())).status).toBe(200)
    expect(h.sent).toEqual(["Bearer current"])
  })

  test("is left to the SDK where there is one: its turn renews the token", async () => {
    const h = setup({ expiresInMs: 2 * MIN, sdk: true })
    expect(await (await h.invoke(input())).text()).toBe("sdk")
    expect(h.sent).toEqual([])
    expect(h.fallbacks()).toBe(1)
  })

  test("is refused in fast-only mode once it could expire on the way", async () => {
    expect((await setup({ expiresInMs: 31 * SECOND }).invoke(input())).status).toBe(200)
    for (const expiresInMs of [30 * SECOND, 0, -MIN]) {
      const h = setup({ expiresInMs })
      expect((await h.invoke(input())).status).toBe(503)
      expect(h.sent).toEqual([])
    }
  })
})

describe("the re-send after a native schema Anthropic never answered", () => {
  const schema = {
    type: "object",
    properties: { ok: { type: "boolean" } },
    required: ["ok"],
    additionalProperties: false,
  }
  const structured = {
    tools: [{ name: "router_structured_output", input_schema: schema }],
    tool_choice: { type: "tool", name: "router_structured_output" },
  }
  /** A token with 60 s left, and a first send that stalls for `stalledMs` of the injected clock. */
  const stalled = async (stalledMs: number, sdk = false) => {
    let clock = NOW
    let sends = 0
    const invoke = createFastInvoker({
      concurrency: createSdkConcurrency({ global: 1, perAccount: 1 }),
      errorMaxBytes: 4_096,
      nativeSchemaTimeoutMs: 1,
      now: () => clock,
      // With an SDK fallback the first send needs more than the CLI's lead.
      credential: async () => token("current", NOW + (sdk ? 6 * MIN : MIN)),
      resolveModel: (_, model) => model,
      ...(sdk ? { sdk: async () => new Response("sdk") } : {}),
      fetch: (sent) => {
        if (sends++ > 0)
          return Promise.resolve(
            new Response("data: {}\n\n", { headers: { "content-type": "text/event-stream" } }),
          )
        clock += stalledMs
        return new Promise((_, reject) =>
          sent.signal.addEventListener("abort", () => reject(sent.signal.reason)),
        )
      },
    })
    const response = await invoke(input([], { ...request, ...structured }))
    return { status: response.status, text: await response.text(), sends }
  }

  test("goes out while the token still has its margin", async () => {
    expect(await stalled(20 * SECOND)).toMatchObject({ status: 200, sends: 2 })
  })

  test("never carries a token that ran out meanwhile", async () => {
    expect(await stalled(30 * SECOND)).toMatchObject({ status: 503, sends: 1 })
  })

  test("inside the CLI's lead is still direct where there is an SDK, and the SDK's past the margin", async () => {
    expect(await stalled(2 * MIN, true)).toMatchObject({ status: 200, sends: 2 })
    expect(await stalled(6 * MIN, true)).toMatchObject({ text: "sdk", sends: 1 })
  })
})

describe("a 401", () => {
  const unauthorized = () =>
    Response.json({ type: "error", error: { type: "authentication_error" } }, { status: 401 })
  const refusal = async (expiresInMs: number, upstream = unauthorized) => {
    const failures: SdkFailure[] = []
    await setup({ expiresInMs, upstream }).invoke(input(failures))
    return failures.map(({ classification }) => classification)
  }

  test("inside the lead may be about a token just replaced: it never parks the account", async () => {
    expect(await refusal(2 * MIN)).toMatchObject([
      { kind: "server-error", signal: "claude-sdk:credential-refresh-contended" },
    ])
  })

  test("on a token with time left is the account's", async () => {
    expect(await refusal(60 * MIN)).toMatchObject([{ kind: "auth" }])
  })

  test("only a 401: any other refusal inside the lead reads as it always did", async () => {
    const limited = () =>
      Response.json({ type: "error", error: { type: "rate_limit_error" } }, { status: 429 })
    expect(await refusal(2 * MIN, limited)).toMatchObject([{ kind: "rate-limited" }])
  })
})

describe("the credential cache inside the lead", () => {
  function cache(first: FastCredential) {
    let current = first
    let stamp = "first"
    let reads = 0
    let now = NOW
    const credentials = createFastCredentialCache({
      now: () => now,
      stamp: async () => stamp,
      read: async () => {
        reads++
        return current
      },
    })
    return {
      read: () => credentials.read("account", "/config/account"),
      reads: () => reads,
      at: (instant: number) => {
        now = instant
      },
      renew: (next: FastCredential) => {
        current = next
        stamp = "second"
      },
    }
  }

  test("keeps serving one fenced read, and takes the renewed token at once", async () => {
    const c = cache(token("old", NOW + 4 * MIN))
    for (let i = 0; i < 5; i++) expect((await c.read())?.accessToken).toBe("old")
    expect(c.reads()).toBe(1)

    c.renew(token("new", NOW + 8 * 60 * MIN))
    expect((await c.read())?.accessToken).toBe("new")
    expect(c.reads()).toBe(2)
  })

  test("reads the file again once no request could use what it holds", async () => {
    const c = cache(token("old", NOW + 4 * MIN))
    await c.read()
    c.at(NOW + 4 * MIN - 30 * SECOND)
    await c.read()
    expect(c.reads()).toBe(2)
  })
})

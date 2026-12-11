/**
 * A fast-mode turn that falls back to the Agent SDK resumes the conversation's SDK session instead
 * of flattening and re-sending the whole transcript (prod 2026-12-11: every request fell back with
 * `reason="profile"`, each on `fresh/no-session`, cache writes 10-17M against reads of 2-3M, the 5 h
 * window burning ~10x faster). A direct-HTTP turn pays nothing for it: no parse, hash, claim or read.
 */
import { describe, expect, test } from "bun:test"
import { ownedInvoker } from "../../../src/composition/owned-invoker"
import { createSessionStore, type SessionStore } from "../../../src/providers"
import { createFastInvoker } from "../../../src/providers/claude-fast/invoker"
import { createSdkConcurrency } from "../../../src/providers/claude-sdk/concurrency"
import type { SdkInvocation } from "../../../src/providers/claude-sdk/invoke"
import type {
  SessionCarrier,
  SessionCarryInput,
} from "../../../src/providers/claude-sdk/session-carry"
import { createDispatcher, createHealthStore } from "../../../src/services/dataplane"
import { memorySessions } from "../claude-sdk/fixtures"
import { catalog, cipher, subscriptionAccount, usageSink } from "../dataplane/fixtures"

const event = (value: object) => `data: ${JSON.stringify(value)}\n\n`
const WIRE = [
  event({
    type: "message_start",
    message: {
      id: "m",
      type: "message",
      role: "assistant",
      model: "claude-opus-5",
      content: [],
      usage: { input_tokens: 1 },
    },
  }),
  event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
  event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }),
  event({ type: "content_block_stop", index: 0 }),
  event({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }),
  event({ type: "message_stop" }),
].join("")

const SDK_ANSWER = () =>
  Response.json({
    id: "msg_sdk",
    type: "message",
    role: "assistant",
    model: "claude-opus-5",
    content: [{ type: "text", text: "sdk" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 1, output_tokens: 1 },
  })

/** Turn `n` of one conversation: n user messages, each answered but the last. */
function history(n: number): { role: string; content: string }[] {
  const out = [{ role: "user", content: "q1" }]
  for (let at = 2; at <= n; at += 1) {
    out.push({ role: "assistant", content: `a${at - 1}` }, { role: "user", content: `q${at}` })
  }
  return out
}

function router(
  options: {
    store?: SessionStore
    repository?: ReturnType<typeof memorySessions>
    /** The only Account selection can pick. Default `sub`. */
    account?: string
    /** What the stub SDK names its sessions: `<prefix>-<n>`. Default `sdk`. */
    sessionPrefix?: string
    sdkThrows?: () => Error | undefined
    /** The `n`th SDK call, after it named its session: an answer other than the default one. */
    sdkAfterSession?: (n: number) => Error | Response | undefined
  } = {},
) {
  const repository = options.repository ?? memorySessions()
  const store = options.store ?? createSessionStore({ repository, now: () => new Date() })
  let fallBack = false
  const seen: SdkInvocation[] = []
  let sent = 0
  const fast = createFastInvoker({
    concurrency: createSdkConcurrency({ global: 4, perAccount: 4 }),
    errorMaxBytes: 4096,
    credential: async () =>
      fallBack
        ? null
        : {
            accessToken: "selected-account-secret",
            expiresAt: Date.now() + 3_600_000,
            deviceId: "a".repeat(64),
            accountUuid: "11111111-1111-4111-8111-111111111111",
          },
    resolveModel: (_id: string, model: string) => model,
    sdk: async (invocation: SdkInvocation) => {
      seen.push(invocation)
      const thrown = options.sdkThrows?.()
      if (thrown !== undefined) throw thrown
      invocation.onUpstreamStarted?.()
      invocation.onSession?.({
        sdkSessionId: `${options.sessionPrefix ?? "sdk"}-${seen.length}`,
        assistantUuid: `uuid-${seen.length}`,
      })
      const after = options.sdkAfterSession?.(seen.length)
      if (after instanceof Error) throw after
      return after ?? SDK_ANSWER()
    },
    fetch: async () => {
      sent += 1
      return new Response(WIRE, { headers: { "content-type": "text/event-stream" } })
    },
  } as unknown as Parameters<typeof createFastInvoker>[0])
  const leases = { handle: () => ({ assert() {}, signal: new AbortController().signal }) }
  const usage = usageSink()
  const dispatcher = createDispatcher({
    catalog: catalog([subscriptionAccount(options.account ?? "sub")]),
    cipher: cipher(),
    health: createHealthStore(),
    usage,
    invokeSdk: ownedInvoker(leases as never, fast),
    sdkIsHttp: true,
    sessions: store,
    options: {},
  })
  const send = async (
    turns: readonly { role: string; content: unknown }[],
    via: "fast" | "sdk",
    headers: Record<string, string> = { "x-session-id": "conv-1" },
  ) => {
    fallBack = via === "sdk"
    const response = await dispatcher.dispatch({
      ingress: "anthropic",
      requestId: "req",
      key: {
        id: "key",
        name: "k",
        prefix: "k",
        scope: { kind: "all" },
        rateLimitRequests: null,
        rateLimitWindowSeconds: null,
        expiresAt: null,
      },
      request: new Request("http://router.test/v1/messages", {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: "claude-opus-5",
          max_tokens: 8,
          stream: false,
          messages: turns,
        }),
      }),
    })
    await response.text()
    await new Promise((resolve) => setTimeout(resolve, 5))
    return response.status
  }
  return { repository, store, seen, send, sent: () => sent, usage }
}

describe("a fast-mode turn that falls back to the SDK", () => {
  test("usage distinguishes direct Claude HTTP from the Agent SDK", async () => {
    const r = router()
    expect(await r.send(history(1), "fast")).toBe(200)
    expect(await r.send(history(2), "sdk")).toBe(200)
    expect(r.usage.rows.map((row) => row.egressMode)).toEqual(["claude-fast", "agent-sdk"])
  })

  test("resumes the session its earlier fallback recorded, after direct turns in between", async () => {
    const r = router()
    expect(await r.send(history(1), "sdk")).toBe(200)
    expect(r.seen[0]?.session).toEqual({ kind: "fresh", reason: "no-session" })
    expect(r.repository.writes).toHaveLength(1)

    for (const turn of [2, 3, 4]) expect(await r.send(history(turn), "fast")).toBe(200)
    expect(r.sent()).toBe(3)

    expect(await r.send(history(5), "sdk")).toBe(200)
    expect(r.seen[1]?.session).toMatchObject({
      kind: "resume",
      sdkSessionId: "sdk-1",
      lineage: "continuation",
      deltaFrom: 2,
    })
    expect(r.repository.writes.at(-1)).toMatchObject({ accountId: "sub", sdkSessionId: "sdk-2" })
  })

  test("still resumes when the binding is only in Postgres: one indexed read, then warm", async () => {
    const first = router()
    await first.send(history(1), "sdk")
    const second = router({
      store: createSessionStore({ repository: first.repository, now: () => new Date() }),
    })
    const before = first.repository.reads
    await second.send(history(3), "sdk")
    expect(second.seen[0]?.session).toMatchObject({ kind: "resume", sdkSessionId: "sdk-1" })
    expect(first.repository.reads - before).toBe(1)
  })

  test("a history that no longer extends the stored one starts fresh, as the SDK path does", async () => {
    const r = router()
    await r.send(history(1), "sdk")
    await r.send(
      [
        { role: "user", content: "something else entirely" },
        { role: "assistant", content: "x" },
        { role: "user", content: "y" },
      ],
      "sdk",
    )
    expect(r.seen[1]?.session).toMatchObject({ kind: "fresh", reason: "diverged" })
  })

  test("a stale resumed session drops the binding that named it", async () => {
    let calls = 0
    const r = router({
      sdkThrows: () =>
        ++calls === 2 ? new Error("No conversation found with session ID: sdk-1") : undefined,
    })
    await r.send(history(1), "sdk")
    expect(await r.store.binding("key", "conv-1")).toMatchObject({ sdkSessionId: "sdk-1" })

    await r.send(history(3), "sdk").catch(() => undefined)

    expect(r.seen[1]?.session).toMatchObject({ kind: "resume", sdkSessionId: "sdk-1" })
    expect(await r.store.binding("key", "conv-1")).toBeUndefined()
  })
})

/** Claude Code's agentic step: turn 1, then its tool call and the client's own `tool_result`. */
const TOOL_ROUND = [
  { role: "user", content: "fix the build" },
  {
    role: "assistant",
    content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "make" } }],
  },
  {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "ok" }],
  },
] as const

describe("Claude Code's tool loop through a fast-mode fallback", () => {
  test("without any session header a tool-result turn does not resume", async () => {
    const r = router()
    await r.send(TOOL_ROUND.slice(0, 1), "sdk", {})
    expect(r.repository.writes).toHaveLength(1)
    await r.send(TOOL_ROUND, "sdk", {})
    // Headerless loops sharing an opening would splice into one transcript (`session/plan.ts`).
    expect(r.seen[1]?.session).toEqual({ kind: "fresh", reason: "tool-result-without-header" })
  })

  test("x-claude-code-session-id lifts that rule: the tool round resumes", async () => {
    const r = router()
    const headers = { "x-claude-code-session-id": "11111111-2222-4333-8444-555555555555" }
    await r.send(TOOL_ROUND.slice(0, 1), "sdk", headers)
    await r.send(TOOL_ROUND, "sdk", headers)
    expect(r.seen[1]?.session).toMatchObject({ kind: "resume", sdkSessionId: "sdk-1" })
  })
})

describe("a fast-mode turn served over direct HTTP", () => {
  test("resolves no plan, takes no claim and reads no binding", async () => {
    const real = createSessionStore({ repository: memorySessions(), now: () => new Date() })
    const calls: string[] = []
    const store: SessionStore = {
      ...real,
      binding: (...args) => {
        calls.push("binding")
        return real.binding(...args)
      },
      resolve: (input) => {
        calls.push("resolve")
        return real.resolve(input)
      },
    }
    const r = router({ store })
    for (const turn of [1, 2, 3]) expect(await r.send(history(turn), "fast")).toBe(200)
    expect(r.sent()).toBe(3)
    expect(calls).toEqual([])
    expect(r.repository.reads).toBe(0)
    expect(r.repository.writes).toHaveLength(0)
  })
})

describe("a fast-mode fallback that lands on another Account than its binding", () => {
  // Selection reads no binding for a direct-HTTP request, so nothing steers the fallback back to
  // the Account that ran the conversation's last SDK turn. Two dispatchers over one store, each
  // seeing only its own Account, are that case with no randomness in it.
  function accounts(carrier?: SessionCarrier) {
    const repository = memorySessions()
    const skipped: string[] = []
    const store = createSessionStore({
      repository,
      now: () => new Date(),
      ...(carrier === undefined ? {} : { carrier }),
      onCarrySkipped: (skip) => skipped.push(skip.reason),
    })
    const a = router({ store, repository, account: "a", sessionPrefix: "a-sdk" })
    const b = router({ store, repository, account: "b", sessionPrefix: "b-sdk" })
    return { repository, store, a, b, skipped }
  }

  test("without a carrier it starts fresh on B and never resumes A's session id there", async () => {
    const r = accounts()
    expect(await r.a.send(history(1), "sdk")).toBe(200)
    expect(await r.store.binding("key", "conv-1")).toMatchObject({
      accountId: "a",
      sdkSessionId: "a-sdk-1",
    })

    expect(await r.b.send(history(3), "sdk")).toBe(200)

    expect(r.b.seen[0]?.accountId).toBe("b")
    expect(r.b.seen[0]?.session).toEqual({ kind: "fresh", reason: "carry-failed" })
    expect(r.skipped).toEqual(["carry-disabled"])
    // B answered, so the binding follows the conversation there.
    expect(await r.store.binding("key", "conv-1")).toMatchObject({
      accountId: "b",
      sdkSessionId: "b-sdk-1",
    })
  })

  test("with a carrier it carries A's transcript to B and forks it at A's last answer", async () => {
    const carried: SessionCarryInput[] = []
    const r = accounts({
      carry: async (input) => {
        carried.push(input)
        return { carried: true, bytes: 1 }
      },
    })
    await r.a.send(history(1), "sdk")

    expect(await r.b.send(history(3), "sdk")).toBe(200)

    expect(carried).toEqual([{ fromAccountId: "a", toAccountId: "b", sdkSessionId: "a-sdk-1" }])
    // A carried continuation rewinds to the answer A recorded (`carriedPlan`): A's transcript may
    // already hold the failed turn that sent the conversation away from it.
    expect(r.b.seen[0]?.session).toEqual({
      kind: "fork",
      sdkSessionId: "a-sdk-1",
      resumeSessionAt: "uuid-1",
      deltaFrom: 2,
      carryFrom: "a",
    })
    expect(await r.store.binding("key", "conv-1")).toMatchObject({
      accountId: "b",
      sdkSessionId: "b-sdk-1",
    })
  })

  test("a carry that fails starts fresh on B and the next fallback resumes B's own session", async () => {
    const r = accounts({ carry: async () => ({ carried: false, reason: "not-found" }) })
    await r.a.send(history(1), "sdk")

    await r.b.send(history(3), "sdk")
    expect(r.b.seen[0]?.session).toEqual({ kind: "fresh", reason: "carry-failed" })

    await r.b.send(history(4), "sdk")
    expect(r.b.seen[1]?.session).toMatchObject({ kind: "resume", sdkSessionId: "b-sdk-1" })
    expect(r.b.seen[1]?.session).not.toHaveProperty("carryFrom")
  })

  test("a fresh turn on B that fails after naming its session leaves A's binding in place", async () => {
    // The carry-failed turn is the one `prepare` swapped in, and it is the one that remembered.
    const repository = memorySessions()
    const store = createSessionStore({
      repository,
      now: () => new Date(),
      carrier: { carry: async () => ({ carried: false, reason: "not-found" }) },
    })
    const a = router({ store, repository, account: "a", sessionPrefix: "a-sdk" })
    const b = router({
      store,
      repository,
      account: "b",
      sessionPrefix: "b-sdk",
      sdkAfterSession: () => new Error("query ended without a result"),
    })
    await a.send(history(1), "sdk")

    expect(await b.send(history(3), "sdk").catch(() => 0)).not.toBe(200)

    expect(b.seen[0]?.session).toEqual({ kind: "fresh", reason: "carry-failed" })
    expect(repository.writes.map((write) => write.sdkSessionId)).toContain("b-sdk-1")
    expect(await store.binding("key", "conv-1")).toMatchObject({
      accountId: "a",
      sdkSessionId: "a-sdk-1",
    })
  })
})

describe("a fast-mode fallback that fails after the SDK named its session", () => {
  // The CLI reports its session in `system`/`init` before it learns the window is spent. A failed
  // turn must not leave that throwaway id as the binding (`session/turn.ts`, `release`).
  const overloaded = () =>
    Response.json(
      { type: "error", error: { type: "overloaded_error", message: "overloaded" } },
      { status: 529 },
    )

  for (const [name, failure] of [
    ["throws", () => new Error("query ended without a result")],
    ["answers with an error status", overloaded],
  ] as const) {
    test(`${name}: the earlier fallback's binding stands, and the next fallback resumes it`, async () => {
      const r = router({ sdkAfterSession: (n) => (n === 2 ? failure() : undefined) })
      expect(await r.send(history(1), "sdk")).toBe(200)

      expect(await r.send(history(3), "sdk").catch(() => 0)).not.toBe(200)
      expect(r.seen[1]?.session).toMatchObject({ kind: "resume", sdkSessionId: "sdk-1" })
      // It did remember the id it was handed, so what follows is the withdrawal, not a no-op.
      expect(r.repository.writes.map((write) => write.sdkSessionId)).toContain("sdk-2")
      expect(await r.store.binding("key", "conv-1")).toMatchObject({
        accountId: "sub",
        sdkSessionId: "sdk-1",
      })
      expect(r.repository.writes.at(-1)).toMatchObject({ accountId: "sub", sdkSessionId: "sdk-1" })

      expect(await r.send(history(3), "sdk")).toBe(200)
      expect(r.seen.at(-1)?.session).toMatchObject({ kind: "resume", sdkSessionId: "sdk-1" })
    })
  }

  test("with no earlier binding the failed turn leaves none", async () => {
    const r = router({ sdkAfterSession: (n) => (n === 1 ? overloaded() : undefined) })

    expect(await r.send(history(1), "sdk").catch(() => 0)).not.toBe(200)
    expect(await r.store.binding("key", "conv-1")).toBeUndefined()
    expect(r.repository.writes.at(-1)).toMatchObject({ accountId: null, sdkSessionId: null })

    await r.send(history(1), "sdk")
    expect(r.seen.at(-1)?.session).toEqual({ kind: "fresh", reason: "no-session" })
  })
})

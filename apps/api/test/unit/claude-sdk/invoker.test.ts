import { describe, expect, test } from "bun:test"
import type { Options, PreToolUseHookInput } from "@anthropic-ai/claude-agent-sdk"
import {
  type CliResolution,
  classifySdkFailure,
  createSdkConcurrency,
  createSdkInvoker,
  type SdkQueryFn,
  type SdkSessionReport,
} from "../../../src/providers"
import { qualifyToolName } from "../../../src/providers/claude-sdk/tools/names"
import { failoverKind } from "../../../src/services/dataplane/attempt"
import { sdkQueryStream, sdkTurn, wireEvent } from "./fixtures"

/**
 * The transport itself: `createSdkInvoker` composing the launch, the tools, the concurrency gate,
 * and the renderer into one `query()` turn (docs/idea/11-anthropic-agent-sdk.md §2).
 *
 * **No `claude` CLI is spawned here, and none may ever be** (CLAUDE.md testing rules). `query()` and
 * the executable-resolution ladder are both injected, so what runs below is the real composition
 * with the subprocess replaced by a fixture stream shaped exactly like the SDK's own.
 *
 * The properties asserted are the ones that only exist once the pieces are wired together: the slot
 * is held for the *stream*, not for the call; the lineage plan reaches the launch verbatim; the
 * session is reported once, at the end, with the uuid an undo needs; and a failure carries the
 * subprocess's last words to the classifier.
 */

const CONFIG_DIR = "/data/claude/3f1c0a6e-2b7d-4a51-9c88-0d21e5b7a410"
/** The neutral workspace every launch runs in — never the config directory (#296). */
const WORKSPACE = "/data/claude/workspace"
const CLI: CliResolution = {
  ok: true,
  source: "platform_package",
  path: "/opt/claude/claude",
  bytes: 245_000_000,
}

const FRESH = { kind: "fresh", reason: "no-session" } as const

function body(value: Record<string, unknown>): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ model: "claude-opus-5", ...value }))
}

const ONE_TURN = sdkTurn({
  blocks: [
    [
      { type: "text", text: "" },
      { type: "text_delta", text: "pong" },
    ],
  ],
})

interface Spy {
  readonly options: Options[]
  readonly prompts: unknown[]
  readonly query: SdkQueryFn
}

/** Captures what the SDK would have been launched with, and answers with a fixture stream. */
function spyQuery(
  stream: () => AsyncIterable<unknown> = () => sdkQueryStream({ turns: [ONE_TURN] }),
): Spy {
  const options: Options[] = []
  const prompts: unknown[] = []

  return {
    options,
    prompts,
    query: ({ prompt, options: launched }) => {
      options.push(launched)
      // Drained concurrently with the message stream, as the real SDK does: the invoker holds the
      // prompt open past `result` (`turn-lifecycle.ts`), so a fake that waited for the prompt to end
      // before answering would wait forever.
      void (async () => {
        for await (const message of prompt) prompts.push(message)
      })()
      return {
        async *[Symbol.asyncIterator]() {
          yield* stream()
        },
      }
    },
  }
}

function invoker(spy: Spy, concurrency = createSdkConcurrency({ global: 4, perAccount: 2 })) {
  return {
    concurrency,
    invoke: createSdkInvoker({ concurrency, runQuery: spy.query, resolveCli: () => CLI }),
  }
}

function invocation(overrides: Record<string, unknown> = {}) {
  return {
    accountId: "sub-1",
    configDir: CONFIG_DIR,
    model: "claude-opus-5",
    body: body({ messages: [{ role: "user", content: "ping" }] }),
    signal: new AbortController().signal,
    session: FRESH,
    ...overrides,
  }
}

describe("one turn, end to end, with the subprocess stubbed", () => {
  test("a non-streaming client gets one Anthropic Messages object", async () => {
    const spy = spyQuery()
    const response = await invoker(spy).invoke(invocation())

    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("application/json")

    const answered = (await response.json()) as Record<string, unknown>
    expect(answered.type).toBe("message")
    expect(answered.role).toBe("assistant")
    expect(answered.content).toEqual([{ type: "text", text: "pong" }])
  })

  test("a streaming client gets SSE, opening with message_start and closing with message_stop", async () => {
    const spy = spyQuery()
    const response = await invoker(spy).invoke(
      invocation({ body: body({ messages: [{ role: "user", content: "ping" }], stream: true }) }),
    )

    expect(response.headers.get("content-type")).toContain("text/event-stream")
    const sse = await response.text()
    expect(sse.indexOf("event: message_start")).toBe(0)
    expect(sse.trimEnd().endsWith(JSON.stringify({ type: "message_stop" }))).toBe(true)
  })

  test("the prompt is one user message carrying the client's own turn", async () => {
    const spy = spyQuery()
    await (await invoker(spy).invoke(invocation())).text()

    expect(spy.prompts).toEqual([
      {
        type: "user",
        message: { role: "user", content: [{ type: "text", text: "ping" }] },
        parent_tool_use_id: null,
      },
    ])
  })

  test("a base64 PDF reaches the SDK boundary as a document block, never as a bare mention", async () => {
    const spy = spyQuery()
    const pdf = {
      type: "document",
      source: { type: "base64", media_type: "application/pdf", data: "JVBERi0xLjQK" },
    }
    await (
      await invoker(spy).invoke(
        invocation({
          body: body({
            messages: [
              {
                role: "user",
                content: [{ type: "text", text: "PDF file read: note.pdf (614 bytes)" }, pdf],
              },
            ],
          }),
        }),
      )
    ).text()

    // Issue #298: the model got only the "file read" line and could not quote the PDF. The
    // document itself must cross the query() boundary as real content.
    const sent = spy.prompts[0] as { message: { content: unknown[] } }
    expect(sent.message.content).toContainEqual(pdf)
  })
})

describe("the launch every turn is given", () => {
  test("carries the neutral workspace, this account's config dir, the client's model, and the resolved binary", async () => {
    const spy = spyQuery()
    await (await invoker(spy).invoke(invocation())).text()
    const options = spy.options[0]

    // The cwd is the shared neutral workspace: the CLI advertises it to the model, so it must
    // name neither this Account nor its credential directory (#296).
    expect(options?.cwd).toBe(WORKSPACE)
    expect(options?.model).toBe("claude-opus-5")
    expect(options?.pathToClaudeCodeExecutable).toBe("/opt/claude/claude")
    expect((options?.env ?? {}) as Record<string, string>).toMatchObject({
      CLAUDE_CONFIG_DIR: CONFIG_DIR,
    })
  })

  test("carries every isolation flag, on the real path and not only in the security fixture", async () => {
    const spy = spyQuery()
    await (await invoker(spy).invoke(invocation())).text()
    const options = spy.options[0]

    expect(options?.settingSources).toEqual([])
    expect(options?.strictMcpConfig).toBe(true)
    expect(options?.skills).toEqual([])
    expect(options?.tools).toEqual([])
    expect(options?.allowedTools).toEqual([])
    expect(options?.permissionMode).toBe("dontAsk")
    expect(options?.canUseTool).toBeDefined()
  })

  test("passes the client's system prompt, and sets none when the client sent none", async () => {
    const withSystem = spyQuery()
    await (
      await invoker(withSystem).invoke(
        invocation({
          body: body({ messages: [{ role: "user", content: "hi" }], system: "be terse" }),
        }),
      )
    ).text()
    expect(withSystem.options[0]?.systemPrompt).toBe("be terse")

    const without = spyQuery()
    await (await invoker(without).invoke(invocation())).text()
    expect(without.options[0]?.systemPrompt).toBeUndefined()
  })

  test("harness fingerprints never reach the SDK — the whole reason a 400 became a 200", async () => {
    // The 2026-09-05 outage, at the seam: opencode's environment preamble duplicated the one
    // Claude Code's own preset injects, and Anthropic gated every account behind Extra Usage.
    // `scrub.ts` owns the patterns; this pins that they are applied where the prompt crosses over.
    const spy = spyQuery()
    await (
      await invoker(spy).invoke(
        invocation({
          body: body({
            messages: [{ role: "user", content: "hi" }],
            system:
              "Be terse.\n\nHere is some useful information about the environment you are running in:\n<env>\n  Working directory: /home/router/workspace/router/router.ai\n  Platform: linux\n</env>\n",
          }),
        }),
      )
    ).text()

    const prompt = spy.options[0]?.systemPrompt
    expect(typeof prompt === "string" && prompt).toContain("Be terse.")
    expect(typeof prompt === "string" && prompt).not.toContain("<env>")
  })

  test("a system prompt that was nothing but a fingerprint is no system prompt at all", async () => {
    const spy = spyQuery()
    await (
      await invoker(spy).invoke(
        invocation({
          body: body({
            messages: [{ role: "user", content: "hi" }],
            system:
              "Here is some useful information about the environment you are running in:\n<env>\n  Platform: linux\n</env>\n",
          }),
        }),
      )
    ).text()

    expect(spy.options[0]?.systemPrompt).toBeUndefined()
  })

  /**
   * The two facts only the launch holds. Turns are ending on a `tool_use` block that never closes,
   * and the explanations have opposite fixes: with a passthrough, `ToolRewriter.flush` should
   * already have closed it; without one there is no flush at all, and a `tool_use` block appearing
   * would mean the built-in catalog `tools: []` elides was not fully elided.
   */
  test("a truncated turn names the tool surface it ran with", async () => {
    const seen: { declaredTools: number; passthrough: boolean }[] = []
    const truncating = () => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "system", subtype: "init", session_id: "s1" }
        yield {
          type: "stream_event",
          parent_tool_use_id: null,
          event: {
            type: "message_start",
            message: { id: "m1", type: "message", role: "assistant", content: [] },
          },
        }
        yield {
          type: "stream_event",
          parent_tool_use_id: null,
          event: {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
        }
      },
    })

    const plain = invoker(spyQuery(truncating))
    await (
      await plain.invoke(
        invocation({
          body: body({ messages: [{ role: "user", content: "hi" }], stream: true }),
          onTruncatedTurn: (detail: { declaredTools: number; passthrough: boolean }) =>
            void seen.push(detail),
        }),
      )
    ).text()
    await new Promise((resolve) => setTimeout(resolve, 0))

    // A client that declared none: no passthrough was built, so no flush can have run.
    expect(seen.at(0)).toMatchObject({ declaredTools: 0, passthrough: false })
  })

  test("a fresh turn resumes nothing — the three session options are absent, not empty", async () => {
    const spy = spyQuery()
    await (await invoker(spy).invoke(invocation())).text()

    expect(spy.options[0]).not.toHaveProperty("resume")
    expect(spy.options[0]).not.toHaveProperty("forkSession")
    expect(spy.options[0]).not.toHaveProperty("resumeSessionAt")
  })

  test("a resume plan reaches the SDK verbatim", async () => {
    const spy = spyQuery()
    await (
      await invoker(spy).invoke(
        invocation({
          session: {
            kind: "resume",
            sdkSessionId: "sess_9",
            lineage: "continuation",
            deltaFrom: 0,
          },
        }),
      )
    ).text()

    expect(spy.options[0]?.resume).toBe("sess_9")
    expect(spy.options[0]?.forkSession).toBeUndefined()
  })

  test("an undo forks at the assistant message the plan named", async () => {
    const spy = spyQuery()
    await (
      await invoker(spy).invoke(
        invocation({
          session: {
            kind: "fork",
            sdkSessionId: "sess_9",
            resumeSessionAt: "uuid-7",
            deltaFrom: 0,
          },
        }),
      )
    ).text()

    expect(spy.options[0]?.resume).toBe("sess_9")
    expect(spy.options[0]?.forkSession).toBe(true)
    expect(spy.options[0]?.resumeSessionAt).toBe("uuid-7")
  })

  test("a client that sent no tools gets no MCP server and no hook", async () => {
    const spy = spyQuery()
    await (await invoker(spy).invoke(invocation())).text()

    expect(spy.options[0]?.mcpServers).toBeUndefined()
    expect(spy.options[0]?.hooks).toBeUndefined()
  })

  test("a client that sent tools gets them registered, and the allowlist stays empty", async () => {
    const spy = spyQuery()
    await (
      await invoker(spy).invoke(
        invocation({
          body: body({
            messages: [{ role: "user", content: "weather?" }],
            tools: [{ name: "get_weather", description: "d", input_schema: { type: "object" } }],
          }),
        }),
      )
    ).text()

    expect(Object.keys(spy.options[0]?.mcpServers ?? {})).toEqual(["client"])
    expect(spy.options[0]?.hooks?.PreToolUse).toBeDefined()
    expect(spy.options[0]?.allowedTools).toEqual([])
  })
})

describe("what the turn reports back", () => {
  test("the session is reported once, after the stream ends, with the undo point", async () => {
    const reports: SdkSessionReport[] = []
    const spy = spyQuery(() =>
      sdkQueryStream({
        sessionId: "sess_new",
        turns: [
          [
            { type: "assistant", uuid: "uuid-5", message: { role: "assistant", content: [] } },
            ...ONE_TURN,
          ],
        ],
      }),
    )

    const response = await invoker(spy).invoke(
      invocation({ onSession: (report: SdkSessionReport) => reports.push(report) }),
    )
    await response.text()

    expect(reports).toEqual([{ sdkSessionId: "sess_new", assistantUuid: "uuid-5" }])
  })

  test("a subagent's assistant uuid is never the undo point", async () => {
    const reports: SdkSessionReport[] = []
    const spy = spyQuery(() =>
      sdkQueryStream({
        sessionId: "sess_new",
        turns: [
          [
            {
              type: "assistant",
              uuid: "uuid-subagent",
              parent_tool_use_id: "toolu_1",
              message: { role: "assistant", content: [] },
            },
            ...ONE_TURN,
          ],
        ],
      }),
    )

    await (
      await invoker(spy).invoke(
        invocation({ onSession: (report: SdkSessionReport) => reports.push(report) }),
      )
    ).text()

    expect(reports).toEqual([{ sdkSessionId: "sess_new" }])
  })

  test("a turn that named no session reports nothing — a binding with no id pins for no gain", async () => {
    const reports: SdkSessionReport[] = []
    const spy = spyQuery(() => ({
      async *[Symbol.asyncIterator]() {
        for (const event of ONE_TURN) yield event
        yield { type: "result", subtype: "success" }
      },
    }))

    await (
      await invoker(spy).invoke(
        invocation({ onSession: (report: SdkSessionReport) => reports.push(report) }),
      )
    ).text()

    expect(reports).toEqual([])
  })

  test("every rate_limit_event is forwarded to account state, never to the client", async () => {
    const seen: unknown[] = []
    const spy = spyQuery(() =>
      sdkQueryStream({
        turns: [ONE_TURN],
        rateLimitInfo: { status: "rejected", rateLimitType: "five_hour" },
      }),
    )

    const response = await invoker(spy).invoke(
      invocation({ onRateLimit: (info: unknown) => seen.push(info) }),
    )
    const answered = await response.text()

    expect(seen).toEqual([{ status: "rejected", rateLimitType: "five_hour" }])
    expect(answered).not.toContain("five_hour")
  })
})

describe("the subprocess slot", () => {
  test("is held for the whole stream and released once it ends", async () => {
    const concurrency = createSdkConcurrency({ global: 4, perAccount: 2 })
    const duringQuery: number[] = []
    const spy = spyQuery(() => ({
      async *[Symbol.asyncIterator]() {
        duringQuery.push(concurrency.inFlight)
        yield* sdkQueryStream({ turns: [ONE_TURN] })
      },
    }))

    const { invoke } = invoker(spy, concurrency)
    const response = await invoke(invocation())
    await response.text()

    expect(duringQuery).toEqual([1])
    expect(concurrency.inFlight).toBe(0)
    expect(concurrency.inFlightFor("sub-1")).toBe(0)
  })

  test("is released when the turn fails, so one bad account cannot exhaust the replica", async () => {
    const concurrency = createSdkConcurrency({ global: 4, perAccount: 2 })
    const spy = spyQuery(() => ({
      // biome-ignore lint/correctness/useYield: the failure is the point — nothing is ever yielded.
      async *[Symbol.asyncIterator](): AsyncIterator<unknown> {
        throw new Error("Claude AI usage limit reached")
      },
    }))

    const { invoke } = invoker(spy, concurrency)
    await expect(invoke(invocation())).rejects.toThrow("usage limit reached")
    expect(concurrency.inFlight).toBe(0)
  })

  test("a caller aborted while queued throws the signal's own reason and spawns nothing", async () => {
    const concurrency = createSdkConcurrency({ global: 1, perAccount: 1 })
    const hold = Promise.withResolvers<void>()
    const spy = spyQuery(() => ({
      async *[Symbol.asyncIterator]() {
        // The first caller holds the only slot until the assertions are done.
        await hold.promise
        yield undefined
      },
    }))

    const { invoke } = invoker(spy, concurrency)
    const first = invoke(
      invocation({ body: body({ messages: [{ role: "user", content: "hello" }], stream: true }) }),
    )
    await Promise.resolve()

    const controller = new AbortController()
    const queued = invoke(invocation({ signal: controller.signal }))
    controller.abort(Object.assign(new Error("deadline"), { name: "TimeoutError" }))

    await expect(queued).rejects.toMatchObject({ name: "TimeoutError" })
    expect(spy.options).toHaveLength(1)

    // Settled here: abandoned, it met the 90 s idle guard in whichever file was running by then.
    hold.resolve()
    await (await first).text()
    expect(concurrency.inFlight).toBe(0)
  })

  test("two accounts invoked concurrently never share a directory or a slot", async () => {
    const concurrency = createSdkConcurrency({ global: 4, perAccount: 2 })
    const launchedConfigDir: Record<string, string> = {}
    const launchedCwds: string[] = []
    let releaseA: (() => void) | undefined
    let releaseB: (() => void) | undefined

    const invoke = createSdkInvoker({
      concurrency,
      resolveCli: () => CLI,
      runQuery: ({ options }) => {
        // The Account is identified by CLAUDE_CONFIG_DIR, not by cwd: the cwd is now one shared
        // neutral workspace and carries no account identity at all (#296).
        const configDir = (options.env as Record<string, string>).CLAUDE_CONFIG_DIR
        if (configDir === undefined) throw new Error("no CLAUDE_CONFIG_DIR was launched")
        const accountId = configDir.endsWith("/acct-a") ? "acct-a" : "acct-b"
        launchedConfigDir[accountId] = configDir
        launchedCwds.push(options.cwd as string)
        return {
          async *[Symbol.asyncIterator]() {
            // Stalls until the test releases it, so both calls are provably in flight together —
            // not merely serialized by an event loop that never actually overlapped them.
            await new Promise<void>((resolve) => {
              if (accountId === "acct-a") releaseA = resolve
              else releaseB = resolve
            })
            for (const event of ONE_TURN) yield event
          },
        }
      },
    })

    const a = invoke(invocation({ accountId: "acct-a", configDir: "/data/accounts/acct-a" }))
    const b = invoke(invocation({ accountId: "acct-b", configDir: "/data/accounts/acct-b" }))
    // Drained rather than counted: how many microtasks sit between the call and the launch is an
    // implementation detail (the refresh-window gate added one), and a test that hardcodes it
    // breaks on changes that do not change what it is asserting.
    for (let tick = 0; tick < 50 && (releaseA === undefined || releaseB === undefined); tick += 1) {
      await Promise.resolve()
    }

    // Overlap is real: both accounts hold their own slot and were launched against their own
    // config directory at the same time, not one after the other.
    expect(concurrency.inFlightFor("acct-a")).toBe(1)
    expect(concurrency.inFlightFor("acct-b")).toBe(1)
    expect(concurrency.inFlight).toBe(2)
    expect(launchedConfigDir["acct-a"]).toBe("/data/accounts/acct-a")
    expect(launchedConfigDir["acct-b"]).toBe("/data/accounts/acct-b")
    // Isolation lives in CLAUDE_CONFIG_DIR, never in the cwd: both launched in the same neutral
    // workspace, naming neither Account (#296).
    expect(new Set(launchedCwds)).toEqual(new Set(["/data/accounts/workspace"]))

    releaseA?.()
    releaseB?.()
    const [resA, resB] = await Promise.all([a, b])
    await resA.text()
    await resB.text()

    expect(concurrency.inFlight).toBe(0)
    expect(concurrency.inFlightFor("acct-a")).toBe(0)
    expect(concurrency.inFlightFor("acct-b")).toBe(0)
  })
})

describe("permits never leak, even when the launch itself is what throws", () => {
  test("a throw between the acquire and the stream hands both permits back", async () => {
    const concurrency = createSdkConcurrency({ global: 4, perAccount: 2 })
    const spy = spyQuery()
    const { invoke } = invoker(spy, concurrency)

    // A signal-shaped object with no `addEventListener`: the concurrency gate admits it (a free
    // permit only reads `.aborted`), and `createQueryLaunch` then throws wiring the abort bridge —
    // after the permits were granted, before any stream existed whose end could release them.
    // Before the fix, four of these wedged the account forever and ten wedged the replica.
    const broken = { aborted: false } as unknown as AbortSignal
    await expect(invoke(invocation({ signal: broken }))).rejects.toThrow()

    expect(spy.options).toHaveLength(0)
    expect(concurrency.inFlight).toBe(0)
    expect(concurrency.inFlightFor("sub-1")).toBe(0)
  })
})

describe("a busy session is retried once, in place, as a fork", () => {
  const RESUME = {
    kind: "resume",
    sdkSessionId: "sess_9",
    lineage: "continuation",
    deltaFrom: 0,
  } as const
  const BUSY = "Session sess_9 is currently running as a background agent"

  const busyStream = (): AsyncIterable<unknown> => ({
    // biome-ignore lint/correctness/useYield: the CLI's refusal is thrown before any output.
    async *[Symbol.asyncIterator](): AsyncIterator<unknown> {
      throw new Error(BUSY)
    },
  })

  /** Like {@link spyQuery}, but each call gets its own stream — the busy-then-served shape. */
  function spySequence(streams: readonly (() => AsyncIterable<unknown>)[]): Spy {
    const options: Options[] = []
    const prompts: unknown[] = []
    let call = 0

    return {
      options,
      prompts,
      query: ({ prompt, options: launched }) => {
        options.push(launched)
        const stream = streams[Math.min(call, streams.length - 1)] ?? busyStream
        call += 1
        void (async () => {
          for await (const message of prompt) prompts.push(message)
        })()
        return {
          async *[Symbol.asyncIterator]() {
            yield* stream()
          },
        }
      },
    }
  }

  test("the retry launches the same session with forkSession, and it serves the answer", async () => {
    const concurrency = createSdkConcurrency({ global: 4, perAccount: 2 })
    const spy = spySequence([busyStream, () => sdkQueryStream({ turns: [ONE_TURN] })])
    const { invoke } = invoker(spy, concurrency)

    const response = await invoke(invocation({ session: RESUME }))
    expect(response.status).toBe(200)
    const answered = (await response.json()) as Record<string, unknown>
    expect(answered.content).toEqual([{ type: "text", text: "pong" }])

    expect(spy.options).toHaveLength(2)
    // First attempt: the plan verbatim. Second: the same session, forked at the tip — no rewind
    // point, because nothing was undone; the fork inherits the full history warm.
    expect(spy.options[0]?.resume).toBe("sess_9")
    expect(spy.options[0]?.forkSession).toBeUndefined()
    expect(spy.options[1]?.resume).toBe("sess_9")
    expect(spy.options[1]?.forkSession).toBe(true)
    expect(spy.options[1]).not.toHaveProperty("resumeSessionAt")

    expect(concurrency.inFlight).toBe(0)
    expect(concurrency.inFlightFor("sub-1")).toBe(0)
  })

  test("one retry, not a loop: a fork that comes back busy is a real failure", async () => {
    const concurrency = createSdkConcurrency({ global: 4, perAccount: 2 })
    const spy = spySequence([busyStream, busyStream])
    const { invoke } = invoker(spy, concurrency)

    await expect(invoke(invocation({ session: RESUME }))).rejects.toThrow("background agent")
    expect(spy.options).toHaveLength(2)
    expect(concurrency.inFlight).toBe(0)
  })

  test("only a resume plan retries — fresh cannot be busy, a fork already forked", async () => {
    for (const session of [
      FRESH,
      { kind: "fork", sdkSessionId: "sess_9", resumeSessionAt: "uuid-7", deltaFrom: 0 } as const,
    ]) {
      const spy = spySequence([busyStream])
      const { invoke } = invoker(spy)

      await expect(invoke(invocation({ session }))).rejects.toThrow("background agent")
      expect(spy.options).toHaveLength(1)
    }
  })

  test("a non-busy failure of a resume is not retried in place", async () => {
    const spy = spySequence([
      (): AsyncIterable<unknown> => ({
        // biome-ignore lint/correctness/useYield: the failure is the point.
        async *[Symbol.asyncIterator](): AsyncIterator<unknown> {
          throw new Error("Claude AI usage limit reached")
        },
      }),
    ])
    const { invoke } = invoker(spy)

    await expect(invoke(invocation({ session: RESUME }))).rejects.toThrow("usage limit reached")
    expect(spy.options).toHaveLength(1)
  })

  test("once bytes are on the wire there is no retry — the failure is a terminal frame", async () => {
    const midStream = (): AsyncIterable<unknown> => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "system", subtype: "init", session_id: "sess_9" }
        yield wireEvent({
          type: "message_start",
          message: { id: "msg_1", type: "message", role: "assistant", content: [] },
        })
        yield wireEvent({
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        })
        throw new Error(BUSY)
      },
    })

    const spy = spySequence([midStream])
    const { invoke } = invoker(spy)
    const response = await invoke(
      invocation({
        session: RESUME,
        body: body({ messages: [{ role: "user", content: "ping" }], stream: true }),
      }),
    )

    // The stream had already started, so the busy failure arrives as a terminal error frame in
    // the one response — never as a second query() behind the client's back.
    expect(response.status).toBe(200)
    const sse = await response.text()
    expect(sse).toContain("event: message_start")
    expect(sse).toContain("event: error")
    expect(spy.options).toHaveLength(1)
  })
})

describe("a router with no usable claude binary", () => {
  test("fails by name, spawns nothing, and never takes a slot", async () => {
    const concurrency = createSdkConcurrency({ global: 4, perAccount: 2 })
    const spy = spyQuery()
    const invoke = createSdkInvoker({
      concurrency,
      runQuery: spy.query,
      resolveCli: () => ({
        ok: false,
        attempts: [{ source: "path_lookup", path: null, rejection: "unresolved" }],
      }),
    })

    await expect(invoke(invocation())).rejects.toThrow("no usable claude binary")
    expect(spy.options).toHaveLength(0)
    expect(concurrency.inFlight).toBe(0)
  })

  test("a resolution that succeeded once is not walked again on the next request", async () => {
    let walks = 0
    const spy = spyQuery()
    const invoke = createSdkInvoker({
      concurrency: createSdkConcurrency({ global: 4, perAccount: 2 }),
      runQuery: spy.query,
      resolveCli: () => {
        walks += 1
        return CLI
      },
    })

    await (await invoke(invocation())).text()
    await (await invoke(invocation())).text()

    expect(walks).toBe(1)
  })
})

describe("what a failure carries to the classifier", () => {
  test("the subprocess's stderr tail rides the error, so a crash is not read as an auth failure", async () => {
    const spy: Spy = {
      options: [],
      prompts: [],
      query: ({ options }) => {
        options.stderr?.("node: symbol lookup error: /opt/claude/claude\n")
        return {
          // biome-ignore lint/correctness/useYield: the throw is what this fixture exists to do.
          async *[Symbol.asyncIterator](): AsyncIterator<unknown> {
            throw new Error("process exited with code 1")
          },
        }
      },
    }

    const { invoke } = invoker(spy)
    const failure = await invoke(invocation()).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(Error)
    expect(Reflect.get(failure as object, "message")).toBe("process exited with code 1")
    expect(Reflect.get(failure as object, "stderr")).toContain("symbol lookup error")
  })

  test("an error that already carries stderr keeps its own", async () => {
    const spy: Spy = {
      options: [],
      prompts: [],
      query: ({ options }) => {
        options.stderr?.("router-collected")
        return {
          // biome-ignore lint/correctness/useYield: the throw is what this fixture exists to do.
          async *[Symbol.asyncIterator](): AsyncIterator<unknown> {
            throw Object.assign(new Error("exited with code 1"), { stderr: "sdk-collected" })
          },
        }
      },
    }

    const { invoke } = invoker(spy)
    const failure = await invoke(invocation()).catch((error: unknown) => error)
    expect(Reflect.get(failure as object, "stderr")).toBe("sdk-collected")
  })
})

describe("a forced tool_choice the turn did not honour", () => {
  /** One `any`-forced body: tools declared, a call required, nothing else decided yet. */
  function forced(extra: Record<string, unknown> = {}): Uint8Array {
    return body({
      messages: [{ role: "user", content: "weather?" }],
      tools: [{ name: "get_weather", description: "d", input_schema: { type: "object" } }],
      tool_choice: { type: "any" },
      ...extra,
    })
  }

  test("non-streaming with no captured call refuses, as a classified failure the chain can fail over on", async () => {
    const reports: SdkSessionReport[] = []
    const spy = spyQuery()
    const concurrency = createSdkConcurrency({ global: 4, perAccount: 2 })
    const { invoke } = invoker(spy, concurrency)

    const failure = await invoke(
      invocation({ body: forced(), onSession: (report: SdkSessionReport) => reports.push(report) }),
    ).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(Error)
    const { classification } = classifySdkFailure(failure)
    expect(classification.kind).toBe("server-error")
    expect(classification.status).toBe(502)
    expect(classification.retryable).toBe(true)
    expect(classification.signal).toBe("claude-sdk:forced-tool-unmet")

    // The refusal lands after the drain, so the once-guarded ends fire once each — not twice, and
    // not never: the session is reported and both permits are back.
    expect(reports).toEqual([{ sdkSessionId: "sess_1" }])
    expect(concurrency.inFlight).toBe(0)
    expect(concurrency.inFlightFor("sub-1")).toBe(0)
  })

  test("non-streaming with a captured call returns the turn normally", async () => {
    // The hook is the only surface that observes a call, so the fake SDK must fire it — the capture
    // lands before the deny-hold, which an already-aborted signal releases at once.
    const options: Options[] = []
    const prompts: unknown[] = []
    const spy: Spy = {
      options,
      prompts,
      query: ({ prompt, options: launched }) => {
        options.push(launched)
        const hook = launched.hooks?.PreToolUse?.[0]?.hooks[0]
        const call: PreToolUseHookInput = {
          hook_event_name: "PreToolUse",
          session_id: "sess_1",
          transcript_path: "/dev/null",
          cwd: "/data",
          tool_name: qualifyToolName("get_weather"),
          tool_input: { cityName: "Berlin" },
          tool_use_id: "toolu_1",
        }
        void (async () => {
          for await (const message of prompt) prompts.push(message)
        })()
        return {
          async *[Symbol.asyncIterator]() {
            hook?.(call, "toolu_1", { signal: AbortSignal.abort() })
            yield* sdkQueryStream({ turns: [ONE_TURN] })
          },
        }
      },
    }

    const { invoke } = invoker(spy)
    const response = await invoke(invocation({ body: forced() }))

    expect(response.status).toBe(200)
    const answered = (await response.json()) as Record<string, unknown>
    expect(answered.content).toEqual([{ type: "text", text: "pong" }])
  })

  // Another Account would stop the same way, so failing over spends a turn on each and then answers
  // a 502 that hides why. The client gets the answer and its stop reason instead.
  test.each(["refusal", "max_tokens", "model_context_window_exceeded", "pause_turn"])(
    "a turn that ended in %s before it could call is returned, not refused",
    async (stopReason) => {
      const spy = spyQuery(() =>
        sdkQueryStream({
          turns: [
            sdkTurn({
              blocks: [
                [
                  { type: "text", text: "" },
                  { type: "text_delta", text: "I can" },
                ],
              ],
              stopReason,
            }),
          ],
          result: { stop_reason: stopReason },
        }),
      )
      const { invoke } = invoker(spy)

      const response = await invoke(invocation({ body: forced() }))

      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        stop_reason: stopReason,
        content: [{ type: "text", text: "I can" }],
      })
    },
  )

  test("a streaming turn is returned, not refused — the refusal is not attempted there (v1 scope)", async () => {
    const spy = spyQuery()
    const { invoke } = invoker(spy)

    const response = await invoke(invocation({ body: forced({ stream: true }) }))

    // Pins the documented gap so it cannot silently deepen: bytes already flowed, so the turn that
    // forced a call and made none still answers 200, end to end.
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("text/event-stream")
    const sse = await response.text()
    expect(sse.indexOf("event: message_start")).toBe(0)
    expect(sse.trimEnd().endsWith(JSON.stringify({ type: "message_stop" }))).toBe(true)
  })

  test("a turn that ended in an upstream error frame is that error, never a forced-tool refusal", async () => {
    const spy = spyQuery(() =>
      sdkQueryStream({
        turns: [[wireEvent({ type: "error", error: { type: "api_error", message: "boom" } })]],
      }),
    )
    const { invoke } = invoker(spy)

    const response = await invoke(invocation({ body: forced() }))

    // The renderer answers an errored non-streaming turn with the error's own body under a 502
    // rather than throwing, so the drained turn has zero captures here too — and the refusal must
    // not fire on it. Before the status guard this threw the forced-tool-unmet sentence, misnaming
    // an upstream failure (a rate limit, a crash) as a compliance one.
    expect(response.status).toBe(502)
    const answered = (await response.json()) as Record<string, unknown>
    expect(answered).toEqual({ type: "error", error: { type: "api_error", message: "boom" } })
  })

  test('"none" never refuses — there is no passthrough to read captures from', async () => {
    const spy = spyQuery()
    const { invoke } = invoker(spy)

    const response = await invoke(invocation({ body: forced({ tool_choice: { type: "none" } }) }))

    expect(response.status).toBe(200)
    const answered = (await response.json()) as Record<string, unknown>
    expect(answered.content).toEqual([{ type: "text", text: "pong" }])
    expect(spy.options[0]?.mcpServers).toBeUndefined()
  })

  test("an undeclared forced tool name is the client's 400, and nothing is spawned", async () => {
    const spy = spyQuery()
    const concurrency = createSdkConcurrency({ global: 4, perAccount: 2 })
    const { invoke } = invoker(spy, concurrency)

    const failure = await invoke(
      invocation({ body: forced({ tool_choice: { type: "tool", name: "ghost" } }) }),
    ).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(Error)
    const { classification } = classifySdkFailure(failure)
    expect(classification.kind).toBe("invalid-request")
    expect(classification.status).toBe(400)
    expect(classification.retryable).toBe(false)
    expect(classification.signal).toBe("claude-sdk:tool-choice-unsatisfiable")
    // The AttemptFailure kind the breaker sees: exempt, not a strike against the account.
    expect(failoverKind(classification.kind, classification.status)).toBe("client-error")

    expect(spy.options).toHaveLength(0)
    expect(concurrency.inFlight).toBe(0)
  })

  test("a recognized type with an unreadable payload is the client's 400, and nothing is spawned", async () => {
    const spy = spyQuery()
    const concurrency = createSdkConcurrency({ global: 4, perAccount: 2 })
    const { invoke } = invoker(spy, concurrency)

    // The near miss: `{type:"tool"}` names a variant this vocabulary knows but omits the `name`
    // that variant requires — a client that tried to force a call and got the shape wrong. Before
    // the fix this parsed to null and ran as an ordinary optional turn, the silent downgrade in its
    // most invisible form.
    const failure = await invoke(
      invocation({ body: forced({ tool_choice: { type: "tool" } }) }),
    ).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(Error)
    const { classification } = classifySdkFailure(failure)
    expect(classification.kind).toBe("invalid-request")
    expect(classification.status).toBe(400)
    expect(classification.retryable).toBe(false)
    expect(classification.signal).toBe("claude-sdk:tool-choice-unsatisfiable")
    expect(failoverKind(classification.kind, classification.status)).toBe("client-error")

    // The throw is out of `readSdkRequest`, before a slot is taken or a subprocess exists.
    expect(spy.options).toHaveLength(0)
    expect(concurrency.inFlight).toBe(0)
  })
})

describe("the usage gauge rides the turn, off the response path", () => {
  interface GaugeSpy {
    readonly observed: { accountId: string; source: unknown }[]
    settle(): void
    readonly gauge: {
      capture(accountId: string): undefined
      observe(accountId: string, source: unknown): Promise<void>
    }
  }

  /** A gauge whose reading takes as long as the test says — the turn must never wait for it. */
  function gaugeSpy(): GaugeSpy {
    const observed: { accountId: string; source: unknown }[] = []
    let settle: () => void = () => {}
    const pending = new Promise<void>((resolve) => {
      settle = resolve
    })
    return {
      observed,
      settle: () => settle(),
      gauge: {
        capture: () => undefined,
        observe: (accountId, source) => {
          observed.push({ accountId, source })
          return pending
        },
      },
    }
  }

  test("is asked once, of the query object itself, and the answer does not wait for it", async () => {
    const spy = spyQuery()
    const concurrency = createSdkConcurrency({ global: 4, perAccount: 2 })
    const gauged = gaugeSpy()
    const invoke = createSdkInvoker({
      concurrency,
      runQuery: spy.query,
      resolveCli: () => CLI,
      usageGauge: gauged.gauge,
    })

    const response = await invoke(invocation())
    const answered = (await response.json()) as Record<string, unknown>
    expect(answered.content).toEqual([{ type: "text", text: "pong" }])

    // One reading, of the same object `query()` returned — no second launch, no second prompt.
    expect(gauged.observed).toHaveLength(1)
    expect(gauged.observed[0]?.accountId).toBe("sub-1")
    expect(spy.options).toHaveLength(1)
    expect(spy.prompts).toHaveLength(1)

    // The slot is held while the gauge is still in flight — a live subprocess is counted — and
    // handed back once it settles.
    expect(concurrency.inFlight).toBe(1)
    gauged.settle()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(concurrency.inFlight).toBe(0)
  })

  test("a turn that failed before answering never asks for a gauge", async () => {
    const spy = spyQuery(() => ({
      // biome-ignore lint/correctness/useYield: the throw is the fixture.
      async *[Symbol.asyncIterator](): AsyncIterator<unknown> {
        throw new Error("exited with code 1")
      },
    }))
    const gauged = gaugeSpy()
    const invoke = createSdkInvoker({
      concurrency: createSdkConcurrency({ global: 4, perAccount: 2 }),
      runQuery: spy.query,
      resolveCli: () => CLI,
      usageGauge: gauged.gauge,
    })

    await expect(invoke(invocation())).rejects.toThrow()
    expect(gauged.observed).toEqual([])
  })
})

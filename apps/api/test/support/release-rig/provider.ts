/**
 * The upstreams of the release rig: an OpenAI-compatible endpoint, ChatGPT's Codex surface behind a
 * login whose refresh tokens work exactly once, and Anthropic's Messages. What to answer is in the
 * request text: `chunks=<n> gap=<ms>`.
 */
export const TOKENS_IN = 7
export const TOKENS_OUT = 3
/** Short enough that several refreshes fall inside one release, in whichever process is due. */
const LOGIN_SECONDS = 4

/** Longer than a CLI that was told to end waits for the answer, and than it is given to end in. */
export const CLAUDE_LOGIN_MS = 3_000
/** Due again this long after it was renewed; the CLI renews five minutes ahead of the expiry. */
const CLAUDE_FRESH_MS = 4_000

export interface FakeProvider {
  readonly url: string
  readonly login: {
    refreshes(): number
    /** Refresh tokens presented a second time: a login two processes both refreshed. */
    reused(): number
  }
  readonly claude: {
    /** Refresh tokens spent, in the order the CLIs asked. */
    readonly spent: readonly string[]
    /** The refresh token that is good now: the saved login must carry it. */
    current(): string
    /** Resolves when the next refresh token arrives, `CLAUDE_LOGIN_MS` before it is answered. */
    asked(): Promise<void>
  }
  /** Upstream calls carrying an access token the issuer never minted or had already retired. */
  strayTokens(): number
  stop(): Promise<void>
}

export const FIRST_LOGIN = { access: "rig-access-0", refresh: "rig-refresh-0" } as const

export const FIRST_CLAUDE_LOGIN = {
  accessToken: "rig-claude",
  refreshToken: "rig-claude-refresh-0",
} as const

export function startProvider(): FakeProvider {
  let generation = 0
  let reused = 0
  let stray = 0
  const minted = new Set<string>([FIRST_LOGIN.access])
  const claudeAccess = new Set<string>([FIRST_CLAUDE_LOGIN.accessToken])
  const spent: string[] = []
  let currentClaude: string = FIRST_CLAUDE_LOGIN.refreshToken
  let asked = Promise.withResolvers<void>()

  const renewClaude = async (request: Request): Promise<Response> => {
    const { refresh_token: presented } = (await request.json()) as { refresh_token: string }
    const good = presented === currentClaude
    spent.push(presented)
    if (good) currentClaude = `rig-claude-refresh-${spent.length}`
    const next = { accessToken: `rig-claude-${spent.length}`, refreshToken: currentClaude }
    asked.resolve()
    asked = Promise.withResolvers()
    if (!good) return Response.json({ error: "invalid_grant" }, { status: 400 })
    claudeAccess.add(next.accessToken)
    await Bun.sleep(CLAUDE_LOGIN_MS)
    return Response.json({ ...next, expiresAt: Date.now() + 300_000 + CLAUDE_FRESH_MS })
  }

  const refresh = async (request: Request): Promise<Response> => {
    const body = (await request.json()) as { refresh_token?: string }
    if (body.refresh_token !== `rig-refresh-${generation}`) {
      reused += 1
      return Response.json({ error: "invalid_grant" }, { status: 400 })
    }
    generation += 1
    const access = `rig-access-${generation}`
    minted.add(access)
    return Response.json({
      access_token: access,
      refresh_token: `rig-refresh-${generation}`,
      expires_in: LOGIN_SECONDS,
    })
  }

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url)
      if (pathname === "/issuer/oauth/token") return refresh(request)
      if (pathname === "/claude/v1/oauth/token") return renewClaude(request)
      if (request.method !== "POST") return new Response("not found", { status: 404 })
      const text = await request.text()
      const plan = {
        chunks: Number(/chunks=(\d+)/.exec(text)?.[1] ?? 1),
        gapMs: Number(/gap=(\d+)/.exec(text)?.[1] ?? 0),
        stream: /"stream":\s*true/.test(text),
      }
      if (pathname === "/chatgpt/backend-api/codex/responses") {
        const token = request.headers.get("authorization")?.replace("Bearer ", "") ?? ""
        if (!minted.has(token)) stray += 1
        return sse(responsesEvents(plan.chunks), plan.gapMs)
      }
      if (pathname === "/anthropic/v1/messages") {
        const token = request.headers.get("authorization")?.replace("Bearer ", "") ?? ""
        if (!claudeAccess.has(token)) stray += 1
        return plan.stream ? sse(messagesEvents(plan.chunks), plan.gapMs) : Response.json(message())
      }
      if (pathname === "/compat/v1/chat/completions")
        return plan.stream ? sse(chatEvents(plan.chunks), plan.gapMs) : Response.json(completion())
      return new Response("not found", { status: 404 })
    },
  })
  return {
    url: `http://127.0.0.1:${server.port}`,
    login: { refreshes: () => generation, reused: () => reused },
    claude: { spent, current: () => currentClaude, asked: () => asked.promise },
    strayTokens: () => stray,
    stop: () => server.stop(true),
  }
}

function sse(frames: readonly string[], gapMs: number): Response {
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for (const frame of frames) {
            controller.enqueue(encoder.encode(frame))
            if (gapMs > 0) await Bun.sleep(gapMs)
          }
          controller.close()
        } catch {
          // The router cancelled this answer; the client side of the rig counts it.
        }
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  )
}

const data = (value: object): string => `data: ${JSON.stringify(value)}\n\n`
const named = (value: { readonly type: string }): string => `event: ${value.type}\n${data(value)}`
const pieces = (count: number): string[] => Array.from({ length: count }, (_, at) => `<${at}>`)

const chatUsage = {
  prompt_tokens: TOKENS_IN,
  completion_tokens: TOKENS_OUT,
  total_tokens: TOKENS_IN + TOKENS_OUT,
}
const chat = (delta: object, finish: string | null) => ({
  id: "chatcmpl-rig",
  object: "chat.completion.chunk",
  created: 1,
  model: "rig-chat",
  choices: [{ index: 0, delta, finish_reason: finish }],
})
const chatEvents = (count: number): string[] => [
  ...pieces(count).map((content) => data(chat({ role: "assistant", content }, null))),
  data({ ...chat({}, "stop"), usage: chatUsage }),
  "data: [DONE]\n\n",
]
const completion = () => ({
  id: "chatcmpl-rig",
  object: "chat.completion",
  created: 1,
  model: "rig-chat",
  choices: [{ index: 0, message: { role: "assistant", content: "<0>" }, finish_reason: "stop" }],
  usage: chatUsage,
})

const messagesEvents = (count: number): string[] => [
  named({
    type: "message_start",
    message: { ...message(), content: [], stop_reason: null },
  } as { type: string }),
  named({
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "" },
  } as { type: string }),
  ...pieces(count).map((text) =>
    named({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text },
    } as { type: string }),
  ),
  named({ type: "content_block_stop", index: 0 } as { type: string }),
  named({
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: TOKENS_OUT },
  } as { type: string }),
  named({ type: "message_stop" }),
]
const message = () => ({
  id: "msg_rig",
  type: "message",
  role: "assistant",
  model: "claude-opus-5-5",
  content: [{ type: "text", text: "<0>" }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: TOKENS_IN, output_tokens: TOKENS_OUT },
})

const response = (status: string, output: readonly object[]) => ({
  id: "resp_rig",
  object: "response",
  created_at: 1,
  model: "gpt-rig",
  status,
  output,
  usage: {
    input_tokens: TOKENS_IN,
    output_tokens: TOKENS_OUT,
    total_tokens: TOKENS_IN + TOKENS_OUT,
  },
})
const responsesEvents = (count: number): string[] => {
  const item = { id: "msg_rig", type: "message", role: "assistant", status: "completed" }
  const text = pieces(count).join("")
  return [
    named({ type: "response.created", response: response("in_progress", []) } as { type: string }),
    ...pieces(count).map((delta) =>
      named({
        type: "response.output_text.delta",
        item_id: item.id,
        output_index: 0,
        content_index: 0,
        delta,
      } as { type: string }),
    ),
    named({
      type: "response.completed",
      response: response("completed", [
        { ...item, content: [{ type: "output_text", text, annotations: [] }] },
      ]),
    } as { type: string }),
  ]
}

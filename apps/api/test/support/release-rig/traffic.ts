import { lane } from "./client"

/** More than one account may have owners (64): all of them wait for the login at the same moment. */
const CLAUDE_CLIENTS = 80

/** One kind of request: what it sends, and how its whole answer is recognised. */
export interface Kind {
  readonly name: "chat" | "codex" | "claude"
  readonly path: string
  readonly body: (text: string, stream: boolean) => object
  readonly last: string
}
export const KINDS: readonly Kind[] = [
  {
    name: "chat",
    path: "/v1/chat/completions",
    body: (content, stream) => ({
      model: "rig-chat",
      stream,
      messages: [{ role: "user", content }],
    }),
    last: "data: [DONE]",
  },
  {
    name: "codex",
    path: "/v1/responses",
    body: (text) => ({
      model: "gpt-rig",
      stream: true,
      store: false,
      instructions: "rig",
      input: [{ role: "user", content: [{ type: "input_text", text }] }],
    }),
    last: "event: response.completed",
  },
  {
    name: "claude",
    path: "/v1/messages",
    body: (content, stream) => ({
      model: "claude-opus-5-5",
      max_tokens: 64,
      stream,
      messages: [{ role: "user", content }],
    }),
    last: "event: message_stop",
  },
]

export interface Sent {
  readonly id: string
  readonly kind: Kind["name"]
  readonly stream: boolean
  readonly startedAt: number
  readonly tookMs: number
  /** Undefined when the whole answer arrived. */
  readonly lost?: string
}

/** Six to nine seconds a stream: longer than the grace, so each release has several open across it. */
const ACROSS_A_RELEASE = (): number => 60 + Math.floor(Math.random() * 30)

/** A pause between two requests of one client: about 200 a second in all, not what a CPU can do. */
const PAUSE_MS = { claude: 1_000, chat: 50, codex: 50 } as const

/**
 * Constant traffic: short requests on pooled connections, and a long stream a second. `streamChunks`
 * is each stream's length, a tenth of a second a chunk: `finish` waits for the last one to run out.
 */
export function traffic(
  port: number,
  key: string,
  kinds: readonly Kind[],
  run = "rig",
  claudeClients = CLAUDE_CLIENTS,
  streamChunks = ACROSS_A_RELEASE,
) {
  const sent: Sent[] = []
  let running = true
  let chunksOf = streamChunks
  let count = 0
  const send = async (
    on: ReturnType<typeof lane>,
    kind: Kind,
    chunks: number,
    gap: number,
    uploadPauseMs = 0,
  ) => {
    const id = `${run}-${kind.name}-${++count}`
    const stream = chunks > 1
    const startedAt = Date.now()
    const done = (lost?: string) =>
      void sent.push({
        id,
        kind: kind.name,
        stream,
        startedAt,
        tookMs: Date.now() - startedAt,
        ...(lost === undefined ? {} : { lost }),
      })
    try {
      const answer = await on.post(
        kind.path,
        { authorization: `Bearer ${key}`, "x-request-id": id },
        JSON.stringify(kind.body(`chunks=${chunks} gap=${gap}`, stream)),
        uploadPauseMs,
      )
      const whole =
        answer.body.includes(`<${chunks - 1}>`) &&
        (!(stream || kind.name === "codex") || answer.body.includes(kind.last))
      if (answer.status !== 200) done(`${answer.status} ${answer.body.slice(0, 200)}`)
      else
        done(
          whole ? undefined : `cut after ${answer.body.length} bytes: ${answer.body.slice(-200)}`,
        )
    } catch (error) {
      done(String(error))
    }
  }
  const shorts = kinds.flatMap((kind) =>
    Array.from({ length: kind.name === "claude" ? claudeClients : 3 }, async () => {
      const on = lane(port)
      while (running) {
        await send(on, kind, 1, 0)
        await Bun.sleep(PAUSE_MS[kind.name])
      }
      on.drop()
    }),
  )
  const streams: Promise<void>[] = []
  const longs = kinds.map(async (kind) => {
    while (running) {
      const on = lane(port)
      streams.push(send(on, kind, chunksOf(), 100).finally(on.drop))
      await Bun.sleep(1_000)
    }
  })
  return {
    sent,
    /** From here on every new stream is this many chunks: the release it had to outlast is over. */
    shortenStreams: (chunks: number) => {
      chunksOf = () => chunks
    },
    /** One request of each kind whose body takes `pauseMs` to arrive, on connections of their own. */
    slowUploads: (pauseMs: number) => {
      for (const kind of kinds) {
        const on = lane(port)
        streams.push(send(on, kind, 1, 0, pauseMs).finally(on.drop))
      }
    },
    async finish() {
      running = false
      await Promise.all([...shorts, ...longs])
      await Promise.all(streams)
    },
  }
}

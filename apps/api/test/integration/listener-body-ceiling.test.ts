import { afterAll, describe, expect, test } from "bun:test"
import { connect } from "node:net"
import { listenOptions } from "../../src/config/listen"
import { bearer, harness, KEY, settle } from "./harness"

/**
 * `MAX_REQUEST_BODY_BYTES` on the real listener. `app.request` cannot see this: `Bun.serve` has a
 * ceiling of its own and answers over it before the app runs — an empty `413` with no error object,
 * no request id and no usage row, where the docs promise `request_too_large` in the caller's dialect.
 */
const LIMIT = 4_096
const { app, upstream, usage } = harness({ responses: [], maxBodyBytes: LIMIT })
const server = Bun.serve({
  ...listenOptions({ port: 0, serverIdleTimeoutSeconds: 60 }),
  hostname: "127.0.0.1",
  fetch: app.fetch,
})
afterAll(() => server.stop(true))

const OPENING = '{"model":"claude-opus-5","messages":[{"role":"user","content":"'

/** Announces `length` bytes, sends only the opening ones, and resolves with the whole answer. */
function announce(path: string, length: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let answer = ""
    const socket = connect(Number(server.port), "127.0.0.1", () => {
      socket.write(
        `POST ${path} HTTP/1.1\r\nHost: router\r\nAuthorization: Bearer ${KEY}\r\n` +
          `Content-Type: application/json\r\nContent-Length: ${length}\r\n\r\n${OPENING}`,
      )
    })
    socket.on("data", (data) => {
      answer += data.toString()
      // The answer is all this client waits for: the rest of its body never goes out.
      if (answer.includes("}}")) socket.end()
    })
    socket.on("close", () => resolve(answer))
    socket.on("error", reject)
  })
}

/** Every refusal since the last look is on the record as what it was, and no upstream was called. */
async function expectRecorded(refusals: number): Promise<void> {
  await settle()
  const rows = usage.rows.splice(0)
  expect(rows.map((row) => [row.outcome, row.responseStatus])).toEqual(
    Array.from({ length: refusals }, () => ["request_too_large", 413]),
  )
  expect(upstream.calls).toHaveLength(0)
}

describe("a body over the ceiling, on the real listener", () => {
  test("a declared length is refused before the body arrives, typed in each dialect", async () => {
    // Past Bun's own default ceiling (128 MiB) as well, so dropping the option cannot pass.
    const anthropic = await announce("/v1/messages", 4 * 1024 ** 3)
    expect(anthropic).toStartWith("HTTP/1.1 413")
    expect(anthropic).toContain("x-router-request-id")
    expect(anthropic).toContain('"type":"request_too_large"')

    const openai = await announce("/v1/chat/completions", 4 * 1024 ** 3)
    expect(openai).toStartWith("HTTP/1.1 413")
    expect(openai).toContain('"code":"request_too_large"')
    await expectRecorded(2)
  })

  test("a chunked body is refused as it passes the ceiling, typed", async () => {
    let chunks = 0
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new TextEncoder().encode(OPENING)),
      pull(controller) {
        chunks += 1
        if (chunks > 64) controller.close()
        else controller.enqueue(new Uint8Array(1_024).fill(120))
      },
    })

    const res = await fetch(new URL("/v1/messages", server.url), {
      method: "POST",
      headers: bearer(),
      body,
      duplex: "half",
    } as RequestInit)

    expect(res.status).toBe(413)
    expect(await res.json()).toMatchObject({ type: "error", error: { type: "request_too_large" } })
    await expectRecorded(1)
  })
})

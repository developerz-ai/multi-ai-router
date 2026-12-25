import { connect, type Socket } from "node:net"

/**
 * One keep-alive HTTP/1.1 client over a raw socket. `fetch` would hide what the rig measures: bun's
 * retries a request whose pooled connection died under it, and a client without that retry loses it.
 * A lane sends one request at a time, reuses its connection until the server closes it or says
 * `Connection: close`, and reports a request as answered only when its whole response arrived.
 */
export interface Answer {
  readonly status: number
  readonly body: string
}

export class Lost extends Error {}

export function lane(port: number) {
  let socket: Socket | undefined
  const drop = () => {
    socket?.destroy()
    socket = undefined
  }

  const open = async (): Promise<Socket> => {
    if (socket !== undefined && !socket.destroyed && socket.readable) return socket
    const fresh = connect(port, "127.0.0.1")
    // The server closing an idle connection is an ordinary event: the next request opens another.
    fresh.on("error", () => {})
    fresh.on("end", () => {
      if (socket === fresh) drop()
    })
    await new Promise<void>((resolve, reject) => {
      fresh.once("connect", resolve)
      fresh.once("error", () => reject(new Lost("connection refused")))
    })
    socket = fresh
    return fresh
  }

  return {
    drop,
    /** `pauseMs` splits the upload: the second half of the body follows that much later. */
    async post(
      path: string,
      headers: Record<string, string>,
      body: string,
      pauseMs = 0,
    ): Promise<Answer> {
      const wire = await open()
      const head = Object.entries({
        host: "rig",
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(body)),
        ...headers,
      }).map(([name, value]) => `${name}: ${value}\r\n`)
      return new Promise<Answer>((resolve, reject) => {
        let seen = Buffer.alloc(0)
        const finish = (settle: () => void) => {
          wire.off("data", onData)
          wire.off("close", onClose)
          settle()
        }
        const onClose = () =>
          finish(() => {
            drop()
            reject(new Lost(`connection closed after ${seen.length} bytes of the response`))
          })
        const onData = (part: Buffer) => {
          seen = Buffer.concat([seen, part])
          const answer = readAnswer(seen)
          if (answer === undefined) return
          finish(() => {
            if (answer.close) drop()
            resolve(answer)
          })
        }
        wire.on("data", onData)
        wire.on("close", onClose)
        const half = pauseMs > 0 ? Math.floor(body.length / 2) : body.length
        wire.write(`POST ${path} HTTP/1.1\r\n${head.join("")}\r\n${body.slice(0, half)}`)
        if (pauseMs > 0) setTimeout(() => wire.write(body.slice(half)), pauseMs)
      })
    },
  }
}

/** The complete response in `bytes`, or undefined while more of it is to come. */
function readAnswer(bytes: Buffer): (Answer & { readonly close: boolean }) | undefined {
  const split = bytes.indexOf("\r\n\r\n")
  if (split < 0) return undefined
  const head = bytes.subarray(0, split).toString("latin1")
  const payload = bytes.subarray(split + 4)
  const status = Number(head.split(" ", 2)[1])
  const close = /^connection:\s*close\s*$/im.test(head)
  const length = /^content-length:\s*(\d+)/im.exec(head)?.[1]
  if (length !== undefined) {
    if (payload.length < Number(length)) return undefined
    return { status, close, body: payload.subarray(0, Number(length)).toString("utf8") }
  }
  const body = readChunked(payload)
  return body === undefined ? undefined : { status, close, body }
}

function readChunked(payload: Buffer): string | undefined {
  const parts: Buffer[] = []
  let at = 0
  for (;;) {
    const line = payload.indexOf("\r\n", at)
    if (line < 0) return undefined
    const size = Number.parseInt(payload.subarray(at, line).toString("latin1"), 16)
    if (size === 0)
      return payload.length >= line + 4 ? Buffer.concat(parts).toString("utf8") : undefined
    if (payload.length < line + 2 + size + 2) return undefined
    parts.push(payload.subarray(line + 2, line + 2 + size))
    at = line + 2 + size + 2
  }
}

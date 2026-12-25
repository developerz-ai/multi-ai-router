/**
 * What a leaving listener owes the requests and connections it already has.
 *
 * **`Connection: close` on every answer once the process is leaving.** A balancer stops choosing this
 * process for new connections, but a client that pooled one keeps using it, and nothing short of a
 * closed connection moves it. Closing the listener ends an idle one at once (bun 1.5), so a request
 * written in that instant is lost with no answer. Saying it on the answers before moves every client
 * that is talking during the grace, and leaves only connections that were silent all through it.
 *
 * **`answered`.** Failover is over once a request has its response, so from then on it can ask this
 * process for nothing new. That is the moment the config-dir accounts may leave.
 */
export interface Serving<Server> {
  fetch(request: Request, server: Server): Response | Promise<Response>
  /** Resolves once every request accepted so far has its response, or after `withinMs`. */
  answered(withinMs: number): Promise<void>
}

export function createServing<Server>(
  handler: (request: Request, server: Server) => Response | Promise<Response>,
  leaving: () => boolean,
): Serving<Server> {
  let unanswered = 0
  let waiters: (() => void)[] = []
  const settle = () => {
    unanswered -= 1
    if (unanswered > 0) return
    const resolved = waiters
    waiters = []
    for (const resolve of resolved) resolve()
  }
  const answer = (response: Response): Response => {
    settle()
    if (leaving()) response.headers.set("connection", "close")
    return response
  }
  return {
    fetch(request, server) {
      unanswered += 1
      try {
        const response = handler(request, server)
        if (response instanceof Response) return answer(response)
        return response.then(answer, (error: unknown) => {
          settle()
          throw error
        })
      } catch (error) {
        settle()
        throw error
      }
    },
    answered(withinMs) {
      if (unanswered === 0) return Promise.resolve()
      return new Promise((resolve) => {
        const timer = setTimeout(resolve, withinMs)
        waiters.push(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    },
  }
}

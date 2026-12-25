import { type AddressInfo, connect, createServer } from "node:net"

/**
 * The Service in front of the two processes, at the level a cluster balances: a **new** connection
 * goes to one of the ready endpoints, and an established one stays where it is whatever happens to
 * that endpoint's readiness. That stickiness is the hard half of a release, so nothing here is
 * kinder than the real thing: no retry, no request parsing, no draining of its own.
 */
export interface Balancer {
  readonly port: number
  set(ports: readonly number[]): void
  stop(): void
}

export async function startBalancer(): Promise<Balancer> {
  let ready: readonly number[] = []
  let turn = 0
  const server = createServer((client) => {
    const port = ready[turn++ % Math.max(1, ready.length)]
    if (port === undefined) return void client.destroy()
    const upstream = connect(port, "127.0.0.1")
    client.on("error", () => upstream.destroy())
    upstream.on("error", () => client.destroy())
    client.pipe(upstream)
    upstream.pipe(client)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return {
    port: (server.address() as AddressInfo).port,
    set: (ports) => {
      ready = ports
    },
    stop: () => void server.close(),
  }
}

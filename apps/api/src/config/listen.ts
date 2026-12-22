import type { Env } from "./env"

/** What `Bun.serve` is handed besides the handler. */
export interface ListenOptions {
  readonly port: number
  /**
   * Out of the way on purpose. Bun answers over its own ceiling before the app runs: an empty `413`,
   * no request id, no usage row. The app's limits (`MAX_REQUEST_BODY_BYTES`, `ADMIN_JSON_MAX_BYTES`,
   * `ADMIN_LOGIN_JSON_MAX_BYTES`) refuse a declared length unread and stop a chunked body as it
   * passes, and Bun buffers no body nobody reads, so none of this is memory.
   */
  readonly maxRequestBodySize: number
  /** Seconds of silence in both directions before the server closes a connection; `0` never. */
  readonly idleTimeout: number
}

/**
 * Pure, and the only place the listener's options are assembled, so a test can hold the server's
 * idle clock to the stream heartbeats without opening a port. `main.ts` spreads this into
 * `Bun.serve`; nothing else should reach for `env.port` or the idle timeout directly.
 */
export function listenOptions(env: Pick<Env, "port" | "serverIdleTimeoutSeconds">): ListenOptions {
  return {
    port: env.port,
    idleTimeout: env.serverIdleTimeoutSeconds,
    maxRequestBodySize: Number.MAX_SAFE_INTEGER,
  }
}

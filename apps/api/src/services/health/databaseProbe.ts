import type { DatabaseHandle } from "@multi-ai-router/db"
import type { Logger } from "../../logging/logger"

/**
 * The readiness check against PostgreSQL: one `select 1` on the pool the router already holds,
 * bounded by a timeout so a wedged database cannot hang `/readyz`.
 *
 * It borrows the handle rather than dialing its own connection — the pool is warm, and nothing
 * here may open a socket per probe. Lifecycle stays with `main.ts`, which owns the handle.
 */

const DEFAULT_TIMEOUT_MS = 2_000

export interface DatabaseProbeOptions {
  /** The connection from `createDatabase`. Only the raw `sql` tag is needed. */
  readonly handle: Pick<DatabaseHandle, "sql">
  readonly log: Logger
  readonly timeoutMs?: number
}

export function createDatabaseProbe(options: DatabaseProbeOptions): () => Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const statementTimeoutMs = options.handle.sql.options.connection.statement_timeout ?? 0

  const probe = async (): Promise<boolean> => {
    const query = options.handle.sql`select 1`
    try {
      await withTimeout(query, timeoutMs, () => cancelOnceDead(query, statementTimeoutMs))
      return true
    } catch (error) {
      // The connection string carries a password, so only the failure class is logged.
      options.log.warn("database probe failed", {
        component: "transport",
        errorClass: error instanceof Error ? error.name : "unknown",
      })
      return false
    }
  }

  // Single-flight: concurrent `/readyz` polls share one `select 1` rather than one each.
  let flight: Promise<boolean> | undefined
  return () => {
    if (flight !== undefined) return flight
    const owned = probe().finally(() => {
      if (flight === owned) flight = undefined
    })
    flight = owned
    return owned
  }
}

/**
 * A probe past its deadline is left where it is, because it rarely has a connection to itself: with
 * every connection busy the driver pipelines it between other statements, and a cancel reaches
 * whichever of them the server is running by then. Queued, it costs nothing and is answered in turn.
 *
 * Unanswered a statement timeout later, nothing ahead of it can still be running: the connection is
 * dead. The cancel is then what makes the driver close it, and what bounds how many probes a dead
 * database collects. `0` is Postgres' own "no limit", under which only TCP can tell.
 */
function cancelOnceDead(
  query: PromiseLike<unknown> & { cancel(): Promise<void> },
  statementTimeoutMs: number,
): void {
  if (statementTimeoutMs === 0) return
  const timer = setTimeout(() => {
    // Refused when the database is down; the poll that gave up on this query already said so.
    query.cancel().catch(() => undefined)
  }, statementTimeoutMs)
  timer.unref()
  const answered = (): void => clearTimeout(timer)
  query.then(answered, answered)
}

async function withTimeout<T>(
  work: PromiseLike<T>,
  timeoutMs: number,
  onTimeout: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      onTimeout()
      reject(new Error("database probe timed out"))
    }, timeoutMs)
  })
  try {
    return await Promise.race([work, deadline])
  } finally {
    clearTimeout(timer)
  }
}

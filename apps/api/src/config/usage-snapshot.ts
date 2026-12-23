import type { Env } from "./env-types"

/**
 * The statement timeout a usage-read snapshot runs under: inside the listener's idle clock, so a
 * summary whose client was already cut cannot keep its repeatable-read transaction (and a pooled
 * connection) running after the socket is gone (08.1). Derived rather than its own setting — the
 * bound only means something relative to `SERVER_IDLE_TIMEOUT_SECONDS`.
 *
 * `undefined` leaves the pool's own `DB_STATEMENT_TIMEOUT_MS`: the listener has no idle clock, or one
 * longer than that. A snapshot only ever narrows it, because the driver gives up on any statement
 * just past the pool's bound (`packages/db/src/client.ts`), whatever this transaction asked for.
 */
export function usageSnapshotStatementTimeoutMs(
  env: Pick<Env, "serverIdleTimeoutSeconds"> & {
    readonly databasePool: Pick<Env["databasePool"], "statementTimeoutMs">
  },
): number | undefined {
  if (env.serverIdleTimeoutSeconds === 0) return undefined
  const bound = Math.max(1, env.serverIdleTimeoutSeconds - SNAPSHOT_HEADROOM_SECONDS) * 1_000
  const pool = env.databasePool.statementTimeoutMs
  return pool !== 0 && pool <= bound ? undefined : bound
}

/** Room for the response to be rendered and written once the last statement returns. */
const SNAPSHOT_HEADROOM_SECONDS = 5

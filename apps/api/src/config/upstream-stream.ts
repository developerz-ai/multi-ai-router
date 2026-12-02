import type { z } from "zod"
import { atLeastOne } from "./fields"

/**
 * A streamed HTTP attempt's three clocks (`services/dataplane/upstream-deadline.ts`). Why each
 * default is what it is: docs/idea/09-deployment.md#environment-reference.
 */
const timerMs = atLeastOne.refine((value) => value <= 2_147_483_647, "must fit a timer")

/** `UPSTREAM_STREAM_TIMEOUT_MS` when unset: the whole streamed attempt, headers to last byte. */
export const DEFAULT_UPSTREAM_STREAM_TIMEOUT_MS = 3_600_000

/**
 * `UPSTREAM_STREAM_WALL_PREAMBLE_MAX_BYTES` when unset: the preamble frames a success peek may read
 * past before the event that decides (`success-wall.ts`). Codex echoes the request's instructions
 * and tools in two of them, a few hundred KB for a large agent; 2 MiB is headroom over that, held
 * only until the first deciding event.
 */
export const DEFAULT_UPSTREAM_STREAM_WALL_PREAMBLE_MAX_BYTES = 2_097_152

export const UPSTREAM_STREAM_ENV_FIELDS = {
  UPSTREAM_FIRST_BYTE_TIMEOUT_MS: timerMs.optional(),
  UPSTREAM_IDLE_TIMEOUT_MS: timerMs.optional(),
  UPSTREAM_STREAM_TIMEOUT_MS: timerMs.optional(),
  UPSTREAM_STREAM_WALL_HOLD_MS: timerMs.optional(),
  UPSTREAM_STREAM_WALL_PREAMBLE_MAX_BYTES: atLeastOne
    .refine((value) => value <= 33_554_432, "must be at most 33554432")
    .optional(),
}

type UpstreamStreamEnv = { readonly [K in keyof typeof UPSTREAM_STREAM_ENV_FIELDS]?: number }

export function readUpstreamStreamEnv(raw: UpstreamStreamEnv, ctx: z.RefinementCtx) {
  const upstreamStream = {
    firstByteMs: raw.UPSTREAM_FIRST_BYTE_TIMEOUT_MS ?? 300_000,
    idleMs: raw.UPSTREAM_IDLE_TIMEOUT_MS ?? 55_000,
    totalMs: raw.UPSTREAM_STREAM_TIMEOUT_MS ?? DEFAULT_UPSTREAM_STREAM_TIMEOUT_MS,
    wallHoldMs: raw.UPSTREAM_STREAM_WALL_HOLD_MS ?? 5_000,
    wallPreambleMaxBytes:
      raw.UPSTREAM_STREAM_WALL_PREAMBLE_MAX_BYTES ??
      DEFAULT_UPSTREAM_STREAM_WALL_PREAMBLE_MAX_BYTES,
  }
  for (const [name, value] of [
    ["UPSTREAM_FIRST_BYTE_TIMEOUT_MS", upstreamStream.firstByteMs],
    ["UPSTREAM_IDLE_TIMEOUT_MS", upstreamStream.idleMs],
  ] as const) {
    if (value <= upstreamStream.totalMs) continue
    ctx.addIssue({
      code: "custom",
      path: [name],
      message: `must be at most UPSTREAM_STREAM_TIMEOUT_MS (${upstreamStream.totalMs}): a clock longer than the total deadline never fires`,
    })
  }
  return { upstreamStream }
}

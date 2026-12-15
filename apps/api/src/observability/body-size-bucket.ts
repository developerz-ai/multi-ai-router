/**
 * A bounded, non-sensitive size dimension for router overhead.
 *
 * The translate path's p99 cannot be explained by a serial profile: a large transcript costs more
 * to parse and convert, but production also shows a tail on short requests. Bucketing the *byte
 * count* of the request on the existing overhead metric lets the two be told apart without ever
 * collecting a byte of transcript content. The label set is closed, so a caller cannot mint a new
 * series by choosing what it sends: six values at most, whatever the input.
 *
 * No clock, no I/O, no session state. Pure, so it can be tested without mocks.
 */

/** The complete, closed set of body-size buckets. An observation can never leave this set. */
export const BODY_SIZE_BUCKETS = [
  "<32k",
  "32k-128k",
  "128k-350k",
  "350k-1m",
  ">=1m",
  "unknown",
] as const

export type BodySizeBucket = (typeof BODY_SIZE_BUCKETS)[number]

/**
 * Classify a request body's byte count into a bounded bucket.
 *
 * Boundaries follow the bench fixtures: 350 KB is the prod-shaped Claude Code transcript and 1 MB
 * is the heavy case. 32 KB and 128 KB split the small end, where most requests live. A missing or
 * negative measurement is `unknown`, never zero: absence is a fact about telemetry, not a small
 * request.
 */
export function bodySizeBucket(bytes: number | null | undefined): BodySizeBucket {
  if (bytes === null || bytes === undefined || bytes < 0 || !Number.isFinite(bytes))
    return "unknown"
  if (bytes < 32 * 1024) return "<32k"
  if (bytes < 128 * 1024) return "32k-128k"
  if (bytes < 350 * 1024) return "128k-350k"
  if (bytes < 1024 * 1024) return "350k-1m"
  return ">=1m"
}

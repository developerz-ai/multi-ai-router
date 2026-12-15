import { describe, expect, test } from "bun:test"
import {
  BODY_SIZE_BUCKETS,
  type BodySizeBucket,
  bodySizeBucket,
} from "../../../src/observability/body-size-bucket"

/**
 * The size dimension is the answer to a question the production baseline could not settle: is the
 * translate p99 driven by long transcripts, or by a tail that hits short requests too? The label
 * is only useful if its values are stable and finite, so the tests pin every boundary and the
 * closed cardinality. Inputs are byte counts only; no transcript content reaches this function.
 */

const KB = 1024

describe("bodySizeBucket", () => {
  test("classifies every boundary and the value just below it", () => {
    const cases: Array<[number | null | undefined, BodySizeBucket]> = [
      [0, "<32k"],
      [32 * KB - 1, "<32k"],
      [32 * KB, "32k-128k"],
      [128 * KB - 1, "32k-128k"],
      [128 * KB, "128k-350k"],
      [350 * KB - 1, "128k-350k"],
      [350 * KB, "350k-1m"],
      [1024 * KB - 1, "350k-1m"],
      [1024 * KB, ">=1m"],
      [8 * 1024 * KB, ">=1m"],
    ]
    for (const [bytes, expected] of cases) {
      expect(bodySizeBucket(bytes)).toBe(expected)
    }
  })

  test("treats an absent or nonsensical measurement as unknown, not as a small request", () => {
    for (const bytes of [null, undefined, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(bodySizeBucket(bytes)).toBe("unknown")
    }
  })

  test("never leaves the closed bucket set, whatever the byte count", () => {
    const allowed = new Set<string>(BODY_SIZE_BUCKETS)
    expect(allowed.size).toBe(6)
    for (const bytes of [0, 1, 32 * KB, 128 * KB, 350 * KB, 1024 * KB, 1e12, null, undefined]) {
      expect(allowed.has(bodySizeBucket(bytes))).toBe(true)
    }
  })
})

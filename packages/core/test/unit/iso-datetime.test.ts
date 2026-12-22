import { describe, expect, test } from "bun:test"
import { ISO_DATETIME_PATTERN, isIsoDateTime } from "../../src/iso-datetime"
import { isoDatetimeSchema } from "../../src/iso-datetime-schema"

/** The contract the usage read's `from`/`to` and the console's URL parser both gate on. */

describe("isIsoDateTime", () => {
  test("accepts what the page writes and the API serves: full ISO with Z", () => {
    expect(isIsoDateTime("2026-10-01T00:00:00.000Z")).toBe(true)
    expect(isIsoDateTime("2026-10-01T00:00:00Z")).toBe(true)
  })

  test("refuses shapes Date.parse accepts but the API would 400", () => {
    for (const value of ["2026/10/01", "10/01/2026", "2026-10-01", "October 1, 2026"]) {
      expect(isIsoDateTime(value)).toBe(false)
    }
  })

  test("refuses offsets and missing seconds — z.iso.datetime is Z-only here", () => {
    expect(isIsoDateTime("2026-10-01T00:00:00+02:00")).toBe(false)
    expect(isIsoDateTime("2026-10-01T00:00Z")).toBe(false)
  })

  test("is exactly what the API's schema checks", () => {
    expect(isoDatetimeSchema._zod.pattern.source).toBe(ISO_DATETIME_PATTERN.source)
    for (const value of ["2024-02-29T00:00:00Z", "2026-02-29T00:00:00Z", "2026-10-01T24:00:00Z"]) {
      expect(isIsoDateTime(value)).toBe(isoDatetimeSchema.safeParse(value).success)
    }
  })
})

import { describe, expect, test } from "bun:test"
import { translatedCandidates } from "../../../src/services/models/discovery-candidates"
import { releaseCheck } from "../../../src/services/models/model-line"

/**
 * Which ids of another account's listing are worth asking a subscription for, and under what name.
 * Every id above the shipped versions is made up.
 */

const SHIPPED = ["claude-opus-5-6", "claude-sonnet-5-6", "claude-sonnet-5", "sonnet", "opus"]
const serves = (id: string) => id.startsWith("claude-")
const day = (date: string) => Date.parse(`${date}T12:00:00Z`) / 1_000

function candidates(listing: Record<string, string | null>, rows: readonly string[] = []) {
  const listedAt = new Map(
    Object.entries(listing).flatMap(([id, at]): [string, number][] =>
      at === null ? [] : [[id, day(at)]],
    ),
  )
  const known = new Set([...SHIPPED, ...rows])
  const listed = Object.keys(listing)
  return translatedCandidates({ listed, listedAt }, known, serves, releaseCheck(SHIPPED, rows))
}

describe("a gateway's spelling becomes the vendor's", () => {
  test("prefix dropped and version dashed, because a known pair proves both", () => {
    expect(
      candidates({ "anthropic/claude-sonnet-5.6": null, "anthropic/claude-sonnet-5.7": null }),
    ).toEqual(["claude-sonnet-5-7"])
  })

  test("the vendor's own listing needs no edit", () => {
    expect(candidates({ "claude-opus-5-6": null, "claude-opus-6": null })).toEqual([
      "claude-opus-6",
    ])
  })

  test.each<[why: string, listing: Record<string, null>]>([
    ["no pair at all", { "gw/claude-sonnet-5.7": null }],
    ["the pair is another prefix's", { "a/claude-opus-5.6": null, "b/claude-opus-5.7": null }],
    ["the pair proves no dots", { "a/claude-sonnet-5": null, "a/claude-sonnet-5.7": null }],
    ["a variant is another price", { "a/claude-opus-5.6": null, "a/claude-opus-5.7:free": null }],
    ["another vendor's model", { "a/claude-opus-5.6": null, "a/gpt-9": null }],
    ["an unfinished release", { "a/claude-opus-5.6": null, "a/claude-opus-5.7-preview": null }],
    ["an older version", { "a/claude-opus-5.6": null, "a/claude-opus-4.1": null }],
  ])("no candidate: %s", (_why, listing) => {
    expect(candidates(listing)).toEqual([])
  })
})

describe("a line of models nobody knows", () => {
  const PROVEN = { "a/claude-opus-5.6": "2026-12-01", "a/claude-sonnet-5.6": "2026-12-20" }

  test("is news when dated later than every known model", () => {
    expect(candidates({ ...PROVEN, "a/claude-nova-1.0": "2026-12-21" })).toEqual([
      "claude-nova-1-0",
    ])
  })

  test.each<[why: string, at: string | null]>([
    ["a retired line", "2024-03-01"],
    ["the same day", "2026-12-20"],
    ["no date", null],
  ])("is not: %s", (_why, at) => {
    expect(candidates({ ...PROVEN, "a/claude-nova-1.0": at })).toEqual([])
  })

  test("nor when a known model has no date to compare with", () => {
    expect(
      candidates({ ...PROVEN, "a/claude-sonnet-5.6": null, "a/claude-nova-1.0": "2026-12-21" }),
    ).toEqual([])
  })
})

describe("releaseCheck", () => {
  const check = releaseCheck(SHIPPED, ["claude-sonnet-5-8", "claude-nova-1"])

  test.each<[id: string, standing: ReturnType<typeof check>]>([
    ["claude-sonnet-5-7", "newer"],
    ["claude-sonnet-5-10", "newer"],
    ["claude-sonnet-6-20270102", "newer"],
    ["claude-nova-2", "newer"],
    ["claude-lyra-1", "new-line"],
    // Listed already, under this spelling or a dated one.
    ["claude-sonnet-5-8", null],
    ["claude-sonnet-5-8-20270102", null],
    ["claude-opus-5-6", null],
    ["claude-opus-5-5", null],
    // An alias names no release: `sonnet` stays what the vendor's client says it is.
    ["sonnet", null],
    ["claude-sonnet-latest", null],
  ])("%s: %p", (id, standing) => {
    expect(check(id)).toBe(standing)
  })
})

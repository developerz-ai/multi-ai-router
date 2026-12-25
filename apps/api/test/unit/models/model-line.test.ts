import { describe, expect, test } from "bun:test"
import { newerVersions } from "../../../src/services/models"

/**
 * Which listed ids are a newer version of a model an account names. The ids and days are
 * OpenRouter's own (`GET /api/v1/models`, 2026-12-25) unless a row says otherwise.
 */

const FLASH = "deepseek/deepseek-v4.1-flash"
const days = (rows: Record<string, string>) =>
  new Map(Object.entries(rows).map(([id, day]) => [id, Date.parse(day) / 1000]))
const LISTED = days({
  "tencent/hy4": "2026-11-04T04:20:31Z",
  "tencent/hy4-flash": "2026-11-16T14:18:26Z",
  "tencent/hy4.1-flash": "2026-12-24T04:01:42Z",
  [FLASH]: "2026-09-10T06:21:25Z",
  [`${FLASH}:batch`]: "2026-09-10T06:21:25Z",
  [`${FLASH}-1017`]: "2026-10-17T08:27:04Z",
  [`${FLASH}-1017:batch`]: "2026-10-17T08:27:04Z",
  [`${FLASH}-1214`]: "2026-12-14T12:23:00Z",
  [`${FLASH}-1214:batch`]: "2026-12-14T12:23:00Z",
  [`${FLASH}-1214:tee`]: "2026-12-14T12:23:00Z",
})
const from = (named: string[], listed: ReadonlyMap<string, number> = LISTED) =>
  newerVersions(named, [...listed.keys()], listed)

describe("a newer version of a named model", () => {
  test.each<[why: string, named: string[], added: string[]]>([
    ["a higher version", ["tencent/hy4-flash"], ["tencent/hy4.1-flash"]],
    ["a dated release listed later", [`${FLASH}-1017`], [`${FLASH}-1214`]],
    ["dated releases of a plain id", [FLASH], [`${FLASH}-1017`, `${FLASH}-1214`]],
    ["a variant follows its own", [`${FLASH}-1017:batch`], [`${FLASH}-1214:batch`]],
    ["another size is another line", ["tencent/hy4"], []],
    ["the newest one named", [`${FLASH}-1214`, "tencent/hy4.1-flash"], []],
    ["another vendor's name for it", ["hunyuan/hy4-flash"], []],
    ["a name with no version", ["openrouter/free"], []],
  ])("%s: %j", (_why, named, added) => {
    expect(from(named)).toEqual(added)
  })

  test("a version between two named ones is not newer: it was left out", () => {
    const listed = days({ "v/x-4": "2026-01-01", "v/x-4.1": "2026-02-01", "v/x-4.2": "2026-03-01" })
    expect(from(["v/x-4", "v/x-4.2"], listed)).toEqual([])
  })

  test("the day decides between dated ids: a January release follows a December one", () => {
    const listed = days({ [`${FLASH}-1214`]: "2026-12-14", [`${FLASH}-0115`]: "2027-01-15" })
    expect(from([`${FLASH}-1214`], listed)).toEqual([`${FLASH}-0115`])
    expect(from([`${FLASH}-0115`], listed)).toEqual([])
  })

  test("undated, a dated id never counts and a plain one goes by its number", () => {
    const ids = [`${FLASH}-1214`, "tencent/hy4.1-flash"]
    expect(newerVersions([`${FLASH}-1017`, "tencent/hy4-flash"], ids, new Map())).toEqual([
      "tencent/hy4.1-flash",
    ])
  })

  test("a higher number published earlier is not newer: 4.20 came out before 4.7", () => {
    const listed = days({ "x-ai/grok-4.7": "2026-11-20", "x-ai/grok-4.20": "2026-03-31" })
    expect(from(["x-ai/grok-4.7"], listed)).toEqual([])
  })

  test("listed the same day, a few seconds earlier, a higher number is still newer", () => {
    const listed = days({ "a/m-5.1": "2026-08-07T16:00:01Z", "a/m-5": "2026-08-07T16:00:09Z" })
    expect(from(["a/m-5"], listed)).toEqual(["a/m-5.1"])
  })

  test.each([
    "tencent/hy4.1-flash-preview",
    "tencent/hy4.1-flash:free",
    "~tencent/hy-flash-latest",
    "tencent/hy41-flash",
    "tencent/hy4.1-flash-2.5",
    "tencent/hy4-flash-fp8",
  ])("%s is not one of tencent/hy4-flash", (id) => {
    const listed = days({ "tencent/hy4-flash": "2026-11-16", [id]: "2026-12-24" })
    expect(from(["tencent/hy4-flash"], listed)).toEqual([])
  })

  test("6.10 is after 6.9, and a dashed version reads as a dotted one", () => {
    const next = ["o/gpt-6.10-sol", "a/opus-5.6"]
    expect(newerVersions(["o/gpt-6.9-sol", "a/opus-5-5"], next, new Map())).toEqual(next)
  })
})

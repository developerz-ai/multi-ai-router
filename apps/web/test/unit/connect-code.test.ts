import { describe, expect, test } from "bun:test"
import { readConnectCode } from "../../src/lib/connect-code"

// The code is read off a terminal and typed on a phone, so every spelling a person produces is the
// same code. Anything else is null: the page says so at the field instead of asking the router.

describe("readConnectCode", () => {
  test("any case, with or without the dash, is the code the terminal shows", () => {
    for (const typed of ["WDJB-MJHT", "wdjbmjht", "wdjb-mjht", " WDJB MJHT ", "Wdjb–Mjht"]) {
      expect(readConnectCode(typed)).toBe("WDJB-MJHT")
    }
  })

  test("a code of the wrong length is no code", () => {
    expect(readConnectCode("")).toBeNull()
    expect(readConnectCode("WDJB-MJH")).toBeNull()
    expect(readConnectCode("WDJB-MJHTT")).toBeNull()
  })

  test("a vowel, a digit or a sign is no code: the router never makes one with them", () => {
    expect(readConnectCode("WDJB-MJHA")).toBeNull()
    expect(readConnectCode("WDJB-MJH0")).toBeNull()
    expect(readConnectCode("WDJB/MJHT")).toBeNull()
    expect(readConnectCode("../deny?x")).toBeNull()
  })

  test("a repeated or missing parameter is no code", () => {
    expect(readConnectCode(undefined)).toBeNull()
    expect(readConnectCode(["WDJB-MJHT", "BCDF-GHJK"])).toBeNull()
  })
})

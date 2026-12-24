import { describe, expect, test } from "bun:test"
import {
  generateDeviceCode,
  generateUserCode,
  readUserCode,
} from "../../../src/services/device-grant/codes"

describe("readUserCode, what a person types", () => {
  test("a value that could name no request is null, never a lookup", () => {
    for (const raw of ["", "WDJB", "WDJB-MJH", "WDJB-MJHTT", "WDJB-MJHA", "WDJB-MJH0", "WDJB/MJHT"])
      expect({ raw, code: readUserCode(raw) }).toEqual({ raw, code: null })
  })

  test("any case, with or without the dash, spaces included, is the one shown", () => {
    for (const raw of ["WDJB-MJHT", "wdjb-mjht", "wdjbmjht", " WDJB MJHT ", "wd-jb-mj-ht"])
      expect(readUserCode(raw)).toBe("WDJB-MJHT")
  })
})

describe("the generators", () => {
  test("a user code reads back as itself: eight letters no one confuses, no vowel, no digit", () => {
    const codes = Array.from({ length: 200 }, generateUserCode)
    for (const code of codes) {
      expect(code).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/)
      expect(readUserCode(code)).toBe(code)
    }
    expect(new Set(codes).size).toBe(codes.length)
  })

  test("a device code is 256 bits, URL-safe, and never the same twice", () => {
    const codes = Array.from({ length: 200 }, generateDeviceCode)
    for (const code of codes) {
      expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(Buffer.from(code, "base64url").byteLength).toBe(32)
    }
    expect(new Set(codes).size).toBe(codes.length)
  })
})

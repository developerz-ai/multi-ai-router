import { describe, expect, test } from "bun:test"
import type { ApiKeyView } from "../../src/lib/api/types"
import { attributionLine, keyUsageHref, maskedValue, whoBreaks } from "../../src/lib/key-describe"

const NOW = Date.parse("2026-11-23T12:00:00Z")

const key = (over: Partial<ApiKeyView> = {}) =>
  ({
    name: "sam-laptop",
    prefix: "mar_live_ab12",
    owner: null,
    tool: null,
    lastUsedAt: null,
    ...over,
  }) as ApiKeyView

describe("attributionLine", () => {
  test("owner · tool, either half alone, or nothing", () => {
    expect(attributionLine(key({ owner: "Sam", tool: "Claude Code" }))).toBe("Sam · Claude Code")
    expect(attributionLine(key({ tool: "aider" }))).toBe("aider")
    expect(attributionLine(key())).toBeNull()
  })
})

describe("whoBreaks", () => {
  test("names owner, tool and last use", () => {
    const at = new Date(NOW - 35 * 60_000).toISOString()
    expect(whoBreaks(key({ owner: "Sam", tool: "Claude Code", lastUsedAt: at }), NOW)).toBe(
      "sam-laptop (Sam · Claude Code, used 35m ago)",
    )
  })

  test("says so when nothing is recorded, rather than leaving a gap", () => {
    expect(whoBreaks(key(), NOW)).toBe("sam-laptop (no owner or tool recorded, never used)")
  })
})

describe("maskedValue", () => {
  test("is the stored display prefix and a mask, never more", () => {
    expect(maskedValue(key())).toBe("mar_live_ab12…••••")
  })
})

describe("keyUsageHref", () => {
  test("carries the key's owner and tool as the usage page's own filters", () => {
    expect(keyUsageHref(key({ owner: "Sam K", tool: "claude-code" }))).toBe(
      "/usage?owner=Sam+K&tool=claude-code",
    )
  })

  test("an unattributed key opens the unfiltered page, where its by-key row lives", () => {
    expect(keyUsageHref(key())).toBe("/usage")
  })
})

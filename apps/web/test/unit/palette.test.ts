import { describe, expect, test } from "bun:test"
import type { PoolView } from "../../src/lib/api/pool-types"
import type { AccountView, ApiKeyView } from "../../src/lib/api/types"
import { type AttentionRow, attentionHref } from "../../src/lib/overview-attention"
import {
  emptySuggestions,
  globalShortcut,
  isTextEntry,
  PALETTE_PAGES,
  paletteCommands,
  rankCommands,
} from "../../src/lib/palette"

function account(id: string, label: string, status: AccountView["status"] = "active"): AccountView {
  return {
    id,
    label,
    provider: "openrouter",
    status,
    hasCredential: true,
    configDir: null,
    baseUrl: null,
    dialect: null,
    modelAliases: null,
    supportedModels: null,
    windowTokenLimits: null,
    weight: 1,
    priority: 0,
    billing: "metered",
    tokenExpiresAt: null,
    lastUsedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }
}

function pool(id: string, name: string): PoolView {
  return {
    id,
    name,
    policy: "round-robin",
    overflowAccountId: null,
    members: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }
}

function key(id: string, name: string): ApiKeyView {
  return {
    id,
    name,
    prefix: "sk-demo",
    owner: null,
    ownerKind: "person",
    tool: null,
    purpose: null,
    scope: { kind: "all", poolIds: [], accountIds: [] },
    rateLimit: null,
    expiresAt: null,
    revoked: false,
    revokedAt: null,
    lastUsedAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }
}

function urgent(id: string, kind: AttentionRow["kind"]): AttentionRow {
  return {
    account: account(id, kind),
    kind,
    text: `${kind} ${id}`,
    action: {
      label: kind === "exhausted" ? "Re-check" : "Reconnect",
      href: attentionHref(kind, id),
    },
    pools: [],
    routable: { inPools: 0, total: 0 },
    keyReach: 0,
    urgent: true,
  }
}

describe("palette ranking", () => {
  test("subsequence matches beat unrelated commands, and exact labels lead", () => {
    const commands = paletteCommands({
      pages: PALETTE_PAGES,
      accounts: [account("1", "Claude Max"), account("2", "OpenRouter Flash")],
      pools: [pool("p1", "Coding pool")],
      keys: [key("k1", "Deploy key")],
      attention: [],
    })
    const partial = rankCommands(commands, "clm")
    expect(partial[0]?.title).toBe("Claude Max")
    expect(partial.some((item) => item.title === "Deploy key")).toBe(false)

    const exact = rankCommands(commands, "OpenRouter Flash")
    expect(exact[0]?.title).toBe("OpenRouter Flash")
  })

  test("fuzzy matching spans accounts, pools and keys without dropping pages", () => {
    const commands = paletteCommands({
      pages: PALETTE_PAGES,
      accounts: [account("1", "Claude Max")],
      pools: [pool("p1", "Coding pool")],
      keys: [key("k1", "Deploy key")],
      attention: [],
    })
    const titles = rankCommands(commands, "coding").map((item) => item.title)
    expect(titles).toContain("Coding pool")
    expect(rankCommands(commands, "keys").some((item) => item.title === "Keys")).toBe(true)
  })

  test("ranking is deterministic and caps the result list", () => {
    const accounts = Array.from({ length: 40 }, (_, index) =>
      account(`${index}`, `Shared ${index}`),
    )
    const commands = paletteCommands({
      pages: PALETTE_PAGES,
      accounts,
      pools: [],
      keys: [],
      attention: [],
    })
    const first = rankCommands(commands, "shared", 8)
    expect(first).toHaveLength(8)
    expect(first.map((item) => item.id)).toEqual(
      rankCommands(commands, "shared", 8).map((i) => i.id),
    )
  })
})

describe("empty-query suggestions", () => {
  test("urgent inbox actions come first, then Re-check all", () => {
    const items = emptySuggestions({
      pages: PALETTE_PAGES,
      accounts: [],
      pools: [],
      keys: [],
      attention: [urgent("a1", "reauth"), urgent("a2", "exhausted")],
    })
    expect(items.map((item) => item.title)).toEqual([
      "Reconnect reauth",
      "Re-check exhausted",
      "Re-check all",
    ])
    expect(items[2]?.kind).toBe("recheckAll")
  })

  test("no urgent items still leaves Re-check all available", () => {
    const items = emptySuggestions({
      pages: PALETTE_PAGES,
      accounts: [],
      pools: [],
      keys: [],
      attention: [],
    })
    expect(items.map((item) => item.title)).toEqual(["Re-check all"])
  })
})

type ShortcutEvent = Parameters<typeof globalShortcut>[0]

function shortcut(
  event: Partial<ShortcutEvent>,
  target: EventTarget | null = null,
): ReturnType<typeof globalShortcut> {
  const full: ShortcutEvent = {
    key: event.key ?? "",
    altKey: event.altKey ?? false,
    ctrlKey: event.ctrlKey ?? false,
    metaKey: event.metaKey ?? false,
    shiftKey: event.shiftKey ?? false,
  }
  return globalShortcut(full, target)
}

describe("shortcuts", () => {
  test("Cmd/Ctrl+K and Shift+R map to actions", () => {
    expect(shortcut({ key: "k", metaKey: true })).toBe("open")
    expect(shortcut({ key: "K", ctrlKey: true })).toBe("open")
    expect(shortcut({ key: "R", shiftKey: true })).toBe("recheckAll")
    expect(shortcut({ key: "r" })).toBeNull()
    expect(shortcut({ key: "k", ctrlKey: true, shiftKey: true })).toBeNull()
  })

  test("text entry is never hijacked", () => {
    const input = document.createElement("input")
    const area = document.createElement("textarea")
    const editable = document.createElement("div")
    editable.setAttribute("contenteditable", "true")
    const button = document.createElement("button")

    expect(isTextEntry(input)).toBe(true)
    expect(isTextEntry(area)).toBe(true)
    expect(isTextEntry(editable)).toBe(true)
    expect(isTextEntry(button)).toBe(false)
    expect(shortcut({ key: "k", metaKey: true }, input)).toBeNull()
    expect(shortcut({ key: "R", shiftKey: true }, area)).toBeNull()
    expect(shortcut({ key: "k", metaKey: true }, button)).toBe("open")
  })
})

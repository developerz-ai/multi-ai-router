import { describe, expect, test } from "bun:test"
import type { AccountView, ProviderDescriptor } from "../../src/lib/api/types"
import { overflowActions, primaryAction } from "../../src/routes/accounts/card-actions"

const CLI = { connectFlow: "claude-cli", transport: "agent-sdk" } as ProviderDescriptor

const sub = (status: AccountView["status"]) =>
  ({
    id: "a",
    label: "max-1",
    provider: "anthropic-oauth",
    status,
    hasCredential: false,
    credential: { present: false },
  }) as unknown as AccountView

describe("primaryAction", () => {
  test("an exhausted account with a lost login leads with Top up, matching its hero", () => {
    expect(primaryAction(sub("exhausted"), CLI, true)).toEqual({ id: "recheck", label: "Top up" })
    // Reconnect is still one press away.
    expect(overflowActions(sub("exhausted"), CLI, "recheck").map((a) => a.id)).toContain("connect")
  })

  test("a working login inside its warn window leads with Reconnect, so the banner's path survives", () => {
    const working = {
      ...sub("active"),
      hasCredential: true,
      credential: { present: true },
    } as unknown as AccountView
    expect(primaryAction(working, CLI, false, true)).toEqual({ id: "connect", label: "Reconnect" })
    // Without the warning, a healthy subscription is Test now.
    expect(primaryAction(working, CLI, false, false).id).toBe("test")
  })

  test("a hold outranks proactive Reconnect: a cooling or spent card with an expiring login leads with Re-check", () => {
    const working = (over: Partial<AccountView>) =>
      ({
        ...sub("active"),
        hasCredential: true,
        credential: { present: true },
        ...over,
      }) as unknown as AccountView
    const cooling = working({ status: "cooling_down" })
    expect(primaryAction(cooling, CLI, false, true)).toEqual({ id: "recheck", label: "Re-check" })
    const spent = working({
      availability: {
        quotaWindows: [
          { window: "five_hour", spent: true, resetsAt: null, resetSource: "unknown" },
        ],
      },
    } as unknown as Partial<AccountView>)
    expect(primaryAction(spent, CLI, false, true)).toEqual({ id: "recheck", label: "Re-check" })
    // Reconnect is still one press away, in the menu.
    expect(overflowActions(cooling, CLI, "recheck").map((a) => a.id)).toContain("connect")
  })

  test("a disabled account with a lost login leads with Enable", () => {
    expect(primaryAction(sub("disabled"), CLI, true).id).toBe("enable")
    expect(overflowActions(sub("disabled"), CLI, "enable").map((a) => a.id)).toContain("connect")
  })

  test("an otherwise active account with a lost login still leads with Reconnect", () => {
    expect(primaryAction(sub("needs_reauth"), CLI, true)).toEqual({
      id: "connect",
      label: "Reconnect",
    })
  })
})

describe("a vend account", () => {
  const vend = (status: AccountView["status"]) =>
    ({ ...sub(status), provider: "generic-key", hasCredential: true }) as unknown as AccountView
  const HTTP = { connectFlow: null, transport: "vend" } as unknown as ProviderDescriptor

  test("is never offered an inference test or a model discovery", () => {
    expect(primaryAction(vend("active"), HTTP, false)).toEqual({ id: "edit", label: "Edit" })
    const ids = overflowActions(vend("active"), HTTP, "edit").map((action) => action.id)
    expect(ids).not.toContain("test")
    expect(ids).not.toContain("discover")
  })

  test("an exhausted key still leads with Top up", () => {
    expect(primaryAction(vend("exhausted"), HTTP, false)).toEqual({
      id: "recheck",
      label: "Top up",
    })
  })
})

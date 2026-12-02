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

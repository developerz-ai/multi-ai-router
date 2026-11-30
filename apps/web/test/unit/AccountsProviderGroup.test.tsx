import { describe, expect, test } from "bun:test"
import { render } from "solid-js/web"
import type { ProviderGroup as Group } from "../../src/lib/account-groups"
import { ProviderGroup } from "../../src/routes/accounts/ProviderGroup"

const NOW = Date.parse("2026-07-26T08:00:00.000Z")
const HOUR = 3_600_000

const group = (nextBack: Group["nextBack"]): Group => ({
  provider: "anthropic-oauth",
  name: "Claude subscriptions",
  accounts: [],
  routable: 1,
  attention: 0,
  worst: "cooling_down",
  nextLoginExpiryMs: null,
  reconnectable: [],
  nextBack,
})

function headerText(nextBack: Group["nextBack"]): { text: string; title: string | null } {
  const container = document.createElement("div")
  const dispose = render(
    () => (
      <ProviderGroup group={group(nextBack)} nowMs={NOW} onReconnectAll={() => {}} pools={[]}>
        {null}
      </ProviderGroup>
    ),
    container,
  )
  const back = container.querySelector("[data-next-back]")
  const out = { text: container.textContent ?? "", title: back?.getAttribute("title") ?? null }
  dispose()
  return out
}

describe("ProviderGroup next back", () => {
  test("a reported return reads plainly", () => {
    const { text, title } = headerText({ atMs: NOW + HOUR, estimated: false })
    expect(text).toContain("1 of 0 routable · next back in 1h")
    expect(text).not.toContain("~")
    expect(title).not.toContain("estimated")
  })

  test("an estimated return is marked ~ and says so on hover", () => {
    const { text, title } = headerText({ atMs: NOW + HOUR, estimated: true })
    expect(text).toContain("next back in ~1h")
    expect(title).toContain("(estimated)")
  })

  test("once the instant passes between group refreshes, it reads due, not a countdown", () => {
    const { text } = headerText({ atMs: NOW - 60_000, estimated: false })
    expect(text).toContain("next back due")
    expect(text).not.toContain("next back in")
  })
})

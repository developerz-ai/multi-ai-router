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
  expiring: [],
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

describe("ProviderGroup reconnect buttons", () => {
  const account = (id: string) => ({ id, label: id }) as unknown as Group["accounts"][number]

  function buttons(over: Partial<Group>, run: (found: HTMLButtonElement[]) => void): string[][] {
    const queues: string[][] = []
    const container = document.createElement("div")
    // Attached: Solid delegates clicks to the document.
    document.body.appendChild(container)
    const dispose = render(
      () => (
        <ProviderGroup
          group={{ ...group(null), ...over }}
          nowMs={NOW}
          onReconnectAll={(queue) => queues.push(queue.map((a) => a.id))}
          pools={[]}
        >
          {null}
        </ProviderGroup>
      ),
      container,
    )
    run(
      [...container.querySelectorAll("button")].filter((b) =>
        b.textContent?.startsWith("Reconnect"),
      ),
    )
    dispose()
    container.remove()
    return queues
  }

  test("Reconnect all walks the gone logins, Reconnect expiring the ones inside the warn window", () => {
    const queues = buttons(
      { reconnectable: [account("dead")], expiring: [account("soon-1"), account("soon-2")] },
      (found) => {
        expect(found.map((b) => b.textContent)).toEqual([
          "Reconnect all (1)",
          "Reconnect expiring (2)",
        ])
        found[1]?.click()
        found[0]?.click()
      },
    )
    expect(queues).toEqual([["soon-1", "soon-2"], ["dead"]])
  })

  test("only expiring logins, none gone: exactly Reconnect expiring, and it walks that queue", () => {
    const queues = buttons({ expiring: [account("soon-1"), account("soon-2")] }, (found) => {
      expect(found.map((b) => b.textContent)).toEqual(["Reconnect expiring (2)"])
      found[0]?.click()
    })
    expect(queues).toEqual([["soon-1", "soon-2"]])
  })

  test("nothing expiring and nothing gone, no reconnect button", () => {
    buttons({}, (found) => expect(found).toHaveLength(0))
  })
})

import { describe, expect, test } from "bun:test"
import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import type { AccountView } from "../../src/lib/api/types"
import type { Lane } from "../../src/lib/capacity-timeline"
import { AccountsMobileList } from "../../src/routes/accounts/AccountsMobileList"
import { fleetAccount, HOUR, NOW, window, withWindows } from "../support/overview-fleet"

const FLEET: readonly AccountView[] = [
  withWindows({ id: "later", label: "later" }, [window("five_hour", 0.3, NOW + 4 * HOUR)]),
  fleetAccount({ id: "out", label: "out", status: "exhausted" }),
  fleetAccount({ id: "gone", label: "gone", status: "needs_reauth" }),
  withWindows({ id: "soon", label: "soon" }, [window("five_hour", 0.6, NOW + HOUR)]),
  fleetAccount({ id: "key-a", label: "key-a", provider: "openai-api", billing: "metered" }),
  fleetAccount({ id: "key-b", label: "key-b", provider: "openrouter", billing: "metered" }),
]

/** Moves the clock and hands a fresh copy of every account, as a poll does. */
let tick: () => void = () => {}

function mount(run: (root: HTMLElement, actions: string[]) => void): void {
  const root = document.createElement("div")
  document.body.appendChild(root)
  const actions: string[] = []
  const dispose = render(() => {
    const [expanded, setExpanded] = createSignal<ReadonlySet<string>>(new Set())
    const [now, setNow] = createSignal(NOW)
    const [fleet, setFleet] = createSignal<readonly AccountView[]>(FLEET)
    tick = () => {
      setNow(now() + 1_000)
      setFleet(fleet().map((account) => ({ ...account })))
    }
    return (
      <MemoryRouter history={createMemoryHistory()}>
        <Route
          component={() => (
            <AccountsMobileList
              card={(account) => <p data-card={account().id}>card for {account().label}</p>}
              expanded={expanded()}
              fleet={fleet()}
              nowMs={now()}
              onAction={(lane: Lane) => actions.push(`${lane.kind}:${lane.account.id}`)}
              onToggle={(account) => {
                const next = new Set(expanded())
                if (next.has(account.id)) next.delete(account.id)
                else next.add(account.id)
                setExpanded(next)
              }}
              shown={fleet()}
              sort="soonest"
            />
          )}
          path="/"
        />
      </MemoryRouter>
    )
  }, root)
  try {
    run(root, actions)
  } finally {
    dispose()
    root.remove()
  }
}

const LABELS = new Set(FLEET.map((account) => account.label))
/** Each lane's account, read from the span that holds exactly its name. */
const laneLabels = (root: HTMLElement) =>
  [...root.querySelectorAll('[data-geometry="account-lane"]')].map(
    (lane) =>
      [...lane.querySelectorAll("span")].find((span) => LABELS.has(span.textContent ?? ""))
        ?.textContent,
  )
const button = (root: HTMLElement, text: string) =>
  [...root.querySelectorAll("button")].find((b) => b.textContent?.trim().startsWith(text))

describe("AccountsMobileList", () => {
  test("capacity left on top, then one lane per account in Soonest-back order", () => {
    mount((root) => {
      expect(root.textContent).toContain("Fleet runway")
      expect(laneLabels(root)).toEqual(["gone", "out", "soon", "later"])
    })
  })

  test("out lanes run Top up and Reconnect in place, as buttons, with no countdown", () => {
    mount((root, actions) => {
      const out = [...root.querySelectorAll('[data-geometry="account-lane"]')].find((lane) =>
        lane.textContent?.includes("out"),
      )
      expect(out?.querySelector("a")).toBeNull()
      expect(out?.textContent).not.toMatch(/\d+h \d+m|back in/)
      button(root, "Top up")?.click()
      button(root, "Reconnect")?.click()
      expect(actions).toEqual(["exhausted:out", "reauth:gone"])
    })
  })

  test("every lane opens its full card in place, and closes it again", () => {
    mount((root) => {
      expect(root.querySelector('[data-card="soon"]')).toBeNull()
      const details = [...root.querySelectorAll("button")].filter((b) =>
        b.textContent?.includes("for soon"),
      )[0]
      expect(details?.getAttribute("aria-expanded")).toBe("false")
      details?.click()
      expect(root.querySelector('[data-card="soon"]')?.textContent).toBe("card for soon")
      expect(details?.getAttribute("aria-expanded")).toBe("true")
      details?.click()
      expect(root.querySelector('[data-card="soon"]')).toBeNull()
    })
  })

  test("metered accounts are one collapsed row until Show", () => {
    mount((root) => {
      expect(root.textContent).toContain("2 metered accounts, no windows")
      expect(laneLabels(root)).not.toContain("key-a")
      button(root, "Show")?.click()
      expect(laneLabels(root)).toContain("key-a")
      expect(laneLabels(root)).toContain("key-b")
      expect(button(root, "Hide")?.getAttribute("aria-expanded")).toBe("true")
    })
  })

  test("an open card keeps its node across a clock tick and a poll", () => {
    mount((root) => {
      const details = [...root.querySelectorAll("button")].find((b) =>
        b.textContent?.includes("for soon"),
      )
      details?.click()
      const before = root.querySelector('[data-card="soon"]')
      expect(before).not.toBeNull()
      tick()
      expect(root.querySelector('[data-card="soon"]') === before).toBe(true)
    })
  })
})

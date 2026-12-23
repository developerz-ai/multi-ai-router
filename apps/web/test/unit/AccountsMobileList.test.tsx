import { describe, expect, test } from "bun:test"
import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import { groupAccountsByProvider } from "../../src/lib/account-groups"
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
let tick: (rename?: Readonly<Record<string, string>>) => void = () => {}
/** Moves only the countdowns' clock, by this much; the order's clock stays put. */
let advance: (ms: number) => void = () => {}
/** Moves the order's (coarse) clock up to the countdowns' clock. */
let regroup: () => void = () => {}
/** Opens a card from outside the list, as the route's deep-link handler does. */
let openFromLink: (id: string) => void = () => {}

interface MountOptions {
  readonly fleet?: readonly AccountView[]
  /** What the filters let through; the whole fleet when absent. */
  readonly shown?: (fleet: readonly AccountView[]) => readonly AccountView[]
}

function mount(
  run: (root: HTMLElement, actions: string[]) => void,
  options: MountOptions = {},
): void {
  const root = document.createElement("div")
  document.body.appendChild(root)
  const actions: string[] = []
  const dispose = render(() => {
    const [expanded, setExpanded] = createSignal<ReadonlySet<string>>(new Set())
    const [revealed, setRevealed] = createSignal<{ readonly id: string } | null>(null)
    const [now, setNow] = createSignal(NOW)
    const [orderNow, setOrderNow] = createSignal(NOW)
    const [fleet, setFleet] = createSignal<readonly AccountView[]>(options.fleet ?? FLEET)
    tick = (rename = {}) => {
      setNow(now() + 1_000)
      setFleet(
        fleet().map((account) => ({ ...account, label: rename[account.id] ?? account.label })),
      )
    }
    advance = (ms) => setNow(now() + ms)
    regroup = () => setOrderNow(now())
    openFromLink = (id) => {
      setExpanded(new Set([...expanded(), id]))
      setRevealed({ id })
    }
    const shown = () => (options.shown ?? ((all) => all))(fleet())
    return (
      <MemoryRouter history={createMemoryHistory()}>
        <Route
          component={() => (
            <AccountsMobileList
              card={(account) => <p data-card={account().id}>card for {account().label}</p>}
              empty={<p data-empty>No accounts match</p>}
              expanded={expanded()}
              fleet={fleet()}
              groups={groupAccountsByProvider(shown(), orderNow(), "soonest")}
              nowMs={now()}
              onAction={(lane: Lane) => actions.push(`${lane.kind}:${lane.account.id}`)}
              onReconnectAll={(queue) => actions.push(`queue:${queue.map((a) => a.id).join(",")}`)}
              onToggle={(account) => {
                const next = new Set(expanded())
                if (next.has(account.id)) next.delete(account.id)
                else next.add(account.id)
                setExpanded(next)
              }}
              orderNowMs={orderNow()}
              revealed={revealed()}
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

const LABELS = new Set([...FLEET.map((account) => account.label), "early", "late"])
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
  test("a leased key is not capacity: the runway leaves it out, as Overview does", () => {
    const leased = fleetAccount({ id: "leased", provider: "generic-key", billing: "metered" })
    mount(
      (root) => expect(root.textContent).toContain("2 metered accounts left out of the runway"),
      { fleet: [...FLEET, leased] },
    )
  })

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
      const lanes = root.querySelector("#timeline-title")?.parentElement as HTMLElement
      button(lanes, "Top up")?.click()
      button(lanes, "Reconnect")?.click()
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
      expect(before?.textContent).toBe("card for soon")
      tick({ soon: "soon-renamed" })
      const after = root.querySelector('[data-card="soon"]')
      expect(after === before).toBe(true)
      expect(after?.textContent).toBe("card for soon-renamed")
    })
  })

  test("after Show, Tab goes from the Show/Hide press straight into the metered lanes", () => {
    mount((root) => {
      button(root, "Show")?.click()
      const toggle = button(root, "Hide")
      const focusable = [...root.querySelectorAll<HTMLElement>("button, a[href]")]
      const next = focusable[focusable.indexOf(toggle as HTMLElement) + 1]
      const metered = root.querySelector('[aria-labelledby="lanes-phone-metered"]')
      expect(metered).not.toBeNull()
      expect(next).toBeDefined()
      expect(metered?.contains(next ?? null)).toBe(true)
    })
  })

  test("a filter that matches nothing keeps the fleet runway over the empty state", () => {
    mount(
      (root) => {
        expect(root.querySelector("[data-empty]")).not.toBeNull()
        expect(root.textContent).toContain("Fleet runway")
        expect(root.querySelector('[data-geometry="account-lane"]')).toBeNull()
      },
      { shown: () => [] },
    )
  })

  test("one Reconnect pair above the lanes walks the gone and the expiring logins", () => {
    const expiring = fleetAccount({
      id: "renew",
      label: "renew",
      credential: {
        present: true,
        expiresAt: new Date(NOW + 2 * 24 * HOUR).toISOString(),
        renewalRequiredSoon: true,
      } as AccountView["credential"],
    })
    mount(
      (root, actions) => {
        const pair = root.querySelector("[data-reconnect-queues]")
        const timeline = root.querySelector("#timeline-title")
        expect(pair).not.toBeNull()
        // Above the lanes, in document order.
        expect(
          (pair?.compareDocumentPosition(timeline as Node) ?? 0) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy()
        const presses = [...(pair?.querySelectorAll("button") ?? [])]
        expect(presses.map((b) => b.textContent)).toEqual([
          "Reconnect all (1)",
          "Reconnect expiring (1)",
        ])
        presses[0]?.click()
        presses[1]?.click()
        expect(actions).toEqual(["queue:gone", "queue:renew"])
      },
      { fleet: [...FLEET, expiring] },
    )
  })

  test("a clock tick redraws the countdowns but re-sorts only on the coarse clock", () => {
    const early = withWindows({ id: "early", label: "early" }, [
      window("five_hour", 0.2, NOW + HOUR),
    ])
    const late = withWindows({ id: "late", label: "late" }, [
      window("five_hour", 0.2, NOW + 4 * HOUR),
    ])
    const lateLane = (root: HTMLElement) =>
      [...root.querySelectorAll('[data-geometry="account-lane"]')].find((lane) =>
        lane.textContent?.includes("late"),
      )
    mount(
      (root) => {
        expect(laneLabels(root)).toEqual(["early", "late"])
        expect(lateLane(root)?.textContent).toContain("4h")
        // Two hours on: early's reset is behind it, so Soonest back would now put late first.
        advance(2 * HOUR)
        expect(lateLane(root)?.textContent).toContain("2h")
        expect(laneLabels(root)).toEqual(["early", "late"])
        regroup()
        expect(laneLabels(root)).toEqual(["late", "early"])
      },
      { fleet: [early, late] },
    )
  })

  test("a card opened from a link inside the folded metered row unfolds it", () => {
    mount((root) => {
      expect(root.querySelector('[data-card="key-a"]')).toBeNull()
      openFromLink("key-a")
      expect(laneLabels(root)).toContain("key-a")
      expect(root.querySelector('[data-card="key-a"]')?.textContent).toBe("card for key-a")
      expect(button(root, "Hide")?.getAttribute("aria-expanded")).toBe("true")
    })
  })

  test("a hidden metered row stays hidden while the operator opens other cards", () => {
    mount((root) => {
      openFromLink("key-a")
      button(root, "Hide")?.click()
      expect(button(root, "Show")?.getAttribute("aria-expanded")).toBe("false")
      const other = root.querySelector<HTMLButtonElement>("[data-phone-toggle]")
      other?.click()
      expect(other?.getAttribute("aria-expanded")).toBe("true")
      expect(button(root, "Show")?.getAttribute("aria-expanded")).toBe("false")
    })
  })
})

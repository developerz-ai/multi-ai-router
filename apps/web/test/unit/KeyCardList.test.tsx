import { describe, expect, test } from "bun:test"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import type { AccountView, ApiKeyView, PoolView } from "../../src/lib/api/types"
import { createLatestGate } from "../../src/lib/key-latest"
import { KeyCardList, type KeyCardListProps } from "../../src/routes/keys/KeyCardList"

/**
 * The key cards that replaced the keys table (#559). What the table guaranteed still holds: every
 * fact (ceiling, scope, expiry, attribution, the display prefix and never the value) and every
 * action (edit, mint successor, revoke, delete) is reachable — now from the card's primary button
 * or its overflow menu instead of a row of stacked buttons.
 *
 * `container` is queried directly and removed after, because `happy-dom`'s `document` is one
 * global shared by every test file in this process.
 */
const NOW = Date.parse("2026-07-26T00:00:00.000Z")
const DAY_MS = 86_400_000

function withMount(
  keys: readonly ApiKeyView[],
  overrides: Partial<KeyCardListProps>,
  run: (container: HTMLElement) => void | Promise<void>,
): Promise<void> {
  const container = document.createElement("div")
  document.body.appendChild(container)
  // Created once: a JSX prop is a getter, and a gate built inside it would be a new one per read.
  const copyGate = createLatestGate()
  const dispose = render(
    () => (
      <KeyCardList
        accounts={undefined}
        claimCopy={copyGate.claim}
        fetchValue={async () => null}
        keys={keys}
        nowMs={NOW}
        onCopySnippet={() => {}}
        onDelete={() => {}}
        onEdit={() => {}}
        onMintSuccessor={() => {}}
        onOpenUsage={() => {}}
        onRevoke={() => {}}
        pools={[]}
        snippetKeyId={null}
        usage={new Map()}
        usageBucket="day"
        usageLoading={false}
        usageTruncated={false}
        {...overrides}
      />
    ),
    container,
  )
  return Promise.resolve(run(container)).finally(() => {
    dispose()
    container.remove()
  })
}

function key(overrides: Partial<ApiKeyView> = {}): ApiKeyView {
  return {
    id: "key-1",
    name: "ci-agent-3",
    prefix: "mar_live_abcd",
    owner: null,
    ownerKind: null,
    tool: null,
    purpose: null,
    scope: { kind: "all", poolIds: [], accountIds: [] },
    rateLimit: null,
    expiresAt: null,
    revoked: false,
    revokedAt: null,
    lastUsedAt: null,
    createdAt: "2026-07-24T12:00:00.000Z",
    updatedAt: "2026-07-24T12:00:00.000Z",
    ...overrides,
  }
}

function cards(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('[data-geometry="key-card"]'))
}

function card(container: HTMLElement, name: string): HTMLElement {
  const found = cards(container).find(
    (element) => element.querySelector("h3")?.textContent === name,
  )
  if (found === undefined) throw new Error(`no card for ${name}`)
  return found
}

/** Opens a card's overflow menu and returns its items by label. */
function openMenu(scope: HTMLElement): Map<string, HTMLButtonElement> {
  const trigger = scope.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')
  if (trigger === null) throw new Error("no overflow menu")
  trigger.click()
  const items = scope.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')
  return new Map(Array.from(items).map((item) => [item.textContent?.trim() ?? "", item]))
}

function button(scope: HTMLElement, label: string): HTMLButtonElement {
  const found = Array.from(scope.querySelectorAll("button")).find(
    (element) => element.textContent?.trim() === label,
  )
  if (!(found instanceof HTMLButtonElement)) throw new Error(`no button "${label}"`)
  return found
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("KeyCardList", () => {
  test("reuses scope counts across key polls and invalidates them for a new fleet", () => {
    let reads = 0
    const account = (present: boolean) =>
      ({
        id: "a",
        status: "active",
        get credential() {
          reads += 1
          return { present }
        },
      }) as AccountView
    const [accounts, setAccounts] = createSignal<readonly AccountView[]>([account(true)])
    const [keys, setKeys] = createSignal([key({ id: "a" }), key({ id: "b", name: "second" })])
    const pools: readonly PoolView[] = []
    const container = document.createElement("div")
    document.body.appendChild(container)
    const gate = createLatestGate()
    const dispose = render(
      () => (
        <KeyCardList
          accounts={accounts()}
          claimCopy={gate.claim}
          fetchValue={async () => null}
          keys={keys()}
          nowMs={NOW}
          onCopySnippet={() => {}}
          onDelete={() => {}}
          onEdit={() => {}}
          onMintSuccessor={() => {}}
          onOpenUsage={() => {}}
          onRevoke={() => {}}
          pools={pools}
          snippetKeyId={null}
          usage={new Map()}
          usageBucket="day"
          usageLoading={false}
          usageTruncated={false}
        />
      ),
      container,
    )
    try {
      expect(reads).toBe(1)
      expect(container.textContent).toContain("1 routable")
      setKeys(keys().map((item) => ({ ...item, updatedAt: "2026-07-25T12:00:00.000Z" })))
      expect(reads).toBe(1)
      setAccounts([account(false)])
      expect(reads).toBe(2)
      expect(container.textContent).toContain("No account routable")
    } finally {
      dispose()
      container.remove()
    }
  })

  test("groups keys Active / Expired / Revoked, and an expired key is not shown as active", () =>
    withMount(
      [
        key({ id: "a", name: "laptop" }),
        key({ id: "e", name: "old", expiresAt: "2026-07-25T00:00:00.000Z" }),
        key({ id: "r", name: "gone", revoked: true, revokedAt: "2026-07-25T00:00:00.000Z" }),
      ],
      {},
      (container) => {
        const headings = Array.from(container.querySelectorAll("h2")).map((h) => h.textContent)
        expect(headings).toEqual(["Active 1", "Expired 1", "Revoked 1"])
        expect(card(container, "old").textContent).toContain("expired")
        expect(card(container, "old").textContent).not.toContain("active")
      },
    ))

  test("an empty group is not rendered", () =>
    withMount([key()], {}, (container) => {
      expect(Array.from(container.querySelectorAll("h2")).map((h) => h.textContent)).toEqual([
        "Active 1",
      ])
    }))

  test("no stacked row buttons: Copy snippet up front, everything else in the overflow menu", () => {
    let edited: ApiKeyView | undefined
    let succeeded: ApiKeyView | undefined
    let revoked: ApiKeyView | undefined
    let deleted: ApiKeyView | undefined
    let opened: ApiKeyView | undefined
    let snippet: ApiKeyView | undefined
    return withMount(
      [key({ id: "a", name: "laptop" }), key({ id: "b", name: "ci" })],
      {
        onEdit: (target) => (edited = target),
        onMintSuccessor: (target) => (succeeded = target),
        onRevoke: (target) => (revoked = target),
        onDelete: (target) => (deleted = target),
        onOpenUsage: (target) => (opened = target),
        onCopySnippet: (target) => (snippet = target),
      },
      (container) => {
        const ci = card(container, "ci")
        const visible = Array.from(ci.querySelectorAll("button")).map((b) => b.textContent?.trim())
        expect(visible).not.toContain("Edit")
        expect(visible).not.toContain("Delete")

        button(ci, "Copy snippet").click()
        expect(snippet?.id).toBe("b")

        const labels = ["Edit", "Mint successor", "Open usage", "Revoke…", "Delete…"]
        expect([...openMenu(ci).keys()]).toEqual(labels)
        // Selecting an item closes the menu; this one was only read, so it is closed by hand.
        ci.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')?.click()
        openMenu(ci).get("Edit")?.click()
        openMenu(ci).get("Mint successor")?.click()
        openMenu(ci).get("Open usage")?.click()
        openMenu(ci).get("Revoke…")?.click()
        openMenu(ci).get("Delete…")?.click()
        for (const target of [edited, succeeded, opened, revoked, deleted]) {
          expect(target?.id).toBe("b")
        }
      },
    )
  })

  test("the request count names the week it covers; a key cut from the breakdown has none", () =>
    withMount(
      [key({ id: "listed", name: "listed" }), key({ id: "cut", name: "cut" })],
      {
        usage: new Map([
          ["listed", { requests: 700, costMetered: 1, costNotional: 0, errors: 0, series: [100] }],
        ]),
        usageTruncated: true,
      },
      (container) => {
        expect(card(container, "listed").textContent).toMatch(/700\s*req \/ 7d/)
        expect(card(container, "cut").textContent).not.toContain("req /")
        expect(
          card(container, "cut").querySelector('[data-geometry="key-cost"]')?.textContent,
        ).not.toContain("$0.00")
      },
    ))

  test("a revoked key keeps edit and delete but loses revoke, and keeps its usage", () =>
    withMount(
      [key({ revoked: true, revokedAt: "2026-07-25T00:00:00.000Z" })],
      {
        usage: new Map([
          ["key-1", { requests: 42, costMetered: 1.5, costNotional: 0, errors: 0, series: [1, 2] }],
        ]),
      },
      (container) => {
        const labels = [...openMenu(card(container, "ci-agent-3")).keys()]
        expect(labels).toContain("Edit")
        expect(labels).toContain("Delete…")
        expect(labels).not.toContain("Revoke…")
        expect(container.querySelector('[data-geometry="key-cost"]')?.textContent).toContain(
          "$1.50",
        )
        expect(container.textContent).toContain("42")
      },
    ))

  test("prints the ceiling a key carries, and says none rather than blank", async () => {
    await withMount([key({ rateLimit: { requests: 60, windowSeconds: 60 } })], {}, (container) => {
      expect(container.textContent).toContain("60 /")
    })
    await withMount([key()], {}, (container) => {
      expect(container.textContent).toContain("none")
    })
  })

  test("the cost block carries data-loaded only once usage has resolved", async () => {
    await withMount([key()], { usageLoading: true }, (container) => {
      const cost = container.querySelector('[data-geometry="key-cost"]')
      expect(cost).not.toBeNull()
      expect(cost?.hasAttribute("data-loaded")).toBe(false)
    })
    await withMount([key()], {}, (container) => {
      const cost = container.querySelector('[data-geometry="key-cost"]')
      expect(cost?.getAttribute("data-loaded")).toBe("true")
    })
  })

  test("shows the display prefix masked, and never a whole key value", () =>
    withMount([key()], {}, (container) => {
      expect(container.textContent).toContain("mar_live_abcd…••••")
    }))

  test("prints owner · tool under the name, one half alone, or nothing", async () => {
    await withMount([key({ owner: "ci-team", tool: "claude-code" })], {}, (container) => {
      expect(container.textContent).toContain("ci-team · claude-code")
    })
    await withMount([key({ tool: "aider" })], {}, (container) => {
      expect(container.textContent).toContain("aider")
      expect(container.textContent).not.toContain(" · aider")
    })
  })

  test("scope: one badge per pool by name, one 'all accounts', or an account count", async () => {
    const pools = [
      { id: "p1", name: "claude-subs" },
      { id: "p2", name: "openai-keys" },
    ] as unknown as KeyCardListProps["pools"]
    await withMount(
      [key({ scope: { kind: "pools", poolIds: ["p1", "p2"], accountIds: [] } })],
      { pools },
      (container) => {
        expect(container.textContent).toContain("claude-subs")
        expect(container.textContent).toContain("openai-keys")
      },
    )
    await withMount([key()], {}, (container) => {
      expect(container.textContent).toContain("all accounts")
    })
    await withMount(
      [key({ scope: { kind: "accounts", poolIds: [], accountIds: ["a", "b", "c", "d"] } })],
      {},
      (container) => {
        expect(container.textContent).toContain("4 accounts")
      },
    )
  })

  test("shows deduplicated total and routable reach beside the scope badges", async () => {
    const account = (id: string, status: AccountView["status"]): AccountView => ({
      id,
      label: id,
      provider: "zai",
      status,
      hasCredential: true,
      configDir: null,
      baseUrl: null,
      dialect: null,
      modelAliases: null,
      supportedModels: null,
      windowTokenLimits: null,
      weight: 100,
      priority: 0,
      billing: "metered",
      tokenExpiresAt: null,
      lastUsedAt: null,
      createdAt: "2026-07-24T12:00:00.000Z",
      updatedAt: "2026-07-24T12:00:00.000Z",
    })
    const pool: PoolView = {
      id: "p1",
      name: "team",
      policy: "sticky",
      overflowAccountId: null,
      members: [
        { accountId: "a", label: "a", provider: "zai", status: "active", weight: 100, priority: 0 },
        { accountId: "b", label: "b", provider: "zai", status: "active", weight: 100, priority: 0 },
      ],
      createdAt: "2026-07-24T12:00:00.000Z",
      updatedAt: "2026-07-24T12:00:00.000Z",
    }
    await withMount(
      [key({ scope: { kind: "pools", poolIds: ["p1"], accountIds: [] } })],
      { pools: [pool], accounts: [account("a", "active"), account("b", "exhausted")] },
      (container) => {
        const reach = container.querySelector('[data-geometry="key-scope-reach"]')
        expect(reach?.textContent).toContain("pool-scoped")
        expect(reach?.textContent).toContain("2 total")
        expect(reach?.textContent).toContain("1 routable")
      },
    )
    await withMount(
      [key({ scope: { kind: "all", poolIds: [], accountIds: [] } })],
      { pools: [], accounts: [account("a", "exhausted")] },
      (container) => {
        expect(container.querySelector('[data-geometry="key-scope-reach"]')?.textContent).toContain(
          "No account routable",
        )
      },
    )
  })

  test("expiry within 30 days renders amber with its countdown; 30 days and a ms does not", async () => {
    const soonAt = new Date(NOW + 30 * DAY_MS).toISOString()
    await withMount([key({ expiresAt: soonAt })], {}, (container) => {
      const expires = container.querySelector("dd[title]")
      expect(expires?.getAttribute("title")).toBe("Expires within 30 days.")
      expect(expires?.textContent).toContain("in 30d")
    })
    const laterAt = new Date(NOW + 30 * DAY_MS + 1).toISOString()
    await withMount([key({ expiresAt: laterAt })], {}, (container) => {
      expect(container.querySelector("dd[title]")).toBeNull()
    })
  })

  test("Copy on A then B: A's slower reveal never overwrites B on the clipboard", () => {
    const written: string[] = []
    const original = Object.getOwnPropertyDescriptor(navigator, "clipboard")
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => void written.push(text) },
    })
    const release = new Map<string, (value: string) => void>()
    return withMount(
      [key({ id: "a", name: "alpha" }), key({ id: "b", name: "beta" })],
      {
        fetchValue: (target) =>
          new Promise<string | null>((resolve) => release.set(target.id, resolve)),
      },
      async (container) => {
        try {
          button(card(container, "alpha"), "Copy").click()
          button(card(container, "beta"), "Copy").click()
          release.get("b")?.("value-of-beta")
          await settle()
          await settle()
          release.get("a")?.("value-of-alpha")
          await settle()
          await settle()

          expect(written).toEqual(["value-of-beta"])
          expect(container.textContent).not.toContain("value-of-alpha")
        } finally {
          if (original === undefined) Reflect.deleteProperty(navigator, "clipboard")
          else Object.defineProperty(navigator, "clipboard", original)
        }
      },
    )
  })

  test("a refetch replacing the key object keeps the card, its open menu and revealed value", () => {
    const [keys, setKeys] = createSignal<readonly ApiKeyView[]>([key({ name: "laptop" })])
    const container = document.createElement("div")
    document.body.appendChild(container)
    const dispose = render(
      () => (
        <KeyCardList
          accounts={[]}
          claimCopy={createLatestGate().claim}
          fetchValue={async () => "mar_live_abcd_SECRET"}
          keys={keys()}
          nowMs={NOW}
          onCopySnippet={() => {}}
          onDelete={() => {}}
          onEdit={() => {}}
          onMintSuccessor={() => {}}
          onOpenUsage={() => {}}
          onRevoke={() => {}}
          pools={[]}
          snippetKeyId={null}
          usage={new Map()}
          usageBucket="day"
          usageLoading={false}
          usageTruncated={false}
        />
      ),
      container,
    )
    return (async () => {
      try {
        const before = cards(container)[0]
        button(container, "Reveal").click()
        await settle()
        openMenu(container)

        setKeys([key({ name: "laptop", lastUsedAt: "2026-07-25T23:00:00.000Z" })])

        expect(cards(container)[0]).toBe(before)
        expect(container.textContent).toContain("1h ago")
        expect(container.textContent).toContain("mar_live_abcd_SECRET")
        expect(container.querySelectorAll('[role="menuitem"]').length).toBe(5)
      } finally {
        dispose()
        container.remove()
      }
    })()
  })
})

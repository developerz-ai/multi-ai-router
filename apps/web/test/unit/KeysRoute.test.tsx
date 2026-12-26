import { afterEach, describe, expect, test } from "bun:test"
import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import { render } from "solid-js/web"
import KeysRoute from "../../src/routes/KeysRoute"
import { fire, typeInto } from "../support/dom"
import { usageCoverage } from "../support/usage-coverage"

const PLAINTEXT = "mar_live_9f2c4d6e8a0b2c4d6e8a0b2c"
const KEY_ID = "44444444-4444-4444-8444-444444444444"

/**
 * The screen that hands out live credentials, mounted whole against a stubbed
 * `fetch` — the only web test that drives a route rather than a component,
 * because the behaviour asserted here is wiring between a dialog and the query
 * client and neither half shows it alone.
 *
 * What it guards: **a revealed or minted value is gone from the client once its
 * dialog closes.** Keys are retrievable by design (non-negotiable 5), so this is
 * not a shown-once flow — it is that a plaintext credential should not outlive
 * the dialog showing it, sitting in TanStack's mutation cache for the life of
 * the tab where anything reaching the client can read it back.
 */

const originalFetch = globalThis.fetch
const GONE = "no key with that id"

/** When set, the keys list answers with these rows instead of the two defaults. */
let listOverride: unknown[] | null = null
/** When set, each reveal waits on this before answering — to force out-of-order responses. */
let revealGate: ((url: string) => Promise<void>) | null = null
/** When set, another tab removed the first key: a delete or revoke is a 404 and the row is gone. */
let removedElsewhere = false
/** When set, every read of the screen fails: the router is down behind a session that is not. */
let failing = false

afterEach(() => {
  globalThis.fetch = originalFetch
  listOverride = null
  revealGate = null
  removedElsewhere = false
  failing = false
})

interface Mounted {
  readonly client: QueryClient
  readonly history: ReturnType<typeof createMemoryHistory>
  readonly dispose: () => void
  readonly container: HTMLElement
}

/** Every plaintext the query client is holding anywhere, query or mutation cache. */
function cachedState(client: QueryClient): string {
  return JSON.stringify([
    client
      .getMutationCache()
      .getAll()
      .map((mutation) => mutation.state),
    client
      .getQueryCache()
      .getAll()
      .map((query) => query.state.data),
  ])
}

function stubFetch(calls: string[]): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString()
    const method = init?.method ?? "GET"
    calls.push(`${method} ${url}`)
    if (failing) return Response.json({ error: { message: GONE } }, { status: 502 })
    if (removedElsewhere && (method === "DELETE" || url.endsWith("/revoke"))) {
      listOverride = [attributedRow()]
      return Response.json({ error: { message: GONE } }, { status: 404 })
    }
    if (url.endsWith("/reveal") && revealGate !== null) await revealGate(url)
    return new Response(JSON.stringify(responseFor(method, url)), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  }) as typeof fetch
}

/** The three responses this screen needs, plus empty lists for everything else. */
function responseFor(method: string, url: string): unknown {
  if (url.endsWith("/reveal")) {
    const rows = [
      ...((listOverride ?? []) as ReturnType<typeof keyRow>[]),
      keyRow(),
      attributedRow(),
    ]
    const row = rows.find((key) => url.endsWith(`/keys/${key.id}/reveal`)) ?? keyRow()
    return { ...row, value: row.id === KEY_ID ? PLAINTEXT : `value-of-${row.name}` }
  }
  if (url.endsWith("/keys"))
    return method === "POST"
      ? { ...attributedRow(), value: PLAINTEXT }
      : (listOverride ?? [keyRow(), attributedRow()])
  if (url.endsWith("/accounts")) return [{ id: "account-1", status: "active", hasCredential: true }]
  if (url.includes("/settings")) return { publicUrl: "https://router.example.com" }
  if (url.includes("/usage")) return usageSummary()
  return []
}

function mount(): Mounted {
  const container = document.createElement("div")
  document.body.appendChild(container)
  // No retries: a stubbed response that does not parse should fail the test, not
  // be quietly attempted three more times.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const history = createMemoryHistory()
  const dispose = render(
    () => (
      <QueryClientProvider client={client}>
        <MemoryRouter history={history}>
          <Route component={KeysRoute} path="/" />
          <Route component={() => <p>usage page</p>} path="/usage" />
        </MemoryRouter>
      </QueryClientProvider>
    ),
    container,
  )
  return { client, history, dispose, container }
}

/** Solid renders synchronously; what is awaited here is the stubbed round trip. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20))
}

/** A key card, found the way an operator does: by the key name on it. */
function cardOf(name: string): HTMLElement {
  const found = Array.from(document.body.querySelectorAll<HTMLElement>("article")).find(
    (element) => element.querySelector("h3")?.textContent === name,
  )
  if (found === undefined) throw new Error(`no card for "${name}"`)
  return found
}

/** Opens a card's overflow menu and presses one item in it. */
function menuItem(card: HTMLElement, label: string): void {
  card.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')?.click()
  const item = Array.from(card.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(
    (element) => element.textContent?.trim() === label,
  )
  if (item === undefined) throw new Error(`no menu item "${label}"`)
  item.click()
}

function buttonLabelled(label: string): HTMLButtonElement {
  const found = Array.from(document.body.querySelectorAll("button")).find(
    (button) => button.textContent?.trim() === label,
  )
  if (!(found instanceof HTMLButtonElement)) throw new Error(`no button labelled "${label}"`)
  return found
}

/** Control ids are generated, so a field is found the way an operator does: by its label. */
function fieldLabelled(text: string): HTMLInputElement {
  const label = Array.from(document.body.querySelectorAll("label")).find((element) =>
    element.textContent?.trim().startsWith(text),
  )
  const input = label === undefined ? null : document.getElementById(label.htmlFor)
  if (!(input instanceof HTMLInputElement)) throw new Error(`no input labelled "${text}"`)
  return input
}

describe("KeysRoute", () => {
  // Reading a query's `data` after a failed first load throws. The header, the mint button and the
  // retry went with it, for a card that said the console had been updated.
  test("a list that fails to load is an error card with a retry, and the screen stays", async () => {
    failing = true
    stubFetch([])
    const { dispose, container } = mount()
    try {
      await settle()
      expect(container.textContent).toContain("Keys could not be loaded")
      expect(container.textContent).toContain("Mint key")

      failing = false
      const retry = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "Try again",
      )
      retry?.click()
      await settle()
      expect(container.textContent).not.toContain("Keys could not be loaded")
      expect(container.querySelectorAll("article").length).toBeGreaterThan(0)
    } finally {
      dispose()
      container.remove()
    }
  })

  test("does not mint with no accounts while pools are still loading", async () => {
    const calls: string[] = []
    stubFetch(calls)
    const fetchStub = globalThis.fetch
    let releasePools = () => {}
    const poolsPending = new Promise<void>((resolve) => {
      releasePools = resolve
    })
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString()
      if (url.endsWith("/pools")) await poolsPending
      if (url.endsWith("/accounts"))
        return new Response("[]", { headers: { "content-type": "application/json" } })
      return fetchStub(input, init)
    }) as typeof fetch
    const { dispose, container } = mount()
    try {
      await settle()
      buttonLabelled("Mint key").click()
      typeInto(fieldLabelled("Name"), "empty-fleet")
      const form = document.body.querySelector("form")
      if (form === null) throw new Error("mint form not rendered")
      fire(form, "submit")
      await settle()
      expect(document.body.textContent).toContain("No account in this selection can serve")
      expect(calls).not.toContain("POST /api/admin/keys")
    } finally {
      releasePools()
      dispose()
      container.remove()
    }
  })

  test("drops a revealed value from the query client when its snippet dialog closes", async () => {
    const calls: string[] = []
    stubFetch(calls)
    const { client, dispose, container } = mount()
    try {
      await settle()

      buttonLabelled("Copy snippet").click()
      await settle()

      expect(calls).toContain(`POST /api/admin/keys/${KEY_ID}/reveal`)
      expect(document.body.textContent).toContain(PLAINTEXT)
      // The value is genuinely in the client at this point — otherwise the
      // assertion after the close would pass against a cache that never held it.
      expect(cachedState(client)).toContain(PLAINTEXT)

      buttonLabelled("Done").click()
      await settle()

      expect(document.body.textContent).not.toContain(PLAINTEXT)
      expect(cachedState(client)).not.toContain(PLAINTEXT)
    } finally {
      dispose()
      container.remove()
    }
  })

  test("a second reveal still works after the first was dropped", async () => {
    const calls: string[] = []
    stubFetch(calls)
    const { client, dispose, container } = mount()
    try {
      await settle()
      buttonLabelled("Copy snippet").click()
      await settle()
      buttonLabelled("Done").click()
      await settle()

      buttonLabelled("Copy snippet").click()
      await settle()

      expect(document.body.textContent).toContain(PLAINTEXT)
      expect(calls.filter((call) => call.endsWith("/reveal"))).toHaveLength(2)

      buttonLabelled("Done").click()
      await settle()
      expect(cachedState(client)).not.toContain(PLAINTEXT)
    } finally {
      dispose()
      container.remove()
    }
  })

  test("drops a freshly minted value too — the mint response carries one as well", async () => {
    const calls: string[] = []
    stubFetch(calls)
    const { client, dispose, container } = mount()
    try {
      await settle()

      buttonLabelled("Mint key").click()
      typeInto(fieldLabelled("Name"), "ci-runner")
      const form = document.body.querySelector("form")
      if (form === null) throw new Error("mint form not rendered")
      fire(form, "submit")
      await settle()

      expect(calls).toContain("POST /api/admin/keys")
      expect(document.body.textContent).toContain(PLAINTEXT)
      expect(cachedState(client)).toContain(PLAINTEXT)

      buttonLabelled("Done").click()
      await settle()

      expect(document.body.textContent).not.toContain(PLAINTEXT)
      expect(cachedState(client)).not.toContain(PLAINTEXT)
    } finally {
      dispose()
      container.remove()
    }
  })

  test("owner and tool chips narrow the cards without another fetch", async () => {
    const calls: string[] = []
    stubFetch(calls)
    const { dispose, container } = mount()
    try {
      await settle()
      expect(container.textContent).toContain("ci-runner")
      expect(container.textContent).toContain("nightly-runner")

      buttonLabelled("ci-team").click()
      await settle()

      expect(container.textContent).not.toContain("ci-runner")
      expect(container.textContent).toContain("nightly-runner")
      // Narrowing is local to the loaded list: the chips need every owner and
      // tool in hand, so a filtered refetch would starve its own vocabulary.
      expect(calls.filter((call) => call === "GET /api/admin/keys")).toHaveLength(1)
    } finally {
      dispose()
      container.remove()
    }
  })

  test("a selected owner whose last key is relabelled stops filtering — rows come back", async () => {
    const calls: string[] = []
    stubFetch(calls)
    const { client, dispose, container } = mount()
    try {
      await settle()
      buttonLabelled("ci-team").click()
      await settle()
      expect(container.textContent).not.toContain("ci-runner")

      // The only ci-team key is relabelled away; the chip leaves with it.
      listOverride = [keyRow(), { ...attributedRow(), owner: "someone-else" }]
      await client.invalidateQueries()
      await settle()

      expect(container.textContent).toContain("ci-runner")
      expect(container.textContent).toContain("nightly-runner")
    } finally {
      dispose()
      container.remove()
    }
  })

  test("a dead owner selection is cleared, so it cannot resurrect when the owner returns", async () => {
    const calls: string[] = []
    stubFetch(calls)
    const { client, dispose, container } = mount()
    try {
      await settle()
      buttonLabelled("ci-team").click()
      await settle()
      expect(container.textContent).not.toContain("ci-runner")

      listOverride = [keyRow(), { ...attributedRow(), owner: "someone-else" }]
      await client.invalidateQueries()
      await settle()

      listOverride = [keyRow(), attributedRow()]
      await client.invalidateQueries()
      await settle()

      expect(container.textContent).toContain("ci-runner")
      expect(container.textContent).toContain("nightly-runner")
      expect(buttonLabelled("ci-team").getAttribute("aria-pressed")).toBe("false")
    } finally {
      dispose()
      container.remove()
    }
  })

  test("a selection survives no emptied list: the owner's return does not re-apply it", async () => {
    const calls: string[] = []
    stubFetch(calls)
    const { client, dispose, container } = mount()
    try {
      await settle()
      buttonLabelled("ci-team").click()
      await settle()

      listOverride = []
      await client.invalidateQueries()
      await settle()

      listOverride = [keyRow(), attributedRow()]
      await client.invalidateQueries()
      await settle()

      expect(container.textContent).toContain("ci-runner")
      expect(container.textContent).toContain("nightly-runner")
      expect(buttonLabelled("ci-team").getAttribute("aria-pressed")).toBe("false")
    } finally {
      dispose()
      container.remove()
    }
  })

  test("a combination that matches nothing offers Clear filters", async () => {
    const calls: string[] = []
    stubFetch(calls)
    listOverride = [
      { ...attributedRow(), id: "a", name: "k-a", owner: "ci-team", tool: "aider" },
      { ...attributedRow(), id: "b", name: "k-b", owner: "marta", tool: "claude-code" },
    ]
    const { dispose, container } = mount()
    try {
      await settle()
      buttonLabelled("ci-team").click()
      buttonLabelled("claude-code").click()
      await settle()
      expect(container.textContent).not.toContain("k-a")
      expect(container.textContent).toContain("Clear filters")

      buttonLabelled("Clear filters").click()
      await settle()
      expect(container.textContent).toContain("k-a")
      expect(container.textContent).toContain("k-b")
    } finally {
      dispose()
      container.remove()
    }
  })

  test("mints a successor from a card: prefilled, unnamed, a POST — never a PATCH", async () => {
    const calls: string[] = []
    stubFetch(calls)
    const { dispose, container } = mount()
    try {
      await settle()

      menuItem(cardOf("nightly-runner"), "Mint successor")
      await settle()

      const form = document.body.querySelector("form")
      if (form === null) throw new Error("mint form not rendered")
      expect(fieldLabelled("Name").value).toBe("")
      expect(fieldLabelled("Owner").value).toBe("ci-team")
      expect(fieldLabelled("Requests").value).toBe("120")

      fire(form, "submit")
      await settle()

      expect(calls).toContain("POST /api/admin/keys")
      expect(calls.filter((call) => call.startsWith("PATCH"))).toHaveLength(0)
    } finally {
      dispose()
      container.remove()
    }
  })

  test("the card's own Reveal never parks the value in the query cache", async () => {
    const calls: string[] = []
    stubFetch(calls)
    const { client, dispose, container } = mount()
    try {
      await settle()
      const card = cardOf("ci-runner")
      const reveal = Array.from(card.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Reveal",
      )
      reveal?.click()
      await settle()

      expect(calls).toContain(`POST /api/admin/keys/${KEY_ID}/reveal`)
      expect(card.textContent).toContain(PLAINTEXT)
      expect(cachedState(client)).not.toContain(PLAINTEXT)

      const hide = Array.from(card.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Hide",
      )
      hide?.click()
      expect(document.body.textContent).not.toContain(PLAINTEXT)
    } finally {
      dispose()
      container.remove()
    }
  })

  test("the revoke confirm names owner, tool and last use", async () => {
    const calls: string[] = []
    stubFetch(calls)
    const lastUsedAt = new Date(Date.now() - 35 * 60_000).toISOString()
    listOverride = [{ ...attributedRow(), name: "sam-laptop", owner: "Sam", lastUsedAt }]
    const { dispose, container } = mount()
    try {
      await settle()
      menuItem(cardOf("sam-laptop"), "Revoke…")
      await settle()

      expect(document.body.textContent).toContain(
        "sam-laptop (Sam · claude-code, used 35m ago) will get 401",
      )
    } finally {
      dispose()
      container.remove()
    }
  })

  test("a card Reveal during a pending Copy snippet leaves the snippet flow intact", async () => {
    const calls: string[] = []
    stubFetch(calls)
    const { dispose, container } = mount()
    try {
      await settle()
      const card = cardOf("ci-runner")
      const snippet = Array.from(card.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Copy snippet",
      )
      const reveal = Array.from(card.querySelectorAll("button")).find(
        (button) => button.textContent?.trim() === "Reveal",
      )
      snippet?.click()
      reveal?.click()
      await settle()

      expect(calls.filter((call) => call.endsWith("/reveal"))).toHaveLength(2)
      // The dialog opened, and the snippet button is no longer busy.
      expect(buttonLabelled("Done")).toBeDefined()
      expect(snippet?.getAttribute("aria-busy")).toBeNull()
      buttonLabelled("Done").click()
      await settle()
    } finally {
      dispose()
      container.remove()
    }
  })

  test("Copy snippet on A then B: A answering last does not replace B's dialog", async () => {
    const calls: string[] = []
    stubFetch(calls)
    const release = new Map<string, () => void>()
    revealGate = (url) => new Promise((resolve) => release.set(url, resolve))
    const { dispose, container } = mount()
    try {
      await settle()
      const snippetOf = (name: string) =>
        Array.from(cardOf(name).querySelectorAll("button")).find(
          (button) => button.textContent?.trim() === "Copy snippet",
        )
      snippetOf("ci-runner")?.click()
      snippetOf("nightly-runner")?.click()
      await settle()

      release.get("/api/admin/keys/55555555-5555-4555-8555-555555555555/reveal")?.()
      await settle()
      release.get(`/api/admin/keys/${KEY_ID}/reveal`)?.()
      await settle()

      expect(document.body.textContent).toContain('Key "nightly-runner"')
      expect(document.body.textContent).not.toContain('Key "ci-runner"')
      expect(snippetOf("ci-runner")?.getAttribute("aria-busy")).toBeNull()
      expect(snippetOf("nightly-runner")?.getAttribute("aria-busy")).toBeNull()
      buttonLabelled("Done").click()
      await settle()
    } finally {
      dispose()
      container.remove()
    }
  })

  test("a slow Copy from before a filter remount never overwrites a later Copy", async () => {
    const calls: string[] = []
    stubFetch(calls)
    const written: string[] = []
    const original = Object.getOwnPropertyDescriptor(navigator, "clipboard")
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => void written.push(text) },
    })
    const release = new Map<string, () => void>()
    revealGate = (url) => new Promise((resolve) => release.set(url, resolve))
    listOverride = [
      { ...attributedRow(), id: "a", name: "k-a", owner: "ci-team", tool: "aider" },
      { ...attributedRow(), id: "b", name: "k-b", owner: "marta", tool: "claude-code" },
    ]
    const { dispose, container } = mount()
    const copyOn = (name: string) =>
      Array.from(cardOf(name).querySelectorAll("button"))
        .find((button) => button.textContent?.trim() === "Copy")
        ?.click()
    try {
      await settle()
      copyOn("k-a")
      // Filter to nothing — every card unmounts — then back.
      buttonLabelled("ci-team").click()
      buttonLabelled("claude-code").click()
      await settle()
      buttonLabelled("Clear filters").click()
      await settle()
      copyOn("k-b")
      await settle()

      release.get("/api/admin/keys/b/reveal")?.()
      await settle()
      release.get("/api/admin/keys/a/reveal")?.()
      await settle()

      expect(written).toEqual(["value-of-k-b"])
    } finally {
      if (original === undefined) Reflect.deleteProperty(navigator, "clipboard")
      else Object.defineProperty(navigator, "clipboard", original)
      dispose()
      container.remove()
    }
  })

  test("a slow Copy whose card stays mounted through a filter change never overwrites a later Copy", async () => {
    // The remount test above passes on KeyCardValue's unmount guard alone. Here A's card is never
    // unmounted, so only the shared gate can stop A's late reveal from reaching the clipboard.
    const calls: string[] = []
    stubFetch(calls)
    const written: string[] = []
    const original = Object.getOwnPropertyDescriptor(navigator, "clipboard")
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => void written.push(text) },
    })
    const release = new Map<string, () => void>()
    revealGate = (url) => new Promise((resolve) => release.set(url, resolve))
    listOverride = [
      { ...attributedRow(), id: "a", name: "k-a", owner: "ci-team", tool: "aider" },
      { ...attributedRow(), id: "b", name: "k-b", owner: "marta", tool: "claude-code" },
    ]
    const { dispose, container } = mount()
    const copyOn = (name: string) =>
      Array.from(cardOf(name).querySelectorAll("button"))
        .find((button) => button.textContent?.trim() === "Copy")
        ?.click()
    try {
      await settle()
      const cardA = cardOf("k-a")
      copyOn("k-a")
      // Narrow to A's owner (B's card goes, A's stays), then widen again.
      buttonLabelled("ci-team").click()
      await settle()
      buttonLabelled("ci-team").click()
      await settle()
      expect(cardOf("k-a") === cardA).toBe(true)
      expect(cardA.isConnected).toBe(true)
      copyOn("k-b")
      await settle()

      release.get("/api/admin/keys/b/reveal")?.()
      await settle()
      release.get("/api/admin/keys/a/reveal")?.()
      await settle()

      expect(written).toEqual(["value-of-k-b"])
    } finally {
      if (original === undefined) Reflect.deleteProperty(navigator, "clipboard")
      else Object.defineProperty(navigator, "clipboard", original)
      dispose()
      container.remove()
    }
  })

  test("an open revoke confirm follows a refetch: a first use replaces 'never used'", async () => {
    const calls: string[] = []
    stubFetch(calls)
    listOverride = [{ ...attributedRow(), name: "sam-laptop", owner: "Sam", lastUsedAt: null }]
    const { client, dispose, container } = mount()
    try {
      await settle()
      menuItem(cardOf("sam-laptop"), "Revoke…")
      await settle()
      expect(document.body.textContent).toContain("never used")

      const lastUsedAt = new Date(Date.now() - 35 * 60_000).toISOString()
      listOverride = [{ ...attributedRow(), name: "sam-laptop", owner: "Sam", lastUsedAt }]
      await client.invalidateQueries()
      await settle()

      expect(document.body.textContent).toContain("used 35m ago) will get 401")
      expect(document.body.textContent).not.toContain("never used")
    } finally {
      dispose()
      container.remove()
    }
  })

  for (const [item, confirm] of [
    ["Delete…", "Delete key"],
    ["Revoke…", "Revoke key"],
  ] as const) {
    test(`${confirm}: a key already gone says so, and not on the next key's confirm`, async () => {
      stubFetch([])
      removedElsewhere = true
      const { dispose, container } = mount()
      const dialog = () => document.body.querySelector('[role="dialog"]')
      try {
        await settle()
        menuItem(cardOf(keyRow().name), item)
        await settle()
        buttonLabelled(confirm).click()
        await settle()
        expect(container.textContent).not.toContain(keyRow().name)
        expect(dialog()?.textContent).toContain(GONE)
        buttonLabelled("Cancel").click()
        await settle()

        menuItem(cardOf(attributedRow().name), item)
        await settle()
        expect(dialog()?.textContent).toContain(attributedRow().name)
        expect(dialog()?.textContent).not.toContain(GONE)
      } finally {
        dispose()
        container.remove()
      }
    })
  }

  test("Open usage lands on the usage page filtered to the key's owner and tool", async () => {
    const calls: string[] = []
    stubFetch(calls)
    const { history, dispose, container } = mount()
    try {
      await settle()
      menuItem(cardOf("nightly-runner"), "Open usage")
      await settle()

      expect(history.get()).toBe("/usage?owner=ci-team&tool=claude-code")
      expect(container.textContent).toContain("usage page")
    } finally {
      dispose()
      container.remove()
    }
  })

  test("unmounting the route with a dialog open releases the credential", async () => {
    const calls: string[] = []
    stubFetch(calls)
    const { client, dispose, container } = mount()
    await settle()
    buttonLabelled("Copy snippet").click()
    await settle()
    expect(cachedState(client)).toContain(PLAINTEXT) // held while open
    // `dispose()` unmounts without pressing Done: the route's own cleanup must clear.
    dispose()
    container.remove()
    expect(cachedState(client)).not.toContain(PLAINTEXT)
  })

  test("held mint and reveal entries survive removal of the real mutations until close", async () => {
    stubFetch([])
    const { client, dispose, container } = mount()
    try {
      await settle()
      for (const kind of ["reveal-key", "create-key"]) {
        if (kind === "reveal-key") buttonLabelled("Copy snippet").click()
        else {
          buttonLabelled("Mint key").click()
          typeInto(fieldLabelled("Name"), "ci-runner")
          const form = document.body.querySelector("form")
          if (form === null) throw new Error("mint form not rendered")
          fire(form, "submit")
        }
        await settle()
        for (const mutation of client.getMutationCache().getAll()) {
          if (mutation.options.mutationKey?.join("/") === `credential/${kind}`)
            client.getMutationCache().remove(mutation)
        }
        await settle()
        const held = client
          .getMutationCache()
          .getAll()
          .filter(
            (mutation) =>
              mutation.options.mutationKey?.join("/") === `credential-held/credential/${kind}`,
          )
        expect(held).toHaveLength(1)
        expect(JSON.stringify(held[0]?.state.data)).toContain(PLAINTEXT)
        buttonLabelled("Done").click()
        await settle()
        expect(client.getMutationCache().getAll()).not.toContain(held[0])
        expect(cachedState(client)).not.toContain(PLAINTEXT)
      }
    } finally {
      dispose()
      container.remove()
    }
  })

  test("a minted dialog supersedes a pending snippet reveal before dismissal", async () => {
    stubFetch([])
    let release = () => {}
    revealGate = () =>
      new Promise<void>((resolve) => {
        release = resolve
      })
    const { client, dispose, container } = mount()
    try {
      await settle()
      buttonLabelled("Copy snippet").click()
      await settle()
      buttonLabelled("Mint key").click()
      typeInto(fieldLabelled("Name"), "ci-runner")
      const form = document.body.querySelector("form")
      if (form === null) throw new Error("mint form not rendered")
      fire(form, "submit")
      await settle()
      expect(document.body.textContent).toContain('Minted "nightly-runner"')
      expect(cachedState(client)).toContain(PLAINTEXT)
      release()
      await settle()
      expect(document.body.textContent).toContain('Minted "nightly-runner"')
      expect(document.body.textContent).not.toContain('Key "ci-runner"')
      expect(cachedState(client)).toContain(PLAINTEXT)
      buttonLabelled("Done").click()
      await settle()
      expect(document.body.textContent).not.toContain(PLAINTEXT)
      expect(document.body.textContent).not.toContain('Key "ci-runner"')
      expect(cachedState(client)).not.toContain(PLAINTEXT)
    } finally {
      release()
      dispose()
      container.remove()
    }
  })

  test("a reveal landing after the dialog closed cannot restore the credential", async () => {
    const calls: string[] = []
    stubFetch(calls)
    let release = () => {}
    revealGate = () =>
      new Promise<void>((resolve) => {
        release = resolve
      })
    const { client, dispose, container } = mount()
    try {
      await settle()
      buttonLabelled("Copy snippet").click() // request starts, held pending
      await settle()
      expect(cachedState(client)).not.toContain(PLAINTEXT)

      // Unmount while the request is in flight: ownership is gone. Letting the
      // late response land must not re-create a cached credential.
      dispose()
      container.remove()
      release()
      await settle()
      expect(cachedState(client)).not.toContain(PLAINTEXT)
    } finally {
      dispose()
    }
  })

  test("two overlapping reveals leave only the last-press dialog open", async () => {
    const calls: string[] = []
    stubFetch(calls)
    const release = new Map<string, () => void>()
    revealGate = (url) => new Promise<void>((resolve) => release.set(url, resolve))
    const { client, dispose, container } = mount()
    try {
      await settle()
      const snippetOf = (name: string) =>
        Array.from(cardOf(name).querySelectorAll("button")).find(
          (button) => button.textContent?.trim() === "Copy snippet",
        )
      // ci-runner first (its reveal is PLAINTEXT), nightly-runner last.
      snippetOf("ci-runner")?.click()
      snippetOf("nightly-runner")?.click()
      await settle()

      // The stale first request lands while the second is still pending. Its
      // credential must never enter the cache.
      release.get(`/api/admin/keys/${KEY_ID}/reveal`)?.()
      await settle()
      expect(cachedState(client)).not.toContain(PLAINTEXT)

      // The last-press request lands and opens the one dialog that owns a value.
      release.get("/api/admin/keys/55555555-5555-4555-8555-555555555555/reveal")?.()
      await settle()
      expect(document.body.textContent).toContain('Key "nightly-runner"')
      expect(document.body.textContent).not.toContain('Key "ci-runner"')
      expect(cachedState(client)).toContain("value-of-nightly-runner")
      expect(cachedState(client)).not.toContain(PLAINTEXT)
      // Closing the winning dialog releases its credential too.
      buttonLabelled("Done").click()
      await settle()
      expect(cachedState(client)).not.toContain("value-of-nightly-runner")
    } finally {
      dispose()
      container.remove()
    }
  })
})

function keyRow() {
  return {
    id: KEY_ID,
    name: "ci-runner",
    prefix: "mar_live_9f2c",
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
  }
}

/** The second row carries attribution, so the chips and the successor action have something to read. */
function attributedRow() {
  return {
    ...keyRow(),
    id: "55555555-5555-4555-8555-555555555555",
    name: "nightly-runner",
    prefix: "mar_live_5555",
    owner: "ci-team",
    ownerKind: "service",
    tool: "claude-code",
    purpose: "nightly builds",
    rateLimit: { requests: 120, windowSeconds: 300 },
  }
}

function usageSummary() {
  const totals = {
    requests: 0,
    attempts: 0,
    errors: 0,
    tokensIn: 0,
    tokensOut: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costMetered: "0",
    costNotional: "0",
  }
  return {
    window: "7d",
    bucket: "day",
    from: "2026-07-18T00:00:00.000Z",
    to: "2026-07-25T00:00:00.000Z",
    totals,
    coverage: usageCoverage(0),
    latency: { p50Ms: null, p95Ms: null, routerOverheadP95Ms: null, ttfbP95Ms: null },
    failures: { attempts: 0, errors: 0, partial: false, byOutcome: [] },
    axis: [],
    series: [],
    byKey: [],
    byAccount: [],
    byPool: [],
    byModel: [],
    byOwner: [],
    byTool: [],
  }
}

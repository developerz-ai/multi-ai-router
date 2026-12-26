import { afterEach, describe, expect, test } from "bun:test"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import { findProvider } from "../../src/lib/api/providers"
import type { AccountView } from "../../src/lib/api/types"
import { loadedData } from "../../src/lib/loaded"
import { useProviders } from "../../src/lib/queries/providers"
import { AccountConnect } from "../../src/routes/accounts/AccountConnect"
import { ReconnectSequence } from "../../src/routes/accounts/ReconnectSequence"

/**
 * The guided "Reconnect all" run hands `AccountConnect` a fresh `AccountView` on every refetch —
 * and every completed step *causes* a refetch. Keyed on the object rather than the id, the
 * auto-begin effect restarted the login on each one: an unbounded run of `POST /connect`, each
 * spawning a real `claude` subprocess on the router. This is the gate against that coming back.
 *
 * Fetch is stubbed at the boundary; nothing here reaches a server, let alone a CLI.
 */

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

function account(overrides: Partial<AccountView> = {}): AccountView {
  return {
    id: "acc-1",
    label: "claude-max-1",
    provider: "anthropic-oauth",
    status: "needs_reauth",
    hasCredential: false,
    configDir: "/data/claude/acc-1",
    baseUrl: null,
    dialect: "anthropic",
    modelAliases: null,
    supportedModels: null,
    windowTokenLimits: null,
    weight: 100,
    priority: 1,
    billing: "subscription",
    tokenExpiresAt: null,
    lastUsedAt: null,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
    credential: { expiresAt: null, subscriptionType: "max", rateLimitTier: null, present: false },
    ...overrides,
  }
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 30))
}

/**
 * `GET /providers` answers with `{ providers: [...] }`, not a bare array — the one list
 * endpoint that wraps. A stub that answers `[]` makes `listProviders()` read `.providers`
 * off an array, which is `undefined`, and TanStack throws that from inside an effect. Solid 2
 * treats an effect throw no boundary takes as a reason to halt reactivity for the whole
 * process, so one wrong stub here fails every later test file in the same `bun test` run.
 */
const PROVIDER_LIST = {
  providers: [
    {
      id: "anthropic-oauth",
      transport: "sdk",
      authKind: "oauth",
      nativeDialect: "anthropic",
      supportedDialects: ["anthropic"],
      requiresBaseUrl: false,
      requiresConfigDir: true,
      connectFlow: "claude-cli",
      creatable: true,
      reason: null,
      defaultBilling: "subscription",
      billingFixed: false,
    },
  ],
}

/** The stub every case here answers with: the provider list, then the case's own verbs, else empty. */
function stubFetch(
  onConnect: (url: string, init: RequestInit | undefined) => Response | null,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    // The provider list is answered first: a case that replies to every request with its own
    // connect payload would otherwise hand `listProviders()` that payload, and `body.providers`
    // off it is `undefined` for the same halt-everything reason as above.
    if (url.endsWith("/providers")) return Response.json(PROVIDER_LIST)
    return onConnect(url, init) ?? Response.json([])
  }) as typeof fetch
}

describe("AccountConnect with autoBegin", () => {
  test("starts one login per account id — a refetched, equal-but-new row does not restart it", async () => {
    const calls: string[] = []
    globalThis.fetch = stubFetch((url, init) => {
      calls.push(`${init?.method ?? "GET"} ${url}`)
      if (url.endsWith("/reconnect") || url.endsWith("/connect")) {
        return Response.json({
          accountId: "acc-1",
          mode: "reconnect",
          authorizeUrl: "https://example.test/authorize",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          capture: "paste",
        })
      }
      return null
    })

    const [row, setRow] = createSignal<AccountView | null>(account())
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const container = document.createElement("div")
    document.body.appendChild(container)
    const dispose = render(
      () => (
        <QueryClientProvider client={client}>
          <AccountConnect
            account={row()}
            autoBegin
            connectFlow="claude-cli"
            nowMs={Date.now()}
            onClose={() => {}}
            progress={{ index: 1, total: 2 }}
          />
        </QueryClientProvider>
      ),
      container,
    )
    try {
      await settle()
      const begins = () => calls.filter((call) => /\/(re)?connect$/.test(call))
      expect(begins()).toHaveLength(1)
      expect(begins()[0]).toContain("POST")
      // The dialog renders through a Portal into `document.body`, not into the mount container.
      expect(document.body.textContent).toContain("Reconnect 1 of 2")
      expect(document.body.textContent).toContain("https://example.test/authorize")

      // The list refetches and hands back the same account as a new object.
      setRow(account({ updatedAt: "2026-08-02T00:00:00.000Z" }))
      await settle()
      expect(begins()).toHaveLength(1)
      expect(document.body.textContent).toContain("https://example.test/authorize")

      // A different account is a different login.
      setRow(account({ id: "acc-2", label: "claude-max-2" }))
      await settle()
      expect(begins()).toHaveLength(2)
    } finally {
      dispose()
      container.remove()
    }
  })

  test("the dialog offers skip while pending and next once completed", async () => {
    globalThis.fetch = stubFetch((url) => {
      if (url.endsWith("/connect/complete")) {
        return Response.json({ accountId: "acc-1", mode: "reconnect", connected: true })
      }
      return Response.json({
        accountId: "acc-1",
        mode: "reconnect",
        authorizeUrl: "https://example.test/authorize",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        capture: "paste",
      })
    })

    let skipped = 0
    let advanced = 0
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const container = document.createElement("div")
    document.body.appendChild(container)
    const dispose = render(
      () => (
        <QueryClientProvider client={client}>
          <AccountConnect
            account={account()}
            autoBegin
            connectFlow="claude-cli"
            nowMs={Date.now()}
            onClose={() => {}}
            onNext={() => {
              advanced += 1
            }}
            onSkip={() => {
              skipped += 1
            }}
            progress={{ index: 2, total: 2 }}
          />
        </QueryClientProvider>
      ),
      container,
    )
    try {
      await settle()
      const buttons = () => [...document.body.querySelectorAll("button")]
      expect(buttons().some((b) => b.textContent === "Skip this account")).toBe(true)
      expect(buttons().some((b) => b.textContent === "Finish")).toBe(false)

      const paste = document.body.querySelector("textarea")
      expect(paste).not.toBeNull()
      if (paste === null) return
      paste.value = "code#state"
      paste.dispatchEvent(
        new (await import("./../support/solid-plugin")).DomEvent("input", { bubbles: true }),
      )
      // Solid 2 applies a signal write on a microtask, so the paste form is still `disabled`
      // until the queue drains. Without this the click lands on a disabled button and the
      // dialog never leaves its first step.
      await settle()
      const complete = buttons().find((b) => b.textContent === "Complete login")
      expect(complete).toBeDefined()
      complete?.click()
      await settle()

      expect(document.body.textContent).toContain("Re-authorized.")
      const finish = buttons().find((b) => b.textContent === "Finish")
      expect(finish).toBeDefined()
      expect(buttons().some((b) => b.textContent === "Skip this account")).toBe(false)
      finish?.click()
      expect(advanced).toBe(1)
      expect(skipped).toBe(0)
    } finally {
      dispose()
      container.remove()
    }
  })
})

/**
 * The run's parent reads the provider's flow from the same list, so while that read fails the flow
 * is null too, and nothing on the page knows which sign-in the provider takes.
 */
describe("a guided run whose providers list fails first", () => {
  const CHATGPT = {
    ...PROVIDER_LIST.providers[0],
    id: "openai-oauth",
    connectFlow: "oauth",
    deviceSignIn: true,
  }

  function GuidedRun(props: { readonly account: AccountView }) {
    const providers = useProviders()
    const flow = () =>
      findProvider(loadedData(providers) ?? [], props.account.provider)?.connectFlow ?? null
    return (
      <AccountConnect
        account={props.account}
        autoBegin
        connectFlow={flow()}
        nowMs={Date.now()}
        onClose={() => {}}
        progress={{ index: 1, total: 1 }}
      />
    )
  }

  async function run(row: AccountView, check: (posts: () => string[]) => Promise<void>) {
    const calls: string[] = []
    let down = true
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push(`${init?.method ?? "GET"} ${url}`)
      if (url.endsWith("/providers")) {
        return down
          ? Response.json({ error: { message: "the router is down" } }, { status: 502 })
          : Response.json({ providers: [...PROVIDER_LIST.providers, CHATGPT] })
      }
      return Response.json({
        accountId: "acc-1",
        mode: "reconnect",
        status: "waiting",
        authorizeUrl: "https://example.test/authorize",
        verificationUrl: "https://example.test/device",
        userCode: "QRST-5678",
        intervalSeconds: 60,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        capture: "paste",
      })
    }) as typeof fetch
    const [live, setLive] = createSignal(row)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const container = document.createElement("div")
    document.body.appendChild(container)
    const dispose = render(
      () => (
        <QueryClientProvider client={client}>
          <GuidedRun account={live()} />
        </QueryClientProvider>
      ),
      container,
    )
    const posts = () => calls.filter((call) => call.startsWith("POST"))
    try {
      await settle()
      expect(posts()).toEqual([])
      expect(document.body.textContent).toContain("The provider list could not be loaded")
      expect(document.body.textContent).not.toContain("takes a key")

      down = false
      const retry = [...document.body.querySelectorAll("button")].find(
        (button) => button.textContent === "Try again",
      )
      retry?.click()
      await settle()
      expect(posts()).toHaveLength(1)
      await check(posts)

      // The account list and the providers list both refetch: neither is a second start.
      setLive({ ...row, updatedAt: "2026-08-03T00:00:00.000Z" })
      await client.refetchQueries()
      await settle()
      expect(posts()).toHaveLength(1)
    } finally {
      dispose()
      client.clear()
      container.remove()
    }
  }

  test("a device-code-only account waits, then starts by code and never by paste", async () => {
    await run(account({ provider: "openai-oauth" }), async (posts) => {
      expect(posts()[0]).toContain("/accounts/acc-1/connect/device?")
      expect(document.body.textContent).toContain("QRST-5678")
    })
  })

  test("a Claude account starts once when the read recovers", async () => {
    await run(account(), async (posts) => {
      expect(posts()[0]).toMatch(/\/accounts\/acc-1\/(re)?connect$/)
      expect(document.body.textContent).toContain("https://example.test/authorize")
    })
  })
})

describe("ReconnectSequence", () => {
  test("stopping on a later step starts no login on the first account", async () => {
    const begins: string[] = []
    globalThis.fetch = stubFetch((url, init) => {
      const match = /\/accounts\/([^/]+)\/(re)?connect$/.exec(url)
      if (init?.method === "POST" && match !== null) {
        begins.push(match[1] ?? "")
        return Response.json({
          accountId: match[1],
          mode: "reconnect",
          authorizeUrl: "https://example.test/authorize",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          capture: "paste",
        })
      }
      return null
    })

    const queue = [account({ id: "acc-1" }), account({ id: "acc-2", label: "claude-max-2" })]
    const [open, setOpen] = createSignal(true)
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const container = document.createElement("div")
    document.body.appendChild(container)
    const dispose = render(
      () => (
        <QueryClientProvider client={client}>
          <ReconnectSequence
            accounts={queue}
            connectFlow="claude-cli"
            nowMs={Date.now()}
            onClose={() => setOpen(false)}
            open={open()}
            queue={open() ? queue : []}
          />
        </QueryClientProvider>
      ),
      container,
    )
    const button = (label: string) =>
      [...document.body.querySelectorAll("button")].find((b) => b.textContent?.trim() === label)
    try {
      await settle()
      expect(begins).toEqual(["acc-1"])

      button("Skip this account")?.click()
      await settle()
      expect(begins).toEqual(["acc-1", "acc-2"])

      button("Stop")?.click()
      await settle()
      expect(open()).toBe(false)
      expect(begins).toEqual(["acc-1", "acc-2"])
    } finally {
      dispose()
      container.remove()
    }
  })
})

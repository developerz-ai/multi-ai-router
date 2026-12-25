import { createMemoryHistory, MemoryRouter, Route, useLocation } from "@solidjs/router"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import type { Component } from "solid-js"
import { render } from "solid-js/web"
import AppLayout from "../../src/layout/AppLayout"
import type { ConnectRequestView } from "../../src/lib/api/client-connect"
import type { AccountView, PoolView } from "../../src/lib/api/types"
import ConnectRoute from "../../src/routes/ConnectRoute"
import LoginRoute from "../../src/routes/LoginRoute"

/** `/connect` mounted between the login page and the console's shell, over a stubbed admin API. */

export const CODE = "WDJB-MJHT"

export const REQUEST: ConnectRequestView = {
  userCode: CODE,
  clientId: "lol",
  clientName: "lol 1.7",
  deviceName: "dev@buildbox",
  profile: "team",
  address: "203.0.113.7",
  requestedAt: new Date(Date.now() - 120_000).toISOString(),
  expiresAt: new Date(Date.now() + 480_000).toISOString(),
  suggestedName: "dev/lol@buildbox",
  defaultLifetimeDays: 90,
}

export function connectAccount(
  id: string,
  provider: AccountView["provider"],
  over: Partial<AccountView> = {},
): AccountView {
  return {
    id,
    label: id,
    provider,
    status: "active",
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
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...over,
  }
}

export const ACCOUNTS: readonly AccountView[] = [
  connectAccount("gpt-1", "openai-oauth"),
  connectAccount("gpt-2", "openai-oauth", { status: "exhausted" }),
  connectAccount("router-key", "openrouter"),
  connectAccount("leased", "generic-key"),
]

const member = (account: AccountView) => ({
  accountId: account.id,
  label: account.label,
  provider: account.provider,
  status: account.status,
  weight: 100,
  priority: 0,
})

export const connectPool = (id: string, members: readonly AccountView[]): PoolView => ({
  id,
  name: id,
  policy: "sticky",
  overflowAccountId: null,
  members: members.map(member),
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
})

export const POOLS: readonly PoolView[] = [
  connectPool("team", ACCOUNTS.slice(0, 2)),
  connectPool("keys-to-lease", ACCOUNTS.slice(3)),
  connectPool("empty", []),
]

export const gone = () =>
  Response.json(
    {
      error: {
        message: "no pending connection has that code",
        type: "not_found_error",
        param: null,
        code: "connect_request_not_found",
      },
    },
    { status: 404 },
  )

export interface Call {
  readonly method: string
  readonly path: string
  readonly body: unknown
}

export type Answer = (call: Call) => Response

const ok =
  (body: unknown): Answer =>
  () =>
    Response.json(body)

const SESSION = {
  username: "dev",
  csrfToken: "t",
  issuedAt: "2026-12-24T00:00:00.000Z",
  expiresAt: null,
}

/** Stubs `fetch`; `answers` overrides by `METHOD /path` under `/api/admin`. Returns every call. */
export function stubAdmin(answers: Readonly<Record<string, Answer>> = {}): Call[] {
  const calls: Call[] = []
  const known: Readonly<Record<string, Answer>> = {
    "GET /auth/session": ok(SESSION),
    "GET /auth/methods": ok({ oidc: true, local: true }),
    "POST /auth/login": ok(SESSION),
    "GET /settings": ok({ version: "1" }),
    "GET /accounts": ok(ACCOUNTS),
    "GET /pools": ok(POOLS),
    [`GET /connect/${CODE}`]: ok(REQUEST),
    [`POST /connect/${CODE}/approve`]: (call) =>
      Response.json({ id: "key-1", name: (call.body as { name: string }).name }),
    [`POST /connect/${CODE}/deny`]: ok({ denied: true }),
    ...answers,
  }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? "GET",
      path: String(input).replace("/api/admin", ""),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    }
    calls.push(call)
    return known[`${call.method} ${call.path}`]?.(call) ?? new Response("{}", { status: 404 })
  }) as typeof fetch
  return calls
}

export const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))

/** See `sso-return.test.tsx`: the legacy adapter's `component` is narrower than the router's own. */
const Shell = AppLayout as unknown as Component<object>

export interface Visit {
  readonly root: HTMLElement
  /** Where the router is, query included. */
  readonly where: () => string
}

export async function visit(path: string, run: (page: Visit) => Promise<void> | void) {
  const history = createMemoryHistory()
  history.set({ value: path })
  const root = document.createElement("div")
  document.body.appendChild(root)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const Home = () => {
    const location = useLocation()
    return <p>{`home ${location.pathname}`}</p>
  }
  const dispose = render(
    () => (
      <QueryClientProvider client={client}>
        <MemoryRouter history={history}>
          <Route component={LoginRoute} path="/login" />
          <Route component={ConnectRoute} path="/connect" />
          <Route component={Shell} path="/">
            <Route component={Home} path="/" />
          </Route>
        </MemoryRouter>
      </QueryClientProvider>
    ),
    root,
  )
  try {
    await settle()
    await run({ root, where: () => history.get() })
  } finally {
    dispose()
    client.clear()
    root.remove()
  }
}

export function button(root: HTMLElement, label: string): HTMLButtonElement {
  const found = [...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === label)
  if (found === undefined) throw new Error(`no button "${label}"`)
  return found
}

export function field(root: HTMLElement, name: string): HTMLInputElement {
  const found = root.querySelector<HTMLInputElement>(`input[name="${name}"]`)
  if (found === null) throw new Error(`no field "${name}"`)
  return found
}

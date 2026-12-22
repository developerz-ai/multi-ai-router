import { afterEach, expect, setSystemTime, test } from "bun:test"
import { createMemoryHistory, MemoryRouter, Route, useLocation } from "@solidjs/router"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import type { Component } from "solid-js"
import { render } from "solid-js/web"
import AppLayout from "../../src/layout/AppLayout"
import { clearSession } from "../../src/lib/api/session"
import LoginRoute from "../../src/routes/LoginRoute"

/** The whole hop: a filtered link, a sign-in at a provider, and the shell its callback lands on. */

const originalFetch = globalThis.fetch
const originalAssign = window.location.assign
afterEach(() => {
  globalThis.fetch = originalFetch
  window.location.assign = originalAssign
  sessionStorage.clear()
  clearSession()
  setSystemTime()
})

/**
 * The shell is a router 2 section component: it reads `params`, `location` and
 * `children` off `RouteSectionProps`. The v1 adapter these suites render
 * through declares `component` as `Component<object>`, which is narrower than
 * router 2's own `RouteSectionComponent`, so the cast sits here at the boundary
 * rather than in the shell's own signature (which must stay the real one).
 */
const Shell = AppLayout as unknown as Component<object>

const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

async function visit(
  path: string,
  run: (root: HTMLElement) => void | Promise<void>,
): Promise<void> {
  const history = createMemoryHistory()
  history.set({ value: path })
  const root = document.createElement("div")
  document.body.appendChild(root)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const Where = () => {
    const location = useLocation()
    return <p id="where">{`${location.pathname}${location.search}`}</p>
  }
  const dispose = render(
    () => (
      <QueryClientProvider client={client}>
        <MemoryRouter history={history}>
          <Route component={LoginRoute} path="/login" />
          <Route component={Shell} path="/">
            <Route component={Where} path="/" />
            <Route component={Where} path="/usage" />
          </Route>
        </MemoryRouter>
      </QueryClientProvider>
    ),
    root,
  )
  try {
    await settle()
    await run(root)
  } finally {
    dispose()
    client.clear()
    root.remove()
  }
}

test("a failed sign out shows an error and keeps the console open", async () => {
  let logoutCalls = 0
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes("/auth/logout")) {
      logoutCalls++
      return Response.json({ error: { message: "Sign out unavailable" } }, { status: 500 })
    }
    if (/\/api\/admin\/accounts(\?|$)/.test(url)) return Response.json([])
    return Response.json({ username: "a", csrfToken: "t", version: "1" })
  }) as typeof fetch
  await visit("/", async (root) => {
    const button = [...root.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === "Sign out",
    )
    expect(button).toBeDefined()
    button?.click()
    await settle()
    expect(logoutCalls).toBe(1)
    expect(root.querySelector('[role="alert"]')?.textContent).toContain("Sign out failed")
    expect(root.querySelector("#where")?.textContent).toBe("/")
  })
})

test("another operator signing in elsewhere closes the console until this tab reloads", async () => {
  let signedIn = "alice"
  globalThis.fetch = (async (input: RequestInfo | URL) =>
    /\/api\/admin\/accounts(\?|$)/.test(String(input))
      ? Response.json([])
      : Response.json({
          username: signedIn,
          csrfToken: signedIn,
          version: "1",
        })) as typeof fetch
  await visit("/", async (root) => {
    expect(root.textContent).toContain("Signed in as alice")
    signedIn = "bob"
    // Back to this tab a while later: the shell's own session query reads the cookie again.
    setSystemTime(Date.now() + 61_000)
    window.dispatchEvent(new Event("visibilitychange"))
    await settle()
    expect(root.querySelector("#where")).toBeNull()
    expect(root.querySelector("nav")).toBeNull()
    expect(root.querySelector('[role="alert"]')?.textContent).toContain("now signed in as bob")
    let reloads = 0
    const originalReload = window.location.reload
    window.location.reload = () => void reloads++
    try {
      const go = [...root.querySelectorAll("button")].find((b) => b.textContent?.includes("bob"))
      go?.click()
      expect(reloads).toBe(1)
    } finally {
      window.location.reload = originalReload
    }
  })
})

test("a filtered view survives single sign-on, and only once", async () => {
  // The shell's Overview count reads the account list; it answers empty here.
  const lists = /\/api\/admin\/accounts(\?|$)/
  globalThis.fetch = (async (input: RequestInfo | URL) =>
    String(input).includes("/auth/methods")
      ? Response.json({ oidc: true, local: false })
      : lists.test(String(input))
        ? Response.json([])
        : Response.json({ username: "a", csrfToken: "t", version: "1" })) as typeof fetch
  const gone: string[] = []
  window.location.assign = (url: string | URL) => void gone.push(String(url))

  const view = "/usage?window=30d&owner=marta"
  await visit(`/login?next=${encodeURIComponent(view)}`, (root) => {
    const start = [...root.querySelectorAll("button")].find((b) => b.textContent?.includes("SSO"))
    start?.click()
  })
  expect(gone).toEqual(["/api/admin/auth/oidc/start"])

  // The provider's callback always answers `/`.
  await visit("/", (root) => expect(root.querySelector("#where")?.textContent).toBe(view))
  await visit("/", (root) => expect(root.querySelector("#where")?.textContent).toBe("/"))
})

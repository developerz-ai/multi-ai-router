import { afterEach, expect, test } from "bun:test"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import { render } from "solid-js/web"
import { clearSession } from "../../src/lib/api/session"
import { SessionSection } from "../../src/routes/settings/SessionSection"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
  // The files of one worker share the session: the next one would find ops signed in on its tab.
  clearSession()
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 25))
const SIGNED_IN = {
  username: "ops@example.com",
  csrfToken: "t",
  issuedAt: "2026-11-01T00:00:00.000Z",
  expiresAt: "2026-12-01T00:00:00.000Z",
}
const unavailable = () =>
  Response.json(
    { error: { message: "database is restarting", type: "x", code: "y" } },
    { status: 503 },
  )

async function section(
  answer: () => Response,
  run: (root: HTMLElement, client: QueryClient) => Promise<void>,
): Promise<void> {
  globalThis.fetch = (async () => answer()) as unknown as typeof fetch
  const client = new QueryClient()
  const root = document.createElement("div")
  document.body.append(root)
  const dispose = render(
    () => (
      <QueryClientProvider client={client}>
        <SessionSection />
      </QueryClientProvider>
    ),
    root,
  )
  try {
    await run(root, client)
  } finally {
    dispose()
    client.clear()
    root.remove()
  }
}

test("a session still being read is not reported as signed out", async () => {
  await section(
    () => Response.json(SIGNED_IN),
    async (root) => {
      expect(root.textContent).not.toContain("Not signed in")
      await settle()
      expect(root.textContent).toContain("ops@example.com")
    },
  )
})

test("one failed re-read keeps the session it last read", async () => {
  let answer = () => Response.json(SIGNED_IN)
  await section(
    () => answer(),
    async (root, client) => {
      await settle()
      answer = unavailable
      await client.refetchQueries()
      await settle()
      expect(root.textContent).toContain("ops@example.com")
      expect(root.textContent).toContain("database is restarting")
      expect(root.textContent).not.toContain("Not signed in")
    },
  )
})

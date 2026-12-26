import { afterEach, expect, test } from "bun:test"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import { render } from "solid-js/web"
import { TaskHealthSection } from "../../src/routes/settings/TaskHealthSection"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

test("with no task registered it names only work the scheduler still does", async () => {
  globalThis.fetch = (async () => Response.json({ tasks: [] })) as unknown as typeof fetch
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const root = document.createElement("div")
  const dispose = render(
    () => (
      <QueryClientProvider client={client}>
        <TaskHealthSection />
      </QueryClientProvider>
    ),
    root,
  )
  try {
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(root.textContent).toContain("No scheduled tasks")
    expect(root.textContent).toContain("retention sweeps")
    expect(root.textContent).not.toMatch(/roll-?up/i)
  } finally {
    dispose()
    client.clear()
  }
})

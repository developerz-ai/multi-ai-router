import { afterEach, expect, test } from "bun:test"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import { render } from "solid-js/web"
import SettingsRoute from "../../src/routes/SettingsRoute"

const originalFetch = globalThis.fetch
const originalScroll = Element.prototype.scrollIntoView
afterEach(() => {
  globalThis.fetch = originalFetch
  Element.prototype.scrollIntoView = originalScroll
  window.happyDOM.setURL("http://router.test/")
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 40))

test("a link to a section finds it once, after the sections above it have loaded", async () => {
  window.happyDOM.setURL("http://router.test/settings#audit-heading")
  const found: string[] = []
  Element.prototype.scrollIntoView = function (this: Element) {
    found.push(this.id)
  }
  let answer = () => {}
  const reads = new Promise<void>((resolve) => {
    answer = resolve
  })
  // Refused reads settle a section as surely as answered ones, and need no fixture.
  globalThis.fetch = (async () => {
    await reads
    return Response.json({ error: { message: "no", type: "x", code: "y" } }, { status: 404 })
  }) as unknown as typeof fetch
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const root = document.createElement("div")
  document.body.append(root)
  const dispose = render(
    () => (
      <QueryClientProvider client={client}>
        <SettingsRoute />
      </QueryClientProvider>
    ),
    root,
  )
  try {
    await settle()
    expect(found).toEqual([])
    answer()
    await settle()
    expect(found).toEqual(["audit-heading"])
    await client.refetchQueries()
    await settle()
    expect(found).toEqual(["audit-heading"])
  } finally {
    dispose()
    client.clear()
    root.remove()
  }
})

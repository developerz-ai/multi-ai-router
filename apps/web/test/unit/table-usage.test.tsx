import { afterEach, expect, test } from "bun:test"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import { render } from "solid-js/web"
import { type TableUsage, usageUnknown, useTableUsage } from "../../src/lib/queries/table-usage"
import { NO_USAGE, usageFor } from "../../src/lib/usage-index"
import { wireRow, wireSummary } from "../support/usage-wire"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

/** What the keys table is handed once the summary read has settled. */
async function keyUsage(answer: () => Response): Promise<TableUsage> {
  globalThis.fetch = (async () => answer()) as unknown as typeof fetch
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const container = document.createElement("div")
  let usage: (() => TableUsage) | undefined
  const dispose = render(
    () => (
      <QueryClientProvider client={client}>
        {(() => {
          usage = useTableUsage("key")
          return null
        })()}
      </QueryClientProvider>
    ),
    container,
  )
  try {
    await new Promise((resolve) => setTimeout(resolve, 30))
    if (usage === undefined) throw new Error("the hook never ran")
    return usage()
  } finally {
    dispose()
    client.clear()
  }
}

const listed = (truncated: readonly string[]) => () => {
  const summary = wireSummary({
    byKey: [wireRow("k1", "busy", null, { retired: false }, { requests: 900 })],
  })
  const { breakdown } = summary.coverage
  return Response.json({
    ...summary,
    coverage: { ...summary.coverage, breakdown: { ...breakdown, truncated } },
  })
}

test("a failed usage read leaves every member unknown, never at zero", async () => {
  const table = await keyUsage(() =>
    Response.json({ error: { message: "timed out", type: "x", code: "y" } }, { status: 503 }),
  )
  expect(usageUnknown(table, "k1")).toBe(true)
})

test("a member a capped breakdown left out is unknown; one it lists is not", async () => {
  const table = await keyUsage(listed(["apiKeyId"]))
  expect(usageUnknown(table, "k1")).toBe(false)
  expect(usageFor(table.usage, "k1").requests).toBe(900)
  expect(usageUnknown(table, "k2")).toBe(true)
})

test("a complete breakdown still says zero, whatever else was capped", async () => {
  const table = await keyUsage(listed(["accountId", "model"]))
  expect(usageUnknown(table, "k2")).toBe(false)
  expect(usageFor(table.usage, "k2")).toEqual(NO_USAGE)
})

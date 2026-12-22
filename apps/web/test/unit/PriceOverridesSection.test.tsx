import { afterEach, expect, test } from "bun:test"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import { createRoot, createSignal } from "solid-js"
import { render } from "solid-js/web"
import type { PriceOverride, PriceTable } from "../../src/lib/api/settings"
import type { ProviderDescriptor } from "../../src/lib/api/types"
import { PriceOverridesSection } from "../../src/routes/settings/PriceOverridesSection"
import { createPriceState } from "../../src/routes/settings/price-state"
import { fire, selectOption, typeInto } from "../support/dom"

const originalFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = originalFetch
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 25))

const RATES = { inputPerMtok: 1, outputPerMtok: 2, cacheReadPerMtok: 0, cacheWritePerMtok: 0 }
const STORED: PriceOverride = {
  provider: "openrouter",
  model: "x",
  ...RATES,
  updatedAt: "2026-01-01T00:00:00Z",
}
const prices = (overrides: readonly PriceOverride[]): PriceTable => ({
  shippedAsOf: "2026-01-01",
  shipped: [{ provider: "zai", model: "glm", ...RATES }],
  overrides,
})

async function withSection(
  overrides: readonly PriceOverride[],
  run: (root: HTMLElement) => Promise<void>,
): Promise<void> {
  globalThis.fetch = (async (input: RequestInfo | URL) =>
    String(input).includes("/providers")
      ? Response.json({ providers: [{ id: "openrouter" }] })
      : Response.json({ prices: prices(overrides) })) as typeof fetch
  const root = document.createElement("div")
  document.body.appendChild(root)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const dispose = render(
    () => (
      <QueryClientProvider client={client}>
        <PriceOverridesSection />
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

const button = (root: HTMLElement, label: string) =>
  [...root.querySelectorAll("button")].find((node) => node.textContent === label)

test("re-adding a removed override lists it once", async () => {
  await withSection([STORED], async (root) => {
    button(root, "Remove")?.click()
    const select = [...root.querySelectorAll("select")].find((node) =>
      [...node.options].some((option) => option.value === "openrouter"),
    )
    const model = [...root.querySelectorAll<HTMLInputElement>("input[required]")].at(-1)
    const form = button(root, "Add model")?.closest("form")
    if (select === undefined || model === undefined || !form) throw new Error("add form missing")
    selectOption(select, "openrouter")
    typeInto(model, "x")
    fire(form, "submit")
    const ids = [...root.querySelectorAll("tr[data-row-id]")].map((row) =>
      row.getAttribute("data-row-id"),
    )
    expect(ids).toEqual(["openrouter:x", "zai:glm"])
  })
})

test("a cleared rate can be discarded, as the message says", async () => {
  await withSection([], async (root) => {
    const rate = root.querySelector<HTMLInputElement>('input[aria-label^="Input rate"]')
    if (rate === null) throw new Error("rate input missing")
    typeInto(rate, "")
    expect(root.querySelector('[role="alert"]')?.textContent).toContain("discard")
    button(root, "Discard changes")?.click()
    expect(root.querySelector('[role="alert"]')).toBeNull()
    expect(rate.value).toBe("1")
  })
})

for (const text of ["1,25", "0x10", "-1"]) {
  test(`a rate of ${text} is named under the table and cannot be saved`, async () => {
    await withSection([], async (root) => {
      const rate = root.querySelector<HTMLInputElement>('input[aria-label^="Input rate"]')
      if (rate === null) throw new Error("rate input missing")
      typeInto(rate, text)
      expect(rate.value).toBe(text)
      expect(rate.getAttribute("aria-invalid")).toBe("true")
      expect(root.querySelector('[role="alert"]')?.textContent).toContain("decimal point")
      expect(button(root, "Save price overrides")?.disabled).toBe(true)
    })
  })
}

test("a rate typed while a save is in flight is still there, unsaved, when it lands", async () => {
  let stored: readonly PriceOverride[] = []
  let finish = () => {}
  await withSection([], async (root) => {
    const answer = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/auth/session")) return Response.json({ csrfToken: "t" })
      if (init?.method === "PATCH") {
        const sent = JSON.parse(String(init.body)).priceOverrides as readonly PriceOverride[]
        await new Promise<void>((resolve) => {
          finish = resolve
        })
        stored = sent.map((override) => ({ ...override, updatedAt: "2026-01-02T00:00:00Z" }))
      }
      return String(input).includes("/providers")
        ? answer(input)
        : Response.json({ prices: prices(stored) })
    }) as typeof fetch
    const box = (label: string) => {
      const node = root.querySelector<HTMLInputElement>(`input[aria-label^="${label} rate"]`)
      if (node === null) throw new Error(`${label} rate missing`)
      return node
    }
    typeInto(box("Input"), "4")
    button(root, "Save price overrides")?.click()
    await settle()
    typeInto(box("Output"), "9")
    finish()
    await settle()
    expect(stored).toHaveLength(1)
    expect([box("Input").value, box("Output").value]).toEqual(["4", "9"])
    expect(root.textContent).toContain("Saving writes 1 and removes 0")
  })
})

test("a re-added override and its rates survive another admin deleting the stored one", () => {
  createRoot((dispose) => {
    const [table, setTable] = createSignal(prices([STORED]))
    const state = createPriceState(table)
    const stored = state.rows().find((row) => row.id === "openrouter:x")
    if (stored === undefined) throw new Error("stored row missing")
    state.revert(stored)
    expect(state.add({ id: "openrouter" } as ProviderDescriptor, "x", "")).toBeNull()
    expect(state.rows().filter((row) => row.id === "openrouter:x")).toHaveLength(1)
    state.edit(stored, "inputPerMtok", "7")
    setTable(prices([]))
    expect(state.rows().filter((row) => row.id === "openrouter:x")).toHaveLength(1)
    expect(state.cellValue(stored, "inputPerMtok")).toBe("7")
    dispose()
  })
})

test("a finished save clears what it sent and keeps every later change", () => {
  createRoot((dispose) => {
    const [table, setTable] = createSignal(prices([STORED]))
    const state = createPriceState(table)
    const row = (id: string) => {
      const found = state.rows().find((candidate) => candidate.id === id)
      if (found === undefined) throw new Error(`${id} missing`)
      return found
    }
    state.revert(row("openrouter:x"))
    state.edit(row("zai:glm"), "inputPerMtok", "4")
    const sent = state.edits()
    state.add({ id: "openrouter" } as ProviderDescriptor, "y", "")
    setTable(prices([{ provider: "zai", model: "glm", ...RATES, inputPerMtok: 4, updatedAt: "" }]))
    state.settle(sent)
    expect(state.rows().map((candidate) => candidate.id)).toEqual(["zai:glm", "openrouter:y"])
    expect(state.touched()).toBe(true)
    expect(state.unparseable().map((candidate) => candidate.id)).toEqual(["openrouter:y"])
    state.settle(state.edits())
    expect(state.touched()).toBe(false)
    dispose()
  })
})

test("rows are derived once per change, not once per reader", () => {
  createRoot((dispose) => {
    const [table] = createSignal(prices([STORED]))
    const state = createPriceState(table)
    const first = state.rows()
    const diff = state.diff()
    expect(state.rows() === first).toBe(true)
    expect(state.diff() === diff).toBe(true)
    const target = first[0]
    if (target === undefined) throw new Error("no rows")
    state.edit(target, "inputPerMtok", "9")
    expect(state.rows() === first).toBe(false)
    dispose()
  })
})

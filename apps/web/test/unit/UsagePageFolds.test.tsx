import { afterEach, describe, expect, test } from "bun:test"
import { mount, resetUsagePage, settle, stub } from "../support/usage-page"

/** #595: the Usage page trimmed to E — secondary figures, coverage notes and quota fold away. */

afterEach(resetUsagePage)

/** The `<details>` whose summary starts with these words, or undefined. */
const fold = (container: HTMLElement, words: string) =>
  [...container.querySelectorAll("details")].find((details) =>
    details.querySelector("summary")?.textContent?.startsWith(words),
  )
const insideFold = (el: Element | null | undefined) => el?.closest("details") !== null

describe("Usage page folds (#595)", () => {
  test("tokens and unpriced attempts sit in a closed 'More figures' fold under the four tiles", async () => {
    stub({ summary: { totals: { unpricedAttempts: 0 } } })
    const { container, dispose } = mount()
    try {
      await settle()
      const more = fold(container, "More figures")
      expect(more).toBeDefined()
      expect(more?.open).toBe(false)
      expect(more?.textContent).toContain("Input tokens")
      expect(more?.textContent).toContain("Unpriced attempts")
      const headline = container.querySelector('[aria-label="Headline figures"]')
      expect(insideFold(headline)).toBe(false)
    } finally {
      dispose()
    }
  })

  test("an unpriced count above 0 is visible under Spend without opening anything", async () => {
    stub({ summary: { totals: { unpricedAttempts: 12 } } })
    const { container, dispose } = mount()
    try {
      await settle()
      const headline = container.querySelector('[aria-label="Headline figures"]')
      expect(headline?.textContent).toContain("12 unpriced attempts — in neither figure")
    } finally {
      dispose()
    }
  })

  test("no unpriced line under Spend when every attempt was priced", async () => {
    stub({ summary: { totals: { unpricedAttempts: 0 } } })
    const { container, dispose } = mount()
    try {
      await settle()
      const headline = container.querySelector('[aria-label="Headline figures"]')
      expect(headline?.textContent).not.toContain("unpriced")
    } finally {
      dispose()
    }
  })

  test("the coverage notes fold away", async () => {
    stub({})
    const { container, dispose } = mount()
    try {
      await settle()
      const notes = fold(container, "How these figures are counted")
      expect(notes?.open).toBe(false)
      expect(notes?.textContent).toContain("per chart point")
    } finally {
      dispose()
    }
  })

  test("the per-account quota grid folds into 'Quota by account'", async () => {
    stub({})
    const { container, dispose } = mount()
    try {
      await settle()
      const quota = fold(container, "Quota by account")
      expect(quota).toBeDefined()
      expect(quota?.open).toBe(false)
    } finally {
      dispose()
    }
  })
})

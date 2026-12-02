// The Keys page's scope picker under a real keyboard, for bin/ui-geometry at phone width.
import type { Page } from "playwright"
import { keys } from "./fixture"
import type { Checker } from "./geometry"

/**
 * Arrow to the next pool, Space to select it, Save: the PATCH carries both pools. Real keyboard
 * activation checks native button behavior, not synthetic DOM events.
 */
export async function assertKeyScopeKeyboard(page: Page, checker: Checker): Promise<void> {
  let savedScope: unknown
  await page.route("**/api/admin/keys/*", async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback()
    savedScope = route.request().postDataJSON().scope
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(keys[0]),
    })
  })
  await page.getByRole("button", { name: "More actions for legacy-runner" }).click()
  await page.getByRole("menuitem", { name: "Edit" }).click()
  const first = page.getByRole("button", { name: /nightly fleet/ })
  const second = page.getByRole("button", { name: /overflow fleet/ })
  await first.focus()
  await page.keyboard.press("ArrowRight")
  checker.check(
    await second.evaluate((el) => document.activeElement === el),
    "keys: arrow did not move focus to the next pool",
  )
  await page.keyboard.press("Space")
  checker.check(
    (await second.getAttribute("aria-pressed")) === "true",
    "keys: keyboard did not select the second pool",
  )
  await page.getByRole("button", { name: "Save key" }).click()
  await page.waitForTimeout(100)
  const expected = ["pool-reach-b"]
  const actual = savedScope as { kind?: string; poolIds?: string[] } | undefined
  checker.check(
    actual?.kind === "pools" &&
      expected.every((id) => actual.poolIds?.includes(id)) &&
      actual.poolIds?.length === 2,
    "keys: keyboard selection was not submitted with both pools",
  )
}

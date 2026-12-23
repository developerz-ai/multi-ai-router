// A card's overflow menu under a real mouse, for bin/ui-geometry. A browser, because only one moves
// focus between mousedown and click: the focused item blurs first, with focus nowhere in between.
import type { Page } from "playwright"
import type { Checker } from "./geometry"

/** The menu opens with its first item focused, so the press that counts is on another one. */
export async function assertMenuPress(page: Page, checker: Checker, origin: string): Promise<void> {
  await page.goto(`${origin}/accounts`)
  await page.locator('article button[aria-haspopup="menu"]').first().click()
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click()
  const opened = await page
    .getByRole("dialog")
    .waitFor({ timeout: 2_000 })
    .then(() => true)
    .catch(() => false)
  checker.check(opened, "accounts: pressing Edit in a card's menu did not open the edit dialog")
}

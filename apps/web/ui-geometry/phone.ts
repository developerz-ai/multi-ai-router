// The phone Accounts list's own checks for bin/ui-geometry: opening every card in place before the
// grid rules measure them, and an Overview `?recheck=` link landing on a folded list.
import type { Page } from "playwright"
import { ID } from "./fixture-ids"
import type { Checker } from "./geometry"

const LANE = '[data-geometry="accounts-phone"] [data-geometry="account-lane"]'

/**
 * The phone Accounts list: lanes first, metered accounts folded behind Show. Proves the list is
 * what renders, then expands the metered row and every lane's card so the caller measures them.
 * The surface URL opens the detail sheet (`?account=`), which covers the list at this width: it is
 * closed for the presses, then reopened from that account's card the way a keyboard does (focus,
 * Enter), so the detail checks after it run on the same open sheet as at every other width.
 * Resolves false once a named failure is recorded: the caller skips the surface's remaining checks,
 * which would only time out on a half-opened list and bury that failure.
 */
export async function openPhoneCards(
  page: Page,
  checker: Checker,
  where: string,
): Promise<boolean> {
  const listed = await page
    .waitForSelector(LANE, { timeout: 30_000 })
    .then(() => true)
    .catch(() => false)
  checker.check(
    listed,
    `${where}: the phone lane list never rendered — the grid is showing instead`,
  )
  if (!listed) return false
  const detailId = new URL(page.url()).searchParams.get("account")
  if ((await page.locator("[data-account-detail]").count()) > 0) {
    await page.getByRole("button", { name: "Close account details" }).click()
  }
  checker.check(
    (await page.locator('[data-geometry="account-card"]').count()) === 0,
    `${where}: cards are open before any Details press — the phone list should start folded`,
  )
  const show = page.getByRole("button", { name: "Show", exact: true })
  if ((await show.count()) > 0) await show.click()
  // The list's own toggles only: an open card carries a Details press of its own (the detail
  // pane), and pressing that would cover the list with a sheet. Opening a card adds no list
  // toggle, so the count taken now is the whole walk: one press each, and a press that does not
  // leave its toggle expanded is a named failure, not a retry.
  const toggles = page.locator("[data-phone-toggle]")
  const total = await toggles.count()
  for (let index = 0; index < total; index += 1) {
    const toggle = toggles.nth(index)
    if ((await toggle.getAttribute("aria-expanded")) === "true") continue
    await toggle.click()
    const opened = (await toggle.getAttribute("aria-expanded")) === "true"
    checker.check(
      opened,
      `${where}: Details toggle ${index + 1} of ${total} did not stay expanded after its press`,
    )
    if (!opened) return false
  }
  if (detailId !== null) {
    await page.locator(`[data-card-id="${detailId}"]`).focus()
    await page.keyboard.press("Enter")
  }
  return true
}

/**
 * Overview's `?recheck=` link at phone width: the list starts folded, so the page must open the
 * named card itself and put focus on its Re-check (the card's primary press), with no Details
 * press. The fixture's cooling key has no quota windows, so its lane sits in the folded metered
 * row: the link has to unfold that too.
 */
export async function assertPhoneRecheckLink(
  page: Page,
  checker: Checker,
  origin: string,
): Promise<void> {
  const id = ID.accCooling
  const where = `accounts ?recheck=${id} @390`
  const card = `[data-geometry="accounts-phone"] [data-card-id="${id}"]`
  const opened = await page
    .goto(`${origin}/accounts?recheck=${id}`)
    .then(() => page.waitForSelector(card, { timeout: 30_000 }))
    .then(() => true)
    .catch(() => false)
  checker.check(opened, `${where}: the linked card never opened on the folded phone list`)
  if (!opened) return
  checker.check(
    (await page.locator('[data-geometry="account-card"]').count()) === 1,
    `${where}: cards other than the linked one are open — only the link's card should be`,
  )
  // The focus lands one animation frame after the card renders (deep-link.ts).
  const focused = await page
    .waitForFunction(
      (selector) => {
        const active = document.activeElement
        return (
          active instanceof HTMLButtonElement &&
          document.querySelector(selector)?.contains(active) === true &&
          active.textContent?.trim() === "Re-check"
        )
      },
      card,
      { timeout: 5_000 },
    )
    .then(() => true)
    .catch(() => false)
  checker.check(focused, `${where}: the linked card's Re-check did not take focus`)
}

// The Edit pool dialog's member rows, for bin/ui-geometry at phone width.
import type { Page } from "playwright"
import type { Checker } from "./geometry"

/**
 * A member's name shares its row with two number inputs. On a phone they once squeezed it to one
 * letter per line, so the name keeps to two lines and nothing in its label paints over the inputs.
 */
export async function assertPoolForm(page: Page, checker: Checker, origin: string): Promise<void> {
  await page.goto(`${origin}/pools`)
  await page.getByRole("button", { name: "Edit", exact: true }).first().click()
  const tuning = page.locator('[role="dialog"] [data-geometry="pool-member-tuning"]').first()
  await tuning.waitFor()
  const row = await tuning.evaluate((inputs) => {
    const label = inputs.parentElement?.querySelector("label")
    const name = label?.querySelector<HTMLElement>('[data-geometry="pool-member-name"]')
    if (!label || !name) return null
    const box = inputs.getBoundingClientRect()
    const text = document.createRange()
    text.selectNodeContents(name)
    return {
      lines: new Set([...text.getClientRects()].map((line) => Math.round(line.top))).size,
      overlaps: [...label.children].some((part) => {
        const own = part.getBoundingClientRect()
        return (
          own.right > box.left + 1 &&
          own.left < box.right - 1 &&
          own.bottom > box.top + 1 &&
          own.top < box.bottom - 1
        )
      }),
      fits: inputs.scrollWidth <= inputs.clientWidth + 1 && box.right <= window.innerWidth,
    }
  })
  checker.check(row !== null, "pool form: a member row has no name beside its inputs")
  if (row === null) return
  checker.check(row.lines <= 2, `pool form: a member's name wraps to ${row.lines} lines`)
  checker.check(!row.overlaps, "pool form: a member's label paints over its number inputs")
  checker.check(row.fits, "pool form: the number inputs run past the dialog")
}

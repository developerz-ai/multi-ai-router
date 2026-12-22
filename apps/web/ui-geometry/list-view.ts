// The Accounts List view's checks for bin/ui-geometry (#665): the View switch picks List and the
// choice survives a reload; every row keeps each cell inside its column and the row, nothing
// overlaps, the page never scrolls sideways; from 1280px a row is about 48px, and ten accounts
// (or the whole fixture) fit one 800px screen once the filters scroll away; a row opens the detail
// pane, is marked selected, and gets focus back when Escape closes it.
import type { Page } from "playwright"
import { type Box, type Checker, EPS } from "./geometry"
import { FONT_PIN_PATH } from "./server"

const ROW = '[data-geometry="account-row"]'
const LOADED = `${ROW} [data-geometry="account-cost"][data-loaded="true"]`
/** The laptop reference height the "ten accounts on one screen" promise is made at. */
const LAPTOP_HEIGHT = 800
/** A row from 1280px up: "about 48px". */
const ROW_MAX_HEIGHT = 48

interface RowMeas {
  readonly box: Box
  readonly cells: readonly Box[]
  /** Painted extent of each cell that must never be cut: windows, usage, checked, actions. */
  readonly inks: readonly { readonly index: number; readonly box: Box }[]
  readonly name: Box | null
}

interface ListMeas {
  readonly rows: readonly RowMeas[]
  readonly scrollWidth: number
  readonly viewportWidth: number
}

/** Serialized into the page by Playwright — no closures over gate-process state. */
function measureList(selector: string): ListMeas {
  const box = (el: Element): Box => {
    const r = el.getBoundingClientRect()
    return { x: r.x, y: r.y, width: r.width, height: r.height }
  }
  const ink = (el: Element): Box => {
    const range = document.createRange()
    range.selectNodeContents(el)
    const r = range.getBoundingClientRect()
    return r.width === 0 && r.height === 0
      ? box(el)
      : { x: r.x, y: r.y, width: r.width, height: r.height }
  }
  // Name and headline truncate with an ellipsis by design; their full text is in the tooltip.
  const UNCUT = [2, 3, 4, 5]
  return {
    rows: [...document.querySelectorAll(selector)].map((row) => {
      const cells = [...row.children].filter((el) => getComputedStyle(el).display !== "none")
      const name = row.querySelector("h3")
      return {
        box: box(row),
        cells: cells.map(box),
        inks: UNCUT.flatMap((index) => {
          const cell = cells[index]
          return cell === undefined ? [] : [{ index, box: ink(cell) }]
        }),
        name: name === null ? null : box(name),
      }
    }),
    scrollWidth: document.documentElement.scrollWidth,
    viewportWidth: window.innerWidth,
  }
}

const insideX = (inner: Box, outer: Box) =>
  inner.x >= outer.x - EPS && inner.x + inner.width <= outer.x + outer.width + EPS

export async function assertListView(
  page: Page,
  checker: Checker,
  origin: string,
  width: number,
): Promise<void> {
  const where = `accounts list @${width}`
  const switched = await page
    .goto(`${origin}/accounts`)
    .then(() => page.locator('fieldset[aria-label="View"] [data-view="list"]').click())
    .then(() => page.reload())
    .then(() => page.waitForSelector(LOADED, { timeout: 30_000 }))
    .then(() => true)
    .catch(() => false)
  checker.check(switched, `${where}: View → List did not render rows that survive a reload`)
  if (!switched) return
  await page.addStyleTag({ url: FONT_PIN_PATH })
  await page.evaluate(async () => {
    await document.fonts.ready
  })

  const meas = await page.evaluate(measureList, ROW)
  checker.check(meas.rows.length > 0, `${where}: no rows measured — the row hook drifted`)
  checker.check(
    meas.scrollWidth <= meas.viewportWidth + EPS,
    `${where}: page scrolls sideways (${meas.scrollWidth}px in a ${meas.viewportWidth}px viewport)`,
  )
  meas.rows.forEach((row, index) => {
    const at = `${where} row ${index + 1}`
    checker.check(row.cells.length === 6, `${at}: ${row.cells.length} cells, expected 6`)
    row.cells.forEach((cell, column) => {
      checker.check(insideX(cell, row.box), `${at}: column ${column + 1} leaves the row`)
      const next = row.cells[column + 1]
      if (next !== undefined) {
        checker.check(
          cell.x + cell.width <= next.x + EPS,
          `${at}: column ${column + 1} runs into column ${column + 2}`,
        )
      }
    })
    for (const { index: column, box } of row.inks) {
      const cell = row.cells[column]
      if (cell === undefined) continue
      checker.check(insideX(box, cell), `${at}: column ${column + 1}'s content is cut or spills`)
    }
    if (row.name !== null && row.cells[0] !== undefined) {
      checker.check(insideX(row.name, row.cells[0]), `${at}: the name paints out of its column`)
    }
    if (width >= 1280) {
      checker.check(
        row.box.height <= ROW_MAX_HEIGHT + EPS,
        `${at}: ${row.box.height}px tall, expected at most ${ROW_MAX_HEIGHT}px`,
      )
    }
  })

  if (width >= 1280) await assertOneScreen(page, checker, where, meas.rows.length)
  await assertRowOpensDetail(page, checker, where)
  // Back to the default, so nothing after this check inherits the choice.
  await page.locator('fieldset[aria-label="View"] [data-view="cards"]').click()
}

/** At 1280x800, with the filters scrolled off, ten accounts (or all of them) are on screen. */
async function assertOneScreen(page: Page, checker: Checker, where: string, total: number) {
  const viewport = page.viewportSize()
  if (viewport === null) return
  await page.setViewportSize({ width: viewport.width, height: LAPTOP_HEIGHT })
  const visible = await page.evaluate((selector) => {
    const filters = document.querySelector('fieldset[aria-label="View"]')?.parentElement
    if (filters === null || filters === undefined) return -1
    window.scrollTo(0, filters.getBoundingClientRect().bottom + window.scrollY)
    return [...document.querySelectorAll(selector)].filter((row) => {
      const r = row.getBoundingClientRect()
      return r.top >= 0 && r.bottom <= window.innerHeight
    }).length
  }, ROW)
  const expected = Math.min(10, total)
  checker.check(
    visible >= expected,
    `${where}x${LAPTOP_HEIGHT}: ${visible} rows on screen past the filters, expected ${expected}`,
  )
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.setViewportSize(viewport)
}

async function assertRowOpensDetail(page: Page, checker: Checker, where: string) {
  const row = page.locator(ROW).first()
  // The headline cell, not the middle of the row: a click must not land on a button.
  await row.locator("[data-row-headline]").click()
  checker.check(
    (await page.locator("[data-account-detail]").count()) === 1,
    `${where}: clicking a row did not open its details`,
  )
  checker.check(
    (await row.evaluate((el) => el.closest("li")?.dataset.selected)) === "true",
    `${where}: the open row is not marked selected`,
  )
  await page.keyboard.press("Escape")
  checker.check(
    (await page.locator("[data-account-detail]").count()) === 0,
    `${where}: Escape did not close the details`,
  )
  checker.check(
    await row.evaluate((el) => document.activeElement === el),
    `${where}: Escape did not return focus to the row`,
  )
}

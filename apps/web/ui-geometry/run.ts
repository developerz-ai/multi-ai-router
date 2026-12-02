// bin/ui-geometry's engine: build the SPA, serve it from an in-process static
// server, drive it in pinned headless Chromium through the fixture's admin-API
// mocks, and assert the card grids' geometry at three operator-typical widths
// plus a 390px phone.
//
// Determinism is the whole game (CLAUDE.md's testing bar, and the reason #94
// could pass CI green): pinned Playwright + pinned browser build, pinned fonts,
// deviceScaleFactor 1, pinned locale/timezone/color scheme, reduced motion, and
// a fixture whose data never changes. Anything env-dependent is either pinned
// here or fails the run.
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { type Browser, chromium, type Page } from "playwright"
import { installAdminMock } from "./admin-mock"
import { accounts, keys, NOW } from "./fixture"
import {
  Checker,
  type MeasureArgs,
  measure,
  measureDetailContrast,
  pinnedFontsInstalled,
} from "./geometry"
import {
  assertAccountDetail,
  assertAccounts,
  assertColumns,
  assertKeys,
  assertOneColumn,
  reportLine,
} from "./rules"
import { startStaticServer } from "./server"
import { assertStress, type StressExpectation } from "./stress"

/** The widths the gate holds: a phone, compact laptop, common default, roomy desktop. */
const PHONE = 390
const WIDTHS = [PHONE, 1024, 1280, 1440] as const

/** E's account grid (#557): the column count each width must show. The phone is one column. */
const ACCOUNT_COLUMNS: Readonly<Record<(typeof WIDTHS)[number], number>> = {
  390: 1,
  1024: 2,
  1280: 3,
  1440: 3,
}
const HEIGHT = 900

/** Both stacks exist in `fonts-dejavu-core`; the gate fails if either is missing. */
const FONT_PIN = `
  :root {
    --font-sans: "DejaVu Sans", sans-serif !important;
    --font-mono: "DejaVu Sans Mono", monospace !important;
  }
`

/** One console surface to hold: its cards, its cost block, and what proves it rendered. */
interface Surface {
  readonly path: string
  readonly name: string
  readonly ready: string
  readonly measure: MeasureArgs
  readonly assert: typeof assertAccounts | typeof assertKeys
  readonly stress: StressExpectation
}

const SURFACES: readonly Surface[] = [
  {
    path: "/accounts?account=acc-subscription",
    name: "accounts",
    // `data-loaded` appears only once usage resolved: placeholders are never measured.
    ready: '[data-geometry="account-cost"][data-loaded="true"] [class*="_spend_"]',
    measure: {
      cardSelector: '[data-geometry="account-card"]',
      blockSelector: '[data-geometry="account-cost"]',
      textSelector: '[class*="_spend_"]',
    },
    assert: assertAccounts,
    stress: { cards: accounts.length, figures: [], storedCardNotZero: true },
  },
  {
    path: "/keys",
    name: "keys",
    ready: '[data-geometry="key-cost"][data-loaded="true"]',
    measure: {
      cardSelector: '[data-geometry="key-card"]',
      blockSelector: '[data-geometry="key-cost"]',
      // The spend figure itself, not its row: assertKeys measures the widest
      // figure against its card and header pill (KeyCardUsage's `_figure_`).
      textSelector: "[class*='_figure_']",
    },
    assert: assertKeys,
    stress: {
      cards: keys.length,
      figures: [{ label: "big-spender Keys cost", text: "$45,679" }],
      storedCardNotZero: false,
    },
  },
]

/**
 * The phone Accounts list: lanes first, metered accounts folded behind Show. Proves the list is
 * what renders, then expands the metered row and every lane's card so the caller measures them.
 * The surface URL opens the detail sheet (`?account=`), which covers the list at this width: it is
 * closed for the presses, then reopened from that account's card the way a keyboard does (focus,
 * Enter), so the detail checks after it run on the same open sheet as at every other width.
 */
async function openPhoneCards(page: Page, checker: Checker, where: string): Promise<void> {
  const lane = '[data-geometry="accounts-phone"] [data-geometry="account-lane"]'
  const listed = await page
    .waitForSelector(lane, { timeout: 30_000 })
    .then(() => true)
    .catch(() => false)
  checker.check(
    listed,
    `${where}: the phone lane list never rendered — the grid is showing instead`,
  )
  if (!listed) return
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
  // pane), and pressing that would cover the list with a sheet.
  const folded = page.locator('[data-phone-toggle][aria-expanded="false"]')
  for (let open = await folded.count(); open > 0; open = await folded.count()) {
    await folded.first().click()
  }
  if (detailId !== null) {
    await page.locator(`[data-card-id="${detailId}"]`).focus()
    await page.keyboard.press("Enter")
  }
}

async function main(): Promise<number> {
  // This file is apps/web/ui-geometry/run.ts — the package root is one level up.
  const webDir = fileURLToPath(new URL("../", import.meta.url))
  // Built into a throwaway dir so a gate run never overwrites the apps/web/dist
  // an operator (or bin/dev) may be serving.
  const outDir = await mkdtemp(join(tmpdir(), "ui-geometry-dist-"))
  const build = Bun.spawnSync(["bun", "run", "build", "--outDir", outDir, "--emptyOutDir"], {
    cwd: webDir,
    stdout: "inherit",
    stderr: "inherit",
  })
  if (build.exitCode !== 0) {
    console.error("ui-geometry: the SPA build failed — the gate never runs against a stale dist")
    await rm(outDir, { recursive: true, force: true })
    return 1
  }

  const server = await startStaticServer(outDir)
  const checker = new Checker()
  const lines: string[] = []

  let browser: Browser
  try {
    browser = await chromium.launch({ headless: true })
  } catch (error) {
    console.error(
      `ui-geometry: headless Chromium unavailable (${String(error)}). Run: bunx playwright install chromium`,
    )
    server.stop()
    await rm(outDir, { recursive: true, force: true })
    return 1
  }

  try {
    for (const width of WIDTHS) {
      const context = await browser.newContext({
        viewport: { width, height: HEIGHT },
        deviceScaleFactor: 1,
        colorScheme: "dark",
        reducedMotion: "reduce",
        locale: "en-US",
        timezoneId: "UTC",
      })
      // The SPA reads Date.now via lib/clock.ts; unpinned, renewal and relative
      // dates drift from the fixture and the layout with them.
      await context.clock.setFixedTime(NOW)
      const mock = await installAdminMock(context, server.origin)
      const page = await context.newPage()
      page.on("console", (message) => {
        if (message.type() === "error")
          checker.check(false, `@${width}px console: ${message.text()}`)
      })
      page.on("pageerror", (error) =>
        checker.check(false, `@${width}px page error: ${error.message}`),
      )
      page.on("requestfailed", (request) =>
        checker.check(
          false,
          `@${width}px request failed: ${request.url()} ${request.failure()?.errorText}`,
        ),
      )
      page.on("response", (response) => {
        if (response.status() >= 400)
          checker.check(false, `@${width}px HTTP ${response.status()}: ${response.url()}`)
      })

      for (const surface of SURFACES) {
        // A card grid that never renders is a named failure for this surface and
        // width, not a thrown timeout that skips the egress report below.
        const phoneList = width === PHONE && surface.name === "accounts"
        const rendered = await page
          .goto(`${server.origin}${surface.path}`)
          // At phone width Accounts is E's lane list (#593): open every card in place first, so the
          // same card geometry is measured as on the desktop grid.
          .then(() =>
            phoneList ? openPhoneCards(page, checker, `${surface.name} @${width}`) : null,
          )
          .then(() => page.waitForSelector(surface.measure.cardSelector, { timeout: 30_000 }))
          .then(() => true)
          .catch(() => false)
        if (!rendered) {
          checker.check(
            false,
            `${surface.name} @${width}: no card rendered within 30s — the page errored, the route moved, or an admin call was unmocked`,
          )
          continue
        }
        await page.addStyleTag({ content: FONT_PIN })
        await page.evaluate(async () => {
          await document.fonts.ready
        })
        // document.fonts.check() answers true for a family that does not exist,
        // so the pin is proven by rendered width instead (see geometry.ts).
        checker.check(
          await pinnedFontsInstalled(page),
          `${surface.name} @${width}: pinned fonts unavailable — install fonts-dejavu-core`,
        )
        // The ready selector orders the measurement behind the usage query. A
        // miss is a NAMED failure (the selector drifted or the query never
        // resolved), not a swallowed timeout; measurement still runs so the
        // zero-match rules in rules.ts add their own sentences.
        await page.waitForSelector(surface.ready, { timeout: 10_000 }).catch(() => {
          checker.check(
            false,
            `${surface.name} @${width}: ready selector ${surface.ready} never matched in 10s — a cost-block class was renamed or the usage query never resolved`,
          )
        })
        const meas = await measure(page, surface.measure)
        const report = surface.assert(checker, meas)
        if (width === PHONE) assertOneColumn(checker, meas, `${surface.name} @${width}`)
        else if (surface.name === "accounts") {
          assertColumns(checker, meas, `${surface.name} @${width}`, ACCOUNT_COLUMNS[width])
        }
        if (surface.name === "accounts") {
          assertAccountDetail(checker, meas, width)
          for (const { theme, selector, ratio } of await measureDetailContrast(page)) {
            checker.check(
              ratio >= 4.5,
              `accounts detail @${width} ${theme}: ${selector} contrast ${ratio.toFixed(2)}, expected at least 4.5:1`,
            )
          }
          await page.getByRole("button", { name: "Close account details" }).click()
          const cards = page.locator('[data-geometry="account-card"]')
          await cards.nth(0).focus()
          await page.keyboard.press("j")
          checker.check(
            await cards.nth(1).evaluate((el) => document.activeElement === el),
            `accounts @${width}: J did not focus the next card`,
          )
          await page.keyboard.press("k")
          checker.check(
            await cards.nth(0).evaluate((el) => document.activeElement === el),
            `accounts @${width}: K did not focus the previous card`,
          )
          await page.keyboard.press("Enter")
          checker.check(
            (await page.locator("[data-account-detail]").count()) === 1,
            `accounts @${width}: Enter did not open details`,
          )
          await page.keyboard.press("Escape")
          checker.check(
            (await page.locator("[data-account-detail]").count()) === 0,
            `accounts @${width}: Escape did not close details`,
          )
          checker.check(
            await cards.nth(0).evaluate((el) => document.activeElement === el),
            `accounts @${width}: Escape did not restore card focus`,
          )
        }
        assertStress(checker, `${surface.name} @${width}`, meas, surface.stress)
        lines.push(reportLine(surface.name, width, report))
      }

      if (width === PHONE) {
        // Real keyboard activation checks native button behavior, not synthetic DOM events.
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

      // Reported even when a surface failed to render: an unmocked call is often why.
      for (const violation of mock.violations()) {
        checker.check(false, `@${width}px egress fence: ${violation}`)
      }
      await context.close()
    }
  } finally {
    await browser.close()
    server.stop()
    await rm(outDir, { recursive: true, force: true })
  }

  console.log("ui-geometry: measured numbers (for the PR body)")
  for (const line of lines) console.log(`  ${line}`)
  const failures = checker.failures
  if (failures.length > 0) {
    console.error(`ui-geometry: FAIL — ${failures.length} broken, ${checker.passed} held`)
    for (const failure of failures) console.error(`  ✘ ${failure}`)
    return 1
  }
  console.log(`ui-geometry: PASS — ${checker.passed} checks held at ${WIDTHS.join("/")}px`)
  return 0
}

// Bun runs top-level await, but an explicit main keeps the exit code honest.
process.exitCode = await main()

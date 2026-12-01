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
import { type Browser, chromium } from "playwright"
import { installAdminMock } from "./admin-mock"
import { accounts, keys, NOW } from "./fixture"
import { Checker, type MeasureArgs, measure, pinnedFontsInstalled } from "./geometry"
import { assertAccounts, assertColumns, assertKeys, assertOneColumn, reportLine } from "./rules"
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
    path: "/accounts",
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

      for (const surface of SURFACES) {
        // A card grid that never renders is a named failure for this surface and
        // width, not a thrown timeout that skips the egress report below.
        const rendered = await page
          .goto(`${server.origin}${surface.path}`)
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

// bin/screenshots' engine: build the SPA, serve it with the ui-geometry static server, drive pinned
// headless Chromium over the demo fixture's admin-API mocks, and write the README's console
// screenshots into docs/assets/screenshots/.
//
// Reproducible the way bin/ui-geometry is: pinned Playwright and browser build, DejaVu fonts,
// deviceScaleFactor 1, pinned locale, timezone, clock and reduced motion, and a seeded fixture. A
// re-run on the same tree rewrites the same pixels, so a diff in a PNG is a diff in the console.
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Browser, Locator, Page } from "playwright"
import { ACCOUNT_VIEW_STORAGE_KEY } from "../src/lib/account-view"
import { type DemoPage, withBuiltConsole, withDemoPage } from "./harness"

interface Shot extends DemoPage {
  readonly file: string
  /** Capture the page from the top down to this many pixels, past the viewport if need be. */
  readonly clipHeight?: number
  /** Capture one element instead of the viewport. */
  readonly element?: (page: Page) => Locator
}

const DESKTOP = { width: 1440, height: 900 } as const
const CARD = '[data-geometry="account-card"]'
const LOADED_COST = '[data-geometry="account-cost"][data-loaded="true"]'
const HEATMAPS = 'section[aria-label="Daily heatmaps"]'

const SHOTS: readonly Shot[] = [
  { file: "overview.png", path: "/", theme: "dark", ...DESKTOP, ready: "text=Re-check all" },
  { file: "overview-light.png", path: "/", theme: "light", ...DESKTOP, ready: "text=Re-check all" },
  { file: "accounts.png", path: "/accounts", theme: "dark", ...DESKTOP, ready: LOADED_COST },
  { file: "accounts-light.png", path: "/accounts", theme: "light", ...DESKTOP, ready: LOADED_COST },
  {
    // The List view at the 13-inch laptop width, tall enough to show the filters and the whole
    // ten-account demo fleet (at 800px high it is one screen once the filters scroll away).
    file: "accounts-list.png",
    path: "/accounts",
    theme: "dark",
    width: 1280,
    height: 1160,
    ready: `[data-geometry="account-row"] ${LOADED_COST}`,
    storage: { [ACCOUNT_VIEW_STORAGE_KEY]: "list" },
  },
  {
    file: "accounts-mobile.png",
    path: "/accounts",
    theme: "dark",
    width: 390,
    height: 844,
    // The phone list starts as folded lanes; no card, so no cost line, is on screen.
    ready: '[data-geometry="accounts-phone"] [data-geometry="account-lane"]',
    // The whole phone list is ~7000px; the header, filters and first cards tell the story.
    clipHeight: 1700,
  },
  {
    file: "account-card.png",
    path: "/accounts",
    theme: "dark",
    ...DESKTOP,
    ready: LOADED_COST,
    element: (page) => page.locator(CARD).filter({ hasText: "claude-max-3" }),
  },
  { file: "usage.png", path: "/usage?window=30d", theme: "dark", ...DESKTOP, ready: HEATMAPS },
  {
    file: "usage-light.png",
    path: "/usage?window=30d",
    theme: "light",
    ...DESKTOP,
    ready: HEATMAPS,
  },
  {
    file: "usage-rate-limits.png",
    path: "/usage?window=30d",
    theme: "dark",
    ...DESKTOP,
    ready: HEATMAPS,
    element: (page) => page.locator("section").filter({ hasText: "When rate limits hit" }).last(),
  },
  {
    file: "keys.png",
    path: "/keys",
    theme: "dark",
    ...DESKTOP,
    ready: '[data-geometry="key-cost"][data-loaded="true"]',
  },
  { file: "pools.png", path: "/pools", theme: "dark", ...DESKTOP, ready: "text=api-failover" },
]

async function capture(browser: Browser, origin: string, outDir: string, shot: Shot) {
  await withDemoPage(browser, origin, shot, async (page) => {
    const path = join(outDir, shot.file)
    if (shot.element) await shot.element(page).screenshot({ path })
    else if (shot.clipHeight === undefined) await page.screenshot({ path })
    else {
      const clip = { x: 0, y: 0, width: shot.width, height: shot.clipHeight }
      await page.screenshot({ path, fullPage: true, clip })
    }
  })
}

async function main(): Promise<number> {
  const outDir = fileURLToPath(new URL("../../../docs/assets/screenshots/", import.meta.url))
  const failures: string[] = []
  const ran = await withBuiltConsole("screenshots", async (browser, origin) => {
    for (const shot of SHOTS) {
      await capture(browser, origin, outDir, shot)
        .then(() => console.log(`  wrote ${shot.file}`))
        .catch((error: unknown) => failures.push(`${shot.file}: ${String(error)}`))
    }
  })
  if (!ran) return 1
  for (const failure of failures) console.error(`  ✘ ${failure}`)
  console.log(`screenshots: ${SHOTS.length - failures.length}/${SHOTS.length} written to ${outDir}`)
  return failures.length > 0 ? 1 : 0
}

process.exitCode = await main()

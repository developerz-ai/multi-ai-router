// bin/screenshots' engine: build the SPA, serve it with the ui-geometry static server, drive pinned
// headless Chromium over the demo fixture's admin-API mocks, and write the README's console
// screenshots into docs/assets/screenshots/.
//
// Reproducible the way bin/ui-geometry is: pinned Playwright and browser build, DejaVu fonts,
// deviceScaleFactor 1, pinned locale, timezone, clock and reduced motion, and a seeded fixture. A
// re-run on the same tree rewrites the same pixels, so a diff in a PNG is a diff in the console.
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { type Browser, chromium, type Locator, type Page } from "playwright"
import { ACCOUNT_VIEW_STORAGE_KEY } from "../src/lib/account-view"
import { startStaticServer } from "../ui-geometry/server"
import { installDemoMock } from "./demo-mock"
import { NOW } from "./demo-time"

/** The same font pin as ui-geometry: both stacks ship in `fonts-dejavu-core`. */
const FONT_PIN = `
  :root {
    --font-sans: "DejaVu Sans", sans-serif !important;
    --font-mono: "DejaVu Sans Mono", monospace !important;
  }
`

interface Shot {
  readonly file: string
  readonly path: string
  readonly theme: "dark" | "light"
  readonly width: number
  readonly height: number
  /** What proves the page rendered its data, not a skeleton. */
  readonly ready: string
  /** Capture the page from the top down to this many pixels, past the viewport if need be. */
  readonly clipHeight?: number
  /** Capture one element instead of the viewport. */
  readonly element?: (page: Page) => Locator
  /** localStorage the page starts with: a remembered view, as an operator's browser has it. */
  readonly storage?: Readonly<Record<string, string>>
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
    ready: LOADED_COST,
    storage: { [ACCOUNT_VIEW_STORAGE_KEY]: "list" },
  },
  {
    file: "accounts-mobile.png",
    path: "/accounts",
    theme: "dark",
    width: 390,
    height: 844,
    ready: LOADED_COST,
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
  const context = await browser.newContext({
    viewport: { width: shot.width, height: shot.height },
    deviceScaleFactor: 1,
    colorScheme: shot.theme,
    reducedMotion: "reduce",
    locale: "en-US",
    timezoneId: "UTC",
  })
  try {
    await context.clock.setFixedTime(NOW)
    const violations = await installDemoMock(context, origin)
    if (shot.storage !== undefined) {
      await context.addInitScript((entries) => {
        for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, value)
      }, shot.storage)
    }
    const page = await context.newPage()
    await page.goto(`${origin}${shot.path}`)
    await page.waitForSelector(shot.ready, { timeout: 30_000 })
    await page.waitForLoadState("networkidle")
    await page.addStyleTag({ content: FONT_PIN })
    await page.evaluate(async () => {
      await document.fonts.ready
    })
    const path = join(outDir, shot.file)
    if (shot.element) await shot.element(page).screenshot({ path })
    else if (shot.clipHeight === undefined) await page.screenshot({ path })
    else {
      const clip = { x: 0, y: 0, width: shot.width, height: shot.clipHeight }
      await page.screenshot({ path, fullPage: true, clip })
    }
    const leaks = violations()
    if (leaks.length > 0) throw new Error(leaks.join("; "))
  } finally {
    await context.close()
  }
}

async function main(): Promise<number> {
  const webDir = fileURLToPath(new URL("../", import.meta.url))
  const outDir = fileURLToPath(new URL("../../../docs/assets/screenshots/", import.meta.url))
  // A throwaway build dir, so a run never overwrites the dist bin/dev may be serving.
  const distDir = await mkdtemp(join(tmpdir(), "screenshots-dist-"))
  try {
    const build = Bun.spawnSync(["bun", "run", "build", "--outDir", distDir, "--emptyOutDir"], {
      cwd: webDir,
      stdout: "inherit",
      stderr: "inherit",
    })
    if (build.exitCode !== 0) {
      console.error("screenshots: the SPA build failed")
      return 1
    }
    const server = await startStaticServer(distDir)
    let browser: Browser
    try {
      browser = await chromium.launch({ headless: true })
    } catch (error) {
      server.stop()
      console.error(`screenshots: headless Chromium unavailable (${String(error)}).`)
      console.error("Run: bunx playwright install chromium")
      return 1
    }
    const failures: string[] = []
    try {
      for (const shot of SHOTS) {
        await capture(browser, server.origin, outDir, shot)
          .then(() => console.log(`  wrote ${shot.file}`))
          .catch((error: unknown) => failures.push(`${shot.file}: ${String(error)}`))
      }
    } finally {
      await browser.close()
      server.stop()
    }
    for (const failure of failures) console.error(`  ✘ ${failure}`)
    console.log(
      `screenshots: ${SHOTS.length - failures.length}/${SHOTS.length} written to ${outDir}`,
    )
    return failures.length > 0 ? 1 : 0
  } finally {
    await rm(distDir, { recursive: true, force: true })
  }
}

process.exitCode = await main()

// What bin/screenshots and bin/shots share: build the SPA, serve it, and open one demo-fleet page in
// pinned headless Chromium. Pinned Playwright, DejaVu fonts, locale, timezone, clock, scale factor 1
// and reduced motion, so the same tree always renders the same pixels.
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { type Browser, chromium, type Page } from "playwright"
import { FONT_PIN_PATH, startStaticServer } from "../ui-geometry/server"
import { installDemoMock } from "./demo-mock"
import { NOW } from "./demo-time"

/** One raster thread, whole tiles: without it an unchanged page differs by a hairline under load. */
const RASTER_PIN = ["--num-raster-threads=1", "--disable-partial-raster"] as const

export type Theme = "dark" | "light"

export interface DemoPage {
  readonly path: string
  readonly theme: Theme
  readonly width: number
  readonly height: number
  /** What proves the page rendered its data, not a skeleton. */
  readonly ready: string
  /** localStorage the page starts with: a remembered view, as an operator's browser has it. */
  readonly storage?: Readonly<Record<string, string>>
  /** The page is about a refusal the router gives, which the browser also logs as an error. */
  readonly refused?: boolean
  /** The admin read that fails, by path. Goes with `refused`. */
  readonly failing?: string
  /** 36 accounts and 16 pools instead of the README's ten accounts. */
  readonly largeFleet?: boolean
  /** Whether the console is signed in. Default true; the login screen needs false. */
  readonly signedIn?: boolean
}

/**
 * Open one page, hand it to `use`, and fail on any request the demo fixture did not answer.
 * `pageErrors` covers the whole visit, the first render included.
 */
export async function withDemoPage(
  browser: Browser,
  origin: string,
  demo: DemoPage,
  use: (page: Page, pageErrors: () => readonly string[]) => Promise<void>,
): Promise<void> {
  const context = await browser.newContext({
    viewport: { width: demo.width, height: demo.height },
    deviceScaleFactor: 1,
    colorScheme: demo.theme,
    reducedMotion: "reduce",
    locale: "en-US",
    timezoneId: "UTC",
  })
  try {
    await context.clock.setFixedTime(NOW)
    const violations = await installDemoMock(context, origin, {
      signedIn: demo.signedIn ?? true,
      largeFleet: demo.largeFleet,
      failing: demo.failing,
    })
    if (demo.storage !== undefined) {
      await context.addInitScript((entries) => {
        for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, value)
      }, demo.storage)
    }
    const page = await context.newPage()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    // A style or script the router's content policy refuses is only ever a console error.
    page.on("console", (message) => {
      const refusal = demo.refused === true && message.text().startsWith("Failed to load resource")
      if (message.type() === "error" && !refusal) errors.push(message.text())
    })
    await page.goto(`${origin}${demo.path}`)
    await page.waitForSelector(demo.ready, { timeout: 15_000 })
    await page.waitForLoadState("networkidle")
    await page.addStyleTag({ url: FONT_PIN_PATH })
    await page.evaluate(async () => {
      await document.fonts.ready
    })
    await use(page, () => errors)
    const leaks = violations()
    if (leaks.length > 0) throw new Error(leaks.join("; "))
  } finally {
    await context.close()
  }
}

/**
 * Build the SPA into a throwaway directory (so a run never overwrites the dist bin/dev may be
 * serving), serve it, launch Chromium and run `use`. Resolves false, having said why on stderr,
 * when the build or the browser is unavailable.
 */
export async function withBuiltConsole(
  tool: string,
  use: (browser: Browser, origin: string) => Promise<void>,
): Promise<boolean> {
  const webDir = fileURLToPath(new URL("../", import.meta.url))
  const distDir = await mkdtemp(join(tmpdir(), "screenshots-dist-"))
  try {
    const build = Bun.spawnSync(["bun", "run", "build", "--outDir", distDir, "--emptyOutDir"], {
      cwd: webDir,
      stdout: "pipe",
      stderr: "pipe",
    })
    if (build.exitCode !== 0) {
      console.error(build.stdout.toString() + build.stderr.toString())
      console.error(`${tool}: the SPA build failed`)
      return false
    }
    const server = await startStaticServer(distDir)
    try {
      let browser: Browser
      try {
        browser = await chromium.launch({ headless: true, args: [...RASTER_PIN] })
      } catch (error) {
        console.error(`${tool}: headless Chromium unavailable (${String(error)}).`)
        console.error("Run: bunx playwright install chromium")
        return false
      }
      try {
        await use(browser, server.origin)
      } finally {
        await browser.close()
      }
    } finally {
      server.stop()
    }
    return true
  } finally {
    await rm(distDir, { recursive: true, force: true })
  }
}

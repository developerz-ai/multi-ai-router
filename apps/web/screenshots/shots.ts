// bin/shots' engine: the console's UI QA loop. Every screen, dialog and drawer over the demo fleet,
// at phone, laptop and desktop width in both themes, written to the gitignored `.shots/` with a
// gallery page, one cropped PNG per named section ("island"), and a list of the layout faults a
// machine can see. `bin/screenshots` is the other tool: it owns the committed README images.
import { mkdir, rename, rm } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { Glob } from "bun"
import type { Browser, Page } from "playwright"
import { type DemoPage, type Theme, withBuiltConsole, withDemoPage } from "./harness"
import { findFaults } from "./shots-faults"
import { galleryHtml, type ShotResult } from "./shots-gallery"
import { SCREENS, type Screen, VIEWPORTS, type Viewport } from "./shots-screens"

const USAGE = `bin/shots — screenshot the console for UI QA (demo data; no router, no database)

  bin/shots                      every screen × phone, laptop, desktop × dark, light
  bin/shots accounts phone       only shots whose name has every word given
  bin/shots --list               print the shot names and exit
  bin/shots --keep               keep the previous run as the baseline to compare against
                                 (default: the previous run becomes the baseline)
  bin/shots --open               open the gallery when done

Output (gitignored): .shots/index.html, .shots/pages/, .shots/islands/, .shots/baseline/
Exits 1 when a shot fails or a layout fault is found.`

const PARALLEL = 6
const THEMES: readonly Theme[] = ["dark", "light"]

interface Job {
  readonly name: string
  readonly screen: Screen
  readonly viewport: Viewport
  readonly theme: Theme
}

const JOBS: readonly Job[] = SCREENS.flatMap((screen) =>
  VIEWPORTS.filter(
    (viewport) => screen.only === undefined || screen.only === viewport.name,
  ).flatMap((viewport) =>
    THEMES.map((theme) => ({
      name: `${screen.name}--${viewport.name}--${theme}`,
      screen,
      viewport,
      theme,
    })),
  ),
)

/** One shot held in memory: nothing on disk changes until every shot of the run is settled. */
interface Capture {
  readonly name: string
  readonly faults: readonly string[]
  /** Null when the shot failed: the last good image and its baseline stay as they are. */
  readonly page: Buffer | null
  readonly islands: readonly { readonly file: string; readonly image: Buffer }[]
}

/** The page once two frames in a row agree, so a late paint is not reported as a change. */
async function settled(page: Page, fullPage: boolean): Promise<Buffer> {
  const frame = () => page.screenshot({ fullPage, animations: "disabled" })
  let last = await frame()
  for (let attempt = 0; attempt < 5; attempt++) {
    const next = await frame()
    if (next.equals(last)) return next
    last = next
  }
  return last
}

async function shoot(browser: Browser, origin: string, job: Job): Promise<Capture> {
  const { screen, viewport, theme, name } = job
  const demo: DemoPage = {
    path: screen.path,
    theme,
    width: viewport.width,
    height: viewport.height,
    ready: typeof screen.ready === "string" ? screen.ready : screen.ready[viewport.name],
    storage: screen.storage,
    signedIn: screen.signedIn,
    largeFleet: screen.largeFleet,
    failing: screen.failing,
    refused: screen.refused,
  }
  const islands: { file: string; image: Buffer }[] = []
  let image: Buffer | null = null
  let faults: readonly string[] = []
  await withDemoPage(browser, origin, demo, async (page, pageErrors) => {
    await screen.act?.(page)
    // What sticks to the bottom of the screen is drawn over the middle of a full-page image, unless
    // the screen is as tall as the page.
    if (screen.fullPage === true) {
      const height = await page.evaluate(() => document.documentElement.scrollHeight)
      await page.setViewportSize({ width: viewport.width, height })
    }
    // A dialog or drawer is judged as the operator sees it: the viewport, not the page behind it.
    image = await settled(page, screen.act === undefined || screen.fullPage === true)
    const layout = await findFaults(page)
    if (screen.act === undefined) {
      const sections = page.locator(
        "#app-nav, main section[aria-label], main section[aria-labelledby]",
      )
      for (const [index, section] of (await sections.all()).entries()) {
        if (!(await section.isVisible())) continue
        const file = `${name}--${String(index).padStart(2, "0")}.png`
        islands.push({ file, image: await section.screenshot({ animations: "disabled" }) })
      }
    }
    faults = [...pageErrors().map((error) => `page error: ${error}`), ...layout]
  })
  return { name, faults, page: image, islands }
}

/**
 * Write one settled shot. The image it replaces becomes its baseline first (unless the operator
 * keeps the old one), so a filtered run leaves every other shot's pair alone.
 */
async function publish(out: string, capture: Capture, keepBaseline: boolean): Promise<ShotResult> {
  const { name, faults } = capture
  if (capture.page === null) return { name, change: "failed", faults, islands: [] }
  const current = join(out, "pages", `${name}.png`)
  const baseline = join(out, "baseline", `${name}.png`)
  // Nothing to keep yet: the image about to be replaced is the only "before" there is.
  const keep = keepBaseline && (await Bun.file(baseline).exists())
  if (!keep && (await Bun.file(current).exists())) await rename(current, baseline)
  for await (const stale of new Glob(`${name}--*.png`).scan(join(out, "islands")))
    await rm(join(out, "islands", stale))
  await Bun.write(current, capture.page)
  for (const island of capture.islands)
    await Bun.write(join(out, "islands", island.file), island.image)
  const before = Bun.file(baseline)
  const change = !(await before.exists())
    ? "new"
    : capture.page.equals(await before.bytes())
      ? "same"
      : "changed"
  return { name, change, faults, islands: capture.islands.map((island) => island.file) }
}

async function main(args: readonly string[]): Promise<number> {
  const flags = new Set(args.filter((arg) => arg.startsWith("-")))
  const words = args.filter((arg) => !arg.startsWith("-"))
  const unknown = [...flags].find(
    (flag) => !["--list", "--keep", "--open", "--help"].includes(flag),
  )
  if (flags.has("--help") || unknown !== undefined) {
    if (unknown !== undefined) console.error(`shots: unknown option ${unknown}\n`)
    console.log(USAGE)
    return unknown === undefined ? 0 : 2
  }
  const jobs = JOBS.filter((job) => words.every((word) => job.name.includes(word)))
  if (jobs.length === 0) {
    console.error(`shots: nothing matches "${words.join(" ")}" — see bin/shots --list`)
    return 2
  }
  if (flags.has("--list")) {
    for (const job of jobs) console.log(job.name)
    return 0
  }

  const out = fileURLToPath(new URL("../../../.shots/", import.meta.url))
  const captures: Capture[] = []
  const ran = await withBuiltConsole("shots", async (browser, origin) => {
    const queue = [...jobs]
    const worker = async () => {
      for (let job = queue.shift(); job !== undefined; job = queue.shift()) {
        const { name } = job
        captures.push(
          await shoot(browser, origin, job).catch((error: unknown) => ({
            name,
            faults: [String(error).split("\n")[0] ?? "failed"],
            page: null,
            islands: [],
          })),
        )
      }
    }
    await Promise.all(Array.from({ length: PARALLEL }, worker))
  })
  if (!ran) return 1

  for (const dir of ["pages", "baseline", "islands"])
    await mkdir(join(out, dir), { recursive: true })
  const results: ShotResult[] = []
  for (const capture of captures) results.push(await publish(out, capture, flags.has("--keep")))

  const order = new Map(jobs.map((job, index) => [job.name, index]))
  results.sort((a, b) => (order.get(a.name) ?? 0) - (order.get(b.name) ?? 0))
  const gallery = join(out, "index.html")
  await Bun.write(gallery, galleryHtml(results))

  const count = (change: ShotResult["change"]) => results.filter((r) => r.change === change).length
  for (const result of results.filter((r) => r.change === "changed"))
    console.log(`  ~ ${result.name}`)
  // One line per fault, naming where it shows: the same button is on every screen it is on.
  const where = new Map<string, string[]>()
  for (const result of results)
    for (const fault of result.faults) where.set(fault, [...(where.get(fault) ?? []), result.name])
  for (const [fault, names] of where)
    console.error(
      `  ✘ ${fault}\n      ${names[0]}${names.length > 1 ? ` +${names.length - 1}` : ""}`,
    )
  console.log(
    `shots: ${results.length} shot(s) — ${count("changed")} changed, ${count("same")} same, ` +
      `${count("new")} new, ${count("failed")} failed\n${gallery}`,
  )
  if (flags.has("--open")) Bun.spawn(["xdg-open", gallery], { stdout: "ignore", stderr: "ignore" })
  return results.some((result) => result.faults.length > 0) ? 1 : 0
}

process.exitCode = await main(process.argv.slice(2))

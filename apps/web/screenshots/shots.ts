// bin/shots' engine: the console's UI QA loop. Every screen, dialog and drawer over the demo fleet,
// at phone, laptop and desktop width in both themes, written to the gitignored `.shots/` with a
// gallery page, one cropped PNG per named section ("island"), and a list of the layout faults a
// machine can see. `bin/screenshots` is the other tool: it owns the committed README images.
import { mkdir, readdir, rename, rm } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Browser } from "playwright"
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

async function sameBytes(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([Bun.file(a).bytes(), Bun.file(b).bytes()])
  return Buffer.from(left).equals(Buffer.from(right))
}

async function shoot(browser: Browser, origin: string, out: string, job: Job): Promise<ShotResult> {
  const { screen, viewport, theme, name } = job
  const demo: DemoPage = {
    path: screen.path,
    theme,
    width: viewport.width,
    height: viewport.height,
    ready: typeof screen.ready === "string" ? screen.ready : screen.ready[viewport.name],
    storage: screen.storage,
    signedIn: screen.signedIn,
  }
  const islands: string[] = []
  let faults: readonly string[] = []
  await withDemoPage(browser, origin, demo, async (page) => {
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(`page error: ${error.message}`))
    await screen.act?.(page)
    // A dialog or drawer is judged as the operator sees it: the viewport, not the page behind it.
    await page.screenshot({
      path: join(out, "pages", `${name}.png`),
      fullPage: screen.act === undefined,
      animations: "disabled",
    })
    faults = [...errors, ...(await findFaults(page))]
    if (screen.act !== undefined) return
    const sections = page.locator(
      "#app-nav, main section[aria-label], main section[aria-labelledby]",
    )
    for (const [index, section] of (await sections.all()).entries()) {
      if (!(await section.isVisible())) continue
      const file = `${name}--${String(index).padStart(2, "0")}.png`
      await section.screenshot({ path: join(out, "islands", file) })
      islands.push(file)
    }
  })
  const current = join(out, "pages", `${name}.png`)
  const before = join(out, "baseline", `${name}.png`)
  const known = await Bun.file(before).exists()
  const change = !known ? "new" : (await sameBytes(current, before)) ? "same" : "changed"
  return { name, change, faults, islands }
}

/** The last run's pages become the baseline, file by file: a filtered run keeps the others. */
async function rotateBaseline(out: string): Promise<void> {
  for (const file of await readdir(join(out, "pages")))
    await rename(join(out, "pages", file), join(out, "baseline", file))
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
  for (const dir of ["pages", "baseline"]) await mkdir(join(out, dir), { recursive: true })
  if (!flags.has("--keep")) await rotateBaseline(out)
  await rm(join(out, "islands"), { recursive: true, force: true })
  await mkdir(join(out, "islands"), { recursive: true })

  const results: ShotResult[] = []
  const ran = await withBuiltConsole("shots", async (browser, origin) => {
    const queue = [...jobs]
    const worker = async () => {
      for (let job = queue.shift(); job !== undefined; job = queue.shift()) {
        const { name } = job
        results.push(
          await shoot(browser, origin, out, job).catch((error: unknown) => ({
            name,
            change: "failed" as const,
            faults: [String(error).split("\n")[0] ?? "failed"],
            islands: [],
          })),
        )
      }
    }
    await Promise.all(Array.from({ length: PARALLEL }, worker))
  })
  if (!ran) return 1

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

// bin/dev-console's engine: load every console route in the Vite DEV server, the one that serves
// Solid's development build, through the same admin-API mocks as the geometry gate.
//
// Why a gate of its own: Solid 2's development build throws REACTIVE_WRITE_IN_OWNED_SCOPE (and
// reports CLEANUP_IN_FORBIDDEN_SCOPE and friends) where the production build, which every other
// gate here loads, strips the checks. `bun test` also resolves production conditions. A write
// that only the dev runtime sees crashes `bun run dev` on its route and ships silently.
// Any console error or uncaught page error on any route fails the run. Solid's advisory warnings
// (STRICT_READ_UNTRACKED and the like) are counted and printed, not failed: they flag reads that
// do not update, not a crash. A failed network load is the mock's gap, not Solid's, so it is
// advisory too.
import { fileURLToPath } from "node:url"
import { type Browser, chromium } from "playwright"
import { installAdminMock } from "./admin-mock"
import { CONNECT_CODE } from "./connect"
import { NOW } from "./fixture"

const ROUTES = [
  "/",
  "/login",
  "/accounts",
  "/pools",
  "/keys",
  "/usage",
  "/settings",
  "/connect",
  `/connect?code=${CONNECT_CODE}`,
  "/no-such-page",
]

/** Spawn Vite on a free port and resolve once it answers; `stop` kills only that child. */
async function startDevServer(webDir: string): Promise<{ origin: string; stop: () => void }> {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") })
  const port = probe.port
  probe.stop(true)
  const child = Bun.spawn(
    ["bun", "run", "dev", "--", "--port", String(port), "--strictPort", "--host", "127.0.0.1"],
    { cwd: webDir, stdout: "ignore", stderr: "ignore" },
  )
  const origin = `http://127.0.0.1:${port}`
  const stop = () => child.kill()
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (child.exitCode !== null) throw new Error("the Vite dev server exited before it answered")
    const up = await fetch(origin).then(
      (response) => response.ok,
      () => false,
    )
    if (up) return { origin, stop }
    await Bun.sleep(500)
  }
  stop()
  throw new Error("the Vite dev server did not answer within 60s")
}

async function main(): Promise<number> {
  const webDir = fileURLToPath(new URL("../", import.meta.url))
  const server = await startDevServer(webDir)
  let browser: Browser | undefined
  const problems: string[] = []
  const advisories = new Map<string, number>()
  try {
    browser = await chromium.launch({ headless: true })
    for (const route of ROUTES) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
      await context.clock.setFixedTime(NOW)
      await installAdminMock(context, server.origin)
      const page = await context.newPage()
      const seen: string[] = []
      page.on("console", (message) => {
        const text = message.text()
        if (message.type() === "error" && !text.startsWith("Failed to load resource"))
          seen.push(`error: ${text}`)
        else if (message.type() === "warning") {
          const code = /^\[([A-Z_]+)\]/.exec(text)?.[1] ?? "other warning"
          advisories.set(code, (advisories.get(code) ?? 0) + 1)
        }
      })
      page.on("pageerror", (error) => seen.push(`page error: ${error.message}`))
      await page.goto(`${server.origin}${route}`)
      await page.waitForLoadState("networkidle")
      // The shell paints before data lands; a beat lets query effects and dialogs settle.
      await page.waitForTimeout(1000)
      for (const line of seen) problems.push(`${route}: ${line}`)
      await context.close()
    }
  } finally {
    await browser?.close()
    server.stop()
  }
  for (const [code, count] of advisories) console.log(`dev-console: advisory ${code} x${count}`)
  if (problems.length > 0) {
    console.error(`dev-console: ${problems.length} problem(s) in Solid's development build:`)
    for (const problem of problems) console.error(`  ${problem}`)
    return 1
  }
  console.log(`dev-console: ${ROUTES.length} routes, clean development console`)
  return 0
}

process.exit(await main())

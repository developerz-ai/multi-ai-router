import { expect, test } from "bun:test"
import { Glob } from "bun"

/**
 * One runtime value taken from the core barrel ships every Zod schema behind it to the browser:
 * 27 kB gzipped on each screen that did. Types cost nothing and stay in the barrel; the few values
 * the console needs come from `@multi-ai-router/core/browser`, which core's own test keeps bare.
 */
test("no console source takes a runtime value from the core barrel or from zod", async () => {
  const src = Bun.fileURLToPath(new URL("../../src/", import.meta.url))
  // Drops type-only imports, as the build does.
  const transpiler = new Bun.Transpiler({ loader: "tsx" })
  const offenders: string[] = []
  let files = 0
  for await (const file of new Glob("**/*.{ts,tsx}").scan(src)) {
    files++
    for (const { path } of transpiler.scanImports(await Bun.file(src + file).text())) {
      if (path === "zod" || path === "@multi-ai-router/core") offenders.push(`${file}: ${path}`)
    }
  }
  expect(files).toBeGreaterThan(100)
  expect(offenders.sort()).toEqual([])
})

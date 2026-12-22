import { expect, test } from "bun:test"
import * as core from "../../src"
import * as browser from "../../src/browser"

test("the browser entry reaches no package at all, Zod included", async () => {
  const entry = Bun.fileURLToPath(new URL("../../src/browser.ts", import.meta.url))
  const built = await Bun.build({ entrypoints: [entry], packages: "external", target: "browser" })
  const code = await built.outputs[0]?.text()
  if (code === undefined) throw new Error("nothing was built")
  expect(new Bun.Transpiler().scanImports(code)).toEqual([])
})

test("it repeats values of the barrel, never a second definition", () => {
  const values: Readonly<Record<string, unknown>> = core
  for (const [name, value] of Object.entries(browser)) expect(values[name]).toBe(value)
})

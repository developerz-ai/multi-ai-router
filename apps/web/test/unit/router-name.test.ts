import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { routerName } from "../../src/lib/router-name"

const parsed = (html: string) => new DOMParser().parseFromString(html, "text/html")

test("the name the server wrote, letter by letter", () => {
  // These bytes are what `apps/api/test/integration/spa.test.ts` says the server answers.
  const page = parsed(
    '<title>R&amp;D &amp;copy; "B" &lt;script&gt;</title><meta name="application-name" content="R&amp;D &amp;copy; &quot;B&quot; <script>">',
  )
  expect(routerName(page)).toBe('R&D &copy; "B" <script>')
  expect(page.title).toBe('R&D &copy; "B" <script>')
})

test("the product's own name where there is none", () => {
  expect(routerName(parsed('<meta name="application-name" content="  ">'))).toBe("multi-ai-router")
  expect(routerName(parsed("<title>x</title>"))).toBe("multi-ai-router")
})

test("the built page has the two places the server writes it to", () => {
  const page = parsed(readFileSync(join(import.meta.dir, "../../index.html"), "utf8"))
  expect(routerName(page)).toBe("multi-ai-router")
  expect(page.querySelectorAll('meta[name="application-name"]')).toHaveLength(1)
  expect(page.title).toBe("multi-ai-router")
})

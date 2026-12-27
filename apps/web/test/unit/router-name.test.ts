import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { routerName } from "../../src/lib/router-name"

const pageWith = (content: string | null) =>
  ({
    querySelector: (selector: string) =>
      content === null || selector !== 'meta[name="application-name"]'
        ? null
        : { getAttribute: () => content },
  }) as unknown as Document

test("the name in the page, and the product's own where there is none", () => {
  expect(routerName(pageWith(" Acme Multi AI Router "))).toBe("Acme Multi AI Router")
  expect(routerName(pageWith("  "))).toBe("multi-ai-router")
  expect(routerName(pageWith(null))).toBe("multi-ai-router")
})

test("the built page has the two places the server writes it to", () => {
  const html = readFileSync(join(import.meta.dir, "../../index.html"), "utf8")
  expect(html).toContain('<meta name="application-name" content="multi-ai-router" />')
  expect(html).toContain("<title>multi-ai-router</title>")
})

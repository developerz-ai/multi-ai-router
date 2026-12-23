import { expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

/**
 * Code and pages cite documentation by section (`07-security.md#key-vending`), and nothing else
 * notices when a heading is renamed. Plans, audits and changelog entries are records of their day and
 * are not held to today's headings.
 */
const ROOT = fileURLToPath(new URL("../../", import.meta.url))
const HISTORY = /^docs\/(plans|audits|changelog|research)\//

type Texts = ReadonlyMap<string, string>

/** GitHub's rule: lower case, punctuation dropped, each space a hyphen; a repeat gets `-1`, `-2`. */
function anchorsOf(markdown: string): ReadonlySet<string> {
  const anchors = new Set<string>()
  const seen = new Map<string, number>()
  const prose = markdown.replace(/^```[\s\S]*?^```/gm, "")
  for (const [, heading = ""] of prose.matchAll(/^#{1,6} +(.+?) *$/gm)) {
    const slug = heading
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M} _-]/gu, "")
      .replaceAll(" ", "-")
    const repeat = seen.get(slug) ?? 0
    seen.set(slug, repeat + 1)
    anchors.add(repeat === 0 ? slug : `${slug}-${repeat}`)
  }
  for (const [, id = ""] of prose.matchAll(/<a (?:id|name)="([^"]+)"/g)) anchors.add(id)
  return anchors
}

/** Every citation in `texts`, and the ones whose page or section is not there. */
function check(texts: Texts): { cited: number; dead: string[] } {
  const anchors = new Map(
    [...texts]
      .filter(([file]) => file.endsWith(".md"))
      .map(([file, text]) => [file, anchorsOf(text)]),
  )
  const dead: string[] = []
  let cited = 0
  for (const [file, text] of texts) {
    if (HISTORY.test(file)) continue
    // A page and its section anywhere, and `(#section)` inside a page; `#123` is an issue, and a path
    // that opens with `//` is the rest of somebody else's URL.
    for (const match of text.matchAll(/([\w./-]+\.md)#([\p{L}\p{N}_-]+)|\]\(#([^)\s]+)\)/gu)) {
      const [quoted, path, section, own] = match
      const wanted = section ?? own ?? ""
      if (/^\d+$/.test(wanted) || path?.startsWith("//")) continue
      cited++
      // As cited: beside the citing file, from the root, or by its bare name in `docs/idea/`.
      const page =
        path === undefined
          ? file
          : [join(dirname(file), path), path, join("docs/idea", path)].find((at) => anchors.has(at))
      const where = `${file}:${text.slice(0, match.index).split("\n").length} ${quoted}`
      if (page === undefined) dead.push(`${where} (no such page)`)
      else if (anchors.get(page)?.has(wanted) !== true) dead.push(where)
    }
  }
  return { cited, dead }
}

test("every cited documentation section exists", () => {
  const files = Bun.spawnSync(["git", "ls-files", "-co", "--exclude-standard"], { cwd: ROOT })
    .stdout.toString()
    .split("\n")
    .filter((file) => /\.(tsx?|md|ya?ml|scss|sh|example)$|^bin\/[^.]+$/.test(file))
    .filter((file) => existsSync(join(ROOT, file)))
  const { cited, dead } = check(
    new Map(files.map((file) => [file, readFileSync(join(ROOT, file), "utf8")])),
  )
  expect(dead).toEqual([])
  // The pattern still finds citations.
  expect(cited).toBeGreaterThan(300)
})

test("a renamed section and a deleted page are both reported", () => {
  // Built from parts: this file's own citations are checked above.
  const cite = (page: string, section: string) => `${page}.md#${section}`
  const texts = new Map([
    ["docs/idea/security.md", "# Security\n\n## Key vending\n"],
    [
      "src/lease.ts",
      ["key-vending", "vending"].map((section) => cite("security", section)).join("\n"),
    ],
    [
      "docs/README.md",
      `${cite("idea/gone", "limits")} ${cite("https://example.org/guide", "install")}`,
    ],
  ])
  expect(check(texts)).toEqual({
    cited: 3,
    dead: [
      `src/lease.ts:2 ${cite("security", "vending")}`,
      `docs/README.md:1 ${cite("idea/gone", "limits")} (no such page)`,
    ],
  })
})

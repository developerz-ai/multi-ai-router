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

const files = Bun.spawnSync(["git", "ls-files", "-co", "--exclude-standard"], { cwd: ROOT })
  .stdout.toString()
  .split("\n")
  .filter((file) => /\.(tsx?|md|ya?ml|scss|sh|example)$|^bin\/[^.]+$/.test(file))
  .filter((file) => !HISTORY.test(file) && existsSync(join(ROOT, file)))
const texts = new Map(files.map((file) => [file, readFileSync(join(ROOT, file), "utf8")]))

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
const anchors = new Map(
  [...texts]
    .filter(([file]) => file.endsWith(".md"))
    .map(([file, text]) => [file, anchorsOf(text)]),
)

/** A page as cited: beside the citing file, from the root, or by its bare name in `docs/idea/`. */
function pageCited(from: string, path: string): string | undefined {
  return [join(dirname(from), path), path, join("docs/idea", path)].find((page) =>
    anchors.has(page),
  )
}

test("every cited documentation section exists", () => {
  const dead: string[] = []
  let cited = 0
  for (const [file, text] of texts) {
    // `page.md#section` anywhere, and `(#section)` inside a page; `#123` is an issue.
    for (const match of text.matchAll(/([\w./-]+\.md)#([\p{L}\p{N}_-]+)|\]\(#([^)\s]+)\)/gu)) {
      const [quoted, path, section, own] = match
      const page = path === undefined ? file : pageCited(file, path)
      const wanted = section ?? own ?? ""
      if (page === undefined || /^\d+$/.test(wanted)) continue
      cited++
      if (anchors.get(page)?.has(wanted) !== true)
        dead.push(`${file}:${text.slice(0, match.index).split("\n").length} ${quoted}`)
    }
  }
  expect(dead).toEqual([])
  // The pattern still finds citations.
  expect(cited).toBeGreaterThan(300)
})

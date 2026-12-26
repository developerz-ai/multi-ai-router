import { describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"

/**
 * What an agent is told about this repository: `.claude/` and `docs/agent-reference/`. An agent runs
 * the command it reads, so one that is gone costs it a detour, and one nobody lists is never used.
 */
const ROOT = fileURLToPath(new URL("../../", import.meta.url))
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8")
const COMMANDS = "docs/agent-reference/commands.md"

const pages = [".claude/agents", ".claude/commands", ".claude/skills", "docs/agent-reference"]
  .flatMap((dir) =>
    [...new Bun.Glob("**/*.md").scanSync(join(ROOT, dir))].map((f) => `${dir}/${f}`),
  )
  .sort()

/** Commands and files named in `text` that the repository does not have. */
function missing(text: string): string[] {
  const named = [...text.matchAll(/`([^`\n]+)`/g)].flatMap(([, code = ""]) => [
    // A path, or a command line; a placeholder (`<slug>`, `X.Y.Z`, `*`) names no one file.
    ...code.matchAll(
      /(?<![\w./-])(?:bin|docs|apps|packages|bench|\.dz|\.github|\.claude)\/[\w./-]+/g,
    ),
  ])
  return named
    .filter(({ 0: path, input, index }) => !/^[<*{]/.test(input.slice(index + path.length)))
    .map(([path]) => path.replace(/[./]+$/, ""))
    .filter((path) => !path.includes("X.Y.Z") && !existsSync(join(ROOT, path)))
}

describe("what agents are told", () => {
  test.each(pages)("%s names only commands and files that exist", (page) => {
    expect(missing(read(page))).toEqual([])
  })

  test("a command that is gone is reported", () => {
    expect(missing("run `bin/gone --fast`, then `bin/check`, in `docs/plans/<YYYY>/`")).toEqual([
      "bin/gone",
    ])
  })

  test.each(pages.filter((page) => page.startsWith(".claude/")))("%s has a description", (page) => {
    const front = Bun.YAML.parse(/^---\n([\s\S]*?)\n---\n/.exec(read(page))?.[1] ?? "") as {
      name?: string
      description?: string
    }
    expect(front.description?.length).toBeGreaterThan(40)
    if (page.startsWith(".claude/agents/")) {
      expect(front.name).toBe(basename(page, ".md"))
      expect(read(page)).toContain("docs/agent-reference/specialist.md")
    }
  })

  test("every script in bin/ is in the index", () => {
    const index = read(COMMANDS)
    const scripts = readdirSync(join(ROOT, "bin")).filter((name) =>
      statSync(join(ROOT, "bin", name)).isFile(),
    )
    expect(scripts.length).toBeGreaterThan(20)
    expect(scripts.filter((name) => !new RegExp(`bin/${name}(?![\\w-])`).test(index))).toEqual([])
  })
})

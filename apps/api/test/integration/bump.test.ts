import { afterAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

/**
 * Proves `bin/bump` releases the changelog the way `bin/verify-version` then checks it:
 * docs/changelog/unreleased.md becomes docs/changelog/X.Y.Z.md under a dated heading, unreleased.md
 * is left as its bare title, and the CHANGELOG.md index lists the new file below its Unreleased
 * line with a footer link. Real subprocesses against a fixture tree, never this repository's.
 */

const REPO_ROOT = resolve(import.meta.dir, "../../../..")
const MEMBERS = ["apps/api", "apps/web", "packages/core", "packages/db"] as const
const LINK_BASE = "https://github.com/developerz-ai/multi-ai-router/releases/tag/v"
const UNRELEASED_BODY = "\n### Added\n\n- A thing.\n\n### Fixed\n\n- Another thing.\n"

const dirs: string[] = []

afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
})

async function write(root: string, path: string, contents: string): Promise<void> {
  const file = join(root, path)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, contents)
}

/** A tree at 2.37.9 with entries waiting in unreleased.md, laid out the way bin/bump rewrites it. */
async function fixture(unreleased = `# Unreleased\n${UNRELEASED_BODY}`): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "router-bump-"))
  dirs.push(root)
  // bin/bump rewrites only a manifest's own two-space `"version": "…",` line.
  const manifest = (name: string): string =>
    `${JSON.stringify({ name, version: "2.37.9", private: true }, null, 2)}\n`
  await write(
    root,
    "package.json",
    `${JSON.stringify({ name: "root", version: "2.37.9", workspaces: ["apps/*", "packages/*"] }, null, 2)}\n`,
  )
  for (const member of MEMBERS) await write(root, `${member}/package.json`, manifest(member))
  await write(root, "packages/core/src/version.ts", 'export const VERSION = "2.37.9"\n')
  await write(root, "Dockerfile", 'FROM scratch\nLABEL org.opencontainers.image.version="2.37.9"\n')
  await write(
    root,
    "CHANGELOG.md",
    [
      "# Changelog",
      "",
      // Anchored like the real index, which keeps the pre-split heading's fragment.
      '- [Unreleased](docs/changelog/unreleased.md) <a id="unreleased"></a>',
      "- [2.37.9](docs/changelog/2.37.9.md) — 2026-10-15 · [v2.37.9][2.37.9]",
      "",
      `[2.37.9]: ${LINK_BASE}2.37.9`,
      "",
    ].join("\n"),
  )
  await write(root, "docs/changelog/2.37.9.md", "# 2.37.9 — 2026-10-15\n\n- prior.\n")
  await write(root, "docs/changelog/unreleased.md", unreleased)
  for (const script of ["bin/bump", "bin/verify-version"]) {
    await write(root, script, await Bun.file(join(REPO_ROOT, script)).text())
    await Bun.$`chmod +x ${join(root, script)}`.quiet()
  }
  return root
}

interface Ran {
  readonly output: string
  readonly exitCode: number
}

async function bump(root: string, version: string): Promise<Ran> {
  const child = Bun.spawn([join(root, "bin/bump"), version], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { output: stdout + stderr, exitCode: await child.exited }
}

async function read(root: string, path: string): Promise<string> {
  return Bun.file(join(root, path)).text()
}

/** Every file under the tree, by path, so a rerun can be compared byte for byte. */
async function snapshot(root: string): Promise<Record<string, string>> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  const files: Record<string, string> = {}
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const path = join(entry.parentPath, entry.name)
    files[path] = await Bun.file(path).text()
  }
  return files
}

describe("bin/bump", () => {
  test("moves unreleased.md into the release's file and lists it in the index", async () => {
    const root = await fixture()

    const ran = await bump(root, "2.38.0")

    expect(ran.exitCode).toBe(0)
    const released = await read(root, "docs/changelog/2.38.0.md")
    const [heading = "", ...body] = released.split("\n")
    expect(heading).toMatch(/^# 2\.38\.0 — \d{4}-\d{2}-\d{2}$/)
    expect(body.join("\n")).toBe(UNRELEASED_BODY)
    expect(await read(root, "docs/changelog/unreleased.md")).toBe("# Unreleased\n")

    const date = heading.slice("# 2.38.0 — ".length)
    const index = (await read(root, "CHANGELOG.md")).split("\n")
    const unreleasedAt = index.findIndex((line) =>
      line.startsWith("- [Unreleased](docs/changelog/unreleased.md)"),
    )
    expect(index[unreleasedAt + 1]).toBe(
      `- [2.38.0](docs/changelog/2.38.0.md) — ${date} · [v2.38.0][2.38.0]`,
    )
    expect(index.at(-2)).toBe(`[2.38.0]: ${LINK_BASE}2.38.0`)
    expect(await read(root, "packages/core/src/version.ts")).toContain('"2.38.0"')
  })

  test("changes nothing when run twice for the same version", async () => {
    const root = await fixture()
    expect((await bump(root, "2.38.0")).exitCode).toBe(0)
    const once = await snapshot(root)

    expect((await bump(root, "2.38.0")).exitCode).toBe(0)

    expect(await snapshot(root)).toEqual(once)
  })

  // Each refusal is found before a file is written: the tree, Dockerfile label included, is left
  // byte for byte as it was, so a fix and a rerun is all it takes.
  const refusals: readonly {
    readonly name: string
    readonly arrange: (root: string) => Promise<void>
    readonly says: string
  }[] = [
    {
      name: "an unreleased.md that lost its title",
      arrange: (root) => write(root, "docs/changelog/unreleased.md", UNRELEASED_BODY),
      says: "docs/changelog/unreleased.md has no '# Unreleased' title",
    },
    {
      name: "an index with no Unreleased row to list the release under",
      arrange: async (root) => {
        const index = await read(root, "CHANGELOG.md")
        await write(root, "CHANGELOG.md", index.replace(/^- \[Unreleased\].*\n/m, ""))
      },
      says: "has no '- [Unreleased](docs/changelog/unreleased.md)' line",
    },
    {
      name: "a release file the index does not list",
      arrange: (root) => write(root, "docs/changelog/2.38.0.md", "# 2.38.0 — 2026-10-16\n"),
      says: "docs/changelog/2.38.0.md exists but CHANGELOG.md does not list it",
    },
    {
      name: "an index row whose release file is missing",
      arrange: async (root) => {
        const index = await read(root, "CHANGELOG.md")
        const row = "- [2.38.0](docs/changelog/2.38.0.md) — 2026-10-16\n"
        await write(root, "CHANGELOG.md", index.replace(/^(- \[Unreleased\].*\n)/m, `$1${row}`))
      },
      says: "lists docs/changelog/2.38.0.md, which does not exist",
    },
  ]

  for (const refusal of refusals) {
    test(`refuses ${refusal.name} and writes nothing`, async () => {
      const root = await fixture()
      await refusal.arrange(root)
      const before = await snapshot(root)

      const ran = await bump(root, "2.38.0")

      expect(ran.exitCode).toBe(1)
      expect(ran.output).toContain(refusal.says)
      expect(await snapshot(root)).toEqual(before)
      expect(await read(root, "Dockerfile")).toContain('image.version="2.37.9"')
    })
  }
})

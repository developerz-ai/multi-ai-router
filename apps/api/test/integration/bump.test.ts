import { afterAll, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises"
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

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await Bun.sleep(20)
  }
}

/**
 * Root (CAP_DAC_OVERRIDE) reads and writes through any file mode, so a test whose failure comes
 * from a mode (0444, 0000) proves nothing there and is skipped, saying why in its name.
 */
const ROOT = process.getuid?.() === 0
// Each case copies a whole fixture tree and runs two real shell scripts, so a loaded shard can
// exceed bun's 5 s default even with the offline flag set. Give every case in this file room.
const TEST_TIMEOUT_MS = 30_000
const permissionTest = (name: string, body: () => Promise<void>): void => {
  if (ROOT) test.skip(`${name} (skipped: running as root, file modes do not block it)`, body)
  else test(name, body, TEST_TIMEOUT_MS)
}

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
  await write(
    root,
    "bin/lib/semver.awk",
    await Bun.file(join(REPO_ROOT, "bin/lib/semver.awk")).text(),
  )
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

/** A command in the fixture tree; no git command ever runs against this repository. */
async function git(cwd: string, ...args: string[]): Promise<string> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  )
  const child = Bun.spawn(["git", "-C", cwd, ...args], { env, stdout: "pipe", stderr: "pipe" })
  const stdout = await new Response(child.stdout).text()
  const stderr = await new Response(child.stderr).text()
  if ((await child.exited) !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`)
  return stdout.trim()
}

async function bump(root: string, version: string): Promise<Ran> {
  const child = Bun.spawn([join(root, "bin/bump"), version], {
    cwd: root,
    // bin/verify-version reaches `git ls-remote --tags origin` unless this is set. In a fixture
    // tree there is no origin; the call blocks on the network and the test times out before the
    // script finishes. bin/check is the offline gate, and this is the suite's documented escape.
    env: { ...process.env, VERIFY_VERSION_OFFLINE: "1" },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  const exitCode = await child.exited
  return { output: stdout + stderr, exitCode }
}

async function read(root: string, path: string): Promise<string> {
  return Bun.file(join(root, path)).text()
}

/**
 * Worktree directories and file contents, excluding git metadata. Non-git fixtures use a
 * persistent checkout lock, which is excluded. `except` leaves out one unreadable file.
 */
async function snapshot(root: string, except?: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {}
  const gitDir = join(root, ".git")
  const checkoutLock = join(root, ".bump-lock")
  const hasGit = existsSync(gitDir)
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name)
    if (path === gitDir || path.startsWith(`${gitDir}/`)) continue
    if (!hasGit && (path === checkoutLock || path.startsWith(`${checkoutLock}/`))) continue
    if (entry.isDirectory()) {
      files[`${path}/`] = "directory"
    } else if (entry.isFile() && path !== (except && join(root, except))) {
      files[path] = await Bun.file(path).text()
    }
  }
  return files
}

describe("bin/bump", () => {
  test(
    "snapshot detects empty worktree directories but ignores git metadata",
    async () => {
      const root = await fixture()
      await mkdir(join(root, ".git"))
      const before = await snapshot(root)
      await write(root, ".git/metadata", "changed")
      expect(await snapshot(root)).toEqual(before)
      await mkdir(join(root, ".bump-lock"))
      expect(await snapshot(root)).not.toEqual(before)
    },
    TEST_TIMEOUT_MS,
  )

  test(
    "refuses a symlinked checkout lock without touching its target",
    async () => {
      const root = await fixture()
      const outside = await mkdtemp(join(tmpdir(), "bump-lock-target-"))
      dirs.push(outside)
      await write(outside, "lock", "keep me")
      await symlink(outside, join(root, ".bump-lock"))
      const ran = await bump(root, "2.38.0")
      expect(ran.exitCode).toBe(1)
      expect(ran.output).toContain("symlink")
      expect(await read(outside, "lock")).toBe("keep me")
    },
    TEST_TIMEOUT_MS,
  )

  for (const missing of [false, true]) {
    test(
      `passes ${missing ? "missing" : "empty"} workspaces to the version gate`,
      async () => {
        const root = await fixture()
        const manifest = JSON.parse(await read(root, "package.json"))
        if (missing) delete manifest.workspaces
        else manifest.workspaces = []
        await write(root, "package.json", `${JSON.stringify(manifest, null, 2)}\n`)
        const ran = await bump(root, "2.38.0")
        expect(ran.output).not.toContain("validated_workspaces")
        expect(ran.exitCode).toBe(1)
        expect(ran.output).toContain("found no workspace manifests")
      },
      TEST_TIMEOUT_MS,
    )
  }

  test(
    "refuses a workspace pattern that escapes the checkout, before staging or touching a file",
    async () => {
      const root = await fixture()
      const outside = await mkdtemp(join(tmpdir(), "router-bump-outside-workspace-"))
      dirs.push(outside)
      await write(outside, "package.json", '{"name":"outside","version":"9.9.9"}\n')
      const manifest = JSON.parse(await read(root, "package.json"))
      manifest.workspaces = ["apps/*", "../outside/*"]
      await write(root, "package.json", `${JSON.stringify(manifest, null, 2)}\n`)
      const before = await snapshot(root)
      const outsideBefore = await read(outside, "package.json")
      const stageBefore = new Set(
        (await readdir(tmpdir())).filter((name) => name.startsWith("bump.")),
      )

      const ran = await bump(root, "2.38.0")

      expect(ran.exitCode).toBe(1)
      expect(ran.output).toContain("workspace pattern escapes the checkout")
      expect(await snapshot(root)).toEqual(before)
      expect(await read(outside, "package.json")).toBe(outsideBefore)
      expect((await readdir(tmpdir())).filter((name) => name.startsWith("bump."))).toEqual([
        ...stageBefore,
      ])
    },
    TEST_TIMEOUT_MS,
  )

  test(
    "refuses a pattern that leaves the checkout and re-enters it",
    async () => {
      const root = await fixture()
      const manifest = JSON.parse(await read(root, "package.json"))
      manifest.workspaces = ["apps/*", "apps/../packages/*"]
      await write(root, "package.json", `${JSON.stringify(manifest, null, 2)}\n`)
      const before = await snapshot(root)

      const ran = await bump(root, "2.38.0")

      expect(ran.exitCode).toBe(1)
      expect(ran.output).toContain("workspace pattern escapes the checkout")
      expect(await snapshot(root)).toEqual(before)
    },
    TEST_TIMEOUT_MS,
  )

  test(
    "puts the lock in the git dir of a linked worktree, not in its checkout",
    async () => {
      const root = await fixture()
      await git(root, "init", "-q")
      await git(root, "config", "user.email", "bump-test@example.invalid")
      await git(root, "config", "user.name", "bump test")
      await git(root, "add", ".")
      await git(root, "commit", "-qm", "fixture")
      const worktree = join(root, "..", `${root.split("/").at(-1)}-linked`)
      dirs.push(worktree)
      await git(root, "worktree", "add", "-q", "-b", "bump-linked", worktree)
      // Untracked paths in the worktree are exactly what the old checkout-local lock left behind.
      const before = await git(worktree, "status", "--porcelain")
      expect(before).toBe("")

      const ran = await bump(worktree, "2.38.0")

      expect(ran.exitCode).toBe(0)
      expect(ran.output).toContain("2.38.0")
      const status = await git(worktree, "status", "--porcelain")
      expect(status).not.toContain(".bump-lock")
      expect(await read(worktree, "packages/core/src/version.ts")).toContain('"2.38.0"')
      const gitDir = await git(worktree, "rev-parse", "--absolute-git-dir")
      expect(gitDir).toContain(`${join(root, ".git", "worktrees")}/`)
      expect((await stat(join(gitDir, ".bump-lock"))).isDirectory()).toBe(true)
      expect(existsSync(join(worktree, ".bump-lock"))).toBe(false)
    },
    TEST_TIMEOUT_MS,
  )

  test(
    "two concurrent bumps are refused without clobbering the real winner",
    async () => {
      const root = await fixture()
      await git(root, "init", "-q")
      const foreign = await mkdtemp(join(tmpdir(), "bump-foreign-git-"))
      dirs.push(foreign)
      await git(foreign, "init", "-q")
      const control = await mkdtemp(join(tmpdir(), "bump-control-"))
      dirs.push(control)
      const script = await read(root, "bin/bump")
      await write(
        root,
        "bin/bump",
        script.replace(
          'cd "$repo"\n# Byte-identical',
          'touch "$CONTROL/ready"; while [ ! -f "$CONTROL/go" ]; do sleep 0.05; done\ncd "$repo"\n# Byte-identical',
        ),
      )
      const before = await snapshot(root)
      const winner = Bun.spawn([join(root, "bin/bump"), "2.38.0"], {
        cwd: root,
        stdout: "ignore",
        stderr: "ignore",
        env: {
          ...process.env,
          CONTROL: control,
          GIT_DIR: join(foreign, ".git"),
          GIT_WORK_TREE: root,
        },
      })
      try {
        await until(() => existsSync(join(control, "ready")), "winner before writeback")
        for (const version of ["2.38.1", "2.38.2"]) {
          const ran = await bump(root, version)
          expect(ran.exitCode).toBe(1)
          expect(ran.output).toContain("another bump is running")
          expect(await snapshot(root)).toEqual(before)
        }
        await writeFile(join(control, "go"), "go")
        expect(await winner.exited).toBe(0)
        expect(await read(root, "docs/changelog/2.38.0.md")).toContain(UNRELEASED_BODY)
        expect(await read(root, "CHANGELOG.md")).toContain("- [2.38.0](docs/changelog/2.38.0.md)")
      } finally {
        winner.kill()
        await winner.exited
      }
    },
    TEST_TIMEOUT_MS,
  )

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    test(
      `${signal} during writeback restores the tree and releases the lock`,
      async () => {
        const root = await fixture()
        await git(root, "init", "-q")
        await git(root, "config", "user.email", "bump-test@example.invalid")
        await git(root, "config", "user.name", "bump test")
        const control = await mkdtemp(join(tmpdir(), "bump-signal-"))
        dirs.push(control)
        const script = await read(root, "bin/bump")
        await write(
          root,
          "bin/bump",
          script.replace(
            'done_files="$done_files $file"',
            'if [ "$file" = "$changelog" ]; then touch "$CONTROL/ready"; while :; do sleep 0.05; done; fi\n  done_files="$done_files $file"',
          ),
        )
        // A clean status before the signal means any path reported afterwards is an artifact the
        // interrupted bump left in the worktree, not something this test set up. Commit the injected
        // script so the fixture's bin/bump is the one the second, unmodified bump runs from after
        // writeback below, and so no injected edit is mistaken for an artifact.
        await git(root, "add", ".")
        await git(root, "commit", "-qm", "fixture")
        expect(await git(root, "status", "--porcelain")).toBe("")
        const before = await snapshot(root)
        const child = Bun.spawn([join(root, "bin/bump"), "2.38.0"], {
          cwd: root,
          stdout: "ignore",
          stderr: "ignore",
          env: { ...process.env, CONTROL: control },
        })
        try {
          await until(
            () => existsSync(join(control, "ready")),
            "writeback after release and unreleased writes",
          )
          expect(await read(root, "docs/changelog/2.38.0.md")).toContain(UNRELEASED_BODY)
          expect(await read(root, "docs/changelog/unreleased.md")).toBe("# Unreleased\n")
          child.kill(signal)
          expect(await child.exited).not.toBe(0)
          // The snapshot catches empty directories that git status cannot report. The lock lives
          // in .git here, so the next bump must also acquire it and succeed.
          expect(await snapshot(root)).toEqual(before)
          expect(await git(root, "status", "--porcelain")).toBe("")
          expect(existsSync(join(root, "docs/changelog/2.38.0.md"))).toBe(false)
          // Undo the injected hang, then bump again in the same fixture. A lock left held by the
          // signalled process (or a lock.d token it failed to remove) would refuse this bump.
          await write(root, "bin/bump", script)
          const retry = await bump(root, "2.38.0")
          expect(retry.exitCode).toBe(0)
          expect(retry.output).not.toContain("another bump is running")
          expect(retry.output).toContain("2.38.0")
          expect(await read(root, "packages/core/src/version.ts")).toContain('"2.38.0"')
          expect(await read(root, "docs/changelog/2.38.0.md")).toContain(UNRELEASED_BODY)
        } finally {
          child.kill()
          await child.exited
        }
      },
      TEST_TIMEOUT_MS,
    )
  }

  test(
    "refuses an absolute workspace pattern without changing the tree",
    async () => {
      const root = await fixture()
      const absolute = await mkdtemp(join(tmpdir(), "router-bump-absolute-"))
      dirs.push(absolute)
      await write(absolute, "package.json", '{"name":"absolute","version":"9.9.9"}\n')
      const manifest = JSON.parse(await read(root, "package.json"))
      manifest.workspaces = [absolute]
      await write(root, "package.json", `${JSON.stringify(manifest, null, 2)}\n`)
      const before = await snapshot(root)

      const ran = await bump(root, "2.38.0")

      expect(ran.exitCode).toBe(1)
      expect(ran.output).toContain("workspace pattern escapes the checkout")
      expect(await snapshot(root)).toEqual(before)
      expect(await read(absolute, "package.json")).toContain('"9.9.9"')
    },
    TEST_TIMEOUT_MS,
  )

  test(
    "moves unreleased.md into the release's file and lists it in the index",
    async () => {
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
    },
    TEST_TIMEOUT_MS,
  )

  // Two invocations each pay shell and jq startup in a cloned tree; under a loaded shard that
  // exceeds bun's 5 s default even when the script succeeds. Give the two runs room.
  test(
    "changes nothing when run twice for the same version",
    async () => {
      const root = await fixture()
      expect((await bump(root, "2.38.0")).exitCode).toBe(0)
      const once = await snapshot(root)

      expect((await bump(root, "2.38.0")).exitCode).toBe(0)

      expect(await snapshot(root)).toEqual(once)
    },
    TEST_TIMEOUT_MS,
  )

  // 2.37.10 is cut from the 2.37 line after 2.38.0 shipped. Appended, its footer link followed
  // 2.38.0's and the gate refused the tree for links that do not ascend; listed under Unreleased,
  // its row sat above the newer release. A blank line after the Unreleased row once ended the scan
  // there, so the row went above 2.38.0 anyway.
  for (const layout of ["rows back to back", "a blank line after the Unreleased row"]) {
    test(
      `puts a maintenance release cut after a newer one in its semver place (${layout})`,
      async () => {
        const root = await fixture()
        const index = await read(root, "CHANGELOG.md")
        const unreleasedRow =
          '- [Unreleased](docs/changelog/unreleased.md) <a id="unreleased"></a>\n'
        await write(
          root,
          "CHANGELOG.md",
          index
            .replace(
              unreleasedRow,
              layout === "rows back to back" ? unreleasedRow : `${unreleasedRow}\n`,
            )
            .replace(
              "- [2.37.9]",
              "- [2.38.0](docs/changelog/2.38.0.md) — 2026-10-20 · [v2.38.0][2.38.0]\n- [2.37.9]",
            )
            .replace(
              `[2.37.9]: ${LINK_BASE}2.37.9\n`,
              `[2.37.9]: ${LINK_BASE}2.37.9\n[2.38.0]: ${LINK_BASE}2.38.0\n`,
            ),
        )
        await write(root, "docs/changelog/2.38.0.md", "# 2.38.0 — 2026-10-20\n\n- newer.\n")

        const ran = await bump(root, "2.37.10")

        expect(ran.exitCode).toBe(0)
        const lines = (await read(root, "CHANGELOG.md")).split("\n")
        const rows = lines.filter((line) => line.startsWith("- ["))
        expect(rows.map((row) => row.slice(3, row.indexOf("]")))).toEqual([
          "Unreleased",
          "2.38.0",
          "2.37.10",
          "2.37.9",
        ])
        const links = lines.filter((line) => line.startsWith("[2."))
        expect(links).toEqual([
          `[2.37.9]: ${LINK_BASE}2.37.9`,
          `[2.37.10]: ${LINK_BASE}2.37.10`,
          `[2.38.0]: ${LINK_BASE}2.38.0`,
        ])
      },
      TEST_TIMEOUT_MS,
    )
  }

  permissionTest("leaves an unchanged read-only file alone", async () => {
    // Nothing waiting: unreleased.md is already its bare title, so the bump leaves it as it is,
    // and a writeback that rewrote it anyway failed after the version had moved.
    const root = await fixture("# Unreleased\n")
    await chmod(join(root, "docs/changelog/unreleased.md"), 0o444)

    const ran = await bump(root, "2.38.0")

    expect(ran.exitCode).toBe(0)
    expect(await read(root, "packages/core/src/version.ts")).toContain('"2.38.0"')
  })

  permissionTest(
    "puts every written file back when a write fails, so the version never moves alone",
    async () => {
      // The Dockerfile label changes and cannot be written. The changelog files went first, so they
      // are put back; the tree, release file absent, is as it was.
      const root = await fixture()
      await chmod(join(root, "Dockerfile"), 0o444)
      const before = await snapshot(root)

      const ran = await bump(root, "2.38.0")

      expect(ran.exitCode).toBe(1)
      expect(ran.output).toContain("could not write Dockerfile")
      expect(await snapshot(root)).toEqual(before)
    },
  )

  permissionTest(
    "takes every backup before writing, so one it cannot take writes nothing",
    async () => {
      // An unreadable Dockerfile cannot be backed up. The backups come first, so the bump stops
      // before the changelog files, which are written ahead of the version files, are touched.
      const root = await fixture()
      await chmod(join(root, "Dockerfile"), 0o000)
      const before = await snapshot(root, "Dockerfile")

      const ran = await bump(root, "2.38.0")
      await chmod(join(root, "Dockerfile"), 0o644)

      expect(ran.exitCode).toBe(1)
      expect(ran.output).toContain("could not back up Dockerfile — nothing was written")
      expect(await snapshot(root, "Dockerfile")).toEqual(before)
      expect(await read(root, "Dockerfile")).toContain('image.version="2.37.9"')
    },
  )

  test(
    "refuses a symlinked docs directory and leaves what it points at alone",
    async () => {
      // A leaf check passes here: docs/changelog/unreleased.md is a regular file, reached through a
      // `docs` that lives outside the checkout. Every component is checked from the root down.
      const root = await fixture()
      const outside = await mkdtemp(join(tmpdir(), "router-bump-outside-"))
      dirs.push(outside)
      await rename(join(root, "docs"), join(outside, "docs"))
      await symlink(join(outside, "docs"), join(root, "docs"))
      const before = await snapshot(root)
      const outsideBefore = await snapshot(outside)

      const ran = await bump(root, "2.38.0")

      expect(ran.exitCode).toBe(1)
      expect(ran.output).toContain("docs is a symlink")
      expect(await snapshot(outside)).toEqual(outsideBefore)
      expect(await snapshot(root)).toEqual(before)
    },
    TEST_TIMEOUT_MS,
  )

  test(
    "refuses a symlinked unreleased.md and leaves its target alone",
    async () => {
      // Staging copies the link, and writing the staged copy would reset whatever it points at.
      const root = await fixture()
      const elsewhere = await mkdtemp(join(tmpdir(), "router-bump-target-"))
      dirs.push(elsewhere)
      const target = join(elsewhere, "notes.md")
      await writeFile(target, `# Unreleased\n${UNRELEASED_BODY}`)
      await rm(join(root, "docs/changelog/unreleased.md"))
      await symlink(target, join(root, "docs/changelog/unreleased.md"))
      const before = await snapshot(root)

      const ran = await bump(root, "2.38.0")

      expect(ran.exitCode).toBe(1)
      expect(ran.output).toContain("docs/changelog/unreleased.md is a symlink")
      expect(await Bun.file(target).text()).toBe(`# Unreleased\n${UNRELEASED_BODY}`)
      expect(await snapshot(root)).toEqual(before)
    },
    TEST_TIMEOUT_MS,
  )

  // Each refusal is found before a file is written: the tree, Dockerfile label included, is left
  // byte for byte as it was, so a fix and a rerun is all it takes. Refusals about an older release
  // come from bin/verify-version, run against a scratch copy of the bumped tree.
  const refusals: readonly {
    readonly name: string
    readonly arrange: (root: string) => Promise<void>
    readonly says: string
  }[] = [
    {
      name: "an index row for an older release whose file is missing",
      arrange: (root) => rm(join(root, "docs/changelog/2.37.9.md")),
      says: "docs/changelog/2.37.9.md, which is missing",
    },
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
    test(
      `refuses ${refusal.name} and writes nothing`,
      async () => {
        const root = await fixture()
        await refusal.arrange(root)
        const before = await snapshot(root)

        const ran = await bump(root, "2.38.0")

        expect(ran.exitCode).toBe(1)
        expect(ran.output).toContain(refusal.says)
        expect(await snapshot(root)).toEqual(before)
        expect(await read(root, "Dockerfile")).toContain('image.version="2.37.9"')
      },
      TEST_TIMEOUT_MS,
    )
  }
})

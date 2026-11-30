import { afterAll, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { VERSION } from "@multi-ai-router/core"

/**
 * Proves `bin/verify-version` is a gate and not a formality.
 *
 * It is the only thing that compares the tag *name* to the tree. `release.yml`'s gate requires
 * main's CI — including the drift test that holds `VERSION` and the manifests together
 * (`packages/core/test/unit/version.test.ts`) — but no test can know which tag will be pushed:
 * cut `v1.0.1` from a tree where only the manifests moved and you
 * publish an image whose `/healthz`, `router_build_info`, boot log and console footer all say
 * `1.0.0`. The check this replaced compared the tag to the root `package.json` and would have
 * waved that through, which is the case asserted below by name.
 *
 * Real subprocesses against fixture trees on disk, for the same reason the database gate is tested
 * that way: the artifact under test is a shell script, and no in-process stand-in runs it.
 */

const REPO_ROOT = resolve(import.meta.dir, "../../../..")
const SCRIPT = join(REPO_ROOT, "bin/verify-version")

const dirs: string[] = []

afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
})

interface Tree {
  /** The `VERSION` constant in `packages/core/src/version.ts`. */
  readonly constant: string
  /** Manifest version by path, root first. Anything omitted matches `constant`. */
  readonly manifests?: Readonly<Record<string, string>>
  /** Extra workspace members, discovered by the globs rather than named by the script. */
  readonly extraMembers?: readonly string[]
  /** The image's `org.opencontainers.image.version` label. Omitted matches `constant`. */
  readonly label?: string
  /** Omit the Dockerfile entirely — the gate must refuse rather than skip. */
  readonly noDockerfile?: boolean
  /** Full override for the changelog. Omitted writes one that satisfies the gate. */
  readonly changelog?: Changelog
  /**
   * The release tags `origin` serves, as versions without the `v`. Omitted tags one per footer
   * link, so the existence check passes and the fixtures above it test what they always tested.
   */
  readonly tags?: readonly string[]
  /** Point `origin` at a path that is not a repository: the tag listing fails, the gate must refuse. */
  readonly unreachableOrigin?: boolean
}

const BASE_MEMBERS = ["apps/api", "apps/web", "packages/core", "packages/db"] as const

/** `CHANGELOG.md` (the index) and the files under `docs/changelog/` it lists, by path. */
interface Changelog {
  readonly index: string
  readonly files: Readonly<Record<string, string>>
}

const LINK_BASE = "https://github.com/developerz-ai/multi-ai-router/releases/tag/v"

/**
 * An index listing `releases` newest first, each the text after `- [X.Y.Z](…)`'s link up to the
 * version (`"2.37.7 — 2026-10-16"`), one file per release opening with that same text, an empty
 * unreleased.md, and one footer link per entry of `links`, in the order given. A release with a
 * footer link shows it on its row as `[vX.Y.Z][X.Y.Z]`, the way bin/bump writes it.
 */
function changelog(releases: readonly string[], links: readonly string[]): Changelog {
  const files: Record<string, string> = { "docs/changelog/unreleased.md": "# Unreleased\n" }
  const entries = releases.map((release) => {
    const [version = ""] = release.split(" ", 1)
    const rest = release.slice(version.length)
    files[`docs/changelog/${version}.md`] = `# ${release}\n\n- ${version} shipped.\n`
    const link = links.includes(version) ? ` · [v${version}][${version}]` : ""
    return `- [${version}](docs/changelog/${version}.md)${rest}${link}`
  })
  const index = [
    "# Changelog",
    "",
    "- [Unreleased](docs/changelog/unreleased.md)",
    ...entries,
    "",
    ...links.map((version) => `[${version}]: ${LINK_BASE}${version}`),
    "",
  ].join("\n")
  return { index, files }
}

/** A changelog that satisfies the gate: `version` is listed, has its file and its footer link. */
function defaultChangelog(version: string): Changelog {
  return changelog([`${version} — 2026-01-01`], [version])
}

async function write(root: string, path: string, contents: string): Promise<void> {
  const file = join(root, path)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, contents)
}

/** A miniature of this repo: the same workspace globs, one manifest per member, one constant. */
async function fixture(tree: Tree): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "router-verify-version-"))
  dirs.push(root)

  const members = [...BASE_MEMBERS, ...(tree.extraMembers ?? [])]
  const versionOf = (path: string): string => tree.manifests?.[path] ?? tree.constant

  await write(
    root,
    "package.json",
    JSON.stringify({
      name: "multi-ai-router",
      version: versionOf("package.json"),
      workspaces: ["apps/*", "packages/*"],
    }),
  )
  for (const member of members) {
    const path = `${member}/package.json`
    await write(root, path, JSON.stringify({ name: member, version: versionOf(path) }))
  }
  await write(
    root,
    "packages/core/src/version.ts",
    `/** doc comment quoting 9.9.9, which must not be matched */\nexport const VERSION = "${tree.constant}"\n`,
  )
  if (!tree.noDockerfile) {
    await write(
      root,
      "Dockerfile",
      [
        "FROM scratch",
        `LABEL org.opencontainers.image.licenses="MIT" \\`,
        `      org.opencontainers.image.version="${tree.label ?? tree.constant}"`,
        "",
      ].join("\n"),
    )
  }
  const log = tree.changelog ?? defaultChangelog(tree.constant)
  await write(root, "CHANGELOG.md", log.index)
  for (const [path, contents] of Object.entries(log.files)) await write(root, path, contents)
  // The script resolves its own location, so it has to live where it would really live.
  await write(root, "bin/verify-version", await Bun.file(SCRIPT).text())
  await write(
    root,
    "bin/lib/semver.awk",
    await Bun.file(join(REPO_ROOT, "bin/lib/semver.awk")).text(),
  )
  await Bun.$`chmod +x ${join(root, "bin/verify-version")}`.quiet()

  // The gate reads the release tags from `origin`, so the fixture is a repository whose `origin`
  // is itself, holding one tag per footer link unless the test says otherwise.
  const linked = [
    ...log.index.matchAll(
      /^\[([^\]]+)\]: https:\/\/github\.com\/developerz-ai\/multi-ai-router\/releases\/tag\/v/gm,
    ),
  ].map((match) => match[1])
  await Bun.$`git init -q ${root}`.quiet()
  await Bun.$`git -C ${root} -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m fixture`.quiet()
  // Deduplicated (a fixture may link a version twice), and a name git cannot hold as a tag (a
  // malformed version a test feeds the gate on purpose) is simply not tagged.
  for (const tag of new Set(tree.tags ?? linked)) {
    const valid = await Bun.$`git check-ref-format ${`refs/tags/v${tag}`}`.quiet().nothrow()
    if (valid.exitCode === 0) await Bun.$`git -C ${root} -c tag.gpgSign=false tag v${tag}`.quiet()
  }
  const origin = tree.unreachableOrigin ? join(root, "no-such-remote") : root
  await Bun.$`git -C ${root} remote add origin ${origin}`.quiet()
  return root
}

interface Ran {
  readonly output: string
  readonly exitCode: number
}

async function verify(root: string, ...args: string[]): Promise<Ran> {
  return verifyWith({}, root, ...args)
}

async function verifyWith(
  env: Readonly<Record<string, string>>,
  root: string,
  ...args: string[]
): Promise<Ran> {
  const child = Bun.spawn([join(root, "bin/verify-version"), ...args], {
    cwd: root,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { output: stdout + stderr, exitCode: await child.exited }
}

describe("bin/verify-version", () => {
  test("passes on this repo, for its own version, tagged and untagged", async () => {
    // The assertion that matters most: whatever the fixtures below prove, the gate has to be
    // green on the tree it actually guards, or the next tag push fails for the wrong reason.
    // Offline, because `bin/check` is the offline gate: the tag-existence check needs origin,
    // so it is skipped here (out loud, asserted below) and proven on the fixtures instead.
    const offline = { VERIFY_VERSION_OFFLINE: "1" }
    const untagged = await verifyWith(offline, REPO_ROOT)
    expect(untagged.exitCode).toBe(0)
    expect(untagged.output).toContain("not checked against the tags on origin")
    expect((await verifyWith(offline, REPO_ROOT, `v${VERSION}`)).exitCode).toBe(0)
  })

  test("never skips the tag-existence check in the release workflow", async () => {
    // The offline switch is for the test suite only. The release gate must always check.
    const workflow = await Bun.file(join(REPO_ROOT, ".github/workflows/release.yml")).text()
    expect(workflow).toContain("bin/verify-version")
    expect(workflow).not.toContain("VERIFY_VERSION_OFFLINE")
  })

  test("skips only the tag-existence check offline, and says so", async () => {
    const root = await fixture({
      constant: "2.37.7",
      changelog: changelog(["2.37.7 — 2026-10-16", "2.37.6 — 2026-10-15"], ["2.37.6", "2.37.7"]),
      tags: ["2.37.7"],
    })

    const ran = await verifyWith({ VERIFY_VERSION_OFFLINE: "1" }, root)

    expect(ran.exitCode).toBe(0)
    expect(ran.output).toContain("not checked against the tags on origin")
  })

  test("still refuses every other failure offline", async () => {
    // The switch skips the tag lookup and nothing else: a manifest that disagrees with the
    // source, a footer link out of order and a tag that is not the version all still refuse.
    const offline = { VERIFY_VERSION_OFFLINE: "1" }
    const drifted = await fixture({
      constant: "2.38.0",
      manifests: { "apps/api/package.json": "2.37.9" },
    })
    const disordered = await fixture({
      constant: "2.37.7",
      changelog: changelog(["2.37.7 — 2026-10-16", "2.37.6 — 2026-10-15"], ["2.37.7", "2.37.6"]),
    })

    expect((await verifyWith(offline, drifted)).exitCode).toBe(1)
    expect((await verifyWith(offline, disordered)).exitCode).toBe(1)
    expect(
      (await verifyWith(offline, await fixture({ constant: "2.38.0" }), "v2.38.1")).exitCode,
    ).toBe(1)
  })

  test("refuses a tag that does not name the version the code reports", async () => {
    const root = await fixture({ constant: "1.0.0" })

    const ran = await verify(root, "v1.0.1")

    expect(ran.exitCode).toBe(1)
    expect(ran.output).toContain("v1.0.1")
    expect(ran.output).toContain("1.0.0")
  })

  test("refuses the tag the old package.json-only check would have published", async () => {
    // Every manifest bumped, the constant forgotten. `jq -r .version package.json` agrees with the
    // tag and the image ships reporting the previous version from five surfaces at once.
    const root = await fixture({
      constant: "1.0.0",
      manifests: {
        "package.json": "1.0.1",
        "apps/api/package.json": "1.0.1",
        "apps/web/package.json": "1.0.1",
        "packages/core/package.json": "1.0.1",
        "packages/db/package.json": "1.0.1",
      },
    })

    const ran = await verify(root, "v1.0.1")

    expect(ran.exitCode).toBe(1)
    expect(ran.output).toContain("packages/core/src/version.ts")
  })

  test("names the one manifest that drifted, not just that something did", async () => {
    const root = await fixture({
      constant: "1.0.0",
      manifests: { "apps/web/package.json": "0.9.0" },
    })

    const ran = await verify(root, "v1.0.0")

    expect(ran.exitCode).toBe(1)
    expect(ran.output).toContain("apps/web/package.json")
    expect(ran.output).toContain("0.9.0")
  })

  test("covers a workspace member nobody remembered to add to the list", async () => {
    // Members come from the `workspaces` globs, so a package added tomorrow is gated today.
    const root = await fixture({
      constant: "1.0.0",
      extraMembers: ["packages/telemetry"],
      manifests: { "packages/telemetry/package.json": "0.1.0" },
    })

    const ran = await verify(root, "v1.0.0")

    expect(ran.exitCode).toBe(1)
    expect(ran.output).toContain("packages/telemetry/package.json")
  })

  test("accepts a pre-release tag when the code calls itself that pre-release", async () => {
    // docs/RELEASING.md#pre-releases: an rc is a real tag with a real image. Its router has to say
    // it is an rc — `1.3.0` on an rc build is the impersonation this gate exists to stop.
    const root = await fixture({ constant: "1.3.0-rc.1" })

    expect((await verify(root, "v1.3.0-rc.1")).exitCode).toBe(0)
    expect((await verify(root, "v1.3.0")).exitCode).toBe(1)
  })

  test("refuses the unreleased placeholder even when everything agrees on it", async () => {
    const root = await fixture({ constant: "0.0.0" })

    const ran = await verify(root, "v0.0.0")

    expect(ran.exitCode).toBe(1)
    expect(ran.output).toContain("0.0.0")
  })

  test("refuses an image label that disagrees with the version the code reports", async () => {
    // `docker inspect` answers with the label, without running the container, so an image whose
    // label says one thing and whose /healthz says another is a provenance trap. release.yml
    // overrides the label with the tag's semver, which is why the drift only ever surfaces on the
    // local build nobody checks — and why the gate has to catch it before the tag builds.
    const root = await fixture({ constant: "1.0.0", label: "0.9.0" })

    const ran = await verify(root, "v1.0.0")

    expect(ran.exitCode).toBe(1)
    expect(ran.output).toContain("Dockerfile")
    expect(ran.output).toContain("0.9.0")
  })

  test("refuses a Dockerfile carrying no version label at all", async () => {
    const root = await fixture({ constant: "1.0.0", noDockerfile: true })
    await write(root, "Dockerfile", 'FROM scratch\nLABEL org.opencontainers.image.licenses="MIT"\n')

    const ran = await verify(root, "v1.0.0")

    expect(ran.exitCode).toBe(1)
    expect(ran.output).toContain("org.opencontainers.image.version")
  })

  test("refuses a missing Dockerfile rather than skipping the label check", async () => {
    // A gate that waves through the absent file reports a pass it did not earn — the same
    // silent-skip trapdoor removed from the database gate.
    const root = await fixture({ constant: "1.0.0", noDockerfile: true })

    const ran = await verify(root, "v1.0.0")

    expect(ran.exitCode).toBe(1)
    expect(ran.output).toContain("Dockerfile")
  })

  test("refuses sections inside the linked era that lost their footer link", async () => {
    // The 2.37.0–2.37.4 gap this gate was added for (#265): sections and tags shipped, the
    // footer links never went in, and nothing noticed for five releases. The headings below
    // 2.37.5 sit above the linked era's floor, so each must carry a link.
    const root = await fixture({
      constant: "2.37.7",
      changelog: changelog(
        ["2.37.7 — 2026-10-16", "2.37.6 — 2026-10-15", "2.37.4 — 2026-10-15"],
        ["2.37.5", "2.37.6", "2.37.7"],
      ),
    })

    const ran = await verify(root)

    expect(ran.exitCode).toBe(1)
    expect(ran.output).toContain("2.37.4")
  })

  test("refuses a footer link whose release was never tagged", async () => {
    // Eight links on the real changelog passed "present and ascending" and 404'd, because those
    // versions were superseded before a tag was cut (#399). Presence is not existence.
    const root = await fixture({
      constant: "2.37.7",
      changelog: changelog(["2.37.7 — 2026-10-16", "2.37.6 — 2026-10-15"], ["2.37.6", "2.37.7"]),
      tags: ["2.37.7"],
    })

    const ran = await verify(root)

    expect(ran.exitCode).toBe(1)
    expect(ran.output).toContain("never tagged: 2.37.6")
  })

  test("accepts a superseded version marked never tagged in the index, with no footer link", async () => {
    // The remedy the refusal names: the section stays as history, outside the linked-section rule.
    const root = await fixture({
      constant: "2.37.7",
      changelog: changelog(
        [
          "2.37.7 — 2026-10-16",
          "2.37.6 — 2026-10-15 (never tagged; first released in [v2.37.7](https://github.com/developerz-ai/multi-ai-router/releases/tag/v2.37.7))",
        ],
        ["2.37.7"],
      ),
      tags: ["2.37.7"],
    })

    expect((await verify(root)).exitCode).toBe(0)
  })

  test("lets the version being released through before its tag exists", async () => {
    // Run by hand to vet the tree before the tag is pushed: its own link cannot resolve yet.
    const root = await fixture({ constant: "2.38.0", tags: [] })

    expect((await verify(root)).exitCode).toBe(0)
    expect((await verify(root, "v2.38.0")).exitCode).toBe(0)
  })

  test("refuses when the release tags cannot be listed, instead of passing", async () => {
    const root = await fixture({ constant: "2.38.0", unreachableOrigin: true })

    const ran = await verify(root)

    expect(ran.exitCode).toBe(1)
    expect(ran.output).toContain("could not list the release tags on origin")
  })

  test("refuses a second footer link for a section that already has one", async () => {
    // "Exactly one" is the invariant — a duplicated link reads as a section whose link moved
    // and left a stale copy behind.
    const root = await fixture({
      constant: "2.37.7",
      changelog: changelog(["2.37.7 — 2026-10-16"], ["2.37.7", "2.37.7"]),
    })

    const ran = await verify(root)

    expect(ran.exitCode).toBe(1)
    expect(ran.output).toContain("2.37.7")
  })

  test("refuses footer links that do not ascend", async () => {
    const root = await fixture({
      constant: "2.37.7",
      changelog: changelog(["2.37.7 — 2026-10-16"], ["2.37.7", "2.37.6"]),
    })

    const ran = await verify(root)

    expect(ran.exitCode).toBe(1)
    expect(ran.output).toContain("ascend")
    expect(ran.output).toContain("2.37.6")
  })

  test("accepts an rc footer link ascending into its final release", async () => {
    // The docs/RELEASING.md rc re-spin flow: the candidate ships, the final supersedes it, and the
    // footer records both. Ascending order is semver precedence, so X.Y.Z-rc.N comes before X.Y.Z
    // (#267) — a numeric-triple-only comparison reads that pair as equal and refuses it.
    const root = await fixture({
      constant: "2.40.0",
      changelog: changelog(
        ["2.40.0 — 2026-10-16", "2.40.0-rc.1 — 2026-10-15"],
        ["2.40.0-rc.1", "2.40.0"],
      ),
    })

    expect((await verify(root)).exitCode).toBe(0)
  })

  test("refuses a final release footer link placed before its rc", async () => {
    // Semver precedence cuts both ways: 2.40.0-rc.1 < 2.40.0, so in an ascending list the final
    // can never precede the candidate it superseded.
    const root = await fixture({
      constant: "2.40.0",
      changelog: changelog(
        ["2.40.0 — 2026-10-16", "2.40.0-rc.1 — 2026-10-15"],
        ["2.40.0", "2.40.0-rc.1"],
      ),
    })

    const ran = await verify(root)

    expect(ran.exitCode).toBe(1)
    expect(ran.output).toContain("ascend")
    expect(ran.output).toContain("2.40.0-rc.1")
  })

  test("accepts consecutive rc footer links in ascending order", async () => {
    // A second re-spin: precedence is per identifier (semver §11.4), not just pre-release versus
    // final, so rc.1 → rc.2 ascends and rc.2 → rc.1 does not.
    const rcChangelog = (first: string, second: string): Changelog =>
      changelog([`${second} — 2026-10-16`, `${first} — 2026-10-15`], [first, second])

    const ascending = await fixture({
      constant: "2.40.0-rc.2",
      changelog: rcChangelog("2.40.0-rc.1", "2.40.0-rc.2"),
    })
    expect((await verify(ascending)).exitCode).toBe(0)

    const descending = await fixture({
      constant: "2.40.0-rc.2",
      changelog: rcChangelog("2.40.0-rc.2", "2.40.0-rc.1"),
    })
    expect((await verify(descending)).exitCode).toBe(1)
  })

  test("accepts unlinked sections below the linked era's floor as history", async () => {
    // Sections older than 2.25.0 predate the linked-footer convention and mostly have no
    // links; the gate must not demand a retro-linking of the whole history to fix one gap.
    const root = await fixture({
      constant: "2.30.0",
      changelog: changelog(["2.30.0 — 2026-10-15", "2.0.0 — 2026-09-01"], ["2.30.0"]),
    })

    expect((await verify(root)).exitCode).toBe(0)
  })

  test("refuses a missing CHANGELOG.md rather than skipping the link check", async () => {
    const root = await fixture({ constant: "1.0.0" })
    await rm(join(root, "CHANGELOG.md"))

    const ran = await verify(root, "v1.0.0")

    expect(ran.exitCode).toBe(1)
    expect(ran.output).toContain("CHANGELOG.md")
  })

  test("refuses an index that does not list the version the code reports", async () => {
    // The release's entries exist nowhere a reader can reach from CHANGELOG.md: bin/bump lists
    // the file it moves unreleased.md into, so a tree without that line was bumped by hand.
    const root = await fixture({
      constant: "2.37.7",
      changelog: changelog(["2.37.6 — 2026-10-15"], ["2.37.6"]),
    })

    const ran = await verify(root)

    expect(ran.exitCode).toBe(1)
    expect(ran.output).toContain("lists no docs/changelog/2.37.7.md")
  })

  test("refuses an index line whose release file is missing", async () => {
    const root = await fixture({ constant: "2.38.0" })
    await rm(join(root, "docs/changelog/2.38.0.md"))

    const ran = await verify(root)

    expect(ran.exitCode).toBe(1)
    expect(ran.output).toContain("docs/changelog/2.38.0.md, which is missing")
  })

  test("refuses a release file that opens with another version", async () => {
    const root = await fixture({ constant: "2.38.0" })
    await write(root, "docs/changelog/2.38.0.md", "# 2.37.9 — 2026-01-01\n\n- copied.\n")

    const ran = await verify(root)

    expect(ran.exitCode).toBe(1)
    expect(ran.output).toContain("must open with `# 2.38.0")
  })

  test("refuses a release file the index does not list", async () => {
    // A file on disk with no index line is a release nobody browsing the changelog will find.
    const root = await fixture({ constant: "2.38.0" })
    await write(root, "docs/changelog/2.37.9.md", "# 2.37.9 — 2026-01-01\n\n- orphaned.\n")

    const ran = await verify(root)

    expect(ran.exitCode).toBe(1)
    expect(ran.output).toContain("does not list: docs/changelog/2.37.9.md")
  })

  test("refuses an index that lists a release twice", async () => {
    const twice = changelog(["2.38.0 — 2026-01-01"], ["2.38.0"])
    const line = "- [2.38.0](docs/changelog/2.38.0.md) — 2026-01-01"
    const root = await fixture({
      constant: "2.38.0",
      changelog: { ...twice, index: twice.index.replace(line, `${line}\n${line}`) },
    })

    const ran = await verify(root)

    expect(ran.exitCode).toBe(1)
    expect(ran.output).toContain("more than once: 2.38.0")
  })

  test("refuses a row that hides its release's footer link, and a row pointing at none", async () => {
    // The footer definition is what the release gate checks against origin; a row that stops
    // showing it leaves readers without the release page, and a reference with no definition
    // renders as literal brackets.
    const hidden = await fixture({ constant: "2.38.0" })
    const index = await Bun.file(join(hidden, "CHANGELOG.md")).text()
    await write(hidden, "CHANGELOG.md", index.replace(" · [v2.38.0][2.38.0]", ""))
    const dangling = await fixture({
      constant: "2.38.0",
      changelog: changelog(["2.38.0 — 2026-01-01", "2.0.0 — 2025-12-01"], ["2.38.0"]),
    })
    const danglingIndex = await Bun.file(join(dangling, "CHANGELOG.md")).text()
    await write(
      dangling,
      "CHANGELOG.md",
      danglingIndex.replace("— 2025-12-01", "— 2025-12-01 · [v2.0.0][2.0.0]"),
    )

    const hiddenRan = await verify(hidden)
    const danglingRan = await verify(dangling)

    expect(hiddenRan.exitCode).toBe(1)
    expect(hiddenRan.output).toContain("rows and footer links disagree: 2.38.0")
    expect(danglingRan.exitCode).toBe(1)
    expect(danglingRan.output).toContain("rows and footer links disagree: 2.0.0")
  })

  test("refuses index rows out of newest-first order", async () => {
    // Footer links ascending says nothing about the rows: a maintenance release listed above the
    // newer release it follows reads as the latest one.
    const swapped = await fixture({
      constant: "2.38.0",
      changelog: changelog(["2.37.10 — 2026-10-21", "2.38.0 — 2026-10-20"], ["2.37.10", "2.38.0"]),
    })
    const log = changelog(["2.38.0 — 2026-10-20"], ["2.38.0"])
    const unreleasedRow = "- [Unreleased](docs/changelog/unreleased.md)\n"
    const releaseRow = "- [2.38.0](docs/changelog/2.38.0.md) — 2026-10-20 · [v2.38.0][2.38.0]\n"
    const below = await fixture({
      constant: "2.38.0",
      changelog: {
        ...log,
        index: log.index.replace(`${unreleasedRow}${releaseRow}`, `${releaseRow}${unreleasedRow}`),
      },
    })

    const swappedRan = await verify(swapped)
    const belowRan = await verify(below)

    expect(swappedRan.exitCode).toBe(1)
    expect(swappedRan.output).toContain("found 2.37.10 above 2.38.0")
    expect(belowRan.exitCode).toBe(1)
    expect(belowRan.output).toContain("found 2.38.0 above Unreleased")
  })

  test("refuses an unreleased.md without the title bin/bump releases from", async () => {
    const root = await fixture({ constant: "2.38.0" })
    await write(root, "docs/changelog/unreleased.md", "### Added\n\n- untitled.\n")

    const ran = await verify(root)

    expect(ran.exitCode).toBe(1)
    expect(ran.output).toContain("unreleased.md must open with `# Unreleased`")
  })

  test("accepts rows ending in the anchor that keeps a pre-split fragment working", async () => {
    const root = await fixture({ constant: "2.38.0" })
    const index = await Bun.file(join(root, "CHANGELOG.md")).text()
    await write(
      root,
      "CHANGELOG.md",
      index
        .replace(
          "(docs/changelog/unreleased.md)",
          '(docs/changelog/unreleased.md) <a id="unreleased"></a>',
        )
        .replace("[v2.38.0][2.38.0]", '[v2.38.0][2.38.0] <a id="2380--2026-01-01"></a>'),
    )

    expect((await verify(root)).exitCode).toBe(0)
  })

  test("refuses a tree with nowhere to write the next entries", async () => {
    // docs/changelog/unreleased.md is where every PR writes; missing, or missing from the index,
    // the next entry lands somewhere the next bin/bump never reads.
    const noFile = await fixture({ constant: "2.38.0" })
    await rm(join(noFile, "docs/changelog/unreleased.md"))
    const noLine = await fixture({ constant: "2.38.0" })
    const index = await Bun.file(join(noLine, "CHANGELOG.md")).text()
    await write(
      noLine,
      "CHANGELOG.md",
      index.replace("- [Unreleased](docs/changelog/unreleased.md)\n", ""),
    )

    const missingFile = await verify(noFile)
    const missingLine = await verify(noLine)

    expect(missingFile.exitCode).toBe(1)
    expect(missingFile.output).toContain("docs/changelog/unreleased.md is missing")
    expect(missingLine.exitCode).toBe(1)
    expect(missingLine.output).toContain("does not list docs/changelog/unreleased.md")
  })

  test("refuses to pass by finding nothing — an empty sweep is not agreement", async () => {
    // Every manifest agreed because none were discovered is the one failure a gate like this
    // reports as a pass. The globs come out of package.json, so a typo there is enough.
    const root = await fixture({ constant: "1.0.0" })
    await write(root, "package.json", JSON.stringify({ version: "1.0.0", workspaces: ["nope/*"] }))

    const ran = await verify(root, "v1.0.0")

    expect(ran.exitCode).toBe(1)
    expect(ran.output).toContain("no workspace manifests")
  })

  test("refuses a version that only looks like semver", async () => {
    // The shell-glob check this replaced asked which characters appeared and never how they were
    // arranged, so each of these reached the manifest comparison and, agreeing with itself,
    // passed — and a malformed version that passes the gate becomes a tag and an image name.
    for (const malformed of ["01.0.0", "1.0.0-01", "1.0.0-rc..1", "1.0.0-"]) {
      const root = await fixture({ constant: malformed })

      const ran = await verify(root, `v${malformed}`)

      expect(ran.exitCode).toBe(1)
      expect(ran.output).toContain("semver")
    }
  })

  test("refuses a version no container tag could carry", async () => {
    // `+` is legal semver and illegal in an image tag: the release would build and then be
    // unnameable. Better to fail on the tag push than halfway through the pipeline.
    const root = await fixture({ constant: "1.0.0+deadbee" })

    expect((await verify(root, "v1.0.0+deadbee")).exitCode).toBe(1)
  })

  test("passes a tree that agrees with itself, with and without a tag", async () => {
    const root = await fixture({ constant: "2.1.0" })

    expect((await verify(root)).exitCode).toBe(0)
    expect((await verify(root, "v2.1.0")).exitCode).toBe(0)
  })
})

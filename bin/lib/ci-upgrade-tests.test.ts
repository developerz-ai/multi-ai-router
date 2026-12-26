import { afterEach, describe, expect, test } from "bun:test"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { realUpgrades } from "../../apps/api/test/support/upgrade-lock"

/** `bin/ci-upgrade-tests`, run in a real merge commit: it may skip only what it can prove. */

const ROOT = fileURLToPath(new URL("../../", import.meta.url))
const SCRIPT = "bin/ci-upgrade-tests"

const trees: string[] = []
afterEach(() => {
  for (const tree of trees.splice(0)) rmSync(tree, { recursive: true, force: true })
})

function git(dir: string, ...args: string[]): void {
  const run = Bun.spawnSync(
    [
      "git",
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    { cwd: dir, stderr: "pipe" },
  )
  if (!run.success) throw new Error(`git ${args[0]}: ${run.stderr.toString()}`)
}

function write(dir: string, path: string, text: string): void {
  mkdirSync(dirname(join(dir, path)), { recursive: true })
  writeFileSync(join(dir, path), text)
}

/** A repository whose HEAD merges a branch that did `change`, as GitHub checks out a pull request. */
function verdict(change: (dir: string) => void, merge = true): { out: string; env: string } {
  const dir = mkdtempSync(join(tmpdir(), "ci-upgrade-tests-"))
  trees.push(dir)
  mkdirSync(join(dir, "bin"))
  copyFileSync(join(ROOT, SCRIPT), join(dir, SCRIPT))
  write(dir, "bin/pg-upgrade-18-to-19", "old")
  git(dir, "init", "-q", "-b", "main")
  git(dir, "add", "-A")
  git(dir, "commit", "-qm", "base")
  git(dir, "checkout", "-qb", "change")
  change(dir)
  git(dir, "add", "-A")
  git(dir, "commit", "-qm", "change", "--allow-empty")
  if (merge) {
    git(dir, "checkout", "-q", "main")
    git(dir, "merge", "-q", "--no-ff", "-m", "merge", "change")
  }
  const env = join(dir, "github-env")
  const run = Bun.spawnSync(["bash", join(dir, SCRIPT)], {
    env: { ...process.env, GITHUB_ENV: env },
  })
  expect(run.exitCode).toBe(0)
  return { out: run.stdout.toString(), env: existsSync(env) ? readFileSync(env, "utf8") : "" }
}

const touching =
  (...paths: string[]) =>
  (dir: string) => {
    for (const path of paths) write(dir, path, "changed")
  }

describe("bin/ci-upgrade-tests", () => {
  test("skips for application code, its tests, prose, dependencies and the router's image", () => {
    const run = verdict(
      touching(
        "apps/api/src/index.ts",
        "packages/db/test/unit/a.test.ts",
        "docs/a.md",
        "README.md",
        "apps/api/CLAUDE.md",
        ".env.example",
        "Dockerfile",
        "bun.lock",
        "package.json",
        "apps/api/package.json",
      ),
    )
    expect(run.out).toStartWith("skip")
    expect(run.env).toBe("PG_UPGRADE_REAL=0\n")
  })

  test.each([
    "bin/pg-upgrade-18-to-19",
    "bin/test",
    "docker-compose.yml",
    "docker-compose.dev.yml",
    "apps/api/test/integration/pg-upgrade-real-16.test.ts",
    "apps/api/test/support/upgrade-lock.ts",
    ".github/workflows/ci.yml",
    ".bun-version",
    "bunfig.toml",
    "a-new-directory/file.ts",
  ])("runs when %s changed, whatever else did", (path) => {
    const run = verdict(touching("apps/api/src/index.ts", path))
    expect(run.out).toBe(`run: ${path} changed\n`)
    expect(run.env).toBe("")
  })

  test("runs when a file was moved out of its reach", () => {
    const run = verdict((dir) => {
      mkdirSync(join(dir, "docs"))
      git(dir, "mv", "bin/pg-upgrade-18-to-19", "docs/old-script")
    })
    expect(run.out).toBe("run: bin/pg-upgrade-18-to-19 changed\n")
  })

  test("runs when there is nothing to compare: no merge commit, or an empty change", () => {
    expect(verdict(touching("docs/a.md"), false).out).toStartWith("run: HEAD is not")
    expect(verdict(() => {}).out).toBe("run: no changed file found\n")
  })

  test.each([
    ["CI", { CI: "true" }, true],
    ["CI, on a pull request that skips them", { CI: "true", PG_UPGRADE_REAL: "0" }, false],
    ["a laptop", {}, false],
    ["a laptop that asks for them", { PG_UPGRADE_REAL: "1" }, true],
  ])("the tests read the answer: %s", (_, env, runs) => {
    expect(realUpgrades(env)).toBe(runs)
  })

  test("only a pull request asks, and with the base commit present", () => {
    const { jobs } = Bun.YAML.parse(
      readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8"),
    ) as {
      jobs: { test: { steps: { run?: string; if?: string; uses?: string; with?: object }[] } }
    }
    const { steps } = jobs.test
    expect(steps.find((step) => step.run === SCRIPT)?.if).toBe(
      "github.event_name == 'pull_request'",
    )
    expect(steps[0]?.with).toEqual({ "fetch-depth": 2 })
  })
})

import { afterEach, describe, expect, test } from "bun:test"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

/**
 * `bin/doctor` and `bin/setup --reinstall`, run in a checkout where the machine is a set of stubs.
 * What matters is that a broken machine is never called healthy, and that every problem comes with
 * its way out.
 */
const ROOT = fileURLToPath(new URL("../../", import.meta.url))
const SCRIPTS = ["bin/doctor", "bin/setup", "bin/lib/dev-db-env"]

const trees: string[] = []
afterEach(() => {
  for (const tree of trees.splice(0)) rmSync(tree, { recursive: true, force: true })
})

const DATABASE = "postgres://router:s3cret@127.0.0.1:1/router"
/** The bun of the stubs: `-e` reads the database of `bin/dev`, anything else is `probe`. */
const bun = (probe: string, devUrl = DATABASE) =>
  `if [ "$1" = -e ]; then printf %s "${devUrl}"; exit 0; fi\n${probe}`

/** What a healthy machine answers. A test replaces the one part it breaks; `undefined` removes it. */
const HEALTHY: Readonly<Record<string, string | undefined>> = {
  docker: "exit 0",
  bun: bun("exit 0"),
  "require-bun": "exit 0",
  "database-url": `printf ${DATABASE}`,
  ".env": "",
  // The bun.lock below names it.
  "node_modules/.bun/zod@4.6.7": "",
}

function run(
  command: string[],
  broken: Record<string, string | undefined> = {},
): { code: number | null; out: string; dir: string } {
  const machine = { ...HEALTHY, ...broken }
  const dir = mkdtempSync(join(tmpdir(), "doctor-"))
  trees.push(dir)
  for (const path of ["bin/lib", "path"]) mkdirSync(join(dir, path), { recursive: true })
  for (const path of SCRIPTS) copyFileSync(join(ROOT, path), join(dir, path))
  // Only these: the real docker must be absent when the stub is.
  for (const tool of "awk bash cat cut dirname du ls rm sed sh tail uname".split(" "))
    symlinkSync(Bun.which(tool) ?? tool, join(dir, "path", tool))
  const stub = (path: string, body: string | undefined) => {
    if (body !== undefined) writeFileSync(join(dir, path), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  }
  for (const tool of ["docker", "bun"]) stub(join("path", tool), machine[tool])
  for (const tool of ["require-bun", "database-url"]) stub(join("bin/lib", tool), machine[tool])
  if (machine[".env"] !== undefined) writeFileSync(join(dir, ".env"), "")
  for (const [path, there] of Object.entries(machine))
    if (path.startsWith("node_modules/") && there !== undefined)
      mkdirSync(join(dir, path), { recursive: true })
  writeFileSync(join(dir, ".bun-version"), "1.5.0\n")
  writeFileSync(
    join(dir, "bun.lock"),
    `"zod": ["zod@4.6.7", "", {}, "sha512-x"],\n"@a/b": ["@a/b@2.0.0", "", {}, "sha512-y"],\n`,
  )
  const child = Bun.spawnSync(command, {
    cwd: dir,
    env: { PATH: join(dir, "path"), CC: "sh" },
    stderr: "pipe",
  })
  return { code: child.exitCode, out: child.stdout.toString() + child.stderr.toString(), dir }
}

describe("bin/doctor", () => {
  test("a healthy machine passes, and the commands are named", () => {
    const { code, out } = run(["bin/doctor"])
    expect(out).not.toContain("✘")
    expect(out).toContain("bin/check --fast")
    expect(code).toBe(0)
  })

  test.each<[string, Record<string, string | undefined>, string]>([
    ["the wrong bun", { "require-bun": "echo 'found 1.4.9' >&2; exit 1" }, "found 1.4.9"],
    ["no docker", { docker: undefined }, "docs.docker.com/engine/install"],
    [
      "a docker that may not be used",
      { docker: `[ "$1" != info ] || { echo 'permission denied' >&2; exit 1; }` },
      "docker does not answer: permission denied",
    ],
    [
      "no compose plugin",
      { docker: `[ "$1" != compose ] || exit 1` },
      "docker has no compose plugin",
    ],
    ["no dependencies", { "node_modules/.bun/zod@4.6.7": undefined }, "not installed: bin/setup"],
    ["no .env", { ".env": undefined }, "no .env: bin/setup"],
    [
      "no DATABASE_URL",
      { "database-url": "exit 0", bun: bun("exit 0", "") },
      "no DATABASE_URL for bin/dev and bin/test: bin/setup",
    ],
    [
      "a database that is down",
      { bun: bun("echo 'bin/test: nothing is accepting connections' >&2; exit 1") },
      "nothing is accepting connections",
    ],
  ])("%s is reported, with the way out", (_, broken, said) => {
    const { code, out } = run(["bin/doctor"], broken)
    expect(out).toContain("✘")
    expect(out).toContain(said)
    expect(code).toBe(1)
  })

  test("a dev database that is down is not hidden by a test one that answers", () => {
    // What .env.test is for: the two commands read different databases.
    const { code, out } = run(["bin/doctor"], {
      "database-url": "printf postgres://127.0.0.1:1/tests",
      bun: bun("read -r url; case $url in */tests) exit 0 ;; esac; echo refused >&2; exit 1"),
    })
    expect(out).toContain("bin/dev: refused")
    expect(out).toContain("the database of bin/test answers")
    expect(code).toBe(1)
  })

  test("the database password is never printed", () => {
    // The stub answers with everything it was given but stdin, which is where the URL goes.
    const { out } = run(["bin/doctor"], { bun: bun('echo "$*" >&2; exit 1') })
    expect(out).toContain("probe-test-database.ts")
    expect(out).not.toContain("s3cret")
  })

  test("counts the versions bun.lock no longer names, and calls that a note", () => {
    const { code, out } = run(["bin/doctor"], {
      "node_modules/.bun/zod@3.0.0": "",
      "node_modules/.bun/@a+b@1.0.0+0123456789abcdef": "",
      "node_modules/.bun/@a+b@2.0.0+0123456789abcdef": "",
      "node_modules/.bun/node_modules": "",
    })
    expect(out).toContain("keeps 2 old package versions")
    expect(out).toContain("bin/setup --reinstall")
    expect(code).toBe(0)
  })
})

describe("bin/setup", () => {
  // The install that follows fails, so nothing past it runs; what was there before it is the question.
  const failingInstall = { bun: `[ "$1" != install ]` }

  test.each([
    ["--reinstall empties node_modules first", ["--reinstall"], false],
    ["a plain run keeps it", [], true],
  ])("%s", (_, args, kept) => {
    const { code, dir } = run(["bash", "bin/setup", ...args], failingInstall)
    expect(code).toBe(1)
    expect(existsSync(join(dir, "node_modules/.bun/zod@4.6.7"))).toBe(kept)
  })

  test("an argument it does not know changes nothing", () => {
    const { code, out, dir } = run(["bash", "bin/setup", "--clean"])
    expect(code).toBe(64)
    expect(out).toContain("usage: bin/setup [--reinstall]")
    expect(existsSync(join(dir, "node_modules/.bun/zod@4.6.7"))).toBe(true)
  })

  test("a docker that does not answer stops it before the install, and says why", () => {
    const { code, out } = run(["bash", "bin/setup"], { docker: undefined })
    expect(code).toBe(1)
    expect(out).toContain("docs.docker.com/engine/install")
    expect(out).not.toContain("Installing")
  })
})

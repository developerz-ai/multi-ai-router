import { afterEach, expect, test } from "bun:test"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

/** `bin/typecheck` run for real, over a stub `tsc`. */

const SCRIPT = fileURLToPath(new URL("../typecheck", import.meta.url))
const trees: string[] = []
afterEach(() => {
  for (const tree of trees.splice(0)) rmSync(tree, { recursive: true, force: true })
})

/** A tree with the real script; `$2` in the stub is the project, and `$1` is `--build` or `--project`. */
function tree(tsc: string): string {
  const dir = mkdtempSync(join(tmpdir(), "typecheck-"))
  trees.push(dir)
  mkdirSync(join(dir, "bin"))
  mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true })
  copyFileSync(SCRIPT, join(dir, "bin", "typecheck"))
  const stub = join(dir, "node_modules", ".bin", "tsc")
  writeFileSync(stub, `#!/bin/sh\n${tsc}\n`)
  chmodSync(stub, 0o755)
  return dir
}

function run(dir: string) {
  const { exitCode, stdout } = Bun.spawnSync(["sh", "bin/typecheck"], { cwd: dir, stderr: "pipe" })
  return { code: exitCode, out: stdout.toString() }
}

test("one run reports the errors of every project, not only the first that fails", () => {
  const failing = run(
    tree(`case "$2" in
  apps/api/*) echo "api: error TS1"; exit 1 ;;
  tsconfig.tools.json) echo "tools: error TS2"; exit 2 ;;
esac`),
  )
  expect(failing.code).toBe(1)
  expect(failing.out).toContain("api: error TS1")
  expect(failing.out).toContain("tools: error TS2")
  expect(run(tree("exit 0"))).toEqual({ code: 0, out: "" })
})

test("a killed compiler graded nothing, unless another one found a type error", () => {
  const killed = `apps/web/*) kill -9 $$ ;;`
  expect(run(tree(`case "$2" in ${killed} esac`)).code).toBe(137)
  for (const project of ["apps/api/*", "tsconfig.tools.json"])
    expect(run(tree(`case "$2" in ${killed} ${project}) exit 1 ;; esac`)).code).toBe(1)
})

test("a build that fails stops there: the projects would only repeat it", () => {
  const dir = tree(
    `[ "$1" = --build ] && { echo "src: error TS3"; exit 1; }; touch projects; exit 0`,
  )
  const { code, out } = run(dir)
  expect(code).not.toBe(0)
  expect(out).toContain("src: error TS3")
  expect(existsSync(join(dir, "projects"))).toBe(false)
})

test("a signal stops the compilers it started", async () => {
  const dir = tree(`[ "$1" = --build ] && exit 0; echo $$ >> pids; exec sleep 60`)
  const child = Bun.spawn(["sh", "bin/typecheck"], { cwd: dir, stdout: "ignore", stderr: "ignore" })
  const pids = () =>
    existsSync(join(dir, "pids"))
      ? readFileSync(join(dir, "pids"), "utf8").trim().split("\n").map(Number)
      : []
  const deadline = Date.now() + 10_000
  while (pids().length < 5 && Date.now() < deadline) await Bun.sleep(10)
  expect(pids()).toHaveLength(5)

  child.kill("SIGTERM")
  expect(await child.exited).toBe(143)
  for (const pid of pids()) expect(() => process.kill(pid, 0)).toThrow()
})

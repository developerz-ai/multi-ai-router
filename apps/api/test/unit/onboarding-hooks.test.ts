import { describe, expect, test } from "bun:test"
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const root = resolve(import.meta.dir, "../../../..")

describe("onboarding scripts", () => {
  test("pre-push rejects mismatched refs and dirty checkouts before running the gate", () => {
    const dir = mkdtempSync(join(tmpdir(), "hook test "))
    try {
      mkdirSync(join(dir, ".githooks"))
      mkdirSync(join(dir, "bin"))
      copyFileSync(join(root, ".githooks/pre-push"), join(dir, ".githooks/pre-push"))
      writeFileSync(join(dir, "bin/check"), '#!/bin/sh\necho "gate-ran $*"\n')
      writeFileSync(
        join(dir, "bin/git"),
        '#!/bin/sh\nif [ "$2" = "--verify" ]; then set -- "$1" "$3"; fi\ncase "$1:$2" in rev-parse:HEAD|rev-parse:abc123\\^\\{commit\\}|rev-parse:tag123\\^\\{commit\\}) echo abc123;; rev-parse:def456\\^\\{commit\\}|rev-parse:tag456\\^\\{commit\\}) echo def456;; rev-parse:*) exit 1;; status:*) printf "%s" "${DIRTY:-}";; esac\n',
      )
      chmodSync(join(dir, "bin/check"), 0o755)
      chmodSync(join(dir, "bin/git"), 0o755)
      const run = (input: string, dirty = "") =>
        Bun.spawnSync(["bash", join(dir, ".githooks/pre-push")], {
          cwd: dir,
          stdin: new Blob([input]),
          env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, DIRTY: dirty },
        })
      expect(run("refs/heads/other def456 refs/heads/other 000000\n").exitCode).not.toBe(0)
      expect(run("refs/heads/main abc123 refs/heads/main 000000\n", " M file").exitCode).not.toBe(0)
      const good = run("refs/heads/main abc123 refs/heads/main 000000\n")
      expect(good.exitCode).toBe(0)
      expect(good.stdout.toString()).toContain("gate-ran --fast")
      const tag = run("refs/tags/v1 tag123 refs/tags/v1 000000\n")
      expect(tag.exitCode).toBe(0)
      expect(tag.stdout.toString()).toContain("gate-ran")
      expect(run("refs/tags/v2 tag456 refs/tags/v2 000000\n").exitCode).not.toBe(0)
      expect(run("refs/tags/bad invalid refs/tags/bad 000000\n").exitCode).not.toBe(0)
      expect(run("(delete) 000000 refs/tags/old abc123\n").exitCode).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("session stop does not stop shared compose services", () => {
    const dir = mkdtempSync(join(tmpdir(), "stop test "))
    try {
      mkdirSync(join(dir, "bin"))
      copyFileSync(join(root, "bin/stop"), join(dir, "bin/stop"))
      writeFileSync(join(dir, "bin/docker"), "#!/bin/sh\nexit 42\n")
      chmodSync(join(dir, "bin/docker"), 0o755)
      const result = Bun.spawnSync(["bash", join(dir, "bin/stop")], {
        env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}` },
      })
      expect(result.exitCode).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

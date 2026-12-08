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
      writeFileSync(join(dir, "bin/check"), "#!/bin/sh\necho gate-ran\n")
      writeFileSync(
        join(dir, "bin/git"),
        '#!/bin/sh\ncase "$1" in rev-parse) echo abc123;; status) printf "%s" "${DIRTY:-}";; esac\n',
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
      expect(good.stdout.toString()).toContain("gate-ran")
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

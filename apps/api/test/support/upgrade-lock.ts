import { spawnSync } from "node:child_process"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const HOST_LOCK = "multi-ai-router-pg-upgrade-lock"

/**
 * A `docker` that gives one test's upgrades a lock of their own.
 *
 * `bin/pg-upgrade-*` take one lock per host, by a fixed container name, because two of them on one
 * deployment could overwrite each other's restore. The two real-server tests run side by side on
 * projects of their own, so the name is swapped here, in front of the script, and not by a setting
 * an operator could reach. Everything else goes to the real `docker` untouched.
 */
export function upgradeLockShim(project: string): { path: string; remove: () => void } {
  const docker = spawnSync("which", ["docker"], { encoding: "utf8" }).stdout.trim()
  const dir = mkdtempSync(join(tmpdir(), "upgrade-lock-"))
  const shim = join(dir, "docker")
  writeFileSync(
    shim,
    `#!/usr/bin/env bash
args=()
for arg in "$@"; do
  [ "$arg" != ${HOST_LOCK} ] || arg=${project}-lock
  args+=("$arg")
done
exec ${JSON.stringify(docker)} "\${args[@]}"
`,
  )
  chmodSync(shim, 0o755)
  return {
    path: `${dir}:${process.env.PATH ?? ""}`,
    remove: () => rmSync(dir, { recursive: true, force: true }),
  }
}

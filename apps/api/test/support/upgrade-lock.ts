import { spawnSync } from "node:child_process"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const HOST_LOCK = "multi-ai-router-pg-upgrade-lock"

/**
 * Whether the real-server upgrade tests run: in CI, or by hand with `PG_UPGRADE_REAL=1`. CI sets `0`
 * on a pull request that cannot reach what they test (`bin/ci-upgrade-tests`).
 */
export const realUpgrades = (env: Record<string, string | undefined> = process.env): boolean =>
  env.PG_UPGRADE_REAL === "1" || (Boolean(env.CI) && env.PG_UPGRADE_REAL !== "0")

/**
 * For `sh -c` in a new server's container: returns once the router database answers over TCP, which is
 * the compose files' health check. `up --wait` asks that check only every five seconds.
 */
export const UNTIL_READY = `until PGPASSWORD="$POSTGRES_PASSWORD" psql -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc 'select 1' >/dev/null 2>&1; do sleep 0.1; done`

/**
 * A `docker` that gives one test's upgrades a lock of their own.
 *
 * `bin/pg-upgrade-*` take one lock per host, by a fixed container name, because two of them on one
 * deployment could overwrite each other's restore. The two real-server tests run side by side on
 * projects of their own, so the name is swapped here, in front of the script, and not by a setting
 * an operator could reach. Everything else goes to the real `docker` untouched.
 *
 * That neither script takes the name from its environment is `pg-upgrade-19.test.ts`'s to prove
 * (`OTHER_LOCK`): it runs both against a held lock with no shim in front.
 *
 * It also keeps a finished upgrade's `up -d` to the database: the router beside it is a 300 MB image
 * to pull, and these tests ask it nothing. `pg-upgrade.test.ts` asserts the command itself.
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
[ "$*" != "compose -f docker-compose.yml up -d" ] || args+=(postgres)
exec ${JSON.stringify(docker)} "\${args[@]}"
`,
  )
  chmodSync(shim, 0o755)
  return {
    path: `${dir}:${process.env.PATH ?? ""}`,
    remove: () => rmSync(dir, { recursive: true, force: true }),
  }
}

import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { realUpgrades, UNTIL_READY, upgradeLockShim } from "../support/upgrade-lock"

/**
 * `bin/pg-upgrade-16-to-18` against real PostgreSQL servers: refusals, a role collision, a role dump
 * that dies halfway, then the upgrade itself.
 *
 * Not on every run (`realUpgrades`): it starts containers and pulls the old major's image.
 * A file of its own, beside `pg-upgrade-real-18.test.ts`, because each spends most of a minute
 * waiting for servers to start and `bin/test` runs files side by side (`upgradeLockShim`).
 */

const root = fileURLToPath(new URL("../../../../", import.meta.url))
const script = join(root, "bin/pg-upgrade-16-to-18")
/** The old server's image, as the script pins it: a second 16 would be a second pull. */
const legacyImage = /^LEGACY_IMAGE="(.+)"$/m.exec(readFileSync(script, "utf8"))?.[1] ?? ""

test.skipIf(!realUpgrades())(
  "16-to-18 refuses a deployment target containing a collation",
  () => {
    const project = `pgupgrade16${process.pid}`
    const lock = upgradeLockShim(project)
    const env = {
      ...process.env,
      COMPOSE_PROJECT_NAME: project,
      LEGACY_VOLUME: `${project}_postgres-data`,
      PATH: lock.path,
    }
    const compose = (...args: string[]) => {
      const result = spawnSync("docker", ["compose", "-f", "docker-compose.yml", ...args], {
        cwd: root,
        env,
        encoding: "utf8",
        timeout: 120_000,
      })
      if (result.status !== 0) throw new Error(`compose failed: ${result.stderr}`)
      return result.stdout
    }
    const sql = (query: string) =>
      compose(
        "exec",
        "-T",
        "postgres",
        "psql",
        "-X",
        "-U",
        "router",
        "-d",
        "router",
        "-v",
        "ON_ERROR_STOP=1",
        "-Atc",
        query,
      ).trim()
    const startTarget = () => {
      compose("up", "-d", "postgres")
      compose("exec", "-T", "postgres", "sh", "-c", UNTIL_READY)
    }
    try {
      startTarget()
      sql("CREATE COLLATION public.preserve_collation (provider = libc, locale = 'C')")
      const result = spawnSync("bash", [script], {
        cwd: root,
        env,
        input: "migrate\n",
        encoding: "utf8",
        timeout: 120_000,
      })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain("target database is not empty")
      expect(sql("SELECT count(*) FROM pg_collation WHERE collname = 'preserve_collation'")).toBe(
        "1",
      )
      compose("down", "-v")
      const volume = `${project}_postgres-data`
      const seed = spawnSync(
        "docker",
        [
          "run",
          "--rm",
          "-e",
          "POSTGRES_PASSWORD=legacy-password",
          "-e",
          "POSTGRES_USER=router",
          "-e",
          "POSTGRES_DB=router",
          "-v",
          `${volume}:/var/lib/postgresql/data`,
          "--entrypoint",
          "sh",
          legacyImage,
          "-c",
          "docker-entrypoint.sh postgres >/dev/null 2>&1 & for i in $(seq 1 300); do pg_isready -h 127.0.0.1 -U router -d router >/dev/null && psql -U router -d router -v ON_ERROR_STOP=1 -c \"CREATE ROLE upgrade_collision LOGIN; CREATE TABLE legacy_data (value text); INSERT INTO legacy_data VALUES ('migrated');\" && exit 0; sleep 0.2; done; exit 1",
        ],
        { encoding: "utf8", timeout: 120_000 },
      )
      expect(seed.status).toBe(0)
      startTarget()
      sql("CREATE ROLE upgrade_collision NOLOGIN")
      const migrate = () =>
        spawnSync("bash", [script], {
          cwd: root,
          env,
          input: "migrate\n",
          encoding: "utf8",
          timeout: 180_000,
        })
      const collision = migrate()
      expect(collision.status).not.toBe(0)
      expect(collision.stderr).toContain("role collision")
      expect(sql("SELECT rolcanlogin FROM pg_roles WHERE rolname = 'upgrade_collision'")).toBe("f")
      sql("DROP ROLE upgrade_collision")
      const wrapperDir = mkdtempSync(join(tmpdir(), "upgrade-dump-failure-"))
      try {
        const nextDocker = spawnSync("which", ["docker"], { env, encoding: "utf8" }).stdout.trim()
        const wrapper = join(wrapperDir, "docker")
        writeFileSync(
          wrapper,
          `#!/usr/bin/env bash
for arg in "$@"; do
if [ "$arg" = pg_dumpall ]; then
  printf '%s\n' 'CREATE ROLE partial_dump_role;' 'ALTER ROLE partial_dump_role WITH LOGIN;'
  exit 1
fi
done
exec ${JSON.stringify(nextDocker)} "$@"
`,
        )
        chmodSync(wrapper, 0o755)
        const partial = spawnSync("bash", [script], {
          cwd: root,
          env: { ...env, PATH: `${wrapperDir}:${env.PATH}` },
          input: "migrate\n",
          encoding: "utf8",
          timeout: 180_000,
        })
        expect(partial.status).not.toBe(0)
        expect(partial.stderr).toContain("division by zero")
        expect(sql("SELECT count(*) FROM pg_roles WHERE rolname = 'partial_dump_role'")).toBe("0")
      } finally {
        rmSync(wrapperDir, { recursive: true, force: true })
      }
      const success = migrate()
      expect(success.status).toBe(0)
      expect(sql("SELECT value FROM legacy_data")).toBe("migrated")
      expect(
        compose(
          "exec",
          "-T",
          "postgres",
          "sh",
          "-c",
          'PGPASSWORD="$POSTGRES_PASSWORD" psql -h 127.0.0.1 -U router -d router -Atc "select 1"',
        ).trim(),
      ).toBe("1")
    } finally {
      spawnSync("docker", ["compose", "-f", "docker-compose.yml", "down", "-v"], {
        cwd: root,
        env,
      })
      // The compose file does not name the old volume, so `down -v` leaves it.
      spawnSync("docker", ["volume", "rm", env.LEGACY_VOLUME], { env })
      lock.remove()
    }
  },
  180_000,
)

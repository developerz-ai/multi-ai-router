import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { realUpgrades, UNTIL_READY, upgradeLockShim } from "../support/upgrade-lock"

/**
 * `bin/pg-upgrade-18-to-19` against real PostgreSQL servers: every refusal that protects a target
 * holding data, then the upgrade itself. See `pg-upgrade-real-16.test.ts` for when it runs and why
 * the two are separate files.
 */

const script = fileURLToPath(new URL("../../../../bin/pg-upgrade-18-to-19", import.meta.url))
const root = fileURLToPath(new URL("../../../../", import.meta.url))

test.skipIf(!realUpgrades())(
  "restores real PostgreSQL 18 rows into a fresh 19 volume",
  () => {
    const project = `pgupgrade${process.pid}`
    const volume = `${project}_dev-postgres-data-18`
    const legacy = `${project}-seed`
    const lock = upgradeLockShim(project)
    const env = {
      ...process.env,
      COMPOSE_PROJECT_NAME: project,
      DEV_DB_PORT: "25439",
      LEGACY_VOLUME: volume,
      PATH: lock.path,
    }
    const dockerRun = (...args: string[]) => {
      const result = spawnSync("docker", args, {
        cwd: root,
        env,
        encoding: "utf8",
        timeout: 120_000,
      })
      if (result.status !== 0) throw new Error(`docker ${args[0]} failed: ${result.stderr}`)
      return result.stdout
    }
    const compose = (...args: string[]) =>
      dockerRun("compose", "-f", "docker-compose.dev.yml", ...args)
    const targetSql = (sql: string) =>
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
        sql,
      ).trim()
    const startTarget = () => {
      compose("up", "-d", "postgres")
      compose("exec", "-T", "postgres", "sh", "-c", UNTIL_READY)
    }
    const migrate = (helper = script) =>
      spawnSync("bash", [helper, "--dev"], {
        env,
        input: "migrate\n",
        encoding: "utf8",
        timeout: 180_000,
      })
    try {
      dockerRun("volume", "create", volume)
      dockerRun(
        "run",
        "-d",
        "--network",
        "none",
        "--name",
        legacy,
        "-e",
        "POSTGRES_PASSWORD=router",
        "-e",
        "POSTGRES_USER=router",
        "-e",
        "POSTGRES_DB=router",
        "-v",
        `${volume}:/var/lib/postgresql`,
        "postgres:18.6@sha256:e3d24f6906d0760bf4da0dae872415391ededefad23fd471c47dc53b0ddf3c42",
      )
      const seed = spawnSync(
        "docker",
        [
          "exec",
          legacy,
          "bash",
          "-c",
          "for i in $(seq 1 300); do pg_isready -h 127.0.0.1 -U router -d router >/dev/null && exec psql -U router -d router -v ON_ERROR_STOP=1 -c \"ALTER ROLE router PASSWORD 'legacy-fixture-password'; CREATE ROLE upgrade_collision LOGIN; CREATE TABLE upgrade_fixture (value text); INSERT INTO upgrade_fixture VALUES ('seeded');\"; sleep 0.2; done; exit 1",
        ],
        { env, encoding: "utf8", timeout: 90_000 },
      )
      expect(seed.status).toBe(0)
      dockerRun("rm", "-f", legacy)
      startTarget()
      targetSql("ALTER DATABASE router SET application_name = 'preserve-me'")
      const configuredRefusal = migrate()
      expect(configuredRefusal.status).toBe(1)
      expect(
        targetSql(
          "SELECT setconfig::text FROM pg_db_role_setting WHERE setdatabase = (SELECT oid FROM pg_database WHERE datname = 'router')",
        ),
      ).toContain("preserve-me")
      targetSql("ALTER DATABASE router RESET application_name")
      targetSql("ALTER DATABASE router CONNECTION LIMIT 17")
      expect(migrate().status).toBe(1)
      expect(targetSql("SELECT datconnlimit FROM pg_database WHERE datname = 'router'")).toBe("17")
      targetSql("ALTER DATABASE router CONNECTION LIMIT -1")
      targetSql("ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO PUBLIC")
      expect(migrate().status).toBe(1)
      expect(targetSql("SELECT count(*) FROM pg_default_acl")).toBe("1")
      targetSql("ALTER DEFAULT PRIVILEGES REVOKE SELECT ON TABLES FROM PUBLIC")
      targetSql("COMMENT ON DATABASE router IS 'preserve-comment'")
      const commentRefusal = migrate()
      expect(commentRefusal.status).toBe(1)
      expect(
        targetSql(
          "SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = 'router'",
        ),
      ).toBe("preserve-comment")
      targetSql("COMMENT ON DATABASE router IS NULL")
      targetSql("REVOKE USAGE ON SCHEMA public FROM PUBLIC")
      const schemaAclRefusal = migrate()
      expect(schemaAclRefusal.status).toBe(1)
      expect(
        targetSql("SELECT nspacl::text FROM pg_namespace WHERE nspname = 'public'"),
      ).not.toContain("=U/")
      targetSql("GRANT USAGE ON SCHEMA public TO PUBLIC")
      targetSql("CREATE COLLATION public.preserve_collation (provider = libc, locale = 'C')")
      const refusal = migrate()
      expect(refusal.status).toBe(1)
      expect(refusal.stderr).toContain("target database is not empty")
      expect(
        targetSql("SELECT count(*) FROM pg_collation WHERE collname = 'preserve_collation'"),
      ).toBe("1")
      targetSql("DROP COLLATION public.preserve_collation")
      for (const schema of ["pgXtempY", "pgXtoastY"]) {
        targetSql(
          `CREATE SCHEMA "${schema}"; CREATE TABLE "${schema}".items (value text); INSERT INTO "${schema}".items VALUES ('keep')`,
        )
        const refusal = migrate()
        expect(refusal.status).toBe(1)
        expect(refusal.stderr).toContain("target database is not empty")
        expect(targetSql(`SELECT value FROM "${schema}".items`)).toBe("keep")
        targetSql(`DROP SCHEMA "${schema}" CASCADE`)
      }
      targetSql("REVOKE CONNECT ON DATABASE router FROM PUBLIC")
      const aclRefusal = migrate()
      expect(aclRefusal.status).toBe(1)
      expect(targetSql("SELECT datacl IS NOT NULL FROM pg_database WHERE datname = 'router'")).toBe(
        "t",
      )
      compose("down", "-v")
      startTarget()
      targetSql("CREATE ROLE upgrade_collision NOLOGIN")
      const roleRefusal = migrate()
      expect(roleRefusal.status).not.toBe(0)
      expect(roleRefusal.stderr).toContain("role collision")
      expect(
        targetSql("SELECT rolcanlogin FROM pg_roles WHERE rolname = 'upgrade_collision'"),
      ).toBe("f")
      targetSql("DROP ROLE upgrade_collision")
      // Exercise the helper's own target startup, not the already running
      // target needed for the populated-schema refusal checks above.
      compose("down", "-v")
      const upgrade = migrate()
      if (upgrade.status !== 0) {
        throw new Error(`upgrade failed (${upgrade.status}): ${upgrade.stderr}\n${upgrade.stdout}`)
      }
      expect(targetSql("SELECT value FROM upgrade_fixture")).toBe("seeded")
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
      spawnSync("docker", ["rm", "-f", legacy], { env })
      spawnSync("docker", ["compose", "-f", "docker-compose.dev.yml", "down", "-v"], {
        cwd: root,
        env,
      })
      spawnSync("docker", ["volume", "rm", volume], { env })
      lock.remove()
    }
  },
  300_000,
)

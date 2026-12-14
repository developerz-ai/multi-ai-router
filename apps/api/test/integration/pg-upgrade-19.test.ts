import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const script = fileURLToPath(new URL("../../../../bin/pg-upgrade-18-to-19", import.meta.url))
const root = fileURLToPath(new URL("../../../../", import.meta.url))

// Model Docker's process boundary: a populated target conflicts unless the dump
// replaces it, psql hides COPY errors unless ON_ERROR_STOP is enabled, and role
// state persists on the target across runs — $FIXTURE_DIR/roles seeds the
// initdb-created router role and records what a restore created, so a second
// run sees the first run's roles exactly like a rerun after a failed import.
const docker = `#!/usr/bin/env bash
set -eu
printf '%s\\n' "$*" >> "$FIXTURE_DIR/commands"
case "$*" in
  *'create --name multi-ai-router-pg-upgrade-lock'*)
    if [[ -f "$FIXTURE_DIR/locked" ]]; then exit 1; fi ;;
  *'compose -f'*' config'*) echo 'name: project'; exit 0 ;;
  *'inspect'*) if [[ -f "$FIXTURE_DIR/wrong-mount" ]]; then echo wrong_postgres-data-19; else echo project_postgres-data-19; fi; exit 0 ;;
  'volume ls'*)
    if [[ -f "$FIXTURE_DIR/list-failed" ]]; then echo 'Docker daemon unavailable' >&2; exit 1; fi
    printf '%s\\n' "$FIXTURE_VOLUME" ;;
  'ps --filter volume='*)
    if [[ -f "$FIXTURE_DIR/legacy-running" ]]; then echo 'legacy'; fi ;;
  *'.router-upgrade-state'* )
    if [[ "$*" == *'printf'* ]]; then
      printf '%s' "\${!#}" > "$FIXTURE_DIR/state"
    elif [[ -f "$FIXTURE_DIR/state" ]]; then
      cat "$FIXTURE_DIR/state"
    fi
    exit 0 ;;
  *pg_isready*) exit 0 ;;
  *pg_dumpall*)
    if [[ -f "$FIXTURE_DIR/fail-roles" ]]; then echo 'role dump failed' >&2; exit 1; fi
    if [[ -f "$FIXTURE_DIR/quoted-role.sql" ]]; then
      cat "$FIXTURE_DIR/quoted-role.sql"
      exit 0
    fi
    printf 'CREATE ROLE router;\\nALTER ROLE router WITH LOGIN;\\n'
    if [[ "$FIXTURE_EXTRA_ROLE" == 1 ]]; then
      printf 'CREATE ROLE legacy_app;\\nALTER ROLE legacy_app WITH LOGIN NOINHERIT;\\n'
    fi
    exit 0 ;;
  *pg_dump*) printf 'DROP DATABASE IF EXISTS router;\\nCREATE DATABASE router;\\nCOPY fixture FROM stdin;\\nlegacy\\n'; exit 0 ;;
  *psql*)
    if [[ "$*" == *'encode(convert_to(rolname'* ]]; then exit 0; fi
    if [[ "$*" == *'server_version_num'* ]]; then echo "\${FIXTURE_MAJOR:-19}"; exit 0; fi
    if [[ "$*" == *'FROM pg_db_role_setting'* ]]; then echo 0; exit 0; fi
    if [[ "$*" == *'shobj_description'* ]]; then echo 0; exit 0; fi
    if [[ "$*" == *'datacl IS NOT NULL'* ]]; then echo 0; exit 0; fi
    if [[ "$*" == *'pg_database_owner'* ]]; then echo 0; exit 0; fi
    if [[ "$*" == *'CROSS JOIN pg_database'* ]]; then echo 1; exit 0; fi
    if [[ "$*" == *'FROM pg_default_acl'* ]]; then echo 0; exit 0; fi
    if [[ "$*" == *'FROM pg_database'* ]]; then echo "\${FIXTURE_DB_EXISTS:-1}"; exit 0; fi
    if [[ "$*" == *'FROM pg_class'* ]]; then
      # Model which schemas match the old LIKE patterns: each underscore
      # consumes any character, so both near-miss schema names were skipped.
      if [[ -f "$FIXTURE_DIR/near-system-schema" ]]; then
        if [[ "$*" == *"LIKE 'pg_toast%'"* || "$*" == *"LIKE 'pg_temp_%'"* ]]; then echo 0; else echo 1; fi
        exit 0
      fi
      if [[ -f "$FIXTURE_DIR/large-object" && "$*" == *'pg_largeobject_metadata'* ]]; then echo 1; else echo "\${FIXTURE_OBJECTS:-0}"; fi
      exit 0
    fi
    if [[ "$*" == *-Atc* ]]; then echo "$FIXTURE_TABLE_COUNT"; exit 0; fi
    body="$(cat)"
    if [[ "$body" == *'DROP DATABASE IF EXISTS router;'* ]]; then
      if [[ "$FIXTURE_FAIL_COPY" == 1 ]]; then
        echo 'ERROR: invalid input syntax in COPY' >&2
        [[ "$*" != *ON_ERROR_STOP=1* ]] || exit 3
      else
        printf legacy > "$FIXTURE_DIR/rows"
      fi
      exit 0
    fi
    [[ -z "$body" ]] || printf '%s' "$body" > "$FIXTURE_DIR/restored-roles.sql"
    if [[ -f "$FIXTURE_DIR/quoted-role.sql" ]]; then exit 0; fi
    # Roles pass. A guarded CREATE runs only for roles the cluster lacks; a
    # bare CREATE for an existing role is the server's fatal duplicate error.
    if [[ "$body" == *'NOT EXISTS (SELECT FROM pg_roles'* ]]; then
      names="$(grep -oE "rolname = E'[^']+'" <<<"$body" | cut -d"'" -f2)"
      for role in $names; do
        grep -qxF "$role" "$FIXTURE_DIR/roles" || printf '%s\\n' "$role" >> "$FIXTURE_DIR/roles"
      done
      exit 0
    fi
    if [[ "$body" == *'CREATE ROLE'* ]]; then
      names="$(grep -oE '^CREATE ROLE [^ ;]+' <<<"$body" | awk '{print $3}')"
      for role in $names; do
        if grep -qxF "$role" "$FIXTURE_DIR/roles"; then
          echo "ERROR:  role \\"$role\\" already exists" >&2
          exit 3
        fi
        printf '%s\\n' "$role" >> "$FIXTURE_DIR/roles"
      done
    fi
    exit 0 ;;
esac
`

function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), "router-pg-upgrade-19-"))
  writeFileSync(join(dir, "docker"), docker, { mode: 0o755 })
  writeFileSync(join(dir, "rows"), "legacy,stale-target-row")
  // The fresh postgres-data-19 cluster's initdb has already created router.
  writeFileSync(join(dir, "roles"), "router\n")
  return dir
}

function runScript(
  dir: string,
  options: {
    failCopy?: boolean
    extraRole?: boolean
    tableCount?: string
    volume?: string
    discoverVolume?: boolean
    scriptPath?: string
    objects?: string
    dbExists?: string
    major?: string
  } = {},
) {
  const volume = options.volume ?? "fixture-postgres-data-18"
  return spawnSync("bash", [options.scriptPath ?? script], {
    input: "migrate\n",
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${dir}:${process.env.PATH}`,
      LEGACY_VOLUME: options.discoverVolume ? "" : volume,
      FIXTURE_DIR: dir,
      FIXTURE_FAIL_COPY: options.failCopy ? "1" : "0",
      FIXTURE_EXTRA_ROLE: options.extraRole ? "1" : "0",
      FIXTURE_TABLE_COUNT: options.tableCount ?? "1",
      FIXTURE_VOLUME: volume,
      FIXTURE_OBJECTS: options.objects ?? "0",
      FIXTURE_DB_EXISTS: options.dbExists ?? "1",
      FIXTURE_MAJOR: options.major ?? "19",
    },
  })
}

function run(options: { failCopy?: boolean; tableCount?: string } = {}) {
  const dir = makeFixture()
  try {
    const result = runScript(dir, options)
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      commands: readFileSync(join(dir, "commands"), "utf8"),
      rows: readFileSync(join(dir, "rows"), "utf8"),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("PostgreSQL 18 to 19 major upgrade", () => {
  for (const scriptPath of [
    script,
    fileURLToPath(new URL("../../../../bin/pg-upgrade-16-to-18", import.meta.url)),
  ]) {
    describe(scriptPath, () => {
      test("fails without restoring the database when the role dump fails", () => {
        const dir = makeFixture()
        try {
          writeFileSync(join(dir, "fail-roles"), "")
          const result = runScript(dir, { scriptPath })
          expect(result.status).not.toBe(0)
          expect(result.stderr).toContain("role dump failed")
          expect(readFileSync(join(dir, "commands"), "utf8")).not.toContain(
            "--clean --if-exists --create",
          )
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      })
      test("refuses a container mounted on the wrong target volume", () => {
        const dir = makeFixture()
        try {
          writeFileSync(join(dir, "wrong-mount"), "")
          const result = runScript(dir, { scriptPath })
          expect(result.status).not.toBe(0)
          expect(result.stderr).toContain("target volume")
          expect(readFileSync(join(dir, "commands"), "utf8")).not.toContain("pg_dumpall")
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      })
      test("refuses a target containing only a large object", () => {
        const dir = makeFixture()
        try {
          writeFileSync(join(dir, "large-object"), "")
          const result = runScript(dir, { scriptPath })
          expect(result.status).not.toBe(0)
          expect(result.stderr).toContain("target database is not empty")
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      })
      test("refuses an occupied upgrade lock before stopping the stack", () => {
        const dir = makeFixture()
        try {
          writeFileSync(join(dir, "locked"), "")
          const result = runScript(dir, { scriptPath })
          expect(result.status).not.toBe(0)
          expect(readFileSync(join(dir, "commands"), "utf8")).not.toMatch(
            /^compose .* (?:down|stop|up)\b/m,
          )
          expect(readFileSync(join(dir, "commands"), "utf8")).not.toContain(
            "rm -f multi-ai-router-pg-upgrade-lock",
          )
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      })
      test("never overwrites a populated target", () => {
        const dir = makeFixture()
        try {
          const result = runScript(dir, { scriptPath, objects: "1" })
          expect(result.status).not.toBe(0)
          expect(result.stderr).toContain("target database is not empty")
          expect(readFileSync(join(dir, "rows"), "utf8")).toBe("legacy,stale-target-row")
          expect(readFileSync(join(dir, "commands"), "utf8")).not.toContain("pg_dump -U")
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      })
      test("never stops services or overwrites data on a completed migration", () => {
        const dir = makeFixture()
        try {
          expect(runScript(dir, { scriptPath }).status).toBe(0)
          writeFileSync(join(dir, "rows"), "new-live-data")
          writeFileSync(join(dir, "commands"), "")
          const retry = runScript(dir, { scriptPath })
          expect(retry.status).not.toBe(0)
          expect(retry.stderr).toContain("completed or different migration")
          expect(readFileSync(join(dir, "rows"), "utf8")).toBe("new-live-data")
          const commands = readFileSync(join(dir, "commands"), "utf8")
          expect(commands).not.toMatch(/^compose .* (?:down|stop|restart)\b/m)
          expect(commands).not.toMatch(/^compose .* up -d (?!.*--no-recreate)/m)
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      })
      test("never overwrites a populated schema whose name resembles a system schema", () => {
        const dir = makeFixture()
        try {
          writeFileSync(join(dir, "near-system-schema"), "")
          const result = runScript(dir, { scriptPath })
          expect(result.status).not.toBe(0)
          expect(result.stderr).toContain("target database is not empty")
          expect(readFileSync(join(dir, "rows"), "utf8")).toBe("legacy,stale-target-row")
          expect(readFileSync(join(dir, "commands"), "utf8")).not.toMatch(
            /^compose .* (?:down|stop|restart)\b/m,
          )
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      })
      test("refuses when Docker cannot list legacy volumes", () => {
        const dir = makeFixture()
        try {
          writeFileSync(join(dir, "list-failed"), "")
          const result = runScript(dir, { scriptPath, discoverVolume: true })
          expect(result.status).not.toBe(0)
          expect(result.stderr).toContain("Docker daemon unavailable")
          expect(result.stderr).not.toContain("Start the stack")
          expect(readFileSync(join(dir, "commands"), "utf8")).not.toContain(" up ")
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      })
      test("refuses to mount a legacy volume that is already in use", () => {
        const dir = makeFixture()
        try {
          writeFileSync(join(dir, "legacy-running"), "")
          const result = runScript(dir, { scriptPath })
          expect(result.status).not.toBe(0)
          expect(result.stderr).toContain("legacy volume is in use")
          expect(readFileSync(join(dir, "commands"), "utf8")).not.toMatch(
            /^compose .* (?:down|stop|up)\b|^run -d /m,
          )
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      })
      test("refuses a wrong-major target rather than restoring into it", () => {
        const dir = makeFixture()
        try {
          const result = runScript(dir, { scriptPath, major: "18" })
          expect(result.status).not.toBe(0)
          expect(result.stderr).toContain("expected a PostgreSQL 19 target")
          expect(readFileSync(join(dir, "commands"), "utf8")).not.toMatch(
            /^compose .* (?:down|stop)\b|^run -d /m,
          )
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      })
      test("starts the legacy server without network access", () => {
        const dir = makeFixture()
        try {
          expect(runScript(dir, { scriptPath }).status).toBe(0)
          expect(readFileSync(join(dir, "commands"), "utf8")).toMatch(
            /^run -d --network none --name pg-upgrade-(16|18)-legacy-/m,
          )
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      })
      test("retries only an incomplete restore with an empty target and matching source", () => {
        const dir = makeFixture()
        try {
          const first = runScript(dir, { scriptPath, failCopy: true })
          expect(first.status).not.toBe(0)
          expect(readFileSync(join(dir, "state"), "utf8")).toBe(
            "incomplete:fixture-postgres-data-18",
          )
          expect(runScript(dir, { scriptPath, objects: "1" }).status).not.toBe(0)
          expect(runScript(dir, { scriptPath, volume: "another-source" }).status).not.toBe(0)
          expect(runScript(dir, { scriptPath, dbExists: "0" }).status).toBe(0)
          expect(readFileSync(join(dir, "rows"), "utf8")).toBe("legacy")
        } finally {
          rmSync(dir, { recursive: true, force: true })
        }
      })
    })
  }
  test.skipIf(!process.env.CI && process.env.PG_UPGRADE_REAL !== "1")(
    "16-to-18 refuses a deployment target containing a collation",
    () => {
      const project = `pgupgrade16${process.pid}`
      const env = {
        ...process.env,
        COMPOSE_PROJECT_NAME: project,
        LEGACY_VOLUME: `${project}_postgres-data`,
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
      try {
        compose("up", "-d", "--wait", "postgres")
        sql("CREATE COLLATION public.preserve_collation (provider = libc, locale = 'C')")
        const result = spawnSync(
          "bash",
          [fileURLToPath(new URL("../../../../bin/pg-upgrade-16-to-18", import.meta.url))],
          {
            cwd: root,
            env,
            input: "migrate\n",
            encoding: "utf8",
            timeout: 120_000,
          },
        )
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
            "postgres:16-alpine",
            "-c",
            "docker-entrypoint.sh postgres >/dev/null 2>&1 & for i in $(seq 1 60); do pg_isready -h 127.0.0.1 -U router -d router >/dev/null && psql -U router -d router -v ON_ERROR_STOP=1 -c \"CREATE ROLE upgrade_collision LOGIN; CREATE TABLE legacy_data (value text); INSERT INTO legacy_data VALUES ('migrated');\" && exit 0; sleep 1; done; exit 1",
          ],
          { encoding: "utf8", timeout: 120_000 },
        )
        expect(seed.status).toBe(0)
        compose("up", "-d", "--wait", "postgres")
        sql("CREATE ROLE upgrade_collision NOLOGIN")
        const migrate = () =>
          spawnSync(
            "bash",
            [fileURLToPath(new URL("../../../../bin/pg-upgrade-16-to-18", import.meta.url))],
            { cwd: root, env, input: "migrate\n", encoding: "utf8", timeout: 180_000 },
          )
        const collision = migrate()
        expect(collision.status).not.toBe(0)
        expect(collision.stderr).toContain("role collision")
        expect(sql("SELECT rolcanlogin FROM pg_roles WHERE rolname = 'upgrade_collision'")).toBe(
          "f",
        )
        sql("DROP ROLE upgrade_collision")
        const wrapperDir = mkdtempSync(join(tmpdir(), "upgrade-dump-failure-"))
        try {
          const realDocker = spawnSync("which", ["docker"], { encoding: "utf8" }).stdout.trim()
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
exec ${JSON.stringify(realDocker)} "$@"
`,
          )
          chmodSync(wrapper, 0o755)
          const partial = spawnSync(
            "bash",
            [fileURLToPath(new URL("../../../../bin/pg-upgrade-16-to-18", import.meta.url))],
            {
              cwd: root,
              env: { ...env, PATH: `${wrapperDir}:${process.env.PATH}` },
              input: "migrate\n",
              encoding: "utf8",
              timeout: 180_000,
            },
          )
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
      }
    },
    180_000,
  )
  test.skipIf(!process.env.CI && process.env.PG_UPGRADE_REAL !== "1")(
    "restores real PostgreSQL 18 rows into a fresh 19 volume",
    () => {
      const project = `pgupgrade${process.pid}`
      const volume = `${project}_dev-postgres-data-18`
      const legacy = `${project}-seed`
      const env = {
        ...process.env,
        COMPOSE_PROJECT_NAME: project,
        DEV_DB_PORT: "25439",
        LEGACY_VOLUME: volume,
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
            "for i in $(seq 1 60); do pg_isready -h 127.0.0.1 -U router -d router >/dev/null && exec psql -U router -d router -v ON_ERROR_STOP=1 -c \"ALTER ROLE router PASSWORD 'legacy-fixture-password'; CREATE ROLE upgrade_collision LOGIN; CREATE TABLE upgrade_fixture (value text); INSERT INTO upgrade_fixture VALUES ('seeded');\"; sleep 1; done; exit 1",
          ],
          { env, encoding: "utf8", timeout: 90_000 },
        )
        expect(seed.status).toBe(0)
        dockerRun("rm", "-f", legacy)
        compose("up", "-d", "--wait", "postgres")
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
        expect(targetSql("SELECT datconnlimit FROM pg_database WHERE datname = 'router'")).toBe(
          "17",
        )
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
        expect(
          targetSql("SELECT datacl IS NOT NULL FROM pg_database WHERE datname = 'router'"),
        ).toBe("t")
        compose("down", "-v")
        compose("up", "-d", "--wait", "postgres")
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
          throw new Error(
            `upgrade failed (${upgrade.status}): ${upgrade.stderr}\n${upgrade.stdout}`,
          )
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
      }
    },
    300_000,
  )
  test("refuses to replace a completed migration", () => {
    const dir = makeFixture()
    try {
      expect(runScript(dir).status).toBe(0)
      const retry = runScript(dir)
      expect(retry.status).not.toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  test.each([
    ["o'reilly", "o''reilly", "$r$"],
    ['a"b', 'a"b', "$r$"],
    ["a\\b", "a\\\\b", "$r$"],
    ["a$r$b", "a$r$b", "$r1$"],
    ["a\nb", "a\nb", "$r$"],
  ])("quotes the legacy role %j in its existence guard", (name, literal, tag) => {
    const dir = makeFixture()
    try {
      const identifier = `"${name.replaceAll('"', '""')}"`
      const create = `CREATE ROLE ${identifier};`
      const alter = `ALTER ROLE ${identifier} WITH LOGIN;`
      writeFileSync(join(dir, "quoted-role.sql"), `${create}\n${alter}\n`)
      const result = runScript(dir)
      expect(result.status).toBe(0)
      expect(readFileSync(join(dir, "restored-roles.sql"), "utf8")).toContain(
        `DO ${tag} BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = E'${literal}') THEN ${create} END IF; END ${tag};\n${alter}`,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("restores postgres-data-18 into postgres-data-19 with the 18 data layout", () => {
    const result = run()
    expect(result.status).toBe(0)
    expect(result.rows).toBe("legacy")
    expect(result.commands.indexOf("FROM pg_namespace")).toBeGreaterThan(-1)
    expect(result.commands.indexOf("compose -f docker-compose.yml stop router")).toBeGreaterThan(
      result.commands.indexOf("FROM pg_namespace"),
    )
    expect(result.commands).toContain(
      "compose -f docker-compose.yml up -d --no-deps --no-recreate postgres",
    )
    expect(result.commands).toMatch(
      /run -d --network none --name pg-upgrade-18-legacy-\d+ -v fixture-postgres-data-18:\/var\/lib\/postgresql postgres:18\.6/,
    )
    expect(result.commands).toContain("pg_dump -U router --clean --if-exists --create router")
    expect(result.commands.match(/psql .*ON_ERROR_STOP=1/g)).toHaveLength(4)
    expect(result.stdout).toContain("user tables: 18 volume: 1 -> 19 volume: 1")
    expect(result.stdout).toContain("stack restarted on the migrated data")
  })

  test("finds exactly one postgres-data-18 volume when LEGACY_VOLUME is unset", () => {
    const dir = makeFixture()
    try {
      const fromLookup = runScript(dir, {
        volume: "project_postgres-data-18",
        discoverVolume: true,
      })
      expect(fromLookup.status).toBe(0)
      expect(readFileSync(join(dir, "commands"), "utf8")).toMatch(
        /run -d --network none --name pg-upgrade-18-legacy-\d+ -v project_postgres-data-18:\/var\/lib\/postgresql postgres:18\.6/,
      )
      expect(fromLookup.stdout).toContain("user tables: 18 volume: 1 -> 19 volume: 1")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("does not discover another project's legacy dev volume", () => {
    const dir = makeFixture()
    try {
      const result = spawnSync("bash", [script, "--dev"], {
        input: "migrate\n",
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          LEGACY_VOLUME: "",
          FIXTURE_DIR: dir,
          FIXTURE_VOLUME: "other_dev-postgres-data-18",
        },
      })
      expect(result.status).toBe(0)
      expect(result.stderr).toContain("no legacy 'dev-postgres-data-18' volume found")
      expect(readFileSync(join(dir, "commands"), "utf8")).not.toContain(" down")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("fails when the restored target has no user tables", () => {
    const result = run({ tableCount: "0" })
    expect(result.status).not.toBe(0)
    expect(result.stdout).toContain("user tables: 18 volume: 0 -> 19 volume: 0")
    expect(result.stderr).toContain("the restore produced no tables")
    expect(result.commands).not.toMatch(/compose -f docker-compose.yml up -d\n/)
  })

  test("COPY failure stops before restarting or recommending legacy-volume deletion", () => {
    const result = run({ failCopy: true })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("ERROR: invalid input syntax in COPY")
    expect(result.commands).not.toMatch(/compose -f docker-compose.yml up -d\n/)
    expect(result.stdout).not.toContain("docker volume rm")
    expect(result.commands).toMatch(/rm -f pg-upgrade-18-legacy-\d+/)
  })

  test("a rerun after a failed import reuses the roles the first attempt restored", () => {
    // The legacy cluster carries a role the fresh 19 cluster does not have. The
    // first attempt restores it, the database import fails, and the rerun must
    // skip the existing CREATEs and still finish: a bare CREATE ROLE aborts on
    // the duplicate — the fingerprint of an unguarded restore.
    const dir = makeFixture()
    try {
      const first = runScript(dir, { failCopy: true, extraRole: true })
      expect(first.status).not.toBe(0)
      expect(first.stderr).toContain("ERROR: invalid input syntax in COPY")
      expect(readFileSync(join(dir, "roles"), "utf8")).toBe("router\nlegacy_app\n")

      const retry = runScript(dir, { extraRole: true })
      expect(retry.status).toBe(0)
      expect(readFileSync(join(dir, "roles"), "utf8")).toBe("router\nlegacy_app\n")
      expect(readFileSync(join(dir, "rows"), "utf8")).toBe("legacy")
      expect(retry.stdout).toContain("stack restarted on the migrated data")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

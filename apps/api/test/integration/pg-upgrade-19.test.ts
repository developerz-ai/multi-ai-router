import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const script = fileURLToPath(new URL("../../../../bin/pg-upgrade-18-to-19", import.meta.url))

// Model Docker's process boundary: a populated target conflicts unless the dump
// replaces it, psql hides COPY errors unless ON_ERROR_STOP is enabled, and role
// state persists on the target across runs — $FIXTURE_DIR/roles seeds the
// initdb-created router role and records what a restore created, so a second
// run sees the first run's roles exactly like a rerun after a failed import.
const docker = `#!/usr/bin/env bash
set -eu
printf '%s\\n' "$*" >> "$FIXTURE_DIR/commands"
case "$*" in
  *volume*) printf '%s\\n' "$FIXTURE_VOLUME" ;;
  *pg_isready*) exit 0 ;;
  *pg_dumpall*)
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
    printf '%s' "$body" > "$FIXTURE_DIR/restored-roles.sql"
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
  } = {},
) {
  const volume = options.volume ?? "fixture-postgres-data-18"
  return spawnSync("bash", [script], {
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
      expect(readFileSync(join(dir, "restored-roles.sql"), "utf8")).toBe(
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
    expect(result.commands).toContain("compose -f docker-compose.yml down")
    expect(result.commands).toContain("compose -f docker-compose.yml up -d postgres")
    expect(result.commands).toContain(
      "run -d --name pg-upgrade-18-legacy -v fixture-postgres-data-18:/var/lib/postgresql postgres:18.6",
    )
    expect(result.commands).toContain("pg_dump -U router --clean --if-exists --create router")
    expect(result.commands.match(/psql .*ON_ERROR_STOP=1/g)).toHaveLength(2)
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
      expect(readFileSync(join(dir, "commands"), "utf8")).toContain(
        "run -d --name pg-upgrade-18-legacy -v project_postgres-data-18:/var/lib/postgresql postgres:18.6",
      )
      expect(fromLookup.stdout).toContain("user tables: 18 volume: 1 -> 19 volume: 1")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("stops when the legacy volume lookup is ambiguous", () => {
    const dir = makeFixture()
    try {
      const result = spawnSync("bash", [script], {
        input: "migrate\n",
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          LEGACY_VOLUME: "",
          FIXTURE_DIR: dir,
          FIXTURE_VOLUME: "project_a_postgres-data-18\nproject_b_postgres-data-18",
        },
      })
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain(
        "expected exactly one legacy 'postgres-data-18' volume, found 2",
      )
      expect(result.stderr).toContain("set LEGACY_VOLUME=<name> to pick one")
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
    expect(result.commands).toContain("rm -f pg-upgrade-18-legacy")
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

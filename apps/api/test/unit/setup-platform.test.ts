import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

interface FixtureOptions {
  /** Simulate an unrelated service holding 5433, with 5434 free. */
  occupiedPort?: boolean
  /** Pre-existing .env contents; otherwise the standard fixture is written. */
  env?: string
  fresh?: boolean
  stopped?: boolean
}

async function setupFixture(
  platform: string,
  compilerAvailable: boolean,
  options: FixtureOptions = {},
) {
  const root = await mkdtemp(join(tmpdir(), "router-setup-platform-"))
  try {
    await mkdir(join(root, "bin/lib"), { recursive: true })
    await mkdir(join(root, "commands"))
    await copyFile(resolve("bin/setup"), join(root, "bin/setup"))
    // Sourced, not executed: the real port resolution and wait loop, driven by the docker stub.
    await copyFile(resolve("bin/lib/dev-db-env"), join(root, "bin/lib/dev-db-env"))
    await copyFile(resolve(".env.example"), join(root, ".env.example"))
    const log = join(root, "calls")
    async function script(path: string, body: string) {
      await writeFile(join(root, path), `#!/bin/sh\n${body}\n`)
      await chmod(join(root, path), 0o755)
    }
    await script("bin/lib/require-bun", "exit 0")
    await script("bin/build-cli-owner", 'echo guardian >> "$SETUP_TEST_LOG"')
    await script("commands/uname", `echo ${platform}`)
    await script(
      "commands/awk",
      'if [ -n "${ENV_LAST:-}" ]; then ls -ld .env.tmp.* | cut -c 1-10 >> "$SETUP_TEST_LOG.modes"; fi; exec /usr/bin/awk "$@"',
    )
    await script(
      "commands/bun",
      'if [ "$1" = --version ]; then echo 1.4.2; else echo "bun $*" >> "$SETUP_TEST_LOG"; fi',
    )
    // No `ps postgres`: a foreign listener on the chosen port is not our container.
    await script(
      "commands/docker",
      options.occupiedPort || options.stopped
        ? 'echo "docker $* port=$DEV_DB_PORT" >> "$SETUP_TEST_LOG"; case "$*" in *" up -d") echo "$DEV_DB_PORT" > "$SETUP_TEST_LOG.started";; *" exec "*) [ -f "$SETUP_TEST_LOG.started" ] && [ "$(cat "$SETUP_TEST_LOG.started")" = "$DEV_DB_PORT" ] || exit 1;; esac; exit 0'
        : 'case "$*" in *" ps "*) echo postgres;; esac; exit 0',
    )
    if (options.occupiedPort || options.stopped) {
      // Only 5433 reports LISTEN. The log proves the fake listener was queried,
      // never signalled, killed or rebound.
      await script(
        "commands/ss",
        options.occupiedPort
          ? 'echo "ss $*" >> "$SETUP_TEST_LOG"; case "$*" in *:5433*) echo "LISTEN 0 128 127.0.0.1:5433 0.0.0.0:*";; esac; exit 0'
          : 'echo "ss $*" >> "$SETUP_TEST_LOG"; exit 0',
      )
    }
    if (compilerAvailable) await script("commands/compiler", "exit 0")
    const env =
      options.env ??
      [
        "ADMIN_OIDC_ISSUER_URL=https://example.invalid",
        "ADMIN_OIDC_CLIENT_ID=fixture",
        "ADMIN_OIDC_REDIRECT_URI=http://localhost/callback",
        "ADMIN_OIDC_ADMIN_EMAIL=fixture@example.invalid",
        "DATABASE_URL=postgres://fixture.invalid/router",
      ].join("\n")
    if (!options.fresh) await writeFile(join(root, ".env"), `${env}\n`, { mode: 0o600 })
    // bun test loads the checkout's .env, and a prior contention run leaves
    // DEV_DB_PORT there. The occupied-port cases must start from the default.
    const setupEnv = { ...process.env }
    delete setupEnv.DEV_DB_PORT
    const result = spawnSync(
      "bash",
      ["-c", 'umask 022; exec bash "$1"', "setup", join(root, "bin/setup")],
      {
        encoding: "utf8",
        env: {
          ...setupEnv,
          PATH: `${join(root, "commands")}:${process.env.PATH}`,
          CC: join(root, "commands/compiler"),
          SETUP_TEST_LOG: log,
        },
      },
    )
    const calls = await readFile(log, "utf8").catch(() => "")
    return {
      exitCode: result.status,
      output: (result.stdout ?? "") + (result.stderr ?? ""),
      calls,
      tempModes: await readFile(`${log}.modes`, "utf8").catch(() => ""),
      env: await readFile(join(root, ".env"), "utf8"),
      mode: (await stat(join(root, ".env"))).mode,
      root,
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test("non-Linux setup without a compiler installs and migrates with an explicit CLI limitation", async () => {
  const result = await setupFixture("Darwin", false)
  expect(result.exitCode).toBe(0)
  // Frozen, so a fresh clone's lockfile is left as committed (#403).
  expect(result.calls).toContain("bun install --frozen-lockfile")
  expect(result.calls).toContain("migrate")
  expect(result.calls).not.toContain("guardian")
  expect(result.output).toContain("CLI shared-root ownership requires Linux")
})

test("Linux setup refuses a missing compiler before installation or migration", async () => {
  const result = await setupFixture("Linux", false)
  expect(result.exitCode).toBe(1)
  expect(result.calls).toBe("")
  expect(result.output).toContain("C compiler/static libc headers missing")
})

test("Linux setup builds the guardian and continues through migration", async () => {
  const result = await setupFixture("Linux", true)
  expect(result.exitCode).toBe(0)
  expect(result.calls).toContain("guardian")
  expect(result.calls).toContain("migrate")
})

test("an occupied dev port selects the next free one without disturbing the listener", async () => {
  const result = await setupFixture("Linux", true, { occupiedPort: true, fresh: true })
  expect(result.exitCode).toBe(0)
  expect(result.env).toContain("DEV_DB_PORT=5434")
  expect(result.output).toContain("port 5433 in use, using 5434")
  expect(result.calls).toContain("up -d port=5434")
  expect(result.env).toContain("DATABASE_URL=postgres://router:router@localhost:5434/router")
  expect(result.calls).toContain("bun install --frozen-lockfile")
  expect(result.calls).toContain("migrate")
  expect(result.output).not.toContain("port 5433 is already in use")
  // The stub logs every invocation: ss only observes, docker only starts/stops
  // our own container. Nothing here could kill or rebind the foreign listener.
  expect(result.calls).toContain("ss -lnt sport = :5433")
  expect(result.calls).toContain("ss -lnt sport = :5434")
  expect(result.calls).not.toContain("kill")
})

test("a free default port is recorded without a switch notice", async () => {
  const result = await setupFixture("Linux", true, { stopped: true, fresh: true })
  expect(result.exitCode).toBe(0)
  expect(result.env).toContain("DEV_DB_PORT=5433")
  expect(result.calls).toContain("up -d port=5433")
  expect(result.output).not.toContain("in use, using")
})

test("rewrites the last quoted managed assignments privately", async () => {
  const result = await setupFixture("Linux", true, {
    occupiedPort: true,
    env: 'DATABASE_URL=postgres://custom.invalid/db\nDATABASE_URL="postgres://router:router@localhost:5433/router" # managed\nDEV_DB_PORT=5433\nDEV_DB_PORT=5433',
  })
  expect(result.exitCode).toBe(0)
  expect(result.env).toContain("DATABASE_URL=postgres://custom.invalid/db")
  expect(result.env).toContain(
    'DATABASE_URL="postgres://router:router@localhost:5434/router" # managed',
  )
  expect(result.env).toContain("DEV_DB_PORT=5433\nDEV_DB_PORT=5434")
  expect((result.mode ?? 0) & 0o077).toBe(0)
  expect(result.tempModes.trim().split("\n")).toEqual(["-rw-------", "-rw-------"])
})

test("ignores assignments inside multiline quoted values", async () => {
  const result = await setupFixture("Linux", true, {
    occupiedPort: true,
    env: 'DATABASE_URL=postgres://router:router@localhost:5433/router\nDEV_DB_PORT=5433\nOTHER="hello\nDATABASE_URL=postgres://router:router@localhost:5433/router\nDEV_DB_PORT=9999\nworld"',
  })
  expect(result.exitCode).toBe(0)
  expect(result.env).toContain(
    'DATABASE_URL=postgres://router:router@localhost:5434/router\nDEV_DB_PORT=5434\nOTHER="hello\nDATABASE_URL=postgres://router:router@localhost:5433/router\nDEV_DB_PORT=9999\nworld"',
  )
})

test("handles exported assignments and ignores exported multiline values", async () => {
  for (const quote of ["'", '"']) {
    const result = await setupFixture("Linux", true, {
      occupiedPort: true,
      env: `export DATABASE_URL=postgres://router:router@localhost:5433/router\nexport DEV_DB_PORT=5433\nexport OTHER=${quote}hello\nDATABASE_URL=postgres://router:router@localhost:5433/router\nDEV_DB_PORT=9999\nworld${quote}`,
    })
    expect(result.exitCode).toBe(0)
    expect(result.env).toBe(
      `export DATABASE_URL=postgres://router:router@localhost:5434/router\nexport DEV_DB_PORT=5434\nexport OTHER=${quote}hello\nDATABASE_URL=postgres://router:router@localhost:5433/router\nDEV_DB_PORT=9999\nworld${quote}\n`,
    )
  }
})

test("fills the effective blank DATABASE_URL after a managed assignment", async () => {
  const result = await setupFixture("Linux", true, {
    occupiedPort: true,
    env: "DATABASE_URL=postgres://router:router@localhost:5433/router\nDATABASE_URL=# blank",
  })
  expect(result.exitCode).toBe(0)
  expect(result.env).toContain(
    "DATABASE_URL=postgres://router:router@localhost:5434/router # blank",
  )
})

test("a stale dev DATABASE_URL in .env follows the newly selected port", async () => {
  const result = await setupFixture("Linux", true, {
    occupiedPort: true,
    env: [
      "ADMIN_OIDC_ISSUER_URL=https://example.invalid",
      "ADMIN_OIDC_CLIENT_ID=fixture",
      "ADMIN_OIDC_REDIRECT_URI=http://localhost/callback",
      "ADMIN_OIDC_ADMIN_EMAIL=fixture@example.invalid",
      "DATABASE_URL=postgres://router:router@localhost:5433/router",
      "DEV_DB_PORT=5433",
    ].join("\n"),
  })
  expect(result.exitCode).toBe(0)
  expect(result.env).toContain("DATABASE_URL=postgres://router:router@localhost:5434/router")
  expect(result.env).toContain("DEV_DB_PORT=5434")
})

test("a developer's own DATABASE_URL is never replaced by the selected port", async () => {
  const result = await setupFixture("Linux", true, {
    occupiedPort: true,
  })
  expect(result.exitCode).toBe(0)
  // The standard fixture names an external database; setup must not overwrite it.
  expect(result.env).toContain("DATABASE_URL=postgres://fixture.invalid/router")
})

import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

interface FixtureOptions {
  /** Simulate an unrelated service holding 5433, with 5434 free. */
  occupiedPort?: boolean
  /** Pre-existing .env contents; otherwise the standard fixture is written. */
  env?: string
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
    const log = join(root, "calls")
    async function script(path: string, body: string) {
      await writeFile(join(root, path), `#!/bin/sh\n${body}\n`)
      await chmod(join(root, path), 0o755)
    }
    await script("bin/lib/require-bun", "exit 0")
    await script("bin/build-cli-owner", 'echo guardian >> "$SETUP_TEST_LOG"')
    await script("commands/uname", `echo ${platform}`)
    await script(
      "commands/bun",
      'if [ "$1" = --version ]; then echo 1.4.2; else echo "bun $*" >> "$SETUP_TEST_LOG"; fi',
    )
    // No `ps postgres`: a foreign listener on the chosen port is not our container.
    await script(
      "commands/docker",
      options.occupiedPort
        ? 'case "$*" in *" ps "*) : ;; esac; echo "docker $*" >> "$SETUP_TEST_LOG"; exit 0'
        : 'case "$*" in *" ps "*) echo postgres;; esac; exit 0',
    )
    if (options.occupiedPort) {
      // Only 5433 reports LISTEN. The log proves the fake listener was queried,
      // never signalled, killed or rebound.
      await script(
        "commands/ss",
        'echo "ss $*" >> "$SETUP_TEST_LOG"; case "$*" in *:5433*) echo "LISTEN 0 128 127.0.0.1:5433 0.0.0.0:*";; esac; exit 0',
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
    await writeFile(join(root, ".env"), `${env}\n`)
    // bun test loads the checkout's .env, and a prior contention run leaves
    // DEV_DB_PORT there. The occupied-port cases must start from the default.
    const setupEnv = { ...process.env }
    delete setupEnv.DEV_DB_PORT
    const result = spawnSync("bash", [join(root, "bin/setup")], {
      encoding: "utf8",
      env: {
        ...setupEnv,
        PATH: `${join(root, "commands")}:${process.env.PATH}`,
        CC: join(root, "commands/compiler"),
        SETUP_TEST_LOG: log,
      },
    })
    const calls = await readFile(log, "utf8").catch(() => "")
    return {
      exitCode: result.status,
      output: (result.stdout ?? "") + (result.stderr ?? ""),
      calls,
      env: await readFile(join(root, ".env"), "utf8"),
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
  const result = await setupFixture("Linux", true, { occupiedPort: true })
  expect(result.exitCode).toBe(0)
  expect(result.env).toContain("DEV_DB_PORT=5434")
  expect(result.output).toContain("port 5433 in use, using 5434")
  expect(result.calls).toContain("bun install --frozen-lockfile")
  expect(result.calls).toContain("migrate")
  expect(result.output).not.toContain("port 5433 is already in use")
  // The stub logs every invocation: ss only observes, docker only starts/stops
  // our own container. Nothing here could kill or rebind the foreign listener.
  expect(result.calls).toContain("ss -lnt sport = :5433")
  expect(result.calls).toContain("ss -lnt sport = :5434")
  expect(result.calls).not.toContain("kill")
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

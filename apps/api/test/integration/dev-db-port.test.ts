import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

/**
 * `DEV_DB_PORT=5434 bin/setup` wrote `:5434` into `.env` but recorded the port nowhere, and
 * `bin/db` re-derived `${DEV_DB_PORT:-5433}` — so `bin/db migrate` hit whatever owned 5433 and
 * `bin/db reset` destroyed the volume, then failed to re-bind. Runs the real scripts in a scratch
 * root with `docker` stubbed on PATH; `$PUBLISHED` is what `docker compose port` answers.
 */

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url))

const DOCKER = `#!/bin/sh
case "$*" in
  *" port postgres 5432") [ -n "$PUBLISHED" ] && echo "127.0.0.1:$PUBLISHED" && exit 0; exit 1 ;;
  *) exit 1 ;;
esac
`

function dbUrl(options: { env?: string; published?: string; variable?: string }): string {
  const root = mkdtempSync(join(tmpdir(), "router-dev-db-port-"))
  try {
    mkdirSync(join(root, "bin/lib"), { recursive: true })
    copyFileSync(join(ROOT, "bin/db"), join(root, "bin/db"))
    copyFileSync(join(ROOT, "bin/lib/dev-db-env"), join(root, "bin/lib/dev-db-env"))
    writeFileSync(join(root, "docker"), DOCKER, { mode: 0o755 })
    if (options.env !== undefined) writeFileSync(join(root, ".env"), options.env)
    const env: Record<string, string> = {
      PATH: `${root}:${process.env.PATH ?? ""}`,
      PUBLISHED: options.published ?? "",
    }
    if (options.variable !== undefined) env.DEV_DB_PORT = options.variable
    const result = spawnSync("bash", [join(root, "bin/db"), "url"], { encoding: "utf8", env })
    expect(result.status).toBe(0)
    return result.stdout.trim()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

/**
 * The port picker only observes listeners. The stub `ss` reports LISTEN for the
 * ports in `occupied` and logs every probe, so a bounded walk can be asserted
 * without binding a real socket or touching any service on this box.
 */
function choosePort(
  preferred: number,
  occupied: number[],
  ssAvailable = true,
): { status: number | null; port: string; probes: string } {
  const root = mkdtempSync(join(tmpdir(), "router-dev-db-choose-"))
  try {
    mkdirSync(join(root, "bin/lib"), { recursive: true })
    copyFileSync(join(ROOT, "bin/lib/dev-db-env"), join(root, "bin/lib/dev-db-env"))
    // An ss shadow on PATH makes occupancy deterministic: the fixture never
    // depends on which ports this box happens to have occupied.
    if (ssAvailable) {
      writeFileSync(
        join(root, "ss"),
        `#!/bin/sh\necho "$*" >> "$PROBES"\ncase "$*" in\n${occupied.map((port) => `  *:${port}*) echo 'LISTEN 0 128 127.0.0.1:${port} 0.0.0.0:*' ;;`).join("\n")}\nesac\nexit 0\n`,
        { mode: 0o755 },
      )
    }
    const probes = join(root, "probes")
    // For the absent case, run with a PATH that has coreutils but no ss: the
    // fixture must not depend on which ports this box happens to have occupied.
    // `bash` is invoked by absolute path so it need not be on that PATH.
    const executable = (tool: string): string | null => {
      const found = spawnSync("bash", ["-c", `command -v ${tool}`], { encoding: "utf8" })
      return found.status === 0 ? found.stdout.trim() : null
    }
    const bash = executable("bash") ?? "/bin/bash"
    let path = `${root}:${process.env.PATH ?? ""}`
    if (!ssAvailable) {
      const bare = join(root, "bare-bin")
      mkdirSync(bare)
      for (const tool of ["grep", "printf"]) {
        const source = executable(tool)
        if (source) symlinkSync(source, join(bare, tool))
      }
      path = bare
    }
    const result = spawnSync(
      bash,
      ["-c", '. bin/lib/dev-db-env; hash -r; dev_db_choose_port "$PREFERRED"'],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          PATH: path,
          PREFERRED: String(preferred),
          PROBES: probes,
        },
      },
    )
    return {
      status: result.status,
      port: result.stdout.trim(),
      probes: existsSync(probes) ? readFileSync(probes, "utf8") : "",
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe("bin/lib/dev-db-env dev_db_choose_port", () => {
  test("keeps the preferred port when it is free", () => {
    const run = choosePort(5433, [])
    expect(run.status).toBe(0)
    expect(run.port).toBe("5433")
    expect(run.probes).toContain("sport = :5433")
  })

  test("moves to the next free port when the preferred one is occupied", () => {
    const run = choosePort(5433, [5433])
    expect(run.status).toBe(0)
    expect(run.port).toBe("5434")
    expect(run.probes).toContain("sport = :5433")
    expect(run.probes).toContain("sport = :5434")
    // Only ss was invoked: no kill, no rebind, no other command.
    expect(
      run.probes
        .split("\n")
        .filter(Boolean)
        .every((line) => line.startsWith("-lnt ")),
    ).toBe(true)
  })

  test("walks up past consecutive occupied ports", () => {
    const run = choosePort(5433, [5433, 5434, 5435])
    expect(run.status).toBe(0)
    expect(run.port).toBe("5436")
    for (const port of [5433, 5434, 5435, 5436]) {
      expect(run.probes).toContain(`sport = :${port}`)
    }
  })

  test("keeps the preferred port when ss is unavailable", () => {
    const run = choosePort(5433, [], false)
    expect(run.status).toBe(0)
    expect(run.port).toBe("5433")
    expect(run.probes).toBe("")
  })
})

describe("bin/db url", () => {
  test("reads the last exported port, ignoring assignments inside exported multiline values", () => {
    expect(
      dbUrl({ env: "export DEV_DB_PORT=5444\nexport OTHER='start\nDEV_DB_PORT=9999\nend'\n" }),
    ).toContain("localhost:5444/")
  })

  test("resolves the last assignment before validating its value", () => {
    expect(dbUrl({ env: 'DEV_DB_PORT=5444\nDEV_DB_PORT="5445" # selected\n' })).toContain(
      "localhost:5445/",
    )
    expect(dbUrl({ env: "DEV_DB_PORT=5444\nDEV_DB_PORT=invalid\n" })).toContain("localhost:5433/")
    expect(dbUrl({ env: "DEV_DB_PORT=5444\nDEV_DB_PORT=\n" })).toContain("localhost:5433/")
  })

  test("uses the port bin/setup recorded in .env when nothing else names one", () => {
    expect(
      dbUrl({
        env: "DATABASE_URL=postgres://router:router@localhost:5434/router\nDEV_DB_PORT=5434\n",
      }),
    ).toBe("postgres://router:router@localhost:5434/router")
  })

  test("prefers the port the running container publishes over the recorded one", () => {
    expect(dbUrl({ env: "DEV_DB_PORT=5434\n", published: "5440" })).toContain("localhost:5440/")
  })

  test("lets an explicit DEV_DB_PORT win over everything", () => {
    expect(dbUrl({ env: "DEV_DB_PORT=5434\n", published: "5440", variable: "5441" })).toContain(
      "localhost:5441/",
    )
  })

  test("falls back to 5433 with nothing recorded and nothing running", () => {
    expect(dbUrl({})).toContain("localhost:5433/")
  })
})

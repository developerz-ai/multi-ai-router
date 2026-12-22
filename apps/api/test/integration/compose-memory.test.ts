import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { parseEnv } from "../../src/config/env"

/**
 * The bundled compose file caps the router's memory, and the default concurrency decides how much of
 * it Claude subprocesses may take. A cap below the sum is an out-of-memory kill at the load the
 * defaults allow. The two figures are the measured ones in docs/idea/09-deployment.md, Sizing.
 */
const BASELINE_MB = 512
const SUBPROCESS_MB = 245

test("the compose memory limit covers the default subprocess concurrency", () => {
  const compose = readFileSync(
    fileURLToPath(new URL("../../../../docker-compose.yml", import.meta.url)),
    "utf8",
  )
  const limitGb = Number(/^ +memory: ([\d.]+)G$/m.exec(compose)?.[1])
  const env = parseEnv({
    ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
    DATABASE_URL: "postgres://router:router@localhost:5432/router",
  })

  expect(limitGb * 1024).toBeGreaterThanOrEqual(
    BASELINE_MB + SUBPROCESS_MB * env.claudeSdkMaxConcurrency,
  )
})

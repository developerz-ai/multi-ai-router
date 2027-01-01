import { expect, test } from "bun:test"
import { parseEnv } from "../../../src/config/env"
import {
  createKeyRateAuthority,
  createRightsExchange,
  KEY_RATE_PATH,
} from "../../../src/services/dataplane/key-rate-authority"

const token = "fixture-authority-token".repeat(2)
const policy = {
  version: 2 as const,
  id: "11111111-1111-4111-8111-111111111111",
  revision: 1000,
  limit: 2,
  windowMs: 2000,
}
function fixture(maxKeys = 2) {
  const clock = { now: 10_000 }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: createKeyRateAuthority({
      token,
      maxKeys,
      maxPending: 4,
      timeoutMs: 1000,
      leaseMs: 100,
      batchSize: 1,
      now: () => clock.now,
    }),
  })
  return { server, clock, config: { url: server.url.origin, token, timeoutMs: 1000 } }
}
test("partial or unsafe shared authority configuration refuses boot", () => {
  const base = {
    DATABASE_URL: "postgres://fixture@127.0.0.1/fixture",
    ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  }
  const enabled = {
    ...base,
    KEY_RATE_AUTHORITY_URL: "https://private-authority.test",
    KEY_RATE_AUTHORITY_TOKEN: token,
  }
  expect(parseEnv(base).dataPlane.keyRateAuthority).toBeUndefined()
  expect(parseEnv(enabled).dataPlane.keyRateAuthority?.timeoutMs).toBe(50)
  expect(() => parseEnv({ ...base, KEY_RATE_AUTHORITY_TOKEN: token })).toThrow(
    "must be configured together",
  )
  for (const url of ["http://private-authority.test", "https://user@private-authority.test"])
    expect(() => parseEnv({ ...enabled, KEY_RATE_AUTHORITY_URL: url })).toThrow(
      "must be a private HTTPS origin",
    )
})
test("authority entry point admits with five settings and exits 1 for invalid env", async () => {
  const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = reservation.port
  await reservation.stop(true)
  const env = {
    KEY_RATE_AUTHORITY_TOKEN: token,
    KEY_RATE_LISTEN_PORT: String(port),
    KEY_RATE_MAX_KEYS: "2",
    KEY_RATE_MAX_PENDING: "4",
    KEY_RATE_REQUEST_TIMEOUT_MS: "1000",
  }
  const start = (settings: Record<string, string>) =>
    Bun.spawn([process.execPath, "--no-env-file", "apps/api/src/bin/key-rate-authority.ts"], {
      env: settings,
      stdout: "ignore",
      stderr: "pipe",
    })
  const invalid = start({ ...env, KEY_RATE_MAX_KEYS: "0" })
  expect(await invalid.exited).toBe(1)
  expect(await new Response(invalid.stderr).text()).toBe(
    "Invalid key admission authority configuration\n",
  )
  const child = start(env)
  try {
    const url = `http://127.0.0.1:${port}`
    const deadline = Date.now() + 5000
    for (;;) {
      if (child.exitCode !== null) throw new Error("authority exited before listening")
      try {
        await fetch(url)
        break
      } catch {
        if (Date.now() >= deadline) throw new Error("authority did not listen within 5s")
        await Bun.sleep(20)
      }
    }
    const exchange = createRightsExchange({ url, token, timeoutMs: 1000 })
    const grant = await exchange({ ...policy, grant: crypto.randomUUID() })
    expect(grant.count).toBe(2)
    expect((await exchange({ ...policy, grant: crypto.randomUUID() })).count).toBe(0)
    expect((await fetch(`${url}/v1/admit`, { method: "POST" })).status).toBe(404)
  } finally {
    child.kill()
    await child.exited
    expect(await new Response(child.stderr).text()).toBe("")
  }
}, 10_000)

test("HTTP rights retain usage through edits and refuse stale policies and duplicate grants", async () => {
  const { server, config, clock } = fixture(1)
  try {
    const exchange = createRightsExchange(config)
    const original = { ...policy, limit: 10, windowMs: 86_400_000 }
    const first = await exchange({ ...original, grant: crypto.randomUUID() })
    const raised = { ...original, revision: 2000, limit: 20 }
    const second = await exchange({
      ...raised,
      grant: crypto.randomUUID(),
      settle: { grant: first.grant, used: 1 },
    })
    expect(second.count).toBe(1)
    await expect(exchange({ ...original, grant: crypto.randomUUID() })).rejects.toThrow(
      "Shared key admission unavailable",
    )
    const lowered = { ...raised, revision: 3000, limit: 2 }
    const third = await exchange({
      ...lowered,
      grant: crypto.randomUUID(),
      settle: { grant: second.grant, used: 1 },
    })
    expect(third.count).toBe(0)
    expect(third.exhausted).toBe(true)
    await expect(exchange({ ...lowered, limit: 3, grant: crypto.randomUUID() })).rejects.toThrow()
    await expect(
      exchange({ ...lowered, id: crypto.randomUUID(), grant: crypto.randomUUID() }),
    ).rejects.toThrow()
    clock.now += 86_400_100
    expect((await exchange({ ...lowered, grant: crypto.randomUUID() })).count).toBe(1)
  } finally {
    server.stop(true)
  }
})
test("protocol refuses anonymous, malformed and oversized envelopes without reserving", async () => {
  const { server, config } = fixture()
  try {
    const send = (body: string, credential?: string) =>
      fetch(new URL(KEY_RATE_PATH, server.url), {
        method: "POST",
        headers: credential ? { authorization: `Bearer ${credential}` } : {},
        body,
      })
    expect((await send("{}")).status).toBe(401)
    expect((await send("{}", token)).status).toBe(400)
    expect((await send("x".repeat(2048), token)).status).toBe(400)
    expect(
      (await createRightsExchange(config)({ ...policy, grant: crypto.randomUUID() })).count,
    ).toBe(1)
  } finally {
    server.stop(true)
  }
})
test("a malformed reply never grants local rights and no exchange is retried", async () => {
  let calls = 0
  const exchange = createRightsExchange(
    { url: "http://127.0.0.1:1", token, timeoutMs: 10 },
    async () => {
      calls++
      return new Response('{"allowed":true}')
    },
  )
  await expect(exchange({ ...policy, grant: crypto.randomUUID() })).rejects.toThrow(
    "Shared key admission unavailable",
  )
  expect(calls).toBe(1)
})

import { expect, test } from "bun:test"
import { parseEnv } from "../../../src/config/env"
import {
  createKeyRateAuthority,
  createKeyRateClient,
  KEY_RATE_PATH,
} from "../../../src/services/dataplane/key-rate-authority"

const token = "fixture-authority-token".repeat(2)
const key = {
  id: "11111111-1111-4111-8111-111111111111",
  rateLimitRequests: 1,
  rateLimitWindowSeconds: 2,
}
const another = { ...key, id: "22222222-2222-4222-8222-222222222222" }

function fixture(maxKeys = 2) {
  const clock = { now: 10_000 }
  const handler = createKeyRateAuthority({
    token,
    maxKeys,
    maxPending: 4,
    timeoutMs: 1000,
    now: () => clock.now,
  })
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler })
  const config = { url: server.url.origin, token, timeoutMs: 1000 }
  return { server, clock, config }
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
  for (const url of ["http://private-authority.test", "https://user@private-authority.test"]) {
    expect(() => parseEnv({ ...enabled, KEY_RATE_AUTHORITY_URL: url })).toThrow(
      "must be a private HTTPS origin",
    )
  }
})

test("two clients share one exact window without replay or live eviction", async () => {
  const { server, clock, config } = fixture(1)
  try {
    const a = createKeyRateClient(config)
    const b = createKeyRateClient(config)
    const answers = await Promise.all([a(key), b(key)])
    expect(answers.filter((answer) => answer.allowed)).toHaveLength(1)
    expect(answers.find((answer) => !answer.allowed)).toEqual({
      allowed: false,
      retryAfterSeconds: 2,
      resetsAt: new Date(12_000),
    })
    await expect(a(another)).rejects.toThrow("Shared key admission unavailable")
    await expect(b({ ...key, rateLimitRequests: 2 })).rejects.toThrow(
      "Shared key admission unavailable",
    )
    clock.now = 11_999
    expect(await a(key)).toMatchObject({ allowed: false, retryAfterSeconds: 1 })
    clock.now++
    expect(await a(another)).toEqual({ allowed: true })
    await expect(b(key)).rejects.toThrow("Shared key admission unavailable")
  } finally {
    server.stop(true)
  }
})

test("the protocol refuses anonymous, malformed and oversized requests without spending", async () => {
  const { server, config } = fixture()
  try {
    const url = new URL(KEY_RATE_PATH, server.url)
    const send = (body: string, credential?: string) =>
      fetch(url, {
        method: "POST",
        headers: credential ? { authorization: `Bearer ${credential}` } : {},
        body,
      })
    expect((await send("{}")).status).toBe(401)
    expect((await send("{}", token)).status).toBe(400)
    expect((await send("x".repeat(2048), token)).status).toBe(400)
    const check = createKeyRateClient(config)
    expect(await check(key)).toEqual({ allowed: true })
    expect(await check(another)).toEqual({ allowed: true })
  } finally {
    server.stop(true)
  }
})

test("client gives a lost or invalid reply no second chance to spend", async () => {
  const config = { url: "http://127.0.0.1:1", token, timeoutMs: 10 }
  let calls = 0
  const check = createKeyRateClient(config, async (_url, init) => {
    calls++
    expect(init?.redirect).toBe("error")
    return new Response('{"version":1,"allowed":true,"extra":true}')
  })
  await expect(check(key)).rejects.toThrow("Shared key admission unavailable")
  expect(calls).toBe(1)
  const hanging = createKeyRateClient(config, (_url, init) => {
    calls++
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new Error("fixture timeout")), {
        once: true,
      })
    })
  })
  await expect(hanging(key)).rejects.toThrow("Shared key admission unavailable")
  expect(calls).toBe(2)
})

import { describe, expect, test } from "bun:test"
import { createAuditRecorder } from "../../../src/services/admin"
import { createCredentialCipher } from "../../../src/services/crypto/cipher"
import {
  createDeviceGrantService,
  type DeviceGrantServiceDeps,
} from "../../../src/services/device-grant"
import { createKeysService } from "../../../src/services/keys"
import { createMemoryStore } from "../../support/memory-store"
import { silentLogger } from "../../support/silent-logger"

/** What the store failing at the two awaited moments does to a waiting client: nothing it cannot retry. */

const NOW = new Date("2026-12-24T12:00:00.000Z")
const ASKED = { clientId: "lol", clientName: null, deviceName: null, profile: null }

function harness(
  wrap: (keys: DeviceGrantServiceDeps["keys"]) => DeviceGrantServiceDeps["keys"],
  wrapAudit: (audit: DeviceGrantServiceDeps["audit"]) => DeviceGrantServiceDeps["audit"] = (a) => a,
) {
  const store = createMemoryStore()
  const now = () => NOW
  const audit = createAuditRecorder(store.audit, silentLogger())
  const errors: string[] = []
  const deps: DeviceGrantServiceDeps = {
    keys: wrap(
      createKeysService({
        logger: silentLogger(),
        mutations: store.mutations,
        onCommitted: () => {},
        keys: store.keys,
        cipher: createCredentialCipher({ key: new Uint8Array(32).fill(3) }),
        audit,
        now,
      }),
    ),
    audit: wrapAudit(audit),
    logger: { error: (message) => void errors.push(message) },
    now,
    limits: {
      ttlSeconds: 600,
      pollIntervalSeconds: 5,
      maxPending: 10,
      maxPendingPerAddress: 10,
      keyLifetimeDays: 90,
    },
  }
  const service = createDeviceGrantService(deps)
  const started = service.start({ ...ASKED, address: "unknown" })
  if (started.kind !== "started") throw new Error("not started")
  return { deps, service, store, errors, ...started }
}

/** Fails its first call, then is the real thing. */
function failingOnce<A extends unknown[], R>(call: (...args: A) => Promise<R>) {
  let failed = false
  return (...args: A): Promise<R> => {
    if (failed) return call(...args)
    failed = true
    return Promise.reject(new Error("connect ECONNREFUSED"))
  }
}

const BODY = { name: "admin/lol", scope: { kind: "all" as const } }
const BODY_OF = (over: { readonly lifetimeDays?: number | null }) => ({ ...BODY, ...over })

describe("the store does not answer", () => {
  test("while minting: the approval fails, and the request waits for another try", async () => {
    const h = harness((keys) => ({ ...keys, create: failingOnce(keys.create) }))
    await expect(h.service.approve(h.userCode, BODY)).rejects.toThrow("ECONNREFUSED")
    expect((await h.service.poll(h.deviceCode, "lol")).kind).toBe("authorization_pending")
    expect((await h.service.approve(h.userCode, BODY)).ok).toBe(true)
  })

  test("while handing over: the client is told to come back, and the next poll has the key", async () => {
    const h = harness((keys) => ({ ...keys, deliver: failingOnce(keys.deliver) }))
    await h.service.approve(h.userCode, BODY)
    expect(await h.service.poll(h.deviceCode, "lol")).toEqual({
      kind: "temporarily_unavailable",
      retryAfterSeconds: 5,
    })
    expect(h.errors).toEqual(["an approved key could not be handed to its client"])
    expect(await h.service.poll(h.deviceCode, "lol")).toMatchObject({
      kind: "granted",
      name: "admin/lol",
      scope: "all",
    })
    expect((await h.service.poll(h.deviceCode, "lol")).kind).toBe("invalid_grant")
  })

  test("while denying: nothing was denied, so nothing is claimed to be, and the next try holds", async () => {
    const h = harness(
      (keys) => keys,
      (audit) => ({ ...audit, record: failingOnce(audit.record) }),
    )
    await expect(h.service.deny(h.userCode)).rejects.toThrow("ECONNREFUSED")
    expect((await h.service.poll(h.deviceCode, "lol")).kind).toBe("authorization_pending")
    expect(await h.service.deny(h.userCode)).toMatchObject({ ok: true, value: { denied: true } })
    expect((await h.service.poll(h.deviceCode, "lol")).kind).toBe("access_denied")
  })
})

describe("how long the key lives", () => {
  const DAY_S = 86_400
  const grant = async (body: Partial<Parameters<typeof BODY_OF>[0]> = {}) => {
    const h = harness((keys) => keys)
    const approved = await h.service.approve(h.userCode, BODY_OF(body))
    const answer = await h.service.poll(h.deviceCode, "lol")
    if (!approved.ok || answer.kind !== "granted") throw new Error("not granted")
    return { expiresAt: approved.value.expiresAt, expiresIn: answer.expiresInSeconds, h }
  }

  test("an approval that names no length gets the configured one, counted by the router's clock", async () => {
    const { expiresAt, expiresIn, h } = await grant()
    expect(expiresAt).toBe("2027-03-24T12:00:00.000Z")
    expect(expiresIn).toBe(90 * DAY_S)
    expect(h.store.rows.keys[0]).toMatchObject({ viaConnect: true })
  })

  test("a chosen length, and never", async () => {
    expect(await grant({ lifetimeDays: 30 })).toMatchObject({ expiresIn: 30 * DAY_S })
    expect(await grant({ lifetimeDays: null })).toMatchObject({ expiresAt: null, expiresIn: null })
  })
})

test("one IPv6 line is one address, however many /64s it is handed", () => {
  const { deps } = harness((keys) => keys)
  const limits = { ...deps.limits, maxPending: 100, maxPendingPerAddress: 3 }
  const service = createDeviceGrantService({ ...deps, limits })
  const ask = (address: string) => service.start({ ...ASKED, address }).kind
  const line = [1, 2, 3, 4].map((subnet) => ask(`2001:db8:1:${subnet}::1`))
  expect(line).toEqual(["started", "started", "started", "full"])
  expect(ask("2001:db8:2:1::1")).toBe("started")
})

test("an IPv4 client on a dual-stack socket is shown and counted as its IPv4 address", async () => {
  const { deps } = harness((keys) => keys)
  const service = createDeviceGrantService({
    ...deps,
    limits: { ...deps.limits, maxPendingPerAddress: 1 },
  })
  const ask = (address: string) => service.start({ ...ASKED, address })
  const started = ask("::ffff:192.0.2.1")
  if (started.kind !== "started") throw new Error("not started")
  expect(await service.find(started.userCode, "ops@example.test")).toMatchObject({
    ok: true,
    value: { address: "192.0.2.1" },
  })
  expect(ask("192.0.2.1").kind).toBe("full")
})

test("an address the router could not resolve is shown as none, never as a name", async () => {
  const h = harness((keys) => keys)
  expect(await h.service.find(h.userCode, "ops@example.test")).toMatchObject({
    ok: true,
    value: { address: null, clientName: null, deviceName: null, suggestedName: "ops/lol" },
  })
})

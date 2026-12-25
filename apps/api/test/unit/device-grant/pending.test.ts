import { describe, expect, test } from "bun:test"
import { generateDeviceCode } from "../../../src/services/device-grant/codes"
import {
  createPendingGrants,
  type GrantRequest,
  type PendingGrants,
} from "../../../src/services/device-grant/pending"

/**
 * The state machine behind `/v1/connect/*` and `/api/admin/connect/*`: every rule a stranger on one
 * side and an operator on the other could meet in the wrong order. A clock the test moves, codes it
 * chose, no I/O.
 */

const TTL = 600_000
const INTERVAL = 5_000
const START = 1_000_000

const LETTERS = "BCDFGHJKLMNPQRSTVWXZ"

function grants(over: Partial<Parameters<typeof createPendingGrants>[0]> = {}) {
  let count = 0
  const next = () => {
    count += 1
    return LETTERS.charAt(count % 20) + LETTERS.charAt(Math.floor(count / 20) % 20)
  }
  return createPendingGrants({
    ttlMs: TTL,
    pollIntervalMs: INTERVAL,
    maxPending: 100,
    maxPendingPerAddress: 50,
    codes: {
      device: () => `${next()}-a-device-code-of-32-random-bytes`,
      user: () => `BBBB-BB${next()}`,
    },
    ...over,
  })
}

const request = (over: Partial<GrantRequest> = {}): GrantRequest => ({
  clientId: "lol",
  clientName: "lol 1.7",
  deviceName: "seb@devbox",
  profile: null,
  address: "203.0.113.7",
  addressKey: "ip:a",
  ...over,
})

function started(pending: PendingGrants, at = START, over: Partial<GrantRequest> = {}) {
  const outcome = pending.start(request(over), at)
  if (outcome.kind !== "started") throw new Error(`not started: ${outcome.kind}`)
  return outcome
}

function approve(pending: PendingGrants, userCode: string, at: number, keyId = "key-1"): void {
  const claim = pending.claim(userCode, at)
  if (claim === undefined) throw new Error("nothing to approve")
  claim.approve(keyId)
}

function deny(pending: PendingGrants, userCode: string, at: number): void {
  const claim = pending.claim(userCode, at)
  if (claim === undefined) throw new Error("nothing to deny")
  claim.deny()
}

describe("polling", () => {
  test("an unknown code, a near miss and another client's id are all invalid_grant", () => {
    const pending = grants()
    const { deviceCode } = started(pending)
    // Same leading slice, so the lookup finds the request and the comparison must refuse it.
    const nearMiss = `${deviceCode.slice(0, -1)}!`
    expect(pending.poll("never-issued", "lol", START).kind).toBe("invalid_grant")
    expect(pending.poll("", "lol", START).kind).toBe("invalid_grant")
    expect(pending.poll(nearMiss, "lol", START).kind).toBe("invalid_grant")
    expect(pending.poll(deviceCode, "codex", START).kind).toBe("invalid_grant")
    expect(pending.poll(deviceCode, "lol", START).kind).toBe("authorization_pending")
  })

  test("a poll before the interval is slow_down, and does not end the request", () => {
    const pending = grants()
    const { deviceCode } = started(pending)
    const poll = (at: number) => pending.poll(deviceCode, "lol", at).kind
    expect(poll(START)).toBe("authorization_pending")
    expect(poll(START + INTERVAL - 1)).toBe("slow_down")
    // Measured from the last poll, early or not: hammering never earns an answer.
    expect(poll(START + INTERVAL)).toBe("slow_down")
    expect(poll(START + 2 * INTERVAL)).toBe("authorization_pending")
  })

  test("past its time a request nobody approved is expired_token", () => {
    const pending = grants()
    const waiting = started(pending)
    const denied = started(pending)
    deny(pending, denied.userCode, START)
    for (const { deviceCode } of [waiting, denied])
      expect(pending.poll(deviceCode, "lol", START + TTL).kind).toBe("expired_token")
  })

  test("a key approved in the last second is still fetched after it, for one more lifetime", () => {
    const pending = grants()
    const last = START + TTL - 1
    const fetched = started(pending)
    const forgotten = started(pending)
    approve(pending, fetched.userCode, last, "key-9")
    approve(pending, forgotten.userCode, last)
    // The client's own clock started later than ours, so its last poll lands past the end.
    expect(pending.poll(fetched.deviceCode, "lol", START + TTL + 1)).toMatchObject({
      kind: "ready",
      keyId: "key-9",
    })
    expect(pending.poll(forgotten.deviceCode, "lol", START + 2 * TTL).kind).toBe("expired_token")
  })

  test("a denial is access_denied, at any pace", () => {
    const pending = grants()
    const { deviceCode, userCode } = started(pending)
    expect(pending.poll(deviceCode, "lol", START).kind).toBe("authorization_pending")
    deny(pending, userCode, START + 1)
    expect(pending.poll(deviceCode, "lol", START + 2).kind).toBe("access_denied")
  })

  test("an approval is handed to one poll; the code is then worth nothing", () => {
    const pending = grants()
    const { deviceCode, userCode } = started(pending)
    approve(pending, userCode, START, "key-9")

    const ready = pending.poll(deviceCode, "lol", START + 1)
    if (ready.kind !== "ready") throw new Error(ready.kind)
    expect(ready.keyId).toBe("key-9")
    // A second poll while the first one is still reading the key cannot have it too.
    expect(pending.poll(deviceCode, "lol", START + 2).kind).toBe("authorization_pending")
    ready.settle()
    expect(pending.poll(deviceCode, "lol", START + 3).kind).toBe("invalid_grant")
  })

  test("a hand-over that failed is put back for the next poll", () => {
    const pending = grants()
    const { deviceCode, userCode } = started(pending)
    approve(pending, userCode, START)
    const first = pending.poll(deviceCode, "lol", START + 1)
    if (first.kind !== "ready") throw new Error(first.kind)
    first.release()
    expect(pending.poll(deviceCode, "lol", START + 2).kind).toBe("ready")
  })
})

describe("deciding", () => {
  test("unknown, denied, approved, used and expired codes name nothing", () => {
    const pending = grants()
    const nothing = (userCode: string, at = START) => {
      expect(pending.find(userCode, at)).toBeUndefined()
      expect(pending.claim(userCode, at)).toBeUndefined()
    }
    nothing("ZZZZ-ZZZZ")
    const denied = started(pending)
    deny(pending, denied.userCode, START)
    nothing(denied.userCode)
    const approved = started(pending)
    approve(pending, approved.userCode, START)
    nothing(approved.userCode)
    nothing(started(pending).userCode, START + TTL)
  })

  test("one approval at a time: a second one, or a denial, finds nothing while the first is minting", () => {
    const pending = grants()
    const { deviceCode, userCode } = started(pending)
    const claim = pending.claim(userCode, START)
    expect(claim?.request.clientId).toBe("lol")
    expect(pending.claim(userCode, START)).toBeUndefined()
    expect(pending.poll(deviceCode, "lol", START).kind).toBe("authorization_pending")
    // The mint was refused (a taken name): the request waits for another try.
    claim?.release()
    expect(pending.find(userCode, START)).toBeDefined()
    expect(pending.claim(userCode, START)).toBeDefined()
  })

  test("what the approval page reads is what the client said when it started", () => {
    const pending = grants()
    const { userCode, expiresAt } = started(pending)
    expect(pending.find(userCode, START + 1)).toMatchObject({
      ...request(),
      userCode,
      requestedAt: START,
      expiresAt,
    })
    expect(expiresAt).toBe(START + TTL)
  })
})

describe("the bounds on what an anonymous caller can make the router hold", () => {
  test("one address may hold only so many, and is told when the next one frees", () => {
    const pending = grants({ maxPendingPerAddress: 2 })
    started(pending, START)
    started(pending, START + 30_000)
    expect(pending.start(request(), START + 60_000)).toEqual({
      kind: "full",
      retryAfterSeconds: (TTL - 60_000) / 1_000,
    })
    // Another address is not held back by this one.
    started(pending, START + 60_000, { addressKey: "ip:b" })
    // The first one's time is up: its slot is free, without a timer.
    started(pending, START + TTL)
  })

  test("the whole router holds only so many, whatever the addresses", () => {
    const pending = grants({ maxPending: 3 })
    for (const addressKey of ["ip:a", "ip:b", "ip:c"]) started(pending, START, { addressKey })
    expect(pending.start(request({ addressKey: "ip:d" }), START + 1).kind).toBe("full")
  })

  test("a decided request gives its slot back", () => {
    const pending = grants({ maxPendingPerAddress: 1 })
    deny(pending, started(pending).userCode, START)
    const { deviceCode, userCode } = started(pending)
    approve(pending, userCode, START)
    // Approved and not fetched still holds a key to hand over, so it still counts.
    expect(pending.start(request(), START).kind).toBe("full")
    const ready = pending.poll(deviceCode, "lol", START)
    if (ready.kind === "ready") ready.settle()
    started(pending)
  })

  test("a flood that never stops keeps at most two lifetimes of requests in memory", () => {
    const pending = grants({ maxPending: 10, maxPendingPerAddress: 10 })
    for (let at = START; at < START + 6 * TTL; at += 1_000) pending.start(request(), at)
    expect(pending.size()).toBeLessThanOrEqual(20)
  })

  test("a user code already on a screen is never given to a second request", () => {
    const drawn = ["BBBB-BBBB", "BBBB-BBBB", "CCCC-CCCC"]
    const pending = grants({
      codes: { device: generateDeviceCode, user: () => drawn.shift() ?? "DDDD-DDDD" },
    })
    expect(started(pending).userCode).toBe("BBBB-BBBB")
    expect(started(pending).userCode).toBe("CCCC-CCCC")
  })
})

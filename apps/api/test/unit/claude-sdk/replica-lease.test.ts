import { describe, expect, test } from "bun:test"
import type { AccountReplicaLeaseRepository } from "@multi-ai-router/db"
import {
  createReplicaLeaseManager,
  type ReplicaAttachment,
} from "../../../src/providers/claude-sdk/replica-lease"

function fixture(safetyMarginMs = 0) {
  let time = 0
  let acquired: () => Promise<void> = async () => {}
  let renew: () => Promise<boolean> = async () => true
  let attach: () => Promise<void> = async () => {}
  let quiesce: () => Promise<void> = async () => {}
  let release: () => Promise<boolean> = async () => true
  let handoffRead: () => Promise<void> = async () => {}
  let generation = 0n
  let handoffOwner: string | undefined
  let acquireAllowed = true
  const calls: string[] = []
  const repository: AccountReplicaLeaseRepository = {
    async acquire(accountId, owner) {
      calls.push(`acquire:${accountId}`)
      await acquired()
      if (!acquireAllowed) return undefined
      return {
        accountId,
        owner,
        generation: ++generation,
        expiresAt: new Date(),
        storageIdentity: null,
        state: "attaching",
        handoffOwner: null,
        handoffRequestedAt: null,
        handoffSeen: [],
      }
    },
    heartbeat: () => renew(),
    async requestHandoff(_accountId, successor) {
      calls.push(`handoff:${successor}`)
      handoffOwner = successor
      return true
    },
    async handoffOf() {
      await handoffRead()
      return handoffOwner === undefined
        ? undefined
        : { owner: handoffOwner, requestedAt: new Date() }
    },
    async clearHandoff() {
      calls.push("clearHandoff")
      handoffOwner = undefined
      return true
    },
    async ready() {
      calls.push("ready")
      return true
    },
    async drain() {
      calls.push("drain")
      return true
    },
    async release() {
      calls.push("release")
      return release()
    },
  }
  const storage: ReplicaAttachment = {
    identity: "fixture-volume",
    async attach() {
      calls.push("attach")
      await attach()
    },
  }
  const manager = createReplicaLeaseManager(
    repository,
    storage,
    { ttlMs: 1000, heartbeatMs: 100, batchSize: 2, safetyMarginMs },
    () => time,
    () => quiesce(),
  )
  return {
    manager,
    calls,
    quiesce: (fn: () => Promise<void>) => {
      quiesce = fn
    },
    release: (fn: () => Promise<boolean>) => {
      release = fn
    },
    handoffRead: (fn: () => Promise<void>) => {
      handoffRead = fn
    },
    acquisition: (fn: () => Promise<void>) => {
      acquired = fn
    },
    clock: (value: number) => {
      time = value
    },
    acquisitions: (allowed: boolean) => {
      acquireAllowed = allowed
    },
    preparation: (fn: () => Promise<void>) => {
      storage.prepare = fn
    },
    handoff: (successor: string | undefined) => {
      handoffOwner = successor
    },
    renewal: (fn: () => Promise<boolean>) => {
      renew = fn
    },
    attachment: (fn: () => Promise<void>) => {
      attach = fn
    },
  }
}
describe("replica-lease conservative local authority", () => {
  test("nonzero margin expires acquisition at equality, not database TTL", async () => {
    const f = fixture(200)
    const handle = await f.manager.ensure("a")
    expect(handle?.remainingMs()).toBe(800)
    f.clock(799)
    expect(handle?.valid()).toBe(true)
    f.clock(800)
    expect(handle?.valid()).toBe(false)
  })
  test("delayed acquisition at margin boundary never attaches", async () => {
    const f = fixture(200)
    let resolve = () => {}
    f.acquisition(
      () =>
        new Promise<void>((done) => {
          resolve = done
        }),
    )
    const acquisition = f.manager.ensure("a")
    f.clock(800)
    resolve()
    expect(await acquisition).toBeUndefined()
    expect(f.calls).toEqual(["acquire:a"])
  })
  test("renewal margin is measured before the database round trip", async () => {
    const f = fixture(200)
    const handle = await f.manager.ensure("a")
    let resolve = (_accepted: boolean) => {}
    f.renewal(
      () =>
        new Promise<boolean>((done) => {
          resolve = done
        }),
    )
    f.clock(400)
    const renewal = f.manager.renew()
    f.clock(700)
    resolve(true)
    await renewal
    expect(handle?.remainingMs()).toBe(500)
    f.clock(1199)
    expect(handle?.valid()).toBe(true)
    f.clock(1200)
    expect(handle?.valid()).toBe(false)
  })
  test("renewal arriving at the old margin boundary cannot resurrect authority", async () => {
    const f = fixture(200)
    const handle = await f.manager.ensure("a")
    let resolve = (_accepted: boolean) => {}
    f.renewal(
      () =>
        new Promise<boolean>((done) => {
          resolve = done
        }),
    )
    f.clock(400)
    const renewal = f.manager.renew()
    f.clock(800)
    resolve(true)
    await renewal
    expect(handle?.valid()).toBe(false)
    expect(handle?.signal.aborted).toBe(true)
    expect((await f.manager.ensure("a"))?.generation).toBe(2n)
  })
  test("attachment precedes readiness; deadline expiry invalidates retained handles", async () => {
    const f = fixture()
    const handle = await f.manager.ensure("a")
    expect(f.calls).toEqual(["acquire:a", "attach", "ready"])
    expect(handle?.valid()).toBe(true)
    f.clock(1000)
    expect(handle?.valid()).toBe(false)
    expect(handle?.signal.aborted).toBe(true)
  })
  test("delayed renewal cannot resurrect an expired generation", async () => {
    const f = fixture()
    const handle = await f.manager.ensure("a")
    let resolve: (value: boolean) => void = () => {}
    f.renewal(
      () =>
        new Promise<boolean>((done) => {
          resolve = done
        }),
    )
    f.clock(500)
    const renewal = f.manager.renew()
    f.clock(1001)
    resolve(true)
    await renewal
    expect(handle?.valid()).toBe(false)
    expect((await f.manager.ensure("a"))?.generation).toBe(2n)
  })
  test("a failed renewal keeps the earned deadline, and reaching it fails closed", async () => {
    const f = fixture(200)
    const handle = await f.manager.ensure("a")
    f.renewal(async () => {
      throw new Error("database unavailable")
    })
    for (const at of [100, 200, 799]) {
      f.clock(at)
      await f.manager.renew()
      expect(handle?.valid()).toBe(true)
      expect(handle?.signal.aborted).toBe(false)
    }
    // Never extended by the failures: the acquire-time margin still ends it.
    f.clock(800)
    await f.manager.renew()
    expect(handle?.valid()).toBe(false)
    expect(handle?.signal.aborted).toBe(true)
    expect(() => handle?.assert()).toThrow("account replica ownership unavailable")
  })
  test("a renewal that succeeds after a failed one extends the same generation", async () => {
    const f = fixture(200)
    const handle = await f.manager.ensure("a")
    f.renewal(async () => {
      throw new Error("connection reset")
    })
    f.clock(100)
    await f.manager.renew()
    f.renewal(async () => true)
    f.clock(200)
    await f.manager.renew()
    expect(handle?.remainingMs()).toBe(800)
    expect(f.calls).toEqual(["acquire:a", "attach", "ready"])
  })
  test("a refused renewal and a backward clock fail closed at once", async () => {
    for (const failure of ["refused", "clock"]) {
      const f = fixture()
      const handle = await f.manager.ensure("a")
      if (failure === "refused") {
        f.renewal(async () => false)
        await f.manager.renew()
      } else {
        f.clock(-1)
      }
      expect(handle?.valid()).toBe(false)
      expect(() => handle?.assert()).toThrow("account replica ownership unavailable")
    }
  })
  test("clock failure permanently closes acquisition even after the clock recovers", async () => {
    const f = fixture()
    await f.manager.ensure("a")
    f.clock(Number.NaN)
    expect(f.manager.eligible("a")).toBe(false)
    f.clock(1)
    expect(await f.manager.ensure("b")).toBeUndefined()
    expect(f.calls).not.toContain("acquire:b")
  })
  test("release follows confirmed quiescence; uncertainty never releases", async () => {
    for (const uncertain of [false, true]) {
      const f = fixture()
      const handle = await f.manager.ensure("a")
      const stopped = f.manager.stop(async () => {
        expect(f.manager.eligible("a")).toBe(false)
        f.calls.push("quiescent")
        if (uncertain) throw new Error("uncertain")
      })
      if (uncertain) await expect(stopped).rejects.toThrow("uncertain")
      else await stopped
      expect(f.calls.slice(3)).toEqual(
        uncertain ? ["quiescent"] : ["quiescent", "drain", "release"],
      )
      expect(handle?.signal.aborted).toBe(true)
    }
  })
  test("reconciliation is bounded and duplicate acquisitions single flight", async () => {
    const f = fixture()
    await f.manager.reconcile(["a", "b", "c"])
    await Promise.all([f.manager.ensure("a"), f.manager.ensure("a")])
    expect(f.calls.filter((call) => call.startsWith("acquire:"))).toEqual([
      "acquire:a",
      "acquire:b",
    ])
    await f.manager.reconcile(["a", "b", "c"])
    expect(f.manager.eligible("c")).toBe(true)
  })
  test("failed attachment retries with fresh authority instead of retaining a dead entry", async () => {
    const f = fixture()
    f.attachment(async () => {
      throw new Error("attachment unavailable")
    })
    expect(await f.manager.ensure("a")).toBeUndefined()
    f.attachment(async () => {})
    expect((await f.manager.ensure("a"))?.generation).toBe(2n)
    expect(f.calls).toEqual(["acquire:a", "attach", "acquire:a", "attach", "ready"])
  })
  test("stop during attachment never publishes readiness or releases before drain", async () => {
    const f = fixture()
    let attached = () => {}
    let entered = () => {}
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    f.attachment(
      () =>
        new Promise<void>((resolve) => {
          attached = resolve
          entered()
        }),
    )
    const acquiring = f.manager.ensure("a")
    await started
    let stopped = false
    const stopping = f.manager
      .stop(async () => {})
      .then(() => {
        stopped = true
      })
    await Bun.sleep(1)
    expect(stopped).toBe(false)
    attached()
    expect(await acquiring).toBeUndefined()
    await stopping
    expect(f.calls).not.toContain("ready")
    expect(f.calls).not.toContain("release")
  })
})

test("authority ends at the deadline even when nothing asks", async () => {
  // The test asserts the deadline falls inside its own safety margin. A loaded runner can add
  // tens of milliseconds of timer slack, so leave room above the margin without changing the
  // ordering being proved (deadline before TTL).
  const policy = { ttlMs: 2_500, heartbeatMs: 80, safetyMarginMs: 1_000, batchSize: 1 }
  // A heartbeat that throws or hangs used to leave the signal open until a later beat looked.
  for (const hangs of [false, true]) {
    const beat = Promise.withResolvers<boolean>()
    const heartbeat = () => (hangs ? beat.promise : Promise.reject(new Error("connection lost")))
    const manager = createReplicaLeaseManager(
      {
        acquire: async (accountId, owner) => ({
          accountId,
          owner,
          generation: 1n,
          expiresAt: new Date(),
          storageIdentity: null,
          state: "attaching",
          handoffOwner: null,
          handoffRequestedAt: null,
          handoffSeen: [],
        }),
        heartbeat,
        requestHandoff: async () => true,
        handoffOf: async () => undefined,
        clearHandoff: async () => true,
        ready: async () => true,
        drain: async () => true,
        release: async () => true,
      },
      { identity: "volume", attach: async () => {} },
      policy,
    )
    const started = performance.now()
    const handle = await manager.ensure("a")
    if (handle === undefined) throw new Error("not acquired")
    manager.start()
    const aborted = new Promise<number>((resolve) =>
      handle.signal.addEventListener("abort", () => resolve(performance.now() - started)),
    )
    try {
      const at = await Promise.race([aborted, Bun.sleep(8_000).then(() => Number.NaN)])
      expect(at).toBeGreaterThanOrEqual(policy.ttlMs - policy.safetyMarginMs - 500)
      // Before the row's own TTL, which is when another replica may take it.
      expect(at).toBeLessThan(policy.ttlMs)
    } finally {
      // The beat still in flight is settled and the timer stopped, so nothing outlives the test.
      beat.resolve(false)
      await manager.stop(async () => {})
    }
  }
}, 20_000)

test("a renewal moves the deadline the signal ends at", async () => {
  const f = fixture(200)
  const handle = await f.manager.ensure("a")
  f.clock(400)
  await f.manager.renew()
  f.clock(801)
  expect(handle?.valid()).toBe(true)
  expect(handle?.signal.aborted).toBe(false)
  f.clock(1200)
  expect(handle?.valid()).toBe(false)
  expect(handle?.signal.aborted).toBe(true)
})

describe("voluntary replica handoff", () => {
  test("contention asks the incumbent to drain without terminating it", async () => {
    const f = fixture()
    f.acquisitions(false)
    expect(await f.manager.ensure("a")).toBeUndefined()
    expect(f.calls).toContain(`handoff:${f.manager.owner}`)
  })

  test("a handoff from another owner drains and releases on the next beat", async () => {
    const f = fixture()
    const handle = await f.manager.ensure("a")
    if (!handle) throw new Error("not acquired")
    expect(handle.valid()).toBe(true)
    const held = Promise.withResolvers<void>()
    f.quiesce(() => held.promise)
    // Another incarnation's id, so this entry honors the request.
    f.handoff("successor")
    await f.manager.renew()
    expect(handle.valid()).toBe(false)
    expect(f.calls).not.toContain("release")
    await f.manager.renew()
    held.resolve()
    await Bun.sleep(0)
    expect(f.calls).toEqual(expect.arrayContaining(["drain", "release"]))
  })

  // Prod, 2026-12-11 22:01: a short-lived second router asked for every lease, could not attach the
  // volume and exited. The incumbent kept serving for hours with no Claude account it could use.
  test("a successor that dies after the handoff gives the account back", async () => {
    const f = fixture()
    await f.manager.ensure("a")
    f.handoff("successor")
    await f.manager.renew()
    await Bun.sleep(0)
    expect(f.calls).toContain("release")
    f.handoff(undefined)

    // Head start: the released row is the successor's to take first.
    f.clock(999)
    expect(await f.manager.ensure("a")).toBeUndefined()
    expect(f.calls.filter((call) => call.startsWith("acquire"))).toHaveLength(1)

    f.clock(1000)
    const regained = await f.manager.ensure("a")
    expect(regained?.valid()).toBe(true)
    expect(f.manager.eligible("a")).toBe(true)
  })

  test("a replica that yielded never asks a live successor for the account back", async () => {
    const f = fixture()
    await f.manager.ensure("a")
    f.handoff("successor")
    await f.manager.renew()
    await Bun.sleep(0)
    f.acquisitions(false)
    f.clock(5000)
    expect(await f.manager.ensure("a")).toBeUndefined()
    expect(f.calls.filter((call) => call === "acquire:a")).toHaveLength(2)
    expect(f.calls).not.toContain(`handoff:${f.manager.owner}`)
  })

  test("storage held by another process leaves the lease row and its owner untouched", async () => {
    const f = fixture()
    f.preparation(() => Promise.reject(new Error("local storage admission refused")))
    expect(await f.manager.ensure("a")).toBeUndefined()
    expect(f.calls).toEqual([])
    f.preparation(async () => {})
    expect((await f.manager.ensure("a"))?.valid()).toBe(true)
  })

  test("admission closing while the storage is prepared claims no row", async () => {
    const f = fixture()
    f.preparation(async () => f.manager.closeAdmission())
    expect(await f.manager.ensure("a")).toBeUndefined()
    expect(f.calls).toEqual([])
  })

  test("the startup latch only opens after every config-dir account has been owned", async () => {
    const f = fixture()
    f.manager.trackStartupAccounts(["a", "b"])
    expect(f.manager.startupOwnership()).toBe("pending")
    await f.manager.ensure("a")
    expect(f.manager.startupOwnership()).toBe("pending")
    f.clock(1000)
    await f.manager.ensure("b")
    expect(f.manager.startupOwnership()).toBe("pending")
    await f.manager.ensure("a")
    expect(f.manager.startupOwnership()).toBe("acquired")
    f.manager.trackStartupAccounts(["a", "b", "c"])
    expect(f.manager.startupOwnership()).toBe("acquired")
    // latched: draining a account does not revoke readiness while the handoff runs.
    f.handoff("successor")
    await f.manager.renew()
    expect(f.manager.startupOwnership()).toBe("acquired")
  })

  test("startup does not latch during an acquisition using an obsolete catalog", async () => {
    const f = fixture()
    f.manager.trackStartupAccounts(["a"])
    const held = Promise.withResolvers<void>()
    f.attachment(() => held.promise)
    const acquiring = f.manager.ensure("a")
    f.manager.trackStartupAccounts(["a", "b"])
    held.resolve()
    await acquiring
    expect(f.manager.startupOwnership()).toBe("pending")
  })

  test("retries release after a transient failure without repeating quiescence", async () => {
    const f = fixture()
    await f.manager.ensure("a")
    let drains = 0
    f.quiesce(async () => {
      drains++
    })
    let attempts = 0
    f.release(async () => {
      if (++attempts === 1) throw new Error("database unavailable")
      return true
    })
    f.handoff("successor")
    await f.manager.renew()
    await Bun.sleep(0)
    await f.manager.renew()
    await Bun.sleep(0)
    expect(attempts).toBe(2)
    expect(drains).toBe(1)
  })

  test("a delayed handoff cannot retire a replacement generation", async () => {
    const f = fixture()
    await f.manager.ensure("a")
    let drains = 0
    f.quiesce(async () => {
      drains++
    })
    f.handoff("successor")
    const held = Promise.withResolvers<void>()
    let reads = 0
    f.handoffRead(() => {
      if (++reads > 1) return Promise.reject(new Error("no handoff"))
      return held.promise
    })
    const beat = f.manager.renew()
    await Bun.sleep(0)
    f.clock(1001)
    await f.manager.ensure("a")
    held.resolve()
    await beat
    expect(drains).toBe(0)
  })
})

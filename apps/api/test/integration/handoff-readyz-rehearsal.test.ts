import { describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AccountReplicaLeaseRepository } from "@multi-ai-router/db"
import { createAccountReplicaLeaseRepository, createDatabase } from "@multi-ai-router/db"
import {
  ownDatabaseFixture,
  ownDatabaseUrl,
} from "../../../../packages/db/test/integration/own-database-fixture"
import { assembleRuntimeLifecycle } from "../../src/composition/runtime-lifecycle"
import { createReplicaLeaseManager } from "../../src/providers/claude-sdk/replica-lease"
import { createReplicaStorage } from "../../src/providers/claude-sdk/replica-storage"
import { createStorageAttachmentHelper } from "../../src/providers/claude-sdk/replica-storage-helper"
import { healthRoutes } from "../../src/routes/health"
import type { ReadinessProbes, StartupOwnership } from "../../src/services/health/readiness"

/**
 * Controlled two-pod rehearsal. One node, one shared RWO volume path, two processes modelled as two
 * lease managers over the same database. `maxSurge: 1 / maxUnavailable: 0` is modelled by starting
 * the successor while the incumbent is still serving: Kubernetes may only SIGTERM the incumbent
 * after the successor answers 200, so no termination is available to break a lease deadlock.
 *
 * The probe exercises the HTTP route every {@link PROBE_EVERY_MS}, oftener than Kubernetes would.
 * Each tick asks the question the Service asks: is at least one of the two endpoints ready?
 *
 * The successor's repository refuses its first two acquisitions. Production reconciles ownership on
 * its own timer, so those refusals are real retries through `assembleRuntimeLifecycle`, not a test
 * loop calling `ensure`. Readiness stays false while startup ownership is pending, which is the
 * failure gate: remove the retry and the successor never answers 200 after the incumbent closes.
 */
const fixture = ownDatabaseFixture("handoff_readyz_rehearsal")

const PROBE_EVERY_MS = 200
/** Ten seconds of probes: a successor still not ready by then fails the assertions below. */
const HANDOFF_MAX_PROBES = 50

function probesFor(startup: () => StartupOwnership, shuttingDown: () => boolean): ReadinessProbes {
  return {
    database: () => Promise.resolve(true),
    ownership: () => Promise.resolve(startup()),
    accounts: () => Promise.resolve("ok"),
    claudeCli: () => Promise.resolve("platform_package"),
    shuttingDown,
  }
}

interface FakeClock {
  now: number
  attempts: number
}

/**
 * Wraps the real repository with a fake clock and two refused acquires. The first two attempts
 * request a handoff and return no row; the third and later attempts go to Postgres. Every other
 * operation is the production repository, so drain/release and generation fencing are real.
 * The clock advances on every attempt so the lease manager sees a fresh instant on each retry.
 */
function retryingRepository(
  inner: AccountReplicaLeaseRepository,
  successorOwner: { value: string },
  clock: FakeClock,
): AccountReplicaLeaseRepository {
  return {
    acquire: async (id, owner, ttlMs) => {
      if (owner !== successorOwner.value) return inner.acquire(id, owner, ttlMs)
      clock.attempts++
      clock.now = 1000 + clock.attempts
      if (clock.attempts <= 2) {
        // A live incumbent refused the lease and was asked to drain, exactly as the database
        // repository does on contention. The third attempt is the one that must succeed.
        await inner.requestHandoff(id, owner)
        return undefined
      }
      return inner.acquire(id, owner, ttlMs)
    },
    heartbeat: (token, ttlMs) => inner.heartbeat(token, ttlMs),
    requestHandoff: (id, successor) => inner.requestHandoff(id, successor),
    handoffOf: (token) => inner.handoffOf(token),
    clearHandoff: (token, successor) => inner.clearHandoff(token, successor),
    ready: (token, identity) => inner.ready(token, identity),
    drain: (token) => inner.drain(token),
    release: (token) => inner.release(token),
  }
}

function runtimeFor(
  replicaLease: ReturnType<typeof createReplicaLeaseManager>,
  id: string,
  stopRequest = async () => {},
) {
  const noop = () => {}
  const asyncNoop = async () => {}
  const store = { refresh: asyncNoop, start: noop, stop: asyncNoop }
  const writer = { start: noop, stop: asyncNoop }
  const args = [
    {
      logger: { info: noop, warn: noop, error: noop },
      env: { cliOwnership: { replicaLease: { heartbeatMs: 100, batchSize: 1 } } },
    },
    {
      schedulerLock: { close: asyncNoop },
      refreshLock: { close: asyncNoop },
      sdkSessionClaimLock: { close: asyncNoop },
    },
    {
      catalog: { ...store, accounts: () => [{ id, configDir: "account" }], pools: () => [] },
      prices: store,
      modelCatalogStore: store,
      recoveryComponents: { coordinator: writer },
      quotaWriter: writer,
      statusWriter: writer,
      breakerWriter: writer,
    },
    { replicaLease, ownership: { closeAdmission: noop, stop: () => replicaLease.stop(asyncNoop) } },
    { usage: writer, unownedAccounts: { check: noop } },
    {
      startKeyRights: asyncNoop,
      activeRequests: { closeAdmission: noop, stop: stopRequest },
      closeBackgroundAdmission: noop,
      egressCheckNudge: { stop: noop },
    },
    { connect: { closeAdmission: noop, stop: asyncNoop } },
    writer,
    writer,
  ] as unknown as Parameters<typeof assembleRuntimeLifecycle>
  return assembleRuntimeLifecycle(...args).lifecycle
}

describe.skipIf(!ownDatabaseUrl)("two-pod handoff readyz rehearsal", () => {
  test("a repeated /readyz probe sees zero 503s across startup, handoff and old-pod exit", async () => {
    const other = createDatabase({ url: fixture.url(), maxConnections: 1 })
    const root = await mkdtemp(join(tmpdir(), "replica-rehearsal-"))
    const helper = join(root, "attach")
    await writeFile(
      helper,
      `#!/usr/bin/env python3
import json, os, sys
r = json.load(sys.stdin)
if r['operation'] == 'allocate':
    os.makedirs(os.path.join(r['root'], r['accountId']), mode=0o700, exist_ok=True)
    with open(os.path.join(r['root'], r['accountId'], '.storage-identity'), 'x') as marker:
        marker.write(r['identity'])
r['exclusive'] = True
print(json.dumps(r))
`,
      { mode: 0o700 },
    )
    const attachment = createReplicaStorage(root, "fixture-volume", {
      ...createStorageAttachmentHelper(helper, root, 1000),
      async retireLocalOwners() {},
      async drainMetadata() {},
    })
    const policy = { ttlMs: 10_000, heartbeatMs: 100, batchSize: 1 }
    const reconciliationStarted = Promise.withResolvers<void>()
    const finishReconciliation = Promise.withResolvers<void>()
    let quiesceCount = 0
    const incumbent = createReplicaLeaseManager(
      createAccountReplicaLeaseRepository(fixture.db()),
      attachment,
      policy,
      undefined,
      async () => {
        quiesceCount++
        reconciliationStarted.resolve()
        await finishReconciliation.promise
      },
    )
    // The successor's clock is injected into its lease manager. Reconcile retries are driven by
    // the production runtime timer, and each acquire moves the clock so the manager sees fresh
    // authority instead of treating the retry as the same instant.
    const clock: FakeClock = { now: 0, attempts: 0 }
    const successorOwner = { value: "" }
    const successor = createReplicaLeaseManager(
      retryingRepository(createAccountReplicaLeaseRepository(other.db), successorOwner, clock),
      attachment,
      policy,
      () => clock.now,
    )
    successorOwner.value = successor.owner
    const id = crypto.randomUUID()
    const shutdownStarted = Promise.withResolvers<void>()
    const finishShutdown = Promise.withResolvers<void>()
    const oldRuntime = runtimeFor(incumbent, id, async () => {
      shutdownStarted.resolve()
      await finishShutdown.promise
    })
    const newRuntime = runtimeFor(successor, id)
    const incumbentShutdown = { value: false }
    const successorShutdown = { value: false }
    const oldServer = Bun.serve({
      port: 0,
      fetch: healthRoutes(
        probesFor(
          () => incumbent.startupOwnership(),
          () => incumbentShutdown.value,
        ),
      ).fetch,
    })
    const newServer = Bun.serve({
      port: 0,
      fetch: healthRoutes(
        probesFor(
          () => successor.startupOwnership(),
          () => successorShutdown.value,
        ),
      ).fetch,
    })
    try {
      // t=0: only the incumbent exists and owns the one config-dir account.
      const held = await incumbent.ensure(id, true)
      if (!held) throw new Error("incumbent acquire failed")
      await oldRuntime.start()

      let probes = 0
      let probeStarts = 0
      let failures = 0
      let successorReadyTicks = 0
      let successorPendingTicks = 0
      let oldListenerClosed = false
      let closedListenerReadyTicks = 0
      let phase = "startup"
      const phases = new Set<string>()
      let notify = () => {}
      let probing = true
      const serviceProbe = async () => {
        probeStarts++
        const oldReport = await fetch(new URL("/readyz", oldServer.url)).catch(() => undefined)
        const newReport = await fetch(new URL("/readyz", newServer.url))
        probes++
        phases.add(phase)
        // maxUnavailable 0: the Service keeps a ready endpoint on every tick.
        if (oldReport?.status !== 200 && newReport.status !== 200) {
          failures++
          throw new Error(
            `no ready endpoint at probe ${probes}: old=${oldReport?.status ?? "closed"} new=${newReport.status}`,
          )
        }
        if (newReport.status === 200) successorReadyTicks++
        else successorPendingTicks++
        if (oldListenerClosed && oldReport === undefined && newReport.status === 200)
          closedListenerReadyTicks++
        // The successor's pending state is visible with the exact operator-facing reason.
        if (newReport.status !== 200) {
          const body = (await newReport.json()) as { reason: string }
          expect(body.reason).toBe("account ownership handoff pending")
        }
        notify()
      }
      const probeLoop = (async () => {
        while (probing) {
          await serviceProbe()
          await Bun.sleep(PROBE_EVERY_MS)
        }
      })()
      const waitForProbe = async (count: number) => {
        while (probes < count) {
          await Promise.race([
            new Promise<void>((resolve) => {
              notify = resolve
            }),
            probeLoop,
          ])
        }
      }

      await newRuntime.start()
      await waitForProbe(2)
      phase = "reconciliation"
      await waitForProbe(3)
      await reconciliationStarted.promise
      try {
        await waitForProbe(probes + 1)
      } finally {
        finishReconciliation.resolve()
      }
      while (successorReadyTicks === 0 && probes < HANDOFF_MAX_PROBES) {
        await waitForProbe(probes + 1)
      }
      expect(held.valid()).toBe(false)
      expect(incumbent.startupOwnership()).toBe("acquired")
      // A readable gate: with no retry past the two refusals this stays undefined and the
      // assertions below name which part of the handoff failed.
      expect(successor.token(id)).toBeDefined()
      const handle = successor.handle(id)
      expect(handle.generation).toBeGreaterThan(held.generation)
      expect(successor.startupOwnership()).toBe("acquired")
      // Two refusals then success. Stop retrying and the successor never acquires, so both the
      // acquire count and the closed-listener assertion below fail.
      expect(clock.attempts).toBeGreaterThanOrEqual(3)
      expect(successorPendingTicks).toBeGreaterThan(0)
      // The incumbent drains before releasing. Without quiesceAccount the incumbent would keep
      // the lease until TTL expiry and the successor could not take over in this window.
      expect(quiesceCount).toBeGreaterThan(0)
      expect(successorReadyTicks).toBeGreaterThan(0)
      expect(successorReadyTicks).toBeLessThan(probes)

      phase = "shutdown"
      incumbentShutdown.value = true
      const stopping = oldRuntime.stop()
      await shutdownStarted.promise
      try {
        await waitForProbe(probeStarts + 1)
      } finally {
        finishShutdown.resolve()
        await stopping
      }
      oldServer.stop(true)
      oldListenerClosed = true
      phase = "closed"
      await waitForProbe(probes + 1)
      probing = false
      await probeLoop
      expect(failures).toBe(0)
      expect(closedListenerReadyTicks).toBeGreaterThan(0)
      expect(phases).toEqual(new Set(["startup", "reconciliation", "shutdown", "closed"]))
    } finally {
      oldServer.stop(true)
      newServer.stop(true)
      finishReconciliation.resolve()
      finishShutdown.resolve()
      await oldRuntime.stop()
      await newRuntime.stop()
      await other.close()
      await rm(root, { recursive: true, force: true })
    }
  }, 20_000)
})

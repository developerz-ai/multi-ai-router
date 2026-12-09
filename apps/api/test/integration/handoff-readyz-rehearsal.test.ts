import { describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAccountReplicaLeaseRepository, createDatabase } from "@multi-ai-router/db"
import {
  ownDatabaseFixture,
  ownDatabaseUrl,
} from "../../../../packages/db/test/integration/own-database-fixture"
import { createReplicaLeaseManager } from "../../src/providers/claude-sdk/replica-lease"
import {
  createReplicaStorage,
  createStorageAttachmentHelper,
} from "../../src/providers/claude-sdk/replica-storage"
import { checkReadiness, type ReadinessProbes } from "../../src/services/health/readiness"

/**
 * Controlled two-pod rehearsal. One node, one shared RWO volume path, two processes modelled as two
 * lease managers over the same database. `maxSurge: 1 / maxUnavailable: 0` is modelled by starting
 * the successor while the incumbent is still serving: Kubernetes may only SIGTERM the incumbent
 * after the successor answers 200, so no termination is available to break a lease deadlock.
 *
 * The probe cadence is a virtual 1 s clock driven by the test, not `Bun.sleep`, so the whole
 * rehearsal is deterministic and hits no provider. Each tick asks the same question the Service
 * asks: is at least one of the two endpoints ready?
 */
const fixture = ownDatabaseFixture("handoff_readyz_rehearsal")

function probesFor(
  startup: () => "none" | "pending" | "acquired",
  shuttingDown: () => boolean,
): ReadinessProbes {
  return {
    database: () => Promise.resolve(true),
    ownership: () => Promise.resolve(startup()),
    accounts: () => Promise.resolve("ok"),
    claudeCli: () => Promise.resolve("platform_package"),
    shuttingDown,
  }
}

describe.skipIf(!ownDatabaseUrl)("two-pod handoff readyz rehearsal", () => {
  test("a 1s /readyz probe sees zero 503s across startup, handoff and old-pod exit", async () => {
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
    const incumbent = createReplicaLeaseManager(
      createAccountReplicaLeaseRepository(fixture.db()),
      attachment,
      policy,
    )
    const successor = createReplicaLeaseManager(
      createAccountReplicaLeaseRepository(other.db),
      attachment,
      policy,
    )
    const id = crypto.randomUUID()
    const incumbentShutdown = { value: false }
    const successorShutdown = { value: false }
    try {
      // t=0: only the incumbent exists and owns the one config-dir account.
      const held = await incumbent.ensure(id, true)
      if (!held) throw new Error("incumbent acquire failed")
      incumbent.trackStartupAccounts([id])
      successor.trackStartupAccounts([id])

      let probes = 0
      let failures = 0
      let successorReadyTicks = 0
      const serviceProbe = async (tick: number) => {
        probes++
        const oldReport = await checkReadiness(
          probesFor(
            () => incumbent.startupOwnership(),
            () => incumbentShutdown.value,
          ),
        )
        const newReport = await checkReadiness(
          probesFor(
            () => successor.startupOwnership(),
            () => successorShutdown.value,
          ),
        )
        // maxUnavailable 0: the Service keeps a ready endpoint on every tick.
        if (!oldReport.ready && !newReport.ready) {
          failures++
          throw new Error(
            `no ready endpoint at tick ${tick}: old=${oldReport.reason} new=${newReport.reason}`,
          )
        }
        if (newReport.ready) successorReadyTicks++
        // The successor's pending state is visible with the exact operator-facing reason.
        if (newReport.ready === false)
          expect(newReport.reason).toBe("account ownership handoff pending")
      }

      // Ticks 0-2: replacement starting. It asks for a handoff on its first contention retry;
      // until the incumbent drains it is unready, and the old pod alone serves the Service.
      for (let tick = 0; tick < 3; tick++) {
        if (tick === 0) expect(await successor.ensure(id)).toBeUndefined()
        if (tick === 1)
          expect(
            (
              await checkReadiness(
                probesFor(
                  () => successor.startupOwnership(),
                  () => false,
                ),
              )
            ).reason,
          ).toBe("account ownership handoff pending")
        await serviceProbe(tick)
        await successor.renew()
      }

      // Tick 3: the incumbent sees the marker on its heartbeat and voluntarily releases.
      // No SIGTERM was sent to it; it remains ready under the ever-ready latch.
      await incumbent.renew()
      expect(held.valid()).toBe(false)
      expect(incumbent.startupOwnership()).toBe("acquired")
      await serviceProbe(3)

      // Ticks 4-6: the successor acquires, reports ready, and only then does the old pod exit.
      let acquired = false
      for (let tick = 4; tick <= 6; tick++) {
        if (!acquired) {
          const handle = await successor.ensure(id)
          if (handle) {
            acquired = true
            expect(handle.generation).toBeGreaterThan(held.generation)
          }
        }
        await serviceProbe(tick)
      }
      expect(acquired).toBe(true)
      expect(successorReadyTicks).toBeGreaterThan(0)
      expect(successorReadyTicks).toBeLessThan(probes)

      // Old pod exits after the new one is ready, so the Service never loses an endpoint.
      incumbentShutdown.value = true
      await serviceProbe(7)
      expect(failures).toBe(0)
      expect(probes).toBe(8)
      // The rehearsal's zero-503 observation is recorded in docs/changelog/unreleased.md.
    } finally {
      await incumbent.stop(async () => {})
      await successor.stop(async () => {})
      await other.close()
      await rm(root, { recursive: true, force: true })
    }
  }, 20_000)
})

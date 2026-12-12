import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  type AccountRepository,
  createAccountReplicaLeaseRepository,
  createDatabase,
  type PendingClaudeLoginRepository,
} from "@multi-ai-router/db"
import {
  ownDatabaseFixture,
  ownDatabaseUrl,
} from "../../../../packages/db/test/integration/own-database-fixture"
import { createCliResources } from "../../src/composition/cli-resources"
import { generationOwnedCredentials } from "../../src/composition/credential-ownership"
import { ownedInvoker } from "../../src/composition/owned-invoker"
import type { SdkInvocation } from "../../src/providers/claude-sdk/invoke"
import { createOwnedLoginSpawn } from "../../src/providers/claude-sdk/login/owner-spawn"
import { createClaudeCliLogin } from "../../src/providers/claude-sdk/login/spawn"
import { createReplicaLeaseManager } from "../../src/providers/claude-sdk/replica-lease"
import { createReplicaStorage } from "../../src/providers/claude-sdk/replica-storage"
import { createStorageAttachmentHelper } from "../../src/providers/claude-sdk/replica-storage-helper"
import { UpstreamAdmissionRefused } from "../../src/providers/upstream-admission"
import { createClaudeConnectService } from "../../src/services/accounts/connect/claude"
import type { ClaudeConnectDeps } from "../../src/services/accounts/connect/claude-types"

const fixture = ownDatabaseFixture("replica_ownership")

/** Hold a stub login after its real ownership scope starts. */
function createInMemoryConnectDeps(
  accountId: string,
  configRoot: string,
  resources: ReturnType<typeof createCliResources>,
  stub: string,
) {
  const configDir = join(configRoot, accountId)
  let loginStarts = 0
  const loginGate = Promise.withResolvers<void>()
  const loginStarted = Promise.withResolvers<void>()
  const login = createClaudeCliLogin({
    cliPath: stub,
    spawn: createOwnedLoginSpawn(resources.ownershipConfig, resources.ownership.ownerLaunch),
  })
  const accounts = {
    findById: async (id: string) =>
      id === accountId
        ? {
            id,
            label: "fixture",
            provider: "anthropic-oauth",
            status: "active",
            lifecycleVersion: 0,
            authMaterial: null,
            configDir,
          }
        : undefined,
    confirmAccountAuthorization: async () => ({ id: accountId }),
  } as unknown as Pick<AccountRepository, "findById" | "confirmAccountAuthorization">
  const claims = {
    claim: async () => true,
    find: async () => undefined,
    clear: async () => true,
  } as unknown as Pick<PendingClaudeLoginRepository, "claim" | "find" | "clear">
  const noop = () => {}
  const logger = { debug: noop, info: noop, warn: noop, error: noop, child: () => logger }
  const deps: ClaudeConnectDeps = {
    accounts,
    claims,
    owner: () => resources.replicaLease.owner,
    leaseToken: (id) => resources.replicaLease.token(id),
    allowUnleasedBegin: false,
    configDirs: resources.configDirs,
    login: {
      start: async (input) => {
        const handle = await login.start(input)
        loginStarts++
        loginStarted.resolve()
        await loginGate.promise
        return handle
      },
    },
    credentials: { settle: async () => "compact" },
    audit: { record: async () => {} },
    pendingLoginMinutes: 5,
    logger,
    now: () => new Date(),
  }
  return {
    deps,
    loginStarted: loginStarted.promise,
    loginStarts: () => loginStarts,
    releaseLogin: () => {
      loginGate.resolve()
    },
  }
}

describe.skipIf(!ownDatabaseUrl)("replica ownership runtime admission", () => {
  test("handoff drains an in-flight login owner through production wiring", async () => {
    const other = createDatabase({ url: fixture.url(), maxConnections: 1 })
    const root = await mkdtemp(join(tmpdir(), "replica-login-"))
    const authority = {
      async confirm() {
        return true
      },
      async provisionNew(token: { accountId: string }) {
        await mkdir(join(root, token.accountId))
        await writeFile(join(root, token.accountId, ".storage-identity"), "fixture")
      },
      async retireLocalOwners() {},
      async drainMetadata() {},
    }
    const noop = () => {}
    const logger = { debug: noop, info: noop, warn: noop, error: noop, child: () => logger }
    const make = (database: typeof fixture.db extends () => infer T ? T : never) =>
      createCliResources(
        {
          database,
          logger,
          env: {
            claudeConfigRoot: root,
            claudeSdkMaxConcurrency: 1,
            claudeSdkMaxConcurrencyPerAccount: 1,
            cliOwnership: {
              helperPath: resolve("native/config-owner"),
              maximumOwners: 4,
              termGraceMs: 1000,
              pollMs: 5,
              maximumChildren: 16,
              admissionTimeoutMs: 5000,
              operationTimeoutMs: 5000,
              cleanupMaximumEntries: 100,
              cleanupMaximumDepth: 8,
              replicaLease: {
                storageAttachment: "exclusive-reattach",
                storageIdentity: "fixture",
                ttlMs: 10000,
                heartbeatMs: 100,
                batchSize: 1,
              },
            },
            background: { shutdownDrainMs: 5000 },
            claudeSdkSessionCarry: { enabled: false },
          },
        } as unknown as Parameters<typeof createCliResources>[0],
        () => new Date(),
        { tryAcquire: async () => null } as never,
        authority,
      )
    const a = make(fixture.db())
    const b = make(other.db)
    const id = crypto.randomUUID()
    let login: Awaited<ReturnType<ReturnType<typeof createClaudeCliLogin>["start"]>> | undefined
    try {
      await a.ownership.provisionAccount({ id, configDir: join(root, id) })
      const stub = join(root, "stub-login")
      await writeFile(
        stub,
        "#!/bin/sh\ntrap '' TERM\nprintf 'https://claude.com/cai/oauth/authorize?code=true&client_id=fixture&state=fixture-state\\n'\nwhile :; do sleep 0.05; done\n",
        { mode: 0o700 },
      )
      login = await createClaudeCliLogin({
        cliPath: stub,
        spawn: createOwnedLoginSpawn(a.ownershipConfig, a.ownership.ownerLaunch),
      }).start({ accountId: id, configDir: join(root, id) })
      expect(login.state).toBe("fixture-state")
      let exited = false
      void login.exited.then(() => {
        exited = true
      })
      expect(await b.replicaLease.ensure(id)).toBeUndefined()
      await a.replicaLease.renew()
      for (let i = 0; i < 5; i++) {
        await Bun.sleep(50)
        expect(exited).toBe(false)
        expect(await b.replicaLease.ensure(id)).toBeUndefined()
      }
      await login.exited
      let acquired = await b.replicaLease.ensure(id)
      for (let i = 0; !acquired && i < 50; i++) {
        await Bun.sleep(20)
        acquired = await b.replicaLease.ensure(id)
      }
      expect(acquired).toBeDefined()
    } finally {
      login?.cancel()
      await a.ownership.stop()
      await b.ownership.stop()
      await other.close()
      await rm(root, { recursive: true, force: true })
    }
  }, 15000)

  test("independent owners fence cached reads and streamed stub turns on loss", async () => {
    const other = createDatabase({ url: fixture.url(), maxConnections: 1 })
    const root = await mkdtemp(join(tmpdir(), "replica-runtime-"))
    const helper = join(root, "attach")
    await writeFile(
      helper,
      `#!/usr/bin/env python3
import json, os, sys
r = json.load(sys.stdin)
if r['operation'] == 'allocate':
    directory = os.path.join(r['root'], r['accountId'])
    os.mkdir(directory, 0o700)
    with open(os.path.join(directory, '.storage-identity'), 'x') as marker:
        marker.write(r['identity'])
r['exclusive'] = True
print(json.dumps(r))
`,
      { mode: 0o700 },
    )
    // Fixture helper models exclusive attachment. It is not evidence of remote storage fencing.
    const attachment = createReplicaStorage(root, "fixture-volume", {
      ...createStorageAttachmentHelper(helper, root, 1000),
      async retireLocalOwners() {},
      async drainMetadata() {},
    })
    const policy = { ttlMs: 10000, heartbeatMs: 1000, batchSize: 2 }
    const a = createReplicaLeaseManager(
      createAccountReplicaLeaseRepository(fixture.db()),
      attachment,
      policy,
    )
    const b = createReplicaLeaseManager(
      createAccountReplicaLeaseRepository(other.db),
      attachment,
      policy,
    )
    const id = crypto.randomUUID()
    const input: SdkInvocation = {
      accountId: id,
      configDir: join(root, id),
      model: "claude-test",
      body: null,
      signal: new AbortController().signal,
      session: { kind: "fresh", reason: "no-session" },
    }
    let starts = 0
    let reads = 0
    let forgotten = 0
    const cache = generationOwnedCredentials(
      {
        async read() {
          reads++
          return null
        },
        forget() {
          forgotten++
        },
      },
      a,
    )
    const stub = async () => {
      starts++
      return new Response(new ReadableStream<Uint8Array>())
    }
    try {
      expect(await a.ensure(id, true)).toBeDefined()
      await writeFile(join(root, id, "continuity"), "persistent-fixture")
      expect(await b.ensure(id)).toBeUndefined()
      await expect(ownedInvoker(b, stub)(input)).rejects.toThrow("ownership unavailable")
      expect(starts).toBe(0)
      await cache.read(id, input.configDir)
      await cache.read(id, input.configDir)
      expect(reads).toBe(2)
      const response = await ownedInvoker(a, stub)(input)
      const body = response.body?.getReader()
      if (!body) throw new Error("missing stream")
      const pending = body.read()
      await fixture.sql()`UPDATE account_replica_leases SET expires_at = clock_timestamp() - interval '1 second' WHERE account_id = ${id}`
      await a.renew()
      await expect(pending).rejects.toThrow("ownership lost")
      const forgetsBeforeRefusal = forgotten
      await expect(cache.read(id, input.configDir)).rejects.toThrow("ownership unavailable")
      expect(forgotten).toBe(forgetsBeforeRefusal + 1)
      await expect(ownedInvoker(a, stub)(input)).rejects.toThrow("ownership unavailable")
      expect(starts).toBe(1)
      expect(reads).toBe(2)
      expect((await b.ensure(id))?.generation).toBe(2n)
      expect(await readFile(join(root, id, "continuity"), "utf8")).toBe("persistent-fixture")
    } finally {
      await a.stop(async () => {})
      await b.stop(async () => {})
      await other.close()
      await rm(root, { recursive: true, force: true })
    }
  })

  test("handoff excludes an in-progress account turn and retries it after quiesce", async () => {
    const other = createDatabase({ url: fixture.url(), maxConnections: 1 })
    const root = await mkdtemp(join(tmpdir(), "replica-exclusion-"))
    const helper = join(root, "attach")
    await writeFile(
      helper,
      `#!/usr/bin/env python3
import json, os, sys
r = json.load(sys.stdin)
if r['operation'] == 'allocate':
    directory = os.path.join(r['root'], r['accountId'])
    os.makedirs(directory, mode=0o700, exist_ok=True)
    with open(os.path.join(directory, '.storage-identity'), 'x') as marker:
        marker.write(r['identity'])
r['exclusive'] = True
print(json.dumps(r))
`,
      { mode: 0o700 },
    )
    const noop = () => {}
    const logger = { debug: noop, info: noop, warn: noop, error: noop, child: () => logger }
    const make = (database: typeof fixture.db extends () => infer T ? T : never) =>
      createCliResources(
        {
          database,
          logger,
          env: {
            claudeConfigRoot: root,
            claudeSdkMaxConcurrency: 1,
            claudeSdkMaxConcurrencyPerAccount: 1,
            cliOwnership: {
              helperPath: resolve("native/config-owner"),
              maximumOwners: 4,
              termGraceMs: 1000,
              pollMs: 5,
              maximumChildren: 16,
              admissionTimeoutMs: 5000,
              operationTimeoutMs: 5000,
              cleanupMaximumEntries: 100,
              cleanupMaximumDepth: 8,
              replicaLease: {
                storageAttachment: "exclusive-reattach",
                storageIdentity: "fixture-volume",
                attachmentHelperPath: helper,
                ttlMs: 10_000,
                heartbeatMs: 100,
                batchSize: 1,
              },
            },
            background: { shutdownDrainMs: 5000 },
            claudeSdkSessionCarry: { enabled: false },
          },
        } as unknown as Parameters<typeof createCliResources>[0],
        () => new Date(),
        { tryAcquire: async () => null } as never,
      )
    const id = crypto.randomUUID()
    const a = make(fixture.db())
    const b = make(other.db)
    const incumbent = a.replicaLease
    const successor = b.replicaLease
    const stub = join(root, "stub-login")
    await writeFile(
      stub,
      "#!/bin/sh\ntrap '' TERM\nprintf 'https://claude.com/cai/oauth/authorize?code=true&client_id=fixture&state=fixture-state\\n'\nwhile :; do sleep 0.05; done\n",
      { mode: 0o700 },
    )
    const connect = createInMemoryConnectDeps(id, root, a, stub)
    const service = createClaudeConnectService(connect.deps)
    let successorStarts = 0
    const successorWork = ownedInvoker(successor, async () => {
      successorStarts++
      return new Response("ok")
    })
    const input: SdkInvocation = {
      accountId: id,
      configDir: join(root, id),
      model: "claude-test",
      body: null,
      signal: new AbortController().signal,
      session: { kind: "fresh", reason: "no-session" },
    }
    try {
      const held = await incumbent.ensure(id, true)
      if (!held) throw new Error("incumbent acquire failed")
      incumbent.trackStartupAccounts([id])
      successor.trackStartupAccounts([id])

      // The stubbed login holds an active production account turn while it is in progress.
      // A second begin queues behind it in the production turn queue and must not start until the
      // incumbent's quiesce drains the first turn. If quiesce is skipped, neither turn advances.
      const inFlight = service.begin(id, "connect")
      const queued = service.begin(id, "reconnect")
      await connect.loginStarted
      expect(connect.loginStarts()).toBe(1)

      // The successor cannot start work while that turn is open.
      expect(await successor.ensure(id)).toBeUndefined()
      expect(successor.startupOwnership()).toBe("pending")
      expect(await successor.ensure(id, true)).toBeUndefined()
      expect(successor.token(id)).toBeUndefined()
      expect(() => successor.handle(id)).toThrow(UpstreamAdmissionRefused)

      // Production handoff retires the owned process and fences the old generation. The queued
      // turn is refused rather than starting another login on that generation.
      await incumbent.renew()
      expect(held.valid()).toBe(false)
      // renew starts handoff asynchronously. Give an incorrectly unawaited drain a chance to
      // release the lease, then attempt real successor work before the blocked login exits.
      for (let i = 0; i < 5; i++) {
        await Bun.sleep(20)
        expect(await successor.ensure(id)).toBeUndefined()
        expect(() => successor.handle(id)).toThrow(UpstreamAdmissionRefused)
        await expect(successorWork(input)).rejects.toThrow("ownership unavailable")
      }
      expect(successorStarts).toBe(0)
      expect(connect.loginStarts()).toBe(1)
      connect.releaseLogin()
      await inFlight
      const queuedResult = await queued
      expect(queuedResult.ok).toBe(false)
      expect(connect.loginStarts()).toBe(1)
      expect(held.valid()).toBe(false)

      // The successor acquires on retry, strictly after the old generation, exactly once.
      let acquired = await successor.ensure(id)
      for (let i = 0; i < 50 && !acquired; i++) {
        await Bun.sleep(20)
        acquired = await successor.ensure(id)
      }
      if (!acquired) throw new Error("handoff acquire failed")
      expect(acquired.generation).toBeGreaterThan(held.generation)
      expect(successor.startupOwnership()).toBe("acquired")
      expect((await successorWork(input)).status).toBe(200)
      expect(successorStarts).toBe(1)
    } finally {
      connect.releaseLogin()
      await service.stop()
      await a.ownership.stop()
      await b.ownership.stop()
      await other.close()
      await rm(root, { recursive: true, force: true })
    }
  }, 15_000)

  test("a starting owner asks for a voluntary handoff and never shares a generation with the incumbent", async () => {
    const other = createDatabase({ url: fixture.url(), maxConnections: 1 })
    const root = await mkdtemp(join(tmpdir(), "replica-handoff-"))
    const helper = join(root, "attach")
    await writeFile(
      helper,
      `#!/usr/bin/env python3
import json, os, sys
r = json.load(sys.stdin)
if r['operation'] == 'allocate':
    directory = os.path.join(r['root'], r['accountId'])
    os.makedirs(directory, mode=0o700, exist_ok=True)
    with open(os.path.join(directory, '.storage-identity'), 'x') as marker:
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
    const policy = { ttlMs: 10_000, heartbeatMs: 40, batchSize: 1 }
    const operation = Promise.withResolvers<void>()
    const retired = Promise.withResolvers<void>()
    const incumbent = createReplicaLeaseManager(
      createAccountReplicaLeaseRepository(fixture.db()),
      attachment,
      policy,
      undefined,
      async () => {
        await operation.promise
        retired.resolve()
      },
    )
    const successor = createReplicaLeaseManager(
      createAccountReplicaLeaseRepository(other.db),
      attachment,
      policy,
    )
    const id = crypto.randomUUID()
    const configDir = join(root, id)
    const input: SdkInvocation = {
      accountId: id,
      configDir,
      model: "claude-test",
      body: null,
      signal: new AbortController().signal,
      session: { kind: "fresh", reason: "no-session" },
    }
    let starts = 0
    const stub = async () => {
      starts++
      return new Response(new ReadableStream<Uint8Array>())
    }
    const oldInvocation = ownedInvoker(incumbent, stub)
    const newInvocation = ownedInvoker(successor, stub)
    try {
      const held = await incumbent.ensure(id, true)
      if (!held) throw new Error("incumbent acquire failed")
      incumbent.trackStartupAccounts([id])
      expect(incumbent.startupOwnership()).toBe("acquired")
      successor.trackStartupAccounts([id])
      expect(successor.startupOwnership()).toBe("pending")

      // The successor cannot take the row while the incumbent heartbeats, but its attempt asks
      // the incumbent to drain. No TTL expiry, no SIGTERM, no shutdown of the old process.
      expect(await successor.ensure(id)).toBeUndefined()
      expect(successor.startupOwnership()).toBe("pending")
      const repo = createAccountReplicaLeaseRepository(fixture.db())
      const handoff = await repo.handoffOf(held)
      expect(handoff?.owner).toBe(successor.owner)

      // The incumbent sees the marker on its next heartbeat, closes admission, drains and releases.
      await incumbent.renew()
      expect(held.valid()).toBe(false)
      expect(await successor.ensure(id)).toBeUndefined()
      await incumbent.renew()
      // Both processes refuse invocations during the transfer: no two owners, no concurrent login.
      await expect(oldInvocation(input)).rejects.toThrow("ownership unavailable")
      await expect(newInvocation(input)).rejects.toThrow("ownership unavailable")
      expect(starts).toBe(0)
      operation.resolve()
      await retired.promise
      await Bun.sleep(100)

      // The successor's next attempt succeeds with a strictly greater generation.
      const acquired = await successor.ensure(id)
      if (!acquired) throw new Error("handoff acquire failed")
      expect(acquired.generation).toBeGreaterThan(held.generation)
      expect(successor.startupOwnership()).toBe("acquired")
      // The old generation stays fenced even though the incumbent is still alive and ready.
      expect(incumbent.startupOwnership()).toBe("acquired")
      await expect(oldInvocation(input)).rejects.toThrow("ownership unavailable")
      await expect(newInvocation(input)).resolves.toBeDefined()
      expect(starts).toBe(1)
    } finally {
      await incumbent.stop(async () => {})
      await successor.stop(async () => {})
      await other.close()
      await rm(root, { recursive: true, force: true })
    }
  })
})

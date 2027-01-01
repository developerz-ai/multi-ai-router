import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { createAccountReplicaLeaseRepository } from "@multi-ai-router/db"
import { z } from "zod"
import {
  ownDatabaseFixture,
  ownDatabaseUrl,
} from "../../../../packages/db/test/integration/own-database-fixture"
import { createKeyRateAuthority } from "../../src/services/dataplane/key-rate-authority"
import type { RouterProcess } from "../support/release-rig/processes"
import { releaseStage } from "../support/release-rig/stage"
import { KINDS } from "../support/release-rig/traffic"

const fixture = ownDatabaseFixture("cross_node_handoff", 4)
const storageIdentity = "fixture-persistent-storage"
const token = "fixture-cross-node-admission-token"
const admissionLeaseMs = 2000
const admissionWindowSeconds = 60
type NodeIncarnation = "a" | "b" | "rollback"
const attachmentRequest = z.strictObject({
  version: z.literal(1),
  operation: z.literal("confirm"),
  root: z.string(),
  accountId: z.uuid(),
  identity: z.string(),
  owner: z.uuid(),
  generation: z.string().regex(/^\d+$/),
})

// The routers and their lease operations are real. The deployment attachment authority models
// nodes with separate helper identities and withholds receipts, not physical disk attachment.
async function rehearse() {
  const stage = await releaseStage(fixture, { storageIdentity })
  const processes: RouterProcess[] = []
  let now = Date.now()
  const authorize = createKeyRateAuthority({
    token,
    maxKeys: 16,
    maxPending: 16,
    timeoutMs: 1000,
    leaseMs: admissionLeaseMs,
    batchSize: 1,
    now: () => now,
  })
  let admissionAvailable = true
  const authority = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) =>
      admissionAvailable ? authorize(request) : new Response(null, { status: 503 }),
  })
  const lease = async () => {
    const [row] = await fixture.sql()<
      {
        owner: string
        generation: string
        state: string
        storage_identity: string | null
      }[]
    >`select owner, generation::text, state, storage_identity from account_replica_leases
         where account_id = ${stage.claude}`
    return row
  }
  const enabled = new Set<NodeIncarnation>(["a"])
  const requested = new Set<string>()
  const attached = new Map<string, string>()
  const storage = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const node = new URL(request.url).pathname.slice(1) as NodeIncarnation
      const parsed = attachmentRequest.safeParse(await request.json().catch(() => null))
      if (!parsed.success) return new Response(null, { status: 409 })
      const receipt = parsed.data
      const current = await lease()
      if (
        receipt.root !== stage.root ||
        receipt.accountId !== stage.claude ||
        receipt.identity !== storageIdentity ||
        current?.state !== "attaching" ||
        current.owner !== receipt.owner ||
        current.generation !== receipt.generation
      )
        return new Response(null, { status: 409 })
      requested.add(node)
      // Keep this generation in attaching while its receipt is withheld, so no expiry is
      // needed to let the same attempt through when the fixture confirms storage.
      for (let wait = 0; wait < 100 && !enabled.has(node); wait++) await Bun.sleep(20)
      const still = await lease()
      if (
        !enabled.has(node) ||
        still?.owner !== current.owner ||
        still.generation !== current.generation
      )
        return new Response(null, { status: 409 })
      attached.set(current.generation, node)
      return Response.json({ ...receipt, exclusive: true })
    },
  })
  const launch = async (node: NodeIncarnation, withAuthority = true) => {
    const helper = join(stage.root, `attachment-${node}`)
    const script = join(stage.root, `attachment-${node}.ts`)
    await writeFile(
      script,
      `
const body = await Bun.stdin.text();
const result = await fetch(${JSON.stringify(new URL(node, storage.url).href)}, { method: "POST", body });
if (!result.ok) process.exit(1);
process.stdout.write(await result.text());
`,
    )
    await writeFile(helper, `#!/bin/sh\nexec "${process.execPath}" --no-env-file "${script}"\n`, {
      mode: 0o700,
    })
    const router = stage.router({
      ...stage.overSdk,
      CLAUDE_FAST_MODE: "false",
      CLAUDE_OWNERSHIP_STORAGE_ATTACHMENT: "exclusive-reattach",
      CLAUDE_OWNERSHIP_STORAGE_IDENTITY: storageIdentity,
      CLAUDE_OWNERSHIP_ATTACHMENT_HELPER_PATH: helper,
      CLAUDE_OWNERSHIP_HEARTBEAT_MS: "500",
      CLAUDE_SDK_CREDENTIAL_KEEPALIVE_INTERVAL_SECONDS: "1",
      ...(withAuthority
        ? {
            KEY_RATE_AUTHORITY_URL: authority.url.origin,
            KEY_RATE_AUTHORITY_TOKEN: token,
            KEY_RATE_AUTHORITY_TIMEOUT_MS: "500",
          }
        : {}),
    })
    processes.push(router)
    return router
  }
  const base = async (router: RouterProcess) => `http://127.0.0.1:${await router.port}`
  const send = async (router: RouterProcess, name: "chat" | "claude", key: string) => {
    const kind = KINDS.find((item) => item.name === name)
    if (!kind) throw new Error("missing release traffic fixture")
    const response = await fetch(`${await base(router)}${kind.path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(kind.body("handoff fixture", false)),
      signal: AbortSignal.timeout(12_000),
    })
    const text = await response.text()
    return {
      status: response.status,
      code: response.ok ? null : JSON.parse(text).error?.code,
      retryAfter: Number(response.headers.get("retry-after")),
    }
  }
  const acquired = async (router: RouterProcess, node: NodeIncarnation) => {
    expect((await router.ready()).checks.ownership).toBe("acquired")
    const row = await lease()
    if (!row) throw new Error("missing account lease")
    expect(row.state).toBe("ready")
    expect(row.storage_identity).toBe(storageIdentity)
    expect(attached.get(row.generation)).toBe(node)
    return { accountId: stage.claude, owner: row.owner, generation: BigInt(row.generation) }
  }
  const admitted = async (router: RouterProcess, key: string, afterClockAdvance = false) => {
    return router.until("local admission rights", async () => {
      const result = await send(router, "chat", key)
      if (result.status === 503) return undefined
      // The authority clock jumps independently of the router's monotonic snapshot fence.
      if (afterClockAdvance && result.status === 429) return undefined
      expect(
        result.status,
        `admission for router ${await router.port}, clock advance ${afterClockAdvance}`,
      ).toBe(200)
      return result
    })
  }
  const exhausted = async (router: RouterProcess, key: string) => {
    return router.until("settled shared budget", async () => {
      const result = await send(router, "chat", key)
      if (result.status === 503) return undefined
      expect(result.status).toBe(429)
      expect(result.code).toBe("key_rate_limited")
      // Only the router clock runs between authority replies; a cached reply counts down.
      expect(Number.isInteger(result.retryAfter)).toBe(true)
      expect(result.retryAfter).toBeGreaterThan(admissionWindowSeconds - admissionLeaseMs / 1000)
      expect(result.retryAfter).toBeLessThanOrEqual(admissionWindowSeconds)
      return result
    })
  }
  const handoff = async (from: RouterProcess, node: NodeIncarnation) => {
    const next = await launch(node)
    await next.until("attachment request", () => requested.has(node) || undefined)
    expect((await fetch(`${await base(next)}/readyz`)).status).toBe(503)
    expect((await fetch(`${await base(from)}/readyz`)).status).toBe(200)
    enabled.add(node)
    return next
  }
  const stop = async (router: RouterProcess) => {
    router.terminate()
    expect(await router.exited).toBe(0)
  }
  try {
    const a = await launch("a")
    const first = await acquired(a, "a")
    const api = await base(a)
    const limited = await stage.createKey(api, "fixture-shared-window", {
      accountId: stage.compatible,
      rateLimit: { requests: 2, windowSeconds: admissionWindowSeconds },
    })
    const login = await stage.createKey(api, "fixture-account-login", { accountId: stage.claude })
    const refresh = stage.provider.claude.asked()
    await stage.claudeLogin(60_000)
    await refresh
    await a.until(
      "saved rotated login",
      async () => (await stage.loginMatchesIssuer()) || undefined,
    )
    // The shared rig normally makes renewals due again after four seconds. This rehearsal
    // ages them explicitly, so elapsed gate time must not trigger unrelated renewals.
    await stage.claudeLogin(6 * 3_600_000)
    expect((await send(a, "claude", login)).status).toBe(200)
    await admitted(a, limited)

    const b = await handoff(a, "b")
    const second = await acquired(b, "b")
    const refreshesBeforeOverlap = stage.provider.claude.spent.length
    const overlapRefresh = stage.provider.claude.asked()
    await stage.claudeLogin(60_000)
    await overlapRefresh
    await b.until(
      "saved overlap login",
      async () => (await stage.loginMatchesIssuer()) || undefined,
    )
    await stage.claudeLogin(6 * 3_600_000)
    expect(stage.provider.claude.spent.length).toBe(refreshesBeforeOverlap + 1)
    const repo = createAccountReplicaLeaseRepository(fixture.get().db)
    expect(second.generation > first.generation).toBe(true)
    expect(await repo.heartbeat(first, 30_000)).toBe(false)
    const overlap = await Promise.all([send(a, "chat", limited), send(b, "chat", limited)])
    expect(overlap.filter((reply) => reply.status === 200).length).toBeLessThanOrEqual(1)
    expect(overlap.every((reply) => [200, 429, 503].includes(reply.status))).toBe(true)
    if (!overlap.some((reply) => reply.status === 200)) await admitted(b, limited)
    await exhausted(b, limited)
    expect((await send(b, "claude", login)).status).toBe(200)
    expect(stage.provider.claude.spent.length).toBe(refreshesBeforeOverlap + 1)
    await stop(a)

    const missingAuthority = await launch("rollback", false)
    const boot = await Promise.race([
      missingAuthority.port.then(
        () => "listening",
        () => missingAuthority.exited,
      ),
      missingAuthority.exited,
    ])
    expect(boot).toBe(1)
    expect(missingAuthority.logged("router listening")).toBeUndefined()
    expect(requested.has("rollback")).toBe(false)
    expect((await fetch(`${await base(b)}/readyz`)).status).toBe(200)
    expect((await lease())?.owner).toBe(second.owner)
    await exhausted(b, limited)

    const rollback = await handoff(b, "rollback")
    const third = await acquired(rollback, "rollback")
    expect(third.generation > second.generation).toBe(true)
    expect(new Set([first.owner, second.owner, third.owner]).size).toBe(3)
    expect(await repo.heartbeat(second, 30_000)).toBe(false)
    await exhausted(rollback, limited)
    expect((await send(rollback, "claude", login)).status).toBe(200)
    await stop(b)

    admissionAvailable = false
    await rollback.until(
      "expired admission snapshot",
      async () => (await send(rollback, "chat", limited)).status === 503 || undefined,
    )
    expect((await send(rollback, "claude", login)).status).toBe(200)
    admissionAvailable = true
    // Unreported rights can be spent until lease expiry, not only their issue instant.
    now += admissionWindowSeconds * 1000 + admissionLeaseMs + 1
    await admitted(rollback, limited, true)
    await admitted(rollback, limited)
    await exhausted(rollback, limited)
    await stop(rollback)
    expect(await stage.configIntact()).toBe(true)
    expect(await stage.loginMatchesIssuer()).toBe(true)
    const spent = stage.provider.claude.spent
    expect(spent.length).toBeGreaterThan(0)
    expect(new Set(spent).size).toBe(spent.length)
    expect(stage.provider.login.reused()).toBe(0)
    expect(stage.provider.strayTokens()).toBe(0)
  } finally {
    for (const router of processes) router.kill()
    await Promise.allSettled(processes.map((router) => router.exited))
    storage.stop(true)
    authority.stop(true)
    await stage.close()
  }
}

test.skipIf(!ownDatabaseUrl)(
  "transfers and rolls back before stopping each predecessor without resetting admission",
  rehearse,
  95_000,
)

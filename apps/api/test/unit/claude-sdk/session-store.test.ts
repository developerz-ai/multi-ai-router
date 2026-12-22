import { describe, expect, test } from "bun:test"
import { parseEnv } from "../../../src/config/env"
import { createLogger } from "../../../src/logging/logger"
import {
  createSessionStore,
  type SessionClaimLock,
  type SessionClaimRefusal,
  type SessionStore,
} from "../../../src/providers"
import { sessionStoreFromEnv } from "../../../src/services/dataplane"
import { type MemorySessions, memorySessions, messagesBody, ticker } from "./fixtures"

/**
 * The store: Postgres is the persisted truth, the LRU pair is the cache, and neither is allowed to
 * cost a request its answer (docs/idea/11-anthropic-agent-sdk.md §4).
 *
 * Three properties are asserted here rather than assumed. A hit costs no query and a miss costs
 * exactly one, because the performance budget allows that shape and no other. A binding follows its
 * conversation to another Account only by carrying the transcript there first, because an SDK
 * session id resumes only where its transcript is. And every failure degrades to "no binding",
 * because a slow session table must cost a cold prompt cache, not a failed request.
 */

const NOW = new Date("2026-01-01T12:00:00.000Z")

function storeWith(repository: MemorySessions, clock = ticker()): SessionStore {
  return createSessionStore({
    repository,
    now: () => NOW,
    cache: { maxEntries: 16, ttlMs: 1_000, negativeTtlMs: 100, now: clock.now },
  })
}

/** A fake fleet-wide gate: one held key per lock instance, no database. */
function fakeClaimLock() {
  const held = new Set<number>()
  const releases = new Map<number, number>()
  const count = (key: number) => releases.get(key) ?? 0
  const lock: SessionClaimLock = {
    async tryAcquire(key) {
      if (held.has(key)) return { acquired: false, reason: "busy" }
      held.add(key)
      let released = false
      return {
        acquired: true,
        value: {
          async release() {
            if (released) return
            released = true
            held.delete(key)
            releases.set(key, count(key) + 1)
          },
        },
      }
    },
  }
  return {
    lock,
    held,
    releases,
  }
}

const opening = messagesBody([{ role: "user", text: "hello" }])
const grown = messagesBody([
  { role: "user", text: "hello" },
  { role: "assistant", text: "hi" },
  { role: "user", text: "and now?" },
])

/** One turn: resolve the plan for an account, then record whatever session the SDK named. */
function turn(store: SessionStore, body: Uint8Array, sdkSessionId: string | null, uuid?: string) {
  const resolved = store.resolve({
    apiKeyId: "key-1",
    sessionKey: "conv-1",
    keySource: "header",
    accountId: "acct-1",
    body,
  })
  if (sdkSessionId !== null) resolved.remember(sdkSessionId, uuid)
  // One whole turn: resolved, answered, and finished with. Without the release the *next* turn of
  // this conversation would read as a concurrent one and run detached (`session/inflight.ts`).
  resolved.release()
  return resolved.plan
}

describe("reading a binding on the request path", () => {
  test("a miss costs one indexed query and is remembered, so the next one costs none", async () => {
    const repository = memorySessions()
    const store = storeWith(repository)

    expect(await store.binding("key-1", "conv-1")).toBeUndefined()
    expect(await store.binding("key-1", "conv-1")).toBeUndefined()

    expect(repository.reads).toBe(1)
  })

  test("a miss is re-read once its short clock runs out", async () => {
    const clock = ticker()
    const repository = memorySessions()
    const store = storeWith(repository, clock)

    await store.binding("key-1", "conv-1")
    clock.advance(101)
    await store.binding("key-1", "conv-1")

    expect(repository.reads).toBe(2)
  })

  test("a stored row is returned as the binding, and then served from memory", async () => {
    const repository = memorySessions([
      {
        apiKeyId: "key-1",
        key: "conv-1",
        accountId: "acct-1",
        sdkSessionId: "sess_1",
        lastUsedAt: NOW,
      },
    ])
    const store = storeWith(repository)

    expect(await store.binding("key-1", "conv-1")).toMatchObject({
      accountId: "acct-1",
      sdkSessionId: "sess_1",
    })
    await store.binding("key-1", "conv-1")
    expect(repository.reads).toBe(1)
  })

  test("a row naming an account but no session id binds nothing — it resumes nowhere", async () => {
    const repository = memorySessions([
      { apiKeyId: "key-1", key: "conv-1", accountId: "acct-1", lastUsedAt: NOW },
    ])

    expect(await storeWith(repository).binding("key-1", "conv-1")).toBeUndefined()
  })

  test("two keys sending the same session name never see each other's binding", async () => {
    const repository = memorySessions([
      {
        apiKeyId: "key-1",
        key: "shared",
        accountId: "acct-1",
        sdkSessionId: "sess_1",
        lastUsedAt: NOW,
      },
    ])
    const store = storeWith(repository)

    expect(await store.binding("key-1", "shared")).toMatchObject({ sdkSessionId: "sess_1" })
    expect(await store.binding("key-2", "shared")).toBeUndefined()
  })

  test("a failing read is not remembered as a missing binding", async () => {
    const repository = memorySessions()
    const seen: string[] = []
    const store = createSessionStore({
      repository,
      now: () => NOW,
      onError: (operation) => seen.push(operation),
    })

    repository.fail("read")
    expect(await store.binding("key-1", "conv-1")).toBeUndefined()
    repository.fail(null)
    await store.binding("key-1", "conv-1")

    expect(seen).toEqual(["read"])
    expect(repository.reads).toBe(2)
  })
})

describe("resolving a turn against an account", () => {
  test("the first turn is fresh, and the second resumes what the SDK named", () => {
    const store = storeWith(memorySessions())

    expect(turn(store, opening, "sess_1")).toEqual({ kind: "fresh", reason: "no-session" })

    const plan = turn(store, grown, "sess_1")
    expect(plan.kind).toBe("resume")
    if (plan.kind !== "resume") return
    expect(plan.sdkSessionId).toBe("sess_1")
    expect(plan.lineage).toBe("continuation")
  })

  test("the row carries the hashes and the uuid the next undo will rewind to", () => {
    const repository = memorySessions()
    const store = storeWith(repository)

    turn(store, opening, "sess_1", "uuid-1")

    const written = repository.writes.at(-1)
    expect(written?.accountId).toBe("acct-1")
    expect(written?.sdkSessionId).toBe("sess_1")
    expect(written?.fingerprintSource).toBe("header")
    expect(written?.lineageState?.prefixHashes).toHaveLength(1)
    // One past the end: that is where the client will send this answer back next turn.
    expect(written?.lineageState?.assistantUuids).toEqual(["", "uuid-1"])
  })

  test("a compaction forgets the uuids it moved, so a later undo cannot rewind to the wrong answer", () => {
    const store = storeWith(memorySessions())
    const said = (role: "user" | "assistant", text: string) => ({ role, text })
    const full = ["q1", "a1", "q2", "a2", "q3", "a3", "q4"].map((text) =>
      said(text.startsWith("q") ? "user" : "assistant", text),
    )
    for (const [index, length] of [1, 3, 5, 7].entries())
      turn(store, messagesBody(full.slice(0, length)), "sess_1", `uuid-a${index + 1}`)

    // The client compacts: a summary, then its recent turns verbatim, then a new question.
    const compacted = [
      said("user", "summary of q1 to a2"),
      ...full.slice(5),
      said("assistant", "a4"),
      said("user", "q5"),
    ]
    expect(turn(store, messagesBody(compacted), "sess_1", "uuid-a5")).toMatchObject({
      kind: "resume",
      lineage: "compaction",
    })

    // q5 is taken back. "a3" now sits where "a1" was stored, and that uuid must not answer for it.
    expect(turn(store, messagesBody(compacted.slice(0, 3)), null)).toEqual({
      kind: "fresh",
      reason: "no-rollback-point",
    })
  })

  test("nothing is written until the SDK names a session — an unbound account is not a pin", () => {
    const repository = memorySessions()
    const store = storeWith(repository)

    store.resolve({
      apiKeyId: "key-1",
      sessionKey: "conv-1",
      keySource: "header",
      accountId: "acct-1",
      body: opening,
    })

    expect(repository.writes).toHaveLength(0)
  })

  test("a session minted on one account is planned on another as a carry, never a bare resume", () => {
    const store = storeWith(memorySessions())

    turn(store, opening, "sess_1", "uuid-1")
    const elsewhere = store.resolve({
      apiKeyId: "key-1",
      sessionKey: "conv-1",
      keySource: "header",
      accountId: "acct-2",
      body: grown,
    })

    // A fork at the last recorded answer: whatever the bound account appended after it — a
    // failed attempt's turn — stays behind (`carriedPlan`).
    expect(elsewhere.plan).toEqual({
      kind: "fork",
      sdkSessionId: "sess_1",
      resumeSessionAt: "uuid-1",
      deltaFrom: 2,
      carryFrom: "acct-1",
    })
  })

  test("without a carrier the carry cannot happen, so the turn starts fresh by name", async () => {
    const store = storeWith(memorySessions())

    turn(store, opening, "sess_1", "uuid-1")
    const elsewhere = store.resolve({
      apiKeyId: "key-1",
      sessionKey: "conv-1",
      keySource: "header",
      accountId: "acct-2",
      body: grown,
    })
    const prepared = await elsewhere.prepare()

    expect(prepared.plan).toEqual({ kind: "fresh", reason: "carry-failed" })
  })

  test("a headerless client whose session key shifted still finds its session by fingerprint", () => {
    const store = storeWith(memorySessions())

    const first = store.resolve({
      apiKeyId: "key-1",
      sessionKey: "fp_first",
      keySource: "fingerprint",
      accountId: "acct-1",
      body: opening,
    })
    first.remember("sess_1")
    first.release()

    const later = store.resolve({
      apiKeyId: "key-1",
      sessionKey: "fp_second",
      keySource: "fingerprint",
      accountId: "acct-1",
      body: grown,
    })

    expect(later.plan.kind).toBe("resume")
    if (later.plan.kind !== "resume") return
    expect(later.plan.sdkSessionId).toBe("sess_1")
  })

  test("an unreadable body neither resumes nor records anything", () => {
    const repository = memorySessions()
    const store = storeWith(repository)

    const resolved = store.resolve({
      apiKeyId: "key-1",
      sessionKey: "conv-1",
      keySource: "header",
      accountId: "acct-1",
      body: new TextEncoder().encode("not json"),
    })
    resolved.remember("sess_1")

    expect(resolved.plan).toEqual({ kind: "fresh", reason: "unreadable-body" })
    expect(repository.writes).toHaveLength(0)
  })

  test("a failing write is reported and never thrown at the request", async () => {
    const repository = memorySessions()
    const seen: string[] = []
    const store = createSessionStore({
      repository,
      now: () => NOW,
      onError: (operation) => seen.push(operation),
    })

    repository.fail("write")
    expect(() => turn(store, opening, "sess_1")).not.toThrow()
    await Promise.resolve()

    expect(seen).toEqual(["write"])
  })
})

describe("invalidating a binding", () => {
  test("clears both halves in Postgres and answers unbound from memory at once", async () => {
    const repository = memorySessions([
      {
        apiKeyId: "key-1",
        key: "conv-1",
        accountId: "acct-1",
        sdkSessionId: "sess_1",
        lastUsedAt: NOW,
      },
    ])
    const store = storeWith(repository)

    await store.binding("key-1", "conv-1")
    store.invalidate("key-1", "conv-1")

    expect(await store.binding("key-1", "conv-1")).toBeUndefined()
    const written = repository.writes.at(-1)
    expect(written?.accountId).toBeNull()
    expect(written?.sdkSessionId).toBeNull()
    expect(written?.lineageState).toBeNull()
  })

  test("the invalidated session is not resumed on the account it moves to", () => {
    const store = storeWith(memorySessions())

    turn(store, opening, "sess_1")
    store.invalidate("key-1", "conv-1")

    const next = store.resolve({
      apiKeyId: "key-1",
      sessionKey: "conv-1",
      keySource: "header",
      accountId: "acct-1",
      body: grown,
    })

    expect(next.plan).toEqual({ kind: "fresh", reason: "no-session" })
  })
})

/**
 * The row writes are fire-and-forget — nothing on the request path waits on Postgres — but within
 * one session they must land in the order they were issued. An invalidate's clear and a rebind's
 * bind used to be two independent floating upserts: the clear landing second left an empty row
 * behind a cache that says bound, and the next replica to warm from that row started cold.
 */
describe("row writes are ordered per session", () => {
  interface GatedSessions {
    readonly repository: Parameters<typeof createSessionStore>[0]["repository"]
    /** `sdkSessionId` of each landed write, in landing order. `null` is a clear. */
    readonly landed: (string | null)[]
    /** Makes the next upsert wait until `release()` is called. */
    hold(): void
    release(): void
  }

  function gatedSessions(): GatedSessions {
    const landed: (string | null)[] = []
    let gate: Promise<void> | null = null
    let open: () => void = () => {}
    return {
      landed,
      hold() {
        gate = new Promise((resolve) => {
          open = resolve
        })
      },
      release: () => open(),
      repository: {
        clearAccount: async () => 0,
        findByKey: async () => undefined,
        upsert: async (input) => {
          const wait = gate
          gate = null
          if (wait !== null) await wait
          landed.push(input.sdkSessionId ?? null)
          return {
            id: `${input.apiKeyId}::${input.key}`,
            key: input.key,
            apiKeyId: input.apiKeyId,
            accountId: input.accountId ?? null,
            sdkSessionId: input.sdkSessionId ?? null,
            lineageState: input.lineageState ?? null,
            fingerprintSource: input.fingerprintSource ?? null,
            lastUsedAt: input.lastUsedAt,
            createdAt: input.lastUsedAt,
          }
        },
      },
    }
  }

  async function until(check: () => boolean): Promise<void> {
    for (let tries = 0; tries < 200 && !check(); tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1))
    }
  }

  test("a slow clear still lands before the rebind's bind that followed it", async () => {
    const gate = gatedSessions()
    const store = createSessionStore({ repository: gate.repository, now: () => NOW })

    gate.hold()
    store.invalidate("key-1", "conv-1")

    // The rebind, immediately behind it: the same session, freshly placed on another account.
    store
      .resolve({
        apiKeyId: "key-1",
        sessionKey: "conv-1",
        keySource: "header",
        accountId: "acct-2",
        body: opening,
      })
      .remember("sess_2")

    gate.release()
    await until(() => gate.landed.length === 2)

    expect(gate.landed).toEqual([null, "sess_2"])
  })

  test("two sessions never wait on each other's writes", async () => {
    const gate = gatedSessions()
    const store = createSessionStore({ repository: gate.repository, now: () => NOW })

    gate.hold()
    store.invalidate("key-1", "conv-1")
    store.invalidate("key-1", "conv-2")
    await until(() => gate.landed.length === 1)

    // conv-2's clear landed while conv-1's is still held.
    expect(gate.landed).toEqual([null])
    gate.release()
    await until(() => gate.landed.length === 2)
    expect(gate.landed).toHaveLength(2)
  })
})

/**
 * Two turns of one conversation in flight at once — a coding agent's visible turn and the hidden
 * title/summary one-shot it fires beside it, carrying the same session header.
 *
 * Production, 2026-09-06: both resolved to one SDK session, the second asked the CLI to resume a
 * session the first was still running, and the CLI refused — `Session <id> is running as a
 * background session`, on stderr behind an `exit 1`. Read as a subprocess crash, answered `502`,
 * failed over, and the user's conversation restarted on a cold account mid-turn.
 */
describe("a second turn arriving while the first is still running", () => {
  function resolveTurn(store: SessionStore, body: Uint8Array) {
    return store.resolve({
      apiKeyId: "key-1",
      sessionKey: "conv-1",
      keySource: "header",
      accountId: "acct-1",
      body,
    })
  }

  test("it runs detached: a fresh session, named as such, never a resume", () => {
    const store = storeWith(memorySessions())
    turn(store, opening, "sess_1")

    const visible = resolveTurn(store, grown)
    expect(visible.plan).toMatchObject({ kind: "resume", sdkSessionId: "sess_1" })

    // The one-shot, arriving before the visible turn has ended.
    const oneShot = resolveTurn(store, grown)
    expect(oneShot.plan).toEqual({ kind: "fresh", reason: "session-busy" })
  })

  test("and it advances nothing: the conversation's binding is exactly where it was", () => {
    const store = storeWith(memorySessions())
    turn(store, opening, "sess_1")

    const visible = resolveTurn(store, grown)
    const oneShot = resolveTurn(store, grown)

    // A detached turn that remembered would make its throwaway session the conversation's own, and
    // the user's next real turn would resume from a request nobody ever saw.
    oneShot.remember("sess_throwaway")
    oneShot.release()
    visible.release()

    expect(resolveTurn(store, grown).plan).toMatchObject({
      kind: "resume",
      sdkSessionId: "sess_1",
    })
  })

  test("the conversation resumes normally again once the turn holding it ends", () => {
    const store = storeWith(memorySessions())
    turn(store, opening, "sess_1")

    const visible = resolveTurn(store, grown)
    expect(resolveTurn(store, grown).plan).toMatchObject({ reason: "session-busy" })

    visible.remember("sess_2")
    visible.release()

    const later = messagesBody([
      { role: "user", text: "hello" },
      { role: "assistant", text: "hi" },
      { role: "user", text: "and now?" },
      { role: "assistant", text: "this" },
      { role: "user", text: "thanks" },
    ])
    expect(resolveTurn(store, later).plan).toMatchObject({
      kind: "resume",
      sdkSessionId: "sess_2",
    })
  })

  test("releasing twice does not hand the conversation to two turns at once", () => {
    const store = storeWith(memorySessions())
    turn(store, opening, "sess_1")

    const first = resolveTurn(store, grown)
    first.release()

    const second = resolveTurn(store, grown)
    // The stale release must not free the key the second turn now holds.
    first.release()

    expect(second.plan).toMatchObject({ kind: "resume" })
    expect(resolveTurn(store, grown).plan).toMatchObject({ reason: "session-busy" })
  })

  test("a different conversation is untouched — the claim is per session key", () => {
    const store = storeWith(memorySessions())
    turn(store, opening, "sess_1")
    // conv-1 is now held by an unfinished turn.
    expect(resolveTurn(store, grown).plan).toMatchObject({ kind: "resume" })

    // A different opening, so the fingerprint alias cannot reach conv-1's binding either.
    const other = store.resolve({
      apiKeyId: "key-1",
      sessionKey: "conv-2",
      keySource: "header",
      accountId: "acct-1",
      body: messagesBody([{ role: "user", text: "a different question entirely" }]),
    })
    expect(other.plan).toEqual({ kind: "fresh", reason: "no-session" })
  })
})

describe("a fleet-wide claim on the turn", () => {
  function lockedStore(
    lock: SessionClaimLock,
    onRefused: (r: SessionClaimRefusal) => void,
    repository = memorySessions(),
  ) {
    const store = createSessionStore({
      repository,
      now: () => NOW,
      cache: { maxEntries: 16, ttlMs: 1_000, negativeTtlMs: 100 },
      claimLock: lock,
      onClaimRefused: onRefused,
    })
    const resolve = () =>
      store.resolve({
        apiKeyId: "key-1",
        sessionKey: "conv-1",
        keySource: "header",
        accountId: "acct-1",
        body: grown,
      })
    return { store, resolve }
  }

  test("a held claim resumes, and releasing it twice frees the lease exactly once", async () => {
    const fake = fakeClaimLock()
    const refusals: SessionClaimRefusal[] = []
    const { store, resolve } = lockedStore(fake.lock, (r) => refusals.push(r))
    turn(store, opening, "sess_1")

    const held = resolve()
    const prepared = await held.prepare()
    expect(prepared.plan).toMatchObject({ kind: "resume", sdkSessionId: "sess_1" })
    expect(fake.held.size).toBeGreaterThan(0)

    held.release()
    held.release()
    await Promise.resolve()
    expect(fake.held.size).toBe(0)
    expect([...fake.releases.values()].reduce((a, b) => a + b, 0)).toBe(fake.releases.size)
    expect(refusals).toEqual([])
  })

  test("a busy claim is refused with held:false, reported, and never resumes silently", async () => {
    const fake = fakeClaimLock()
    const refusals: SessionClaimRefusal[] = []
    // The second replica has its own local claims. Both see the same row, so only the shared
    // advisory gate can tell it that the first replica still holds the conversation.
    const rows = memorySessions()
    const first = lockedStore(fake.lock, (r) => refusals.push(r), rows)
    turn(first.store, opening, "sess_1")
    const onFirst = first.resolve()
    const preparedFirst = await onFirst.prepare()
    expect(preparedFirst.plan).toMatchObject({ kind: "resume", sdkSessionId: "sess_1" })

    const replicaB = lockedStore(fake.lock, (r) => refusals.push(r), rows)
    const second = replicaB.resolve()
    const preparedSecond = await second.prepare()
    expect(preparedSecond.plan).toEqual({ kind: "fresh", reason: "session-busy" })
    expect(refusals).toContain("durable-busy")
    second.release()
    onFirst.release()
  })

  test("a failed SDK lease acquisition releases the conversation lease", async () => {
    let acquires = 0
    let releases = 0
    const lock: SessionClaimLock = {
      async tryAcquire() {
        acquires += 1
        if (acquires === 2) throw new Error("SDK lease unavailable")
        return {
          acquired: true,
          value: {
            async release() {
              releases += 1
            },
          },
        }
      },
    }
    const { store, resolve } = lockedStore(lock, () => {})
    turn(store, opening, "sess_1")

    const prepared = await resolve().prepare()

    expect(prepared.plan).toEqual({ kind: "fresh", reason: "session-busy" })
    expect(releases).toBe(1)
  })

  test("a failed SDK lease release still releases the conversation lease", async () => {
    let acquires = 0
    let conversationReleases = 0
    const lock: SessionClaimLock = {
      async tryAcquire() {
        acquires += 1
        const lease = acquires
        return {
          acquired: true,
          value: {
            async release() {
              if (lease === 2) throw new Error("SDK lease release failed")
              conversationReleases += 1
            },
          },
        }
      },
    }
    const { store, resolve } = lockedStore(lock, () => {})
    turn(store, opening, "sess_1")

    const held = resolve()
    expect((await held.prepare()).plan).toMatchObject({ kind: "resume", sdkSessionId: "sess_1" })
    held.release()
    await Promise.resolve()

    expect(conversationReleases).toBe(1)
  })

  test("a refusal on another replica emits an explicit structured log line", async () => {
    const lines: Record<string, unknown>[] = []
    const env = parseEnv({
      DATABASE_URL: "postgres://router:router@postgres:5432/router",
      ADMIN_OIDC_ISSUER_URL: "https://sso.test",
      ADMIN_OIDC_CLIENT_ID: "multi-ai-router-test",
      ADMIN_OIDC_REDIRECT_URI: "https://router.test/api/admin/auth/oidc/callback",
      ADMIN_OIDC_ADMIN_EMAIL: "admin@test",
      ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    })
    const rows = memorySessions()
    const lock = fakeClaimLock()
    const firstStore = sessionStoreFromEnv({
      env,
      repository: rows,
      claimLock: lock.lock,
      logger: createLogger({ level: "info", write: (line) => lines.push(JSON.parse(line)) }),
      now: () => NOW,
    })
    const secondStore = sessionStoreFromEnv({
      env,
      repository: rows,
      claimLock: lock.lock,
      logger: createLogger({ level: "info", write: (line) => lines.push(JSON.parse(line)) }),
      now: () => NOW,
    })
    const input = { apiKeyId: "key-1", sessionKey: "conv-1", keySource: "header" as const }
    // Seed the binding as the request path does: remember writes the row, binding reads it back.
    const seed = firstStore.resolve({ ...input, accountId: "acct-1", body: opening })
    seed.remember("sess_1", "uuid-1")
    seed.release()
    await firstStore.binding("key-1", "conv-1")
    const first = firstStore.resolve({ ...input, accountId: "acct-1", body: grown })
    expect((await first.prepare()).plan).toMatchObject({ kind: "resume", sdkSessionId: "sess_1" })
    await secondStore.binding("key-1", "conv-1")

    const refused = secondStore.resolve({ ...input, accountId: "acct-1", body: grown })
    expect((await refused.prepare()).plan).toEqual({ kind: "fresh", reason: "session-busy" })
    expect(lines).toEqual([
      expect.objectContaining({
        level: "warn",
        msg: "durable session claim refused; the turn starts fresh",
        reason: "durable-busy",
      }),
    ])
    refused.release()
    first.release()
  })
})

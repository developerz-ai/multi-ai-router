/**
 * Two processes over one volume, one leaving and one arriving, with the real guardian, volume lock
 * and Postgres leases. Each account goes when its own work is over: one whose work ended badly, or
 * is not over, stays leased to the old process and holds nothing else back.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  ownDatabaseFixture,
  ownDatabaseUrl,
} from "../../../../packages/db/test/integration/own-database-fixture"
import { createCliResources } from "../../src/composition/cli-resources"
import { createDirectoryTurns } from "../../src/composition/directory-turns"

const fixture = ownDatabaseFixture("account_hand_over", 8)
const TTL_MS = 1_500
const ARRIVAL_MS = 1_000
const never = new AbortController().signal

type Id = ReturnType<typeof crypto.randomUUID>
type Ids = [Id, Id, Id]

const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** One router process, as far as its Claude accounts are concerned. */
function processOn(root: string) {
  const errors: { message: string; accountId?: string }[] = []
  const noop = () => {}
  const error = (message: string, fields: { accountId?: string } = {}) =>
    void errors.push({ message, ...fields })
  const logger = { debug: noop, info: noop, warn: noop, error, child: () => logger }
  const replicaLease = {
    storageAttachment: "local",
    storageIdentity: null,
    ttlMs: TTL_MS,
    ownerWaitMs: ARRIVAL_MS,
    heartbeatMs: 100,
    safetyMarginMs: 100,
    batchSize: 8,
  }
  const deps = {
    database: fixture.db(),
    logger,
    env: {
      claudeConfigRoot: root,
      claudeSdkMaxConcurrency: 1,
      claudeSdkMaxConcurrencyPerAccount: 1,
      cliOwnership: {
        helperPath: resolve("native/config-owner"),
        maximumOwners: 4,
        termGraceMs: 1_000,
        pollMs: 5,
        maximumChildren: 16,
        admissionTimeoutMs: 5_000,
        operationTimeoutMs: 5_000,
        cleanupMaximumEntries: 100,
        cleanupMaximumDepth: 8,
        replicaLease,
      },
      background: { shutdownDrainMs: 5_000 },
      claudeSdkSessionCarry: { enabled: false },
    },
  } as unknown as Parameters<typeof createCliResources>[0]
  const cli = createCliResources(deps, () => new Date(), { tryAcquire: async () => null } as never)
  cli.replicaLease.start()
  let stopped: Promise<unknown> | undefined
  const stop = () => {
    stopped ??= cli.ownership.stop().catch((error: unknown) => error)
    return stopped
  }
  cleanups.push(stop)
  return { ...cli, errors, stop }
}

/** Three accounts on one volume, owned by a process that is about to leave. */
async function leaving() {
  const root = await mkdtemp(join(tmpdir(), "account-hand-over-"))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const old = processOn(root)
  const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]
  for (const id of ids) await old.ownership.provisionAccount({ id, configDir: join(root, id) })
  /** A CLI at work on an account until `end`, or for good. */
  const work = async (id: string) => {
    const configDir = join(root, id)
    const file = (name: string) => join(root, `${id}.${name}`)
    const scope = old.ownership.ownerLaunch(id)
    const child = scope.spawn({
      command: "/bin/sh",
      args: ["-c", `echo $$ > ${file("pid")}; until [ -e ${file("end")} ]; do sleep 0.02; done`],
      cwd: configDir,
      env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: configDir },
      signal: never,
    })
    await scope.ready
    await scope.prepare()
    scope.activate()
    await scope.started
    while (!existsSync(file("pid"))) await Bun.sleep(5)
    const end = () => writeFile(file("end"), "")
    cleanups.push(end)
    return { ...scope, guardian: Reflect.get(child, "pid") as number, end }
  }
  /** Which of the three `process` owns after one more look. */
  const owned = async (process: ReturnType<typeof processOn>) => {
    process.replicaLease.trackStartupAccounts(ids)
    await process.replicaLease.reconcile(ids)
    return ids.filter((id) => process.replicaLease.eligible(id))
  }
  return { root, old, ids: ids as Ids, work, owned }
}

describe.skipIf(!ownDatabaseUrl)("handing the accounts over one by one", () => {
  test("a guardian that was killed keeps its own account back, renewed, and no other", async () => {
    const { root, old, ids, work, owned } = await leaving()
    const [a, b, c] = ids
    const turn = await work(a)
    process.kill(turn.guardian, "SIGKILL")

    const next = processOn(root)
    expect(await owned(next)).toEqual([])
    expect(next.replicaLease.startupOwnership()).toBe("waiting")
    // Its CLI outlives it, unsupervised, and holds back nothing but its own account.
    const handedOver = old.ownership.handOver(createDirectoryTurns())
    while ((await owned(next)).length < 2) await Bun.sleep(20)
    expect(await owned(next)).toEqual([b, c])
    await turn.end()
    expect(await handedOver).toEqual([a])
    expect(old.errors).toContainEqual({
      message: "claude account kept: its work here did not end cleanly",
      component: "runtime",
      accountId: a,
      error: expect.any(String),
    } as never)

    // Nobody can say what it left behind: the lease outlives its TTL, as long as the old process.
    await Bun.sleep(TTL_MS + 300)
    expect(await owned(next)).toEqual([b, c])
    expect(next.replicaLease.startupOwnership()).toBe("waiting")

    expect(await old.stop()).toBeInstanceOf(Error)
    await Bun.sleep(TTL_MS)
    expect(await owned(next)).toEqual(ids)
    expect(next.replicaLease.startupOwnership()).toBe("acquired")
  }, 20_000)

  test("a credential read that fails while the process leaves keeps nothing back", async () => {
    const { root, old, ids, owned } = await leaving()
    const reading = Promise.withResolvers<void>()
    const file = Promise.withResolvers<string>()
    const read = old.ownership.withMetadataOwner(ids[0], () => {
      reading.resolve()
      return file.promise
    })
    void read.catch(() => {})
    await reading.promise
    const handedOver = old.ownership.handOver(createDirectoryTurns())
    // By then the two idle accounts are gone and the third one's end is being waited for.
    while (old.replicaLease.eligible(ids[1]) || old.replicaLease.eligible(ids[2]))
      await Bun.sleep(5)
    await Bun.sleep(50)
    file.reject(new Error("ENOENT: no such file or directory"))
    await expect(read).rejects.toThrow("ENOENT")
    expect(await handedOver).toEqual([])
    expect(await owned(processOn(root))).toEqual(ids)
    expect(await old.stop()).toBeUndefined()
  }, 20_000)

  test("a long turn holds its own account until its end, uncut, and no other", async () => {
    const { root, old, ids, work, owned } = await leaving()
    const [a, b, c] = ids
    const turns = createDirectoryTurns()
    const leave = turns.enter(a)
    const turn = await work(a)
    let exited = false
    void turn.exited.then(() => {
      exited = true
    })
    const next = processOn(root)
    expect(await owned(next)).toEqual([])
    let kept: string[] | undefined
    void old.ownership.handOver(turns).then((ids) => {
      kept = ids
    })
    while ((await owned(next)).length < 2) await Bun.sleep(20)
    expect(await owned(next)).toEqual([b, c])
    // On its way for as long as a hand-over takes, then plainly somebody else's.
    expect(next.replicaLease.arriving()).toBe(true)
    // The successor asks for the account all the while, and the old process does not cut the turn.
    await Bun.sleep(TTL_MS + 300)
    expect(await owned(next)).toEqual([b, c])
    expect(next.replicaLease.arriving()).toBe(false)
    expect(next.replicaLease.startupOwnership()).toBe("waiting")
    expect({ exited, kept }).toEqual({ exited: false, kept: undefined })

    await turn.end()
    await turn.exited
    expect(kept).toBeUndefined()
    leave()
    while (kept === undefined) await Bun.sleep(5)
    expect(kept).toEqual([])
    expect(await owned(next)).toEqual(ids)
  }, 20_000)

  // The old listener is closed by now: a successor that withheld readiness would leave nobody.
  test("a successor that restarts meanwhile is ready without the account still away", async () => {
    const { root, old, ids, work, owned } = await leaving()
    const [a, b, c] = ids
    const turns = createDirectoryTurns()
    turns.enter(a)
    await work(a)
    void old.ownership.handOver(turns)
    const first = processOn(root)
    while ((await owned(first)).length < 2) await Bun.sleep(20)
    await first.stop()
    const restarted = processOn(root)
    expect(await owned(restarted)).toEqual([b, c])
    expect(restarted.replicaLease.startupOwnership()).toBe("waiting")
    expect(await readFile(join(root, `${a}.pid`), "utf8")).not.toBe("")
  }, 20_000)
})

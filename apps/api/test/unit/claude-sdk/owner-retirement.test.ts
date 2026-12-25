import { describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAccountCliOwnership } from "../../../src/providers/claude-sdk/account-ownership"
import { neverRegistered } from "../../../src/providers/claude-sdk/owner-helper"
import { guardedAccount } from "../../support/guarded-account"

/**
 * An exit that provably owned nothing is not an uncertain one. Both shapes here used to add the
 * Account to the permanent retirement list, refusing it until the process restarted: a launch over
 * the owner ceiling, and a client that hung up while the guardian was still starting.
 */

describe("neverRegistered", () => {
  test("only an exit that cannot have left a marker is certain without Q", () => {
    expect(neverRegistered(73, null)).toBe(true)
    expect(neverRegistered(75, null)).toBe(true)
    expect(neverRegistered(null, "SIGTERM")).toBe(true)
    expect(neverRegistered(null, "SIGUSR2")).toBe(true)
    for (const code of [0, 1, 64, 70, 127]) expect(neverRegistered(code, null)).toBe(false)
    for (const signal of ["SIGKILL", "SIGSEGV", "SIGPIPE"] as const)
      expect(neverRegistered(null, signal)).toBe(false)
    expect(neverRegistered(null, null)).toBe(false)
  })
})

describe.skipIf(process.platform !== "linux")("native guardian exits", () => {
  test("a launch over the owner ceiling is refused, and the Account serves again after it", async () => {
    const a = await guardedAccount(1)
    try {
      const first = await a.start("sleep 30")
      const second = a.launch("true")
      await expect(second.ready).rejects.toThrow()
      await second.exited
      first.cancel()
      await first.exited
      const third = await a.start("exit 0")
      await third.exited
      expect(await a.markers()).toEqual([])
    } finally {
      await a.close()
    }
  })

  test("hanging up while the guardian starts leaves the Account usable", async () => {
    const a = await guardedAccount()
    try {
      // Every delay a launch passes through: before its signal handlers, before and after R.
      for (const delayMs of [0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 3, 5]) {
        const client = new AbortController()
        const scope = a.launch("sleep 30", client.signal)
        if (delayMs > 0) await Bun.sleep(delayMs)
        client.abort()
        await scope.exited
      }
      const after = await a.start("exit 0")
      await after.exited
      expect(await a.markers()).toEqual([])
    } finally {
      await a.close()
    }
  })

  test("a killed guardian still retires uncertain and refuses the Account", async () => {
    const a = await guardedAccount()
    try {
      const scope = a.owners.ownerLaunch(a.id)
      const child = scope.spawn({
        command: "/bin/sh",
        args: ["-c", "sleep 30"],
        cwd: join(a.root, a.id),
        env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: join(a.root, a.id) },
        signal: new AbortController().signal,
      })
      await scope.ready
      const pid: unknown = Reflect.get(child, "pid")
      if (typeof pid !== "number") throw new Error("guardian has no pid")
      process.kill(pid, "SIGKILL")
      await expect(scope.exited).rejects.toThrow("exit is uncertain")
      expect(() => a.owners.ownerLaunch(a.id)).toThrow("retirement uncertain")
      expect(await a.markers()).toHaveLength(1)
    } finally {
      await a.close()
    }
  })

  /** Every SDK turn, credential read and re-login takes an owner, so the ceiling refuses them all. */
  test("markers of killed guardians count to the ceiling until an operator removes them", async () => {
    const a = await guardedAccount(1)
    try {
      const scope = a.launch("sleep 30")
      await scope.ready
      if (typeof scope.pid !== "number") throw new Error("guardian has no pid")
      process.kill(scope.pid, "SIGKILL")
      await expect(scope.exited).rejects.toThrow("exit is uncertain")

      // A restarted router: nothing of the old one runs, and the marker still counts.
      const restarted = a.restart()
      await expect(restarted.withMetadataOwner(a.id, async () => "read")).rejects.toThrow(
        "credential metadata owner unavailable",
      )
      // The documented exit (docs/idea/09-deployment.md), taken with every router stopped.
      for (const marker of await a.markers())
        await rm(join(a.root, ".ownership", a.id, "owners", marker))
      expect(await a.restart().withMetadataOwner(a.id, async () => "read")).toBe("read")
    } finally {
      await a.close()
    }
  })

  // Seen in CI under load, and in a router whose replacement reads the same login at once: a guardian
  // retires under the account's lock, so it waits for whoever holds it. Whatever reached it in that
  // wait made a finished read "uncertain", and the Account was refused until the process restarted.
  test("a read that ends while another owner holds the lock is served, and so is the next", async () => {
    const a = await guardedAccount()
    try {
      const held = Promise.withResolvers<Awaited<ReturnType<typeof a.holdLock>>>()
      const read = a.owners.withMetadataOwner(a.id, async () => {
        held.resolve(await a.holdLock())
        return "read"
      })
      const lock = await held.promise
      await Bun.sleep(100) // Many renewal beats, all of them after the read ended.
      lock.release()
      expect(await read).toBe("read")
      expect(await a.owners.withMetadataOwner(a.id, async () => "again")).toBe("again")
      expect(await a.markers()).toEqual([])
    } finally {
      await a.close()
    }
  })

  test("a cancel that lands while the guardian waits to retire leaves a certain exit", async () => {
    const a = await guardedAccount()
    try {
      const end = join(a.root, "end")
      const turn = await a.start(`while [ ! -e ${end} ]; do sleep 0.01; done`)
      const lock = await a.holdLock()
      await writeFile(end, "")
      // Its CLI has ended: all that is left of the turn is a guardian waiting for the lock.
      const children = `/proc/${turn.pid}/task/${turn.pid}/children`
      while ((await readFile(children, "utf8")).trim() !== "") await Bun.sleep(5)
      await Bun.sleep(50)
      turn.cancel()
      await Bun.sleep(50)
      lock.release()
      await turn.exited
      expect(await a.markers()).toEqual([])
    } finally {
      await a.close()
    }
  })

  test("a released read is left to retire: nothing is written to it and nothing cancels it", async () => {
    const directory = await mkdtemp(join(tmpdir(), "slow-guardian-"))
    const helper = join(directory, "guardian")
    // The protocol of `config-owner.c`, retiring slowly and failing loudly if it is signalled.
    await writeFile(
      helper,
      `#!/bin/bash
[ "$1" = hold-fenced ] || { mkdir -m 700 "$2/$3"; exit; }
trap 'exit 70' TERM
printf R >&3
while IFS= read -r -n1 command <&4; do
  case "$command" in P) printf A >&3 ;; S) printf B >&3 ;; D) break ;; esac
done
sleep 0.2 &
wait
printf Q >&3
`,
      { mode: 0o700 },
    )
    const a = await guardedAccount(64, 1_000, helper)
    try {
      expect(await a.owners.withMetadataOwner(a.id, async () => "read")).toBe("read")
    } finally {
      await a.close()
      await rm(directory, { recursive: true })
    }
  })

  test("a drain admits nobody to its account and waits for what runs, cancelling nothing", async () => {
    const a = await guardedAccount()
    try {
      const other = randomUUID()
      await a.owners.provisionAccount({ id: other, configDir: join(a.root, other) })
      const finished = join(a.root, "finished")
      await a.start(`trap '' TERM; sleep 0.2; echo done > ${finished}`)
      expect(a.owners.working(a.id)).toBe(true)
      const drained = a.owners.drain(a.id)
      expect(() => a.owners.ownerLaunch(a.id)).toThrow("admission is closed")
      expect(await Bun.file(finished).exists()).toBe(false)
      expect(await a.owners.withMetadataOwner(other, async () => "read")).toBe("read")
      await drained
      expect(await Bun.file(finished).text()).toBe("done\n")
      expect(a.owners.working(a.id)).toBe(false)
      expect(await a.markers()).toEqual([])
    } finally {
      await a.close()
    }
  })

  test("a read that finds no file has ended: it makes no drain and no exit uncertain", async () => {
    const a = await guardedAccount()
    try {
      const failing = Promise.withResolvers<string>()
      const reading = Promise.withResolvers<void>()
      const read = a.owners.withMetadataOwner(a.id, () => {
        reading.resolve()
        return failing.promise
      })
      void read.catch(() => {})
      await reading.promise
      const drained = a.owners.drain(a.id)
      failing.reject(new Error("ENOENT: no such file or directory"))
      await expect(read).rejects.toThrow("ENOENT")
      await drained
      await a.owners.stop()
    } finally {
      await a.close()
    }
  })

  test("a fenced cancel grants the configured TERM grace before KILL", async () => {
    const a = await guardedAccount(64, 2_000)
    try {
      const up = join(a.root, "up")
      const saved = join(a.root, "saved")
      const scope = await a.start(
        `trap 'sleep 0.1; echo saved > ${saved}; exit 0' TERM; echo up > ${up}; while :; do sleep 0.02; done`,
      )
      while (!(await Bun.file(up).exists())) await Bun.sleep(5)
      scope.cancel()
      await scope.exited
      expect(await Bun.file(saved).exists()).toBe(true)
    } finally {
      await a.close()
    }
  })

  test("a child that ignores TERM is killed at the end of the grace", async () => {
    const a = await guardedAccount(64, 100)
    try {
      const up = join(a.root, "up")
      const scope = await a.start(`trap '' TERM; echo up > ${up}; while :; do sleep 0.02; done`)
      while (!(await Bun.file(up).exists())) await Bun.sleep(5)
      const started = performance.now()
      scope.cancel()
      await scope.exited
      const elapsed = performance.now() - started
      expect(elapsed).toBeGreaterThan(80)
      expect(elapsed).toBeLessThan(2_000)
    } finally {
      await a.close()
    }
  })
})

test("deleting an Account with no directory asks for no replica lease", async () => {
  const owners = createAccountCliOwnership({
    root: "/nonexistent-claude-root",
    helperPath: "/nonexistent-helper",
    maximumOwners: 1,
    termGraceMs: 1,
    pollMs: 1,
    maximumChildren: 1,
    admissionTimeoutMs: 1,
    cleanupMaximumEntries: 1,
    cleanupMaximumDepth: 1,
    operationTimeoutMs: 1,
    shutdownDrainMs: 1,
    generation: () => {
      throw new Error("account replica ownership unavailable")
    },
  })
  const target = { id: randomUUID(), configDir: null }
  await owners.revokeDeletedAccount(target)
  expect(await owners.cleanupDeletedAccount(target)).toBe("not_applicable")
  // A directory still needs the lease.
  const held = { id: target.id, configDir: join("/nonexistent-claude-root", target.id) }
  await expect(owners.revokeDeletedAccount(held)).rejects.toThrow("ownership unavailable")
  await expect(owners.cleanupDeletedAccount(held)).rejects.toThrow("ownership unavailable")
})

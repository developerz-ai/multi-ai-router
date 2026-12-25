import { randomUUID } from "node:crypto"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createAccountCliOwnership } from "../../src/providers/claude-sdk/account-ownership"
import type { ReplicaGenerationHandle } from "../../src/providers/claude-sdk/replica-lease"

/** One Claude account on a scratch volume, behind the real guardian, with a shell for its CLI. */
export async function guardedAccount(
  maximumOwners = 64,
  termGraceMs = 1_000,
  helperPath = resolve("native/config-owner"),
  leaseMs = 60_000,
) {
  const root = await mkdtemp(join(tmpdir(), "guarded-account-"))
  const id = randomUUID()
  const lease = new AbortController()
  let leftMs = leaseMs
  const generation: ReplicaGenerationHandle = {
    accountId: id,
    owner: randomUUID(),
    generation: 2n,
    signal: lease.signal,
    valid: () => leftMs > 0,
    assert() {},
    remainingMs: () => leftMs,
  }
  /** The database gave the account to somebody else. */
  const loseLease = () => {
    leftMs = 0
    lease.abort()
  }
  const restart = () =>
    createAccountCliOwnership({
      root,
      helperPath,
      maximumOwners,
      termGraceMs,
      pollMs: 5,
      maximumChildren: 16,
      admissionTimeoutMs: 5_000,
      cleanupMaximumEntries: 100,
      cleanupMaximumDepth: 8,
      operationTimeoutMs: 5_000,
      shutdownDrainMs: 5_000,
      generation: () => generation,
    })
  const owners = restart()
  const configDir = join(root, id)
  await owners.provisionAccount({ id, configDir })
  const launch = (script: string, signal = new AbortController().signal) => {
    const scope = owners.ownerLaunch(id)
    void scope.ready.catch(() => {})
    const child = scope.spawn({
      command: "/bin/sh",
      args: ["-c", script],
      cwd: configDir,
      env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: configDir },
      signal,
    })
    return { ...scope, child, pid: Reflect.get(child, "pid") as unknown }
  }
  const start = async (script: string) => {
    const scope = launch(script)
    await scope.ready
    await scope.prepare()
    scope.activate()
    await scope.started
    return scope
  }
  const markers = () => readdir(join(root, ".ownership", id, "owners"))
  /** Holds the account's lock, as another owner's admission does, until `release`. */
  const holdLock = async () => {
    const lock = join(root, ".ownership", id, "lock")
    const holder = Bun.spawn(["flock", lock, "sh", "-c", "echo held; read -r _"], {
      stdin: "pipe",
      stdout: "pipe",
    })
    await holder.stdout.getReader().read()
    return { release: () => holder.stdin.end() }
  }
  const close = () => rm(root, { recursive: true })
  return {
    root,
    id,
    configDir,
    owners,
    restart,
    launch,
    start,
    markers,
    holdLock,
    loseLease,
    close,
  }
}

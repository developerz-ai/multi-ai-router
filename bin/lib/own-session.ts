import { constants } from "node:os"

/**
 * Runs a command in a session of its own, and answers with its exit status.
 *
 *   bun bin/lib/own-session.ts bun test --parallel=4
 *
 * The suite starts workers, and its tests start scripts that start more. A signal has to reach all of
 * them and nobody else. The process group this runs in is the caller's (CI, `timeout`, an agent's
 * tool runner), and Bun gives every worker a group of its own; the session is what they all share.
 */

/** How long a member may take to leave after the signal before it is killed. */
const GRACE_MS = 3_000

const child = Bun.spawn(process.argv.slice(2), {
  detached: true,
  stdio: ["inherit", "inherit", "inherit"],
})

/**
 * The process groups still running in the session, read afresh each time: an id noted earlier may by
 * then be somebody else's. A zombie is not running; it waits for a parent, or for a PID 1 that may
 * never collect it. macOS prints no session, so there it is the command's own group.
 */
function runningGroups(): Set<number> {
  const { stdout } = Bun.spawnSync(["ps", "-A", "-o", "pgid=", "-o", "sess=", "-o", "stat="])
  const groups = new Set<number>()
  for (const line of stdout.toString().split("\n")) {
    const [group, session, state] = line.trim().split(/\s+/)
    if (state === undefined || state.startsWith("Z")) continue
    if (Number(session) === child.pid || Number(group) === child.pid) groups.add(Number(group))
  }
  return groups
}

function signalAll(signal: NodeJS.Signals): void {
  for (const group of runningGroups())
    try {
      process.kill(-group, signal)
    } catch {
      // It left on its own.
    }
}

let killAt: number | undefined
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(signal, () => {
    if (killAt === undefined) {
      killAt = Date.now() + GRACE_MS
      setTimeout(() => signalAll("SIGKILL"), GRACE_MS)
    }
    signalAll(signal)
  })

await child.exited
// A second past the kill: a process stuck in the kernel is not a reason to hang the caller.
while (killAt !== undefined && Date.now() < killAt + 1_000 && runningGroups().size > 0)
  await Bun.sleep(20)

process.exit(
  child.signalCode === null ? (child.exitCode ?? 1) : 128 + constants.signals[child.signalCode],
)

import { dlopen, FFIType } from "bun:ffi"

/**
 * Runs a command in a session of its own, answers with its exit status, and leaves nothing of it
 * running.
 *
 *   bun --no-env-file bin/lib/own-session.ts bun test --parallel=4
 *
 * The suite starts workers, and its tests start scripts that start more. A signal has to reach all of
 * them and nobody else. The process group this runs in is the caller's (CI, `timeout`, an agent's
 * tool runner), and Bun gives every worker a group of its own; the session is what they all share.
 *
 * `--no-env-file`: a plain `bun` loads `.env` and would hand its values to the command, where they
 * win over the `.env.test` that `bun test` reads.
 */

/** How long a member may take to leave after the signal before it is killed. */
const GRACE_MS = 3_000

/** Asked of the system: on macOS `ps` prints a session as an address. musl answers to glibc's name. */
const { getsid } = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
  getsid: { args: [FFIType.i32], returns: FFIType.i32 },
}).symbols

// Before the command starts: a signal in between would end this and leave the command running.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(signal, () => stop(signal))

const child = Bun.spawn(process.argv.slice(2), {
  detached: true,
  stdio: ["inherit", "inherit", "inherit"],
})

/**
 * The process groups still running in the session, read afresh each time: an id noted earlier may by
 * then be somebody else's. A zombie is not running; it waits for a parent, or for a PID 1 that may
 * never collect it.
 */
function runningGroups(): Set<number> {
  const { stdout } = Bun.spawnSync(["ps", "-A", "-o", "pid=", "-o", "pgid=", "-o", "stat="])
  const groups = new Set<number>()
  for (const line of stdout.toString().split("\n")) {
    const [pid, group, state] = line.trim().split(/\s+/)
    if (state === undefined || state.startsWith("Z")) continue
    if (getsid(Number(pid)) === child.pid) groups.add(Number(group))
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
function stop(signal: NodeJS.Signals): void {
  if (killAt === undefined) {
    killAt = Date.now() + GRACE_MS
    setTimeout(() => signalAll("SIGKILL"), GRACE_MS)
  }
  signalAll(signal)
}

// 128 and the signal, as a shell has it, when the command died of one.
const status = await child.exited
// However it ended: the kernel may have killed the coordinator alone, and nobody else would stop the
// workers it left on the database.
if (killAt === undefined && runningGroups().size > 0) stop("SIGTERM")
// A second past the kill: a process stuck in the kernel is not a reason to hang the caller.
while (killAt !== undefined && Date.now() < killAt + 1_000 && runningGroups().size > 0)
  await Bun.sleep(20)

process.exit(status)

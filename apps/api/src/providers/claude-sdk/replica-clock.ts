import type { ReplicaLeaseEntry } from "./replica-lease-types"

/** Time as the leases count it: one monotonic clock, whose failure ends every lease for good. */
export function createLeaseClock(
  clock: () => number,
  entries: ReadonlyMap<string, ReplicaLeaseEntry>,
) {
  let last = clock()
  let failed = !Number.isFinite(last)
  const now = () => {
    const value = clock()
    if (failed || !Number.isFinite(value) || value < last) {
      failed = true
      for (const entry of entries.values()) entry.abort.abort()
      return Number.POSITIVE_INFINITY
    }
    last = value
    return value
  }
  const valid = (entry: ReplicaLeaseEntry) => {
    if (now() >= entry.deadline) entry.abort.abort()
    return !entry.abort.signal.aborted
  }
  /**
   * Ends authority at the deadline, not at the next thing to ask: in-flight fetches hold only the
   * signal, and a heartbeat that fails or hangs asks nothing. One timer per entry; a renewal only
   * moves the deadline, so firing early re-arms. Every end of the entry aborts, which clears it.
   */
  const watchDeadline = (entry: ReplicaLeaseEntry) => {
    let deadline: ReturnType<typeof setTimeout>
    const check = () => {
      if (!valid(entry)) return
      deadline = setTimeout(check, Math.max(1, Math.ceil(entry.deadline - last)))
      deadline.unref?.()
    }
    entry.abort.signal.addEventListener("abort", () => clearTimeout(deadline), { once: true })
    check()
  }
  return { now, valid, watchDeadline }
}

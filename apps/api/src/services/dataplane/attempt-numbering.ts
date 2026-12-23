/**
 * Numbers one request's usage rows across every chain it runs.
 *
 * The planner numbers a chain from 1 (`routing/failover.ts`), but one request may run several: a
 * `free` request one per model (`chain-legs.ts`), and any request again after a recovery wait. Each
 * chain continues where the rows before it stopped, so the highest `attempt` is the last row written.
 * An in-place retry keeps its number, as it keeps its place in the chain.
 */
export function createAttemptNumbering() {
  /** What the running chain's positions are counted from. */
  let base = 0
  let latest = 0
  let chainOver = false
  return {
    /** The request-wide number of the attempt at this 1-based `position` of the running chain. */
    of(position: number): number {
      // Read at the next chain's first attempt: a refusal may still write a row for the ended one.
      if (chainOver) base = latest
      chainOver = false
      const attempt = base + position
      latest = Math.max(latest, attempt)
      return attempt
    },
    /** The number of a row no upstream attempt owns: it follows whatever was written before it. */
    next(): number {
      latest += 1
      return latest
    },
    chainEnded(): void {
      chainOver = true
    },
  }
}

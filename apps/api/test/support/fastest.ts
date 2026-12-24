/**
 * The least time `work` took over a few runs, in milliseconds.
 *
 * For a bound on an algorithm's cost, measured on a machine that runs other things: a pause can only
 * add to a measurement, so the least one is the code's own. Work that is too slow is slow every time.
 */
export function fastestMs(work: () => void, runs = 5): number {
  let least = Number.POSITIVE_INFINITY
  for (let run = 0; run < runs; run += 1) {
    const started = performance.now()
    work()
    least = Math.min(least, performance.now() - started)
  }
  return least
}

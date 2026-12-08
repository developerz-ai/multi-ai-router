import { createSignal, flush, onFlush } from "solid-js"
import type { Accessor } from "../lib/solid-compat"

export interface RowRuns<T> {
  /** Rows with a run in flight. */
  readonly pending: Accessor<ReadonlySet<string>>
  /** Why each row's last run failed, until that row runs again. */
  readonly errors: Accessor<ReadonlyMap<string, unknown>>
  /** What each row's last run to succeed answered. */
  readonly results: Accessor<ReadonlyMap<string, T>>
  /** Settles when the run does and never rejects. A row already running is left alone. */
  readonly run: (id: string, start: () => Promise<T>) => Promise<void>
  /** Forgets what one row has to say. */
  readonly reset: (id: string) => void
}

/**
 * One action, many rows. A mutation observer reports its latest call only: press it on a second
 * row and the first loses its spinner, its answer and its error. Here each row keeps its own.
 */
export function createRowRuns<T>(): RowRuns<T> {
  // Solid 2 applies a signal write on a microtask, so a read right after a write still sees the
  // old value, and two updater-form writes in one tick both build on the same base — the second
  // silently drops the first. Both matter here: the re-entry guard is read in-tick, and two rows
  // can finish in the same tick. So each collection keeps a plain map as the truth and every
  // write publishes a fresh immutable snapshot; the signals are that same fact for rendering.
  //
  // Run-state writes go through `onFlush`. Solid 2 lands the writes of one
  // synchronous frame together and holds them for the async work that frame starts. `start` is a
  // TanStack v6 `mutate`, which rides a Solid `action`: a write issued in the frame that calls it
  // — or in the continuation right after it settles, which runs inside its own frame — is held
  // until every in-flight action settles. That is a row stuck on "posting" while a sibling row's
  // post is still open, and a busy flag that never clears. `onFlush` gives each write its own
  // frame, which is the documented way to land one on its own.
  const inFlight = new Set<string>()
  const errorMap = new Map<string, unknown>()
  const resultMap = new Map<string, T>()
  const [pending, setPending] = createSignal<ReadonlySet<string>>(new Set())
  const [errors, setErrors] = createSignal<ReadonlyMap<string, unknown>>(new Map())
  const [results, setResults] = createSignal<ReadonlyMap<string, T>>(new Map())

  const publish = (id: string, running: boolean) => {
    if (running) inFlight.add(id)
    else inFlight.delete(id)
    const snapshot = new Set(inFlight)
    onFlush(() => setPending(snapshot))
  }

  return {
    pending,
    errors,
    results,
    run: async (id, start) => {
      if (inFlight.has(id)) return
      publish(id, true)
      if (errorMap.delete(id)) {
        const snapshot = new Map(errorMap)
        onFlush(() => setErrors(snapshot))
      }
      try {
        const result = await start()
        resultMap.set(id, result)
        const snapshot = new Map(resultMap)
        onFlush(() => setResults(snapshot))
      } catch (failure) {
        errorMap.set(id, failure)
        const snapshot = new Map(errorMap)
        onFlush(() => setErrors(snapshot))
      } finally {
        publish(id, false)
      }
    },
    // Dismissals start no async work, so commit them immediately for the event's caller.
    reset: (id) => {
      if (errorMap.delete(id)) {
        const snapshot = new Map(errorMap)
        flush(() => setErrors(snapshot))
      }
      if (resultMap.delete(id)) {
        const snapshot = new Map(resultMap)
        flush(() => setResults(snapshot))
      }
    },
  }
}

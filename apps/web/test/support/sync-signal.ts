import type { Accessor } from "solid-js"
import { flush, createSignal as solidCreateSignal } from "solid-js"

/**
 * Solid 2 commits signal writes on a microtask; Solid 1 committed them before
 * the setter returned, which mounted tests and DOM event handlers rely on.
 * Wrapping the setter in `flush(fn)` commits the write in-tick without patching
 * dispatchEvent (Solid's delegated events re-dispatch and a flush in the middle
 * of that tears the reactive graph). Every write is committed before the setter
 * returns, including writes inside createRoot, so pure tests and mounted tests
 * observe the same value.
 */
export function createSignalInTest<T>(): [Accessor<T | undefined>, (value: T) => T | undefined]
export function createSignalInTest<T>(value: T): [Accessor<T>, (value: T) => T]
export function createSignalInTest<T>(
  value?: T,
): [Accessor<T | undefined>, (value: T) => T | undefined] {
  const [read, write] = solidCreateSignal<T | undefined>()
  if (value !== undefined) {
    // The setter's value overload excludes functions; runtime values here are
    // plain data. The cast keeps the generic signature usable for function-typed
    // signals too, where callers can still pass a value through the API.
    const seed = value as never
    flush(() => write(seed))
  }
  return [
    read as Accessor<T | undefined>,
    (next: T) => {
      // Write a value, never a callback: Solid 2 would treat a function as an
      // updater. The flush is what makes the write in-tick.
      flush(() => write(next as never))
      return next
    },
  ]
}

import type { JSX } from "@solidjs/web"
import type { Accessor, Component } from "solid-js"
import {
  createMemo,
  createTrackedEffect,
  Errored,
  For,
  flush,
  merge,
  omit,
  createSignal as solidCreateSignal,
  createEffect as solidEffect,
  createRenderEffect as solidRenderEffect,
} from "solid-js"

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

/** Solid 1 helpers removed in Solid 2, backed by Solid 2 primitives. */
export function mergeProps<T extends object[]>(...sources: T): MergeProps<T> {
  return merge(...sources) as MergeProps<T>
}
type MergeProps<T extends object[]> = T extends [infer Head, ...infer Tail]
  ? Head & (Tail extends object[] ? MergeProps<Tail> : unknown)
  : unknown

/**
 * Solid 1 splitProps typings with Solid 2's lazy `omit` underneath. The picked object uses
 * accessors rather than `Object.fromEntries`: compiled JSX passes `busy={busy()}` as a getter,
 * and a value snapshot would freeze the first render's value forever (a busy button kept
 * swallowing presses after its signal flipped). A getter preserves the reactive read.
 */
export function splitProps<T extends object, K extends readonly (keyof T)[]>(
  props: T,
  keys: K,
): [Pick<T, K[number]>, Omit<T, K[number]>] {
  const picked = {} as Pick<T, K[number]>
  for (const key of keys) {
    Object.defineProperty(picked, key, {
      enumerable: true,
      configurable: true,
      get: () => props[key],
    })
  }
  return [picked, omit(props, ...keys) as unknown as Omit<T, K[number]>]
}

/**
 * Both effect calling conventions: Solid 2's `(compute, apply)` and the one-arg `(compute)`
 * form older callers use, where the compute body is itself the side effect. The latter uses
 * `createTrackedEffect`, Solid 2's migration primitive for tracking and effects in one scope.
 */
export function createEffect<Next>(
  compute: () => Next,
  apply?: (value: Next, previous: Next | undefined) => void,
): void {
  if (apply === undefined) {
    createTrackedEffect(() => {
      compute()
    })
    return
  }
  solidEffect(compute, apply)
}

/** Solid 1's derived-accessor `on`, replaced by a memo. */
export function on<T, U>(deps: () => T, fn: (value: T, previous: U | undefined) => U): () => U {
  let previous: U | undefined
  return createMemo(() => {
    const value = deps()
    const next = fn(value, previous)
    previous = next
    return next
  })
}
/** Solid 1's `<Index>`: Solid 2 uses `<For keyed={false}>`. */
export function Index<T>(props: {
  each: readonly T[] | undefined | null | false
  children: (item: Accessor<T>, index: number) => JSX.Element
}): JSX.Element {
  return For({
    get each() {
      return props.each
    },
    keyed: false,
    children: props.children,
  }) as unknown as JSX.Element
}
/** Solid 1 `ErrorBoundary` is Solid 2 `Errored`. */
export const ErrorBoundary = Errored
/** Solid 1 `onMount`, a one-shot effect. */
export function onMount(fn: () => void): void {
  solidEffect(() => undefined, fn)
}
/** Solid 1 `batch`; Solid 2 batches by default. */
export function batch<T>(fn: () => T): T {
  return fn()
}

/**
 * Solid 1 control-flow helpers that Solid 2 folded into other primitives.
 * Kept here so Solid-1-era dependencies (notably `@tanstack/solid-query`) can
 * run against Solid 2 without swapping out the query library.
 */
export function createRenderEffect(compute: () => unknown, effect?: () => void): void {
  if (effect) solidRenderEffect(compute, effect)
  else solidRenderEffect(compute, () => {})
}
export { createMemo as createComputed }

/** Solid 2 replaced `createResource` with `createAsync`; query needs a signal-based shim. */
export function createResource<T, R = unknown>(
  source: () => T | false | null | undefined,
  fetcher:
    | ((source: T, refresh: (info?: unknown) => void) => Promise<R> | R)
    | { storage: (items: unknown, setter: (v: R) => void) => [() => R, (v: R) => void] },
): [() => R | undefined, { refetch: () => void }] {
  const options = typeof fetcher === "function" ? undefined : fetcher
  const [storedValue, setStoredValue] = options?.storage?.([], () => {}) ?? [
    () => undefined as R | undefined,
    (_value: R) => {},
  ]
  // Solid 2 has no writable-memo overload: seed a `T | undefined` value through
  // the updater form so an undefined seed is not read as a compute function.
  const [value, setValue] = solidCreateSignal<R | undefined>()
  setValue((_previous: R | undefined) => storedValue())
  const refetch = () => {
    const input = source()
    if (input === false || input === null || input === undefined) return
    if (!options || typeof fetcher !== "function") {
      setStoredValue(value() as R)
      return
    }
    void Promise.resolve(fetcher(input, refetch)).then((next) => {
      setValue((_previous: R | undefined) => next)
      setStoredValue(next)
    })
  }
  solidEffect(() => source(), refetch)
  return [value, { refetch }]
}
export function createComponent<T>(component: (props: T) => JSX.Element, props: T): JSX.Element {
  return component(props)
}
export function unwrap<T>(value: T): T {
  return value
}
export const isServer = false

export type { Accessor, Component, JSX }

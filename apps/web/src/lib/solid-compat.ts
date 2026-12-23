import type { JSX } from "@solidjs/web"
import type { Accessor, Component } from "solid-js"
import {
  createTrackedEffect,
  Errored,
  For,
  merge,
  omit,
  createEffect as solidEffect,
} from "solid-js"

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

export type { Accessor, Component, JSX }

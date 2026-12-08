import { createMemo } from "solid-js"
import { type Accessor } from "../../lib/solid-compat"

/**
 * A list rebuilt on every clock tick, iterated by key: `ids` for `<For>`, and `latest(id)` for the
 * newest item under that key. Keyed by position (`Index`), a removed row above would hand its DOM
 * (and a focused button) to the next account; keyed by object, every tick would remount every row.
 */
export function keyedList<T>(
  items: Accessor<readonly T[]>,
  key: (item: T) => string,
): { readonly ids: Accessor<readonly string[]>; readonly latest: (id: string) => Accessor<T> } {
  const byId = createMemo(() => new Map(items().map((item) => [key(item), item])))
  const ids = createMemo(() => items().map(key), undefined)
  const latest = (id: string): Accessor<T> => {
    let last: T | undefined
    return () => {
      const current = byId().get(id)
      if (current !== undefined) last = current
      if (last === undefined) throw new Error(`No item under key ${id}`)
      return last
    }
  }
  return { ids, latest }
}

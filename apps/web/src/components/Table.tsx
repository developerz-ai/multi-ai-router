import type { JSX } from "@solidjs/web"
import {
  type Accessor,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  Show,
} from "solid-js"
import { cx } from "../lib/cx"
import { mergeProps, onMount } from "../lib/solid-compat"
import styles from "./Table.module.scss"

export interface Column<T> {
  /** Stable identity for the column; also the `<For>` key. */
  readonly id: string
  readonly header: string
  readonly cell: (row: T) => JSX.Element
  /** Right-aligned, tabular figures. Every measure column wants this. */
  readonly numeric?: boolean
}

export interface TableProps<T> {
  readonly columns: readonly Column<T>[]
  readonly rows: readonly T[]
  readonly rowId: (row: T) => string
  /** Shown above the header; describes what the numbers are. */
  readonly caption?: string
  readonly emptyMessage?: string
}

/**
 * The table shell every list surface renders through — accounts, pools, keys,
 * usage leaderboards. It owns structure, alignment and the empty state, and
 * nothing else: no sorting, no fetching, no pagination until a second caller
 * needs them.
 *
 * Rows are keyed by `rowId`, never by object reference. A poll or a keystroke
 * hands the table fresh row objects for the same rows (a refetch parses a new
 * body; the price editor re-derives every row per keystroke), and a
 * reference-keyed `<For>` would dispose and recreate each `<tr>` — losing the
 * focused input, the half-typed value, the open confirm. `<Index>` would be
 * wrong too: position is not the identity of a row.
 */
export function Table<T>(props: TableProps<T>) {
  const merged = mergeProps({ emptyMessage: "Nothing here yet." }, props)
  const captionId = createUniqueId()
  const [overflows, setOverflows] = createSignal(false)
  let scroller: HTMLElement | undefined
  let table: HTMLTableElement | undefined

  const ids = createMemo(() => merged.rows.map((row) => merged.rowId(row)))
  const byId = createMemo(() => new Map(merged.rows.map((row) => [merged.rowId(row), row])))
  const captionText = () => (merged.caption?.trim() ? merged.caption : undefined)

  let observer: ResizeObserver | undefined
  onCleanup(() => observer?.disconnect())
  onMount(() => {
    const viewport = scroller
    const content = table
    if (viewport === undefined || content === undefined) return
    const measure = () => setOverflows(viewport.scrollWidth > viewport.clientWidth)
    measure()
    if (typeof ResizeObserver === "undefined") return
    observer = new ResizeObserver(measure)
    observer.observe(viewport)
    observer.observe(content)
  })

  return (
    // A scrollable table needs a keyboard stop, but a table that fits does not.
    <section
      aria-label={captionText() === undefined ? "Scrollable table" : undefined}
      aria-labelledby={captionText() === undefined ? undefined : captionId}
      class={styles.scroller}
      ref={scroller}
      tabindex={overflows() ? 0 : -1}
    >
      <table class={styles.table} ref={table}>
        <Show when={captionText()}>
          {(caption) => (
            <caption class={styles.caption} id={captionId}>
              <span class={styles.pinned}>{caption()}</span>
            </caption>
          )}
        </Show>
        <thead>
          <tr>
            <For each={merged.columns}>
              {(column) => (
                <th
                  class={cx(styles.headCell, column.numeric === true && styles.numeric)}
                  scope="col"
                >
                  {column.header}
                </th>
              )}
            </For>
          </tr>
        </thead>
        <tbody>
          <Show
            when={merged.rows.length > 0}
            fallback={
              <tr>
                <td class={styles.empty} colspan={merged.columns.length}>
                  <span class={styles.pinned}>{merged.emptyMessage}</span>
                </td>
              </tr>
            }
          >
            <For each={ids()}>
              {(id) => {
                const row = liveRow(latestRow(id, byId))
                return (
                  <tr class={styles.row} data-row-id={id}>
                    <For each={merged.columns}>
                      {(column) => (
                        <td class={cx(styles.cell, column.numeric === true && styles.numeric)}>
                          {column.cell(row)}
                        </td>
                      )}
                    </For>
                  </tr>
                )
              }}
            </For>
          </Show>
        </tbody>
      </table>
    </section>
  )
}

/** The current object for one row id; the last one seen while the row is being removed. */
function latestRow<T>(id: string, byId: Accessor<ReadonlyMap<string, T>>): Accessor<T> {
  let last: T | undefined
  return () => {
    const current = byId().get(id)
    if (current !== undefined) last = current
    if (last === undefined) throw new Error(`Table row ${id} has no data`)
    return last
  }
}

/**
 * A stand-in row whose every property read goes to the row's latest object.
 *
 * `column.cell(row)` runs once per row, so a cell's components and inputs survive a replaced row
 * object; the reads inside its JSX are tracked through this proxy, so the text still updates. A
 * cell that returns a plain value re-runs because its insert reads through the proxy too.
 */
function liveRow<T>(current: Accessor<T>): T {
  const target = () => current() as object
  return new Proxy(
    {},
    {
      get: (_, key) => Reflect.get(target(), key),
      has: (_, key) => Reflect.has(target(), key),
      ownKeys: () => Reflect.ownKeys(target()),
      getOwnPropertyDescriptor: (_, key) => {
        const descriptor = Reflect.getOwnPropertyDescriptor(target(), key)
        return descriptor === undefined ? undefined : { ...descriptor, configurable: true }
      },
    },
  ) as T
}

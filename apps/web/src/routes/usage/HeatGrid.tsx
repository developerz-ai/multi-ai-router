import { createMemo, createSignal, For, Show } from "solid-js"
import { Index } from "../../lib/solid-compat"
import type { HeatGrid as Grid } from "../../lib/usage-heat-grid"
import styles from "./HeatGrid.module.scss"

export interface HeatGridProps {
  readonly grid: Grid
  /** Names the table; the card's heading id. */
  readonly labelledBy: string
  /** `heat` for volume and spend; `errors` takes the warm ramp so a bad cell never reads as busy. */
  readonly ramp: "heat" | "errors"
  /** What the readout says before any cell is hovered or focused. */
  readonly hint: string
  /** Show the "outside window" key: for a grid with cells the window never covered. */
  readonly outsideKey?: boolean
}

interface Position {
  readonly row: number
  readonly column: number
}

const LEVELS = [0, 1, 2, 3, 4] as const

/**
 * A heat grid: a table of rows × columns, one button per cell.
 *
 * **Colour is never the only carrier.** Every cell is a button named by its words (date or hour,
 * and the value); a roving tabindex makes the grid one tab stop that arrow keys walk, and the
 * readout under it prints the hovered or focused cell. A cell outside the window is an empty
 * outline — never step 0, which would claim a quiet stretch nobody measured.
 *
 * The table scrolls inside its card, so a long window never widens the page at 390px.
 */
export function HeatGrid(props: HeatGridProps) {
  const [active, setActive] = createSignal<Position | undefined>()
  // The readout keeps the cell's position, not its words: a refresh that changes the value under
  // the hovered or focused cell must change the readout with it.
  const [shown, setShown] = createSignal<Position | undefined>()
  const readout = () => {
    const position = shown()
    return position === undefined
      ? undefined
      : props.grid.rows[position.row]?.cells[position.column]?.label
  }
  let table: HTMLTableElement | undefined

  /**
   * The tab stop: the focused cell while it is still in the grid, else the latest cell with a
   * reading. A refresh can shrink the grid under a saved position; without the check every button
   * would be `tabindex=-1` and the grid would drop out of the tab order.
   */
  const tabStop = createMemo(() => {
    const saved = active()
    return saved !== undefined && inGrid(props.grid, saved) ? saved : latestReading(props.grid)
  })

  const focusCell = (row: number, column: number) => {
    const columns = props.grid.columns.length
    if (columns === 0) return
    const next = {
      row: clamp(row, 0, props.grid.rows.length - 1),
      column: clamp(column, 0, columns - 1),
    }
    setActive(next)
    table?.querySelector<HTMLElement>(`[data-cell="${next.row}-${next.column}"]`)?.focus()
  }

  const onKeyDown = (event: KeyboardEvent, row: number, column: number) => {
    const moves: Record<string, [number, number]> = {
      ArrowLeft: [row, column - 1],
      ArrowRight: [row, column + 1],
      ArrowUp: [row - 1, column],
      ArrowDown: [row + 1, column],
      Home: [row, 0],
      End: [row, props.grid.columns.length - 1],
    }
    const move = moves[event.key]
    if (move === undefined) return
    event.preventDefault()
    focusCell(move[0], move[1])
  }

  return (
    <div class={styles.root} data-ramp={props.ramp}>
      <div class={styles.scroller}>
        <table aria-labelledby={props.labelledBy} class={styles.grid} ref={table}>
          <thead>
            <tr>
              <td />
              <Index each={props.grid.columns}>
                {(column) => (
                  <th class={styles.mark} scope="col">
                    <span aria-hidden="true">{column().mark}</span>
                    <span class={styles.hidden}>{column().name}</span>
                  </th>
                )}
              </Index>
            </tr>
          </thead>
          <tbody>
            {/* `Index`, not `For`, at both levels: a refresh hands over new row and cell objects,
                and keying by position updates each button in place, so the focused one survives. */}
            <Index each={props.grid.rows}>
              {(row, rowIndex) => (
                <tr>
                  <th class={styles.rowName} scope="row">
                    <span aria-hidden="true" class={row().printed ? undefined : styles.invisible}>
                      {row().name}
                    </span>
                    <span class={styles.hidden}>{row().name}</span>
                  </th>
                  <Index each={row().cells}>
                    {(cell, column) => {
                      const isStop = () =>
                        tabStop()?.row === rowIndex && tabStop()?.column === column
                      const show = () => {
                        setActive({ row: rowIndex, column })
                        setShown({ row: rowIndex, column })
                      }
                      return (
                        <td class={styles.slot}>
                          {/* A button so the cell is reachable and named; pressing it pins the
                              readout, which is all it does. */}
                          <button
                            aria-label={cell().label}
                            class={styles.cell}
                            data-cell={`${rowIndex}-${column}`}
                            data-level={cell().level ?? "empty"}
                            onClick={show}
                            onFocus={show}
                            onKeyDown={(event) => onKeyDown(event, rowIndex, column)}
                            onMouseEnter={() => setShown({ row: rowIndex, column })}
                            tabindex={isStop() ? 0 : -1}
                            type="button"
                          />
                        </td>
                      )
                    }}
                  </Index>
                </tr>
              )}
            </Index>
          </tbody>
        </table>
      </div>

      {/* Repeats what the focused cell already announced, so it is hidden from assistive tech; it
          exists for the pointer and for sighted keyboard users. */}
      <p aria-hidden="true" class={styles.readout}>
        {readout() ?? props.hint}
      </p>

      <div aria-hidden="true" class={styles.legend}>
        <span>Less</span>
        <For each={LEVELS}>{(level) => <span class={styles.swatch} data-level={level} />}</For>
        <span>More</span>
        <Show when={props.outsideKey}>
          <span class={styles.swatch} data-level="empty" />
          <span>Outside window</span>
        </Show>
      </div>
    </div>
  )
}

function inGrid(grid: Grid, position: Position): boolean {
  return position.row < grid.rows.length && position.column < grid.columns.length
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value))
}

/** Latest column first, then lowest row: for a calendar, the last day the window covered. */
function latestReading(grid: Grid): Position | undefined {
  for (let column = grid.columns.length - 1; column >= 0; column--) {
    for (let row = grid.rows.length - 1; row >= 0; row--) {
      if (grid.rows[row]?.cells[column]?.level != null) return { row, column }
    }
  }
  return undefined
}

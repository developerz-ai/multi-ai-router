import { type Accessor, createMemo } from "solid-js"

/**
 * The latest row for the id a dialog holds, or the last one seen while that id stays open. A
 * refused write refetches the list, and a row another tab deleted is then gone from it: the dialog
 * must outlive its row, or it closes over the reason the write was refused.
 */
export function heldRow<T extends { readonly id: string }>(
  rows: Accessor<readonly T[] | undefined>,
  id: Accessor<string | null>,
): Accessor<T | null> {
  return createMemo<T | null>((last) => {
    const held = id()
    if (held === null) return null
    return rows()?.find((row) => row.id === held) ?? (last?.id === held ? last : null)
  })
}

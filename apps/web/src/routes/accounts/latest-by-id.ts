import type { Accessor } from "solid-js"
import type { AccountView } from "../../lib/api/types"

/**
 * The current object for one id; the last one seen while its card or row is being removed. A poll
 * parses every account into a fresh object, so the card grid and the list iterate ids and read the
 * latest object through this — iterating the objects would recreate every card or row, and drop an
 * open menu or focus with it.
 */
export function latestById(
  id: string,
  byId: Accessor<ReadonlyMap<string, AccountView>>,
): Accessor<AccountView> {
  let last: AccountView | undefined
  return () => {
    const current = byId().get(id)
    if (current !== undefined) last = current
    if (last === undefined) throw new Error(`Account ${id} has no data`)
    return last
  }
}

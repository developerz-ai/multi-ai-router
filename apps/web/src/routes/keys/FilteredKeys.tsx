import { Show } from "solid-js"
import { Button } from "../../components/Button"
import type { ApiKeyView } from "../../lib/api/types"
import { splitProps } from "../../lib/solid-compat"
import styles from "./FilteredKeys.module.scss"
import { distinctOwners, distinctTools, filterKeys, liveSelection } from "./filter-keys"
import { KeyCardList, type KeyCardListProps } from "./KeyCardList"
import { KeyFilters } from "./KeyFilters"

export interface FilteredKeysProps extends Omit<KeyCardListProps, "keys"> {
  /** The full, unfiltered list: the chips name every owner and tool in it. */
  readonly rows: readonly ApiKeyView[]
  /** The raw selections. The caller owns them so they outlive a remount on refetch. */
  readonly ownerFilter: string | null
  readonly toolFilter: string | null
  readonly onOwnerFilterChange: (owner: string | null) => void
  readonly onToolFilterChange: (tool: string | null) => void
}

/**
 * The owner/tool chips and the cards they narrow.
 *
 * A chip whose value has left the list stops filtering here (see `liveSelection`);
 * the caller (KeysRoute) clears the stored selection, so the filter cannot come
 * back on its own when a key carrying that value reappears.
 */
export function FilteredKeys(props: FilteredKeysProps) {
  const [own, list] = splitProps(props, [
    "rows",
    "ownerFilter",
    "toolFilter",
    "onOwnerFilterChange",
    "onToolFilterChange",
  ])

  const owner = () => liveSelection(own.ownerFilter, distinctOwners(own.rows))
  const tool = () => liveSelection(own.toolFilter, distinctTools(own.rows))
  const visible = () => filterKeys(own.rows, owner(), tool())

  const clearFilters = () => {
    own.onOwnerFilterChange(null)
    own.onToolFilterChange(null)
  }

  return (
    <>
      <KeyFilters
        keys={own.rows}
        onOwnerChange={own.onOwnerFilterChange}
        onToolChange={own.onToolFilterChange}
        owner={owner()}
        tool={tool()}
      />
      <Show
        fallback={
          // Reaching zero keys through the chips is not "no keys yet" —
          // the fleet is right there behind the filter, and the operator
          // needs the toggle, not an empty state, to get back to it.
          <div class={styles.filterEmpty} role="status">
            <p>No keys carry the selected owner and tool together.</p>
            <Button onClick={clearFilters}>Clear filters</Button>
          </div>
        }
        when={visible().length > 0}
      >
        <KeyCardList {...list} keys={visible()} />
      </Show>
    </>
  )
}

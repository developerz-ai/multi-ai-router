import type { AccountStatus } from "@multi-ai-router/core"
import { createMemo, For, Show } from "solid-js"
import { type FilterChip, providerChips, statusChips } from "../../lib/account-filters"
import { ACCOUNT_SORTS, type AccountSort, SORT_PHRASE } from "../../lib/account-sort"
import { ACCOUNT_VIEWS, type AccountViewMode } from "../../lib/account-view"
import type { AccountView } from "../../lib/api/types"
import styles from "./AccountsFilters.module.scss"

export interface AccountsFiltersProps {
  /** The whole fleet — the chips count it, the page narrows it. */
  readonly accounts: readonly AccountView[]
  readonly status: AccountStatus | ""
  readonly provider: string
  readonly onStatus: (status: AccountStatus | "") => void
  readonly onProvider: (provider: string) => void
  /** How many cards the filters leave — the header's total. */
  readonly shown: number
  readonly sort: AccountSort
  readonly onSort: (sort: AccountSort) => void
  /** Phone width: the three rows fold behind one "Filter and sort" so the list starts near the top. */
  readonly folded?: boolean
  /** Cards or List. Not offered folded: the phone list is its own layout and ignores it. */
  readonly view: AccountViewMode
  readonly onView: (view: AccountViewMode) => void
}

/**
 * Status and provider, as two rows of chips with counts, then the card order. Both filters narrow
 * the whole grouped page: a provider chip leaves one section, a status chip leaves the cards that
 * match inside every section. The order applies inside every section; Soonest back is the
 * default. View switches the sections between cards and one row per account (#665). Each row
 * scrolls sideways inside itself on a phone, never the page.
 */
export function AccountsFilters(props: AccountsFiltersProps) {
  const filter = () => ({ status: props.status, provider: props.provider })

  const rows = () => (
    <div class={styles.filters}>
      <ChipRow
        chips={statusChips(props.accounts, filter())}
        label="Status"
        onPick={(value) => props.onStatus(value as AccountStatus | "")}
        selected={props.status}
      />
      <ChipRow
        chips={providerChips(props.accounts, filter())}
        label="Provider"
        onPick={props.onProvider}
        selected={props.provider}
      />
      <fieldset aria-label="Sort accounts" class={styles.row}>
        <legend aria-hidden="true" class={styles.rowLabel}>
          Sort
        </legend>
        <For each={ACCOUNT_SORTS}>
          {(option) => (
            <button
              aria-pressed={props.sort === option.value ? "true" : "false"}
              class={styles.chip}
              data-value={option.value}
              onClick={() => props.onSort(option.value)}
              type="button"
            >
              {option.label}
            </button>
          )}
        </For>
      </fieldset>
      <Show when={props.folded !== true}>
        <fieldset aria-label="View" class={styles.row}>
          <legend aria-hidden="true" class={styles.rowLabel}>
            View
          </legend>
          <For each={ACCOUNT_VIEWS}>
            {(option) => (
              <button
                aria-pressed={props.view === option.value ? "true" : "false"}
                class={styles.chip}
                data-view={option.value}
                onClick={() => props.onView(option.value)}
                type="button"
              >
                {option.label}
              </button>
            )}
          </For>
        </fieldset>
      </Show>
      <p class={styles.summary}>
        {props.shown} account{props.shown === 1 ? "" : "s"} · {SORT_PHRASE[props.sort]}
      </p>
    </div>
  )

  return (
    <Show fallback={rows()} when={props.folded === true}>
      <details class={styles.folded}>
        <summary>Filter and sort</summary>
        {rows()}
      </details>
    </Show>
  )
}

interface ChipRowProps {
  readonly label: string
  readonly chips: readonly FilterChip[]
  readonly selected: string
  readonly onPick: (value: string) => void
}

/** Keyed by value, so a recount updates the number in place and never drops focus from a chip. */
function ChipRow(props: ChipRowProps) {
  const values = createMemo(() => props.chips.map((chip) => chip.value))
  const chipFor = (value: string) => props.chips.find((chip) => chip.value === value)

  return (
    <fieldset aria-label={`Filter by ${props.label.toLowerCase()}`} class={styles.row}>
      <legend aria-hidden="true" class={styles.rowLabel}>
        {props.label}
      </legend>
      <For each={values()}>
        {(value) => (
          <button
            aria-pressed={props.selected === value ? "true" : "false"}
            class={styles.chip}
            data-value={value}
            onClick={() => props.onPick(value)}
            type="button"
          >
            {chipFor(value)?.label}
            <span class={styles.count}>{chipFor(value)?.count}</span>
          </button>
        )}
      </For>
    </fieldset>
  )
}

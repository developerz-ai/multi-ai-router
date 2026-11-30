import type { AccountStatus } from "@multi-ai-router/core"
import { createMemo, For } from "solid-js"
import { type FilterChip, providerChips, statusChips } from "../../lib/account-filters"
import type { AccountView } from "../../lib/api/types"
import styles from "./AccountsFilters.module.scss"

export interface AccountsFiltersProps {
  /** The whole fleet — the chips count it, the page narrows it. */
  readonly accounts: readonly AccountView[]
  readonly status: AccountStatus | ""
  readonly provider: string
  readonly onStatus: (status: AccountStatus | "") => void
  readonly onProvider: (provider: string) => void
}

/**
 * Status and provider, as two rows of chips with counts. Both narrow the whole grouped page: a
 * provider chip leaves one section, a status chip leaves the cards that match inside every
 * section. Each row scrolls sideways inside itself on a phone, never the page.
 */
export function AccountsFilters(props: AccountsFiltersProps) {
  const filter = () => ({ status: props.status, provider: props.provider })

  return (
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
    </div>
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

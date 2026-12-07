import { Show } from "solid-js"
import { describeBalance } from "../../lib/account-balance"
import type { AccountView, ProviderDescriptor } from "../../lib/api/types"
import { billingConsequence } from "../../lib/billing"
import { formatDate, formatRelative, formatTimestamp } from "../../lib/format"
import { isVendAccount } from "../../lib/vend-status"
import styles from "./AccountCard.module.scss"
import { AccountModels } from "./AccountModels"

export interface AccountCardFactsProps {
  readonly account: AccountView
  readonly provider: ProviderDescriptor | undefined
  readonly nowMs: number
  readonly discovering: boolean
  readonly onDiscoverModels: (id: string) => void
}

/**
 * The quieter facts the table gave a column each: which models it serves, the provider-stated
 * balance, how it is billed, a pinned dialect, the egress proxy it dials through, and its lifecycle. Optional ones render only
 * when set — an unpinned dialect has nothing to add to its provider's default.
 */
export function AccountCardFacts(props: AccountCardFactsProps) {
  const balance = () => describeBalance(props.account.balance, props.nowMs)
  return (
    <dl class={styles.facts}>
      <Show
        fallback={
          <div class={styles.fact}>
            <dt>Service</dt>
            <dd>{props.account.vendProfile?.service ?? "—"}</dd>
          </div>
        }
        when={!isVendAccount(props.account)}
      >
        <div class={styles.fact}>
          <dt>Models</dt>
          <dd>
            <AccountModels
              accountId={props.account.id}
              busy={props.discovering}
              discover={false}
              models={props.account.supportedModels}
              onDiscover={props.onDiscoverModels}
              transport={props.provider?.transport}
            />
          </dd>
        </div>
      </Show>
      <div class={styles.fact}>
        <dt>Balance</dt>
        <dd data-balance data-stale={balance().stale ? "true" : undefined} title={balance().title}>
          {balance().text}
        </dd>
      </div>
      {/* Only the subscription case is stated: it changes how every cost figure on the card
          reads — notional, never summed with spend — while metered is what almost all are. */}
      <Show when={props.account.billing === "subscription"}>
        <div class={styles.fact}>
          <dt>Billing</dt>
          <dd title={billingConsequence("subscription")}>subscription · notional cost</dd>
        </div>
      </Show>
      <Show when={props.account.dialect}>
        {(dialect) => (
          <div class={styles.fact}>
            <dt>Dialect</dt>
            <dd>dialect {dialect()}</dd>
          </div>
        )}
      </Show>
      <Show when={props.account.egressProxy}>
        {(proxy) => (
          <div class={styles.fact}>
            <dt>Egress</dt>
            <dd>via {proxy()}</dd>
          </div>
        )}
      </Show>
      <div class={styles.fact}>
        <dt>Added</dt>
        <dd>
          {formatDate(props.account.createdAt)} ·{" "}
          {/* Null is the word "never", not a blank: it is how a pooled-but-never-selected
              account shows up without a database shell. */}
          <span
            title={
              props.account.lastUsedAt === null || props.account.lastUsedAt === undefined
                ? "Never served a request — or not since the router began recording last use."
                : formatTimestamp(props.account.lastUsedAt)
            }
          >
            used {formatRelative(props.account.lastUsedAt ?? null, props.nowMs)}
          </span>
        </dd>
      </div>
    </dl>
  )
}

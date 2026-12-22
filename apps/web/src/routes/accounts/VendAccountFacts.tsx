import { Show } from "solid-js"
import { describeBalance } from "../../lib/account-balance"
import type { AccountView, ProviderDescriptor } from "../../lib/api/types"
import { formatTimestamp } from "../../lib/format"
import { describeVendAuth, describeVendBalanceProbe } from "../../lib/vend-profile"
import styles from "./AccountDetail.module.scss"
import { credentialHint, credentialLabel } from "./account-cells"

export interface VendAccountFactsProps {
  readonly account: AccountView
  readonly provider: ProviderDescriptor | undefined
  readonly nowMs: number
}

/**
 * The detail pane for a leased key. It has no windows, models, traffic or routing weight: what
 * an operator needs is the platform, how apps present the key, and how a top-up is noticed. Its
 * leases live on its pool's Key vending section. The key itself is never shown.
 */
export function VendAccountFacts(props: VendAccountFactsProps) {
  const balance = () => describeBalance(props.account.balance, props.nowMs)
  return (
    <section class={styles.section} data-vend-detail>
      <h3>Key vending</h3>
      <dl class={styles.facts}>
        <dt>Credential</dt>
        <dd title={credentialHint(props.account, props.provider, props.nowMs)}>
          {credentialLabel(props.account, props.provider, props.nowMs)}
        </dd>
        <Show
          fallback={
            <>
              <dt>Profile</dt>
              <dd>not set</dd>
            </>
          }
          when={props.account.vendProfile}
        >
          {(profile) => (
            <>
              <dt>Service</dt>
              <dd>{profile().service}</dd>
              <dt>Apps send</dt>
              <dd class={styles.mono}>{describeVendAuth(profile())}</dd>
              <dt>Balance probe</dt>
              <dd class={styles.mono}>{describeVendBalanceProbe(profile())}</dd>
            </>
          )}
        </Show>
        <dt>Base URL</dt>
        <dd class={styles.mono}>{props.account.baseUrl ?? "—"}</dd>
        <dt>Balance</dt>
        <dd data-balance title={balance().title}>
          {balance().text}
        </dd>
        <dt>Last checked</dt>
        <dd>{formatTimestamp(props.account.availability?.lastCheckedAt ?? null)}</dd>
        <dt>Created</dt>
        <dd>{formatTimestamp(props.account.createdAt)}</dd>
      </dl>
    </section>
  )
}

import type { RoutingPolicy } from "@multi-ai-router/core"
import { For, Show } from "solid-js"
import { StatusDot } from "../../components/StatusDot"
import type { AccountView } from "../../lib/api/types"
import styles from "./PoolFormDialog.module.scss"
import { TuningInput } from "./TuningInput"

/**
 * Which number the chosen policy actually reads. Two of the six are useless without one, and
 * before this the console offered them with nothing to set — so say plainly which box matters.
 */
const TUNING_HINT: Readonly<Record<RoutingPolicy, string>> = {
  sticky: "This policy reads neither number. Both are kept for when you switch policy.",
  "round-robin": "This policy reads neither number. Both are kept for when you switch policy.",
  "least-used": "This policy reads neither number. Both are kept for when you switch policy.",
  "quota-aware": "This policy reads neither number. Both are kept for when you switch policy.",
  weighted:
    "weighted reads weight: a member at 300 gets roughly three times the share of one at 100.",
  "priority-failover":
    "priority-failover reads priority: the lowest number absorbs everything until it filters out, then the next.",
  "cost-tier":
    "cost-tier reads each account's billing, not these numbers: subscriptions until they filter out, then metered, then free.",
}

/** The membership as the form holds it — both numbers always stated, never left to a default. */
export interface MemberDraft {
  readonly accountId: string
  readonly weight: number
  readonly priority: number
}

export interface PoolMembersFieldProps {
  readonly accounts: readonly AccountView[]
  /** False while the accounts read is in flight or failed: an unread list is not an empty one. */
  readonly accountsLoaded: boolean
  readonly members: readonly MemberDraft[]
  readonly policy: RoutingPolicy
  readonly onToggle: (account: AccountView) => void
  readonly onTune: (accountId: string, field: "weight" | "priority", raw: string) => void
}

/** The pool's membership: every account as a checkbox, and a member's two numbers beside it. */
export function PoolMembersField(props: PoolMembersFieldProps) {
  const memberOf = (accountId: string) =>
    props.members.find((member) => member.accountId === accountId)

  return (
    <fieldset class={styles.members}>
      <legend class={styles.legend}>Members ({props.members.length})</legend>
      <Show
        fallback={
          <p class={styles.empty}>
            {props.accountsLoaded
              ? "No accounts exist yet — add one first."
              : "Accounts have not loaded, so none can be added or removed. Saving keeps the pool's members and overflow as they are."}
          </p>
        }
        when={props.accounts.length > 0}
      >
        <ul class={styles.list}>
          <For each={props.accounts}>
            {(account) => (
              <li class={styles.member}>
                <label class={styles.memberLabel}>
                  <input
                    checked={memberOf(account.id) !== undefined}
                    class={styles.checkbox}
                    onChange={() => props.onToggle(account)}
                    type="checkbox"
                  />
                  <span class={styles.memberName} data-geometry="pool-member-name">
                    {account.label}
                  </span>
                  <span class={styles.memberProvider}>{account.provider}</span>
                  <StatusDot compact status={account.status} />
                </label>
                {/* Only for a member: these are properties of the membership, and a number
                    on a row that is not in the pool would be a setting that stores nothing. */}
                <Show when={memberOf(account.id)}>
                  {(member) => (
                    <div class={styles.tuning} data-geometry="pool-member-tuning">
                      <TuningInput
                        accountLabel={account.label}
                        field="weight"
                        highlighted={props.policy === "weighted"}
                        min={1}
                        onInput={(raw) => props.onTune(account.id, "weight", raw)}
                        value={member().weight}
                      />
                      <TuningInput
                        accountLabel={account.label}
                        field="priority"
                        highlighted={props.policy === "priority-failover"}
                        min={0}
                        onInput={(raw) => props.onTune(account.id, "priority", raw)}
                        value={member().priority}
                      />
                    </div>
                  )}
                </Show>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <p class={styles.hint}>{TUNING_HINT[props.policy]}</p>
    </fieldset>
  )
}

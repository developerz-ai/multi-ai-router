import type { RoutingPolicy } from "@multi-ai-router/core"
import { createEffect, createMemo, createSignal, For, on, Show } from "solid-js"
import { Button } from "../../components/Button"
import { SelectField, TextField } from "../../components/Field"
import { Modal } from "../../components/Modal"
import { StatusDot } from "../../components/StatusDot"
import { errorMessage } from "../../lib/api/errors"
import type { CreatePoolInput, UpdatePoolInput } from "../../lib/api/pools"
import type { AccountView, PoolView } from "../../lib/api/types"
import { readNumberInput } from "../../lib/number-input"
import { isPoolRevisionConflict } from "../../lib/pool-actions"
import { FreeTailField } from "./FreeTailField"
import styles from "./PoolFormDialog.module.scss"
import { TuningInput } from "./TuningInput"

/**
 * Presentation order for the policies, with the one line an operator needs
 * to choose between them. The *vocabulary* is core's `RoutingPolicy`; this is
 * only how each one reads. `sticky` leads because it is the default and the only
 * one unconditionally safe on a pool holding Claude subscription accounts.
 */
const POLICIES: readonly (readonly [RoutingPolicy, string])[] = [
  ["sticky", "sticky — a session keeps its account (default)"],
  ["priority-failover", "priority-failover — strict order, lowest priority first"],
  ["cost-tier", "cost-tier — subscriptions first, then metered, free last"],
  ["quota-aware", "quota-aware — prefers the account with the most window left"],
  ["least-used", "least-used — fewest in-flight requests"],
  ["round-robin", "round-robin — even rotation"],
  ["weighted", "weighted — biased by each member's weight"],
]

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
interface MemberDraft {
  readonly accountId: string
  readonly weight: number
  readonly priority: number
}

export interface PoolFormDialogProps {
  readonly open: boolean
  /** Absent means create; present means edit that pool. */
  readonly pool: PoolView | null
  readonly accounts: readonly AccountView[]
  readonly busy: boolean
  readonly error: unknown
  /** An edit carries the `revision` it was seeded from, so a stale save is refused (#580). */
  readonly onSubmit: (input: CreatePoolInput & Pick<UpdatePoolInput, "revision">) => void
  readonly onClose: () => void
  /**
   * Refetches the pool and clears the refused save, after a `pool_revision_conflict`; rejects
   * when the refetch failed, leaving both. Only an edit can be refused that way, so a create-only
   * mount may omit it.
   */
  readonly onReload?: () => Promise<void>
}

export function PoolFormDialog(props: PoolFormDialogProps) {
  const [name, setName] = createSignal("")
  const [policy, setPolicy] = createSignal<RoutingPolicy>("sticky")
  const [members, setMembers] = createSignal<readonly MemberDraft[]>([])
  const [overflow, setOverflow] = createSignal("")
  const [freeTail, setFreeTail] = createSignal(false)

  const [revision, setRevision] = createSignal<string | undefined>(undefined)
  const [reloading, setReloading] = createSignal(false)
  const [reloadError, setReloadError] = createSignal<unknown>(null)

  // Weight and priority are seeded from the stored membership and re-sent on every save, because
  // `members` replaces the whole set: a form that sent only ids would reset the pool's tuning every
  // time an operator renamed it. The revision is taken with the same snapshot it describes.
  const seed = (pool: PoolView | null) => {
    setName(pool?.name ?? "")
    setPolicy(pool?.policy ?? "sticky")
    setMembers(
      pool?.members.map(({ accountId, weight, priority }) => ({ accountId, weight, priority })) ??
        [],
    )
    setOverflow(pool?.overflowAccountId ?? "")
    setFreeTail(pool?.freeTail ?? false)
    setRevision(pool?.revision)
    setReloadError(null)
  }
  // Seeded when the dialog opens, keyed on the pool's id, never its object: a poll that brings a
  // newer copy of the same pool must not discard the operator's draft — or swap in the revision
  // that would let the draft overwrite the change it never saw. Only Reload re-seeds an open edit.
  // A memo, so a new object with the same id is no change at all.
  const seedKey = createMemo(() => (props.open ? (props.pool?.id ?? "") : null))
  createEffect(on(seedKey, (key) => seed(key === null ? null : props.pool)))

  const reload = async () => {
    setReloading(true)
    try {
      await props.onReload?.()
      seed(props.pool)
    } catch (error) {
      // The draft and the conflict stay; the operator sees why the reload did not happen.
      setReloadError(error)
    } finally {
      setReloading(false)
    }
  }

  const memberOf = (accountId: string) => members().find((member) => member.accountId === accountId)

  /**
   * The overflow is one of the members, held back from the policy — never a way out of the pool,
   * because a key scoped to this pool must not reach an account the pool does not hold. So the
   * choices are the members, and dropping a member drops the designation with it.
   */
  const overflowChoices = () => props.accounts.filter((account) => memberOf(account.id))
  const overflowValue = () => (memberOf(overflow()) === undefined ? "" : overflow())

  /**
   * A newly added member starts from the account's own weight and priority — the same value the
   * API resolves an omitted field to, so the number on screen is the number that will be stored.
   */
  const toggle = (account: AccountView) => {
    const next =
      memberOf(account.id) === undefined
        ? [
            ...members(),
            { accountId: account.id, weight: account.weight, priority: account.priority },
          ]
        : members().filter((member) => member.accountId !== account.id)
    setMembers(next)
    if (!next.some((member) => member.accountId === overflow())) setOverflow("")
  }

  const tune = (accountId: string, field: "weight" | "priority", raw: string) => {
    // An emptied box is held as-is rather than coerced to 0: `weight: 0` would drop the member
    // out of the weighted policy entirely, which is not what clearing a field means. The number
    // input's own `min`/`step` refuse the submit until it reads a real value again.
    const parsed = readNumberInput(raw)
    if (parsed === null) return
    setMembers(
      members().map((member) =>
        member.accountId === accountId ? { ...member, [field]: parsed } : member,
      ),
    )
  }

  const submit = (event: SubmitEvent) => {
    event.preventDefault()
    props.onSubmit({
      name: name().trim(),
      policy: policy(),
      members: members(),
      // Explicitly `null` rather than absent: on an edit that is what clears a pool's overflow.
      overflowAccountId: overflowValue().length > 0 ? overflowValue() : null,
      freeTail: freeTail(),
      ...(props.pool === null ? {} : { revision: revision() }),
    })
  }

  return (
    <Modal
      size="lg"
      description="A pool turns a set of accounts into one addressable thing a key can point at. Saving replaces the membership as a whole set, and is refused if someone else changed the pool first."
      footer={
        <>
          <Button onClick={() => props.onClose()} tone="ghost">
            Cancel
          </Button>
          <Button busy={props.busy} form="pool-form" tone="primary" type="submit">
            {props.pool === null ? "Create pool" : "Save pool"}
          </Button>
        </>
      }
      onClose={() => props.onClose()}
      open={props.open}
      title={props.pool === null ? "New pool" : `Edit ${props.pool.name}`}
    >
      <form class={styles.form} id="pool-form" onSubmit={submit}>
        <TextField
          label="Name"
          onInput={(event) => setName(event.currentTarget.value)}
          required
          value={name()}
        />

        <SelectField
          hint="Only sticky is unconditionally safe on a pool holding Claude subscription accounts — the others ignore the session-to-account binding."
          label="Routing policy"
          onChange={(event) => setPolicy(event.currentTarget.value as RoutingPolicy)}
          options={POLICIES.map(([value, label]) => ({ value, label }))}
          value={policy()}
        />

        <fieldset class={styles.members}>
          <legend class={styles.legend}>Members ({members().length})</legend>
          <Show
            fallback={<p class={styles.empty}>No accounts exist yet — add one first.</p>}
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
                        onChange={() => toggle(account)}
                        type="checkbox"
                      />
                      <span class={styles.memberName}>{account.label}</span>
                      <span class={styles.memberProvider}>{account.provider}</span>
                      <StatusDot compact status={account.status} />
                    </label>
                    {/* Only for a member: these are properties of the membership, and a number
                        on a row that is not in the pool would be a setting that stores nothing. */}
                    <Show when={memberOf(account.id)}>
                      {(member) => (
                        <div class={styles.tuning}>
                          <TuningInput
                            accountLabel={account.label}
                            field="weight"
                            highlighted={policy() === "weighted"}
                            min={1}
                            onInput={(raw) => tune(account.id, "weight", raw)}
                            value={member().weight}
                          />
                          <TuningInput
                            accountLabel={account.label}
                            field="priority"
                            highlighted={policy() === "priority-failover"}
                            min={0}
                            onInput={(raw) => tune(account.id, "priority", raw)}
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
          <p class={styles.hint}>{TUNING_HINT[policy()]}</p>
        </fieldset>

        <FreeTailField onChange={setFreeTail} shown={policy() === "cost-tier"} value={freeTail()} />

        <SelectField
          hint="One of the members above, held back from the policy until every other member filters out. A key scoped to this pool never reaches an account the pool does not hold, so the overflow cannot be one."
          label="Overflow account"
          onChange={(event) => setOverflow(event.currentTarget.value)}
          options={[
            { value: "", label: members().length === 0 ? "None — add a member first" : "None" },
            ...overflowChoices().map((account) => ({ value: account.id, label: account.label })),
          ]}
          value={overflowValue()}
        />

        <Show
          fallback={
            <div class={styles.error} role="alert">
              <p>
                This pool changed while you were editing it. Reload it, then make your edit again.
              </p>
              <Show when={reloadError() !== null}>
                <p>The reload failed: {errorMessage(reloadError())}</p>
              </Show>
              <Button busy={reloading()} onClick={() => void reload()} size="sm" tone="ghost">
                Reload
              </Button>
            </div>
          }
          when={!isPoolRevisionConflict(props.error)}
        >
          <Show when={props.error !== undefined && props.error !== null}>
            <p class={styles.error} role="alert">
              {errorMessage(props.error)}
            </p>
          </Show>
        </Show>
      </form>
    </Modal>
  )
}

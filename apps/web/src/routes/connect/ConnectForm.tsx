import type { KeyScope } from "@multi-ai-router/core"
import { createEffect, createMemo, createSignal, Show, untrack } from "solid-js"
import { Button } from "../../components/Button"
import { SelectField, TextField } from "../../components/Field"
import {
  type ApproveConnectInput,
  type ConnectRequestView,
  isKeyNameTaken,
} from "../../lib/api/client-connect"
import { errorMessage } from "../../lib/api/errors"
import { createNow } from "../../lib/clock"
import { accessBlocker, accessSummary, connectAccountGroups } from "../../lib/connect-access"
import {
  type KeyLifetime,
  lifetimeOptions,
  lifetimeSummary,
  lifetimeValue,
  readLifetime,
} from "../../lib/key-lifetime"
import { scopeInput, scopeReachCounts, scopeView } from "../../lib/key-scope"
import { loadedData } from "../../lib/loaded"
import { useAllAccounts } from "../../lib/queries/accounts"
import { usePools } from "../../lib/queries/pools"
import { ConnectAccess } from "./ConnectAccess"
import styles from "./ConnectForm.module.scss"
import { ConnectWho } from "./ConnectWho"

export type ConnectAnswer = Pick<ApproveConnectInput, "name" | "scope" | "lifetimeDays">

export interface ConnectFormProps {
  readonly request: ConnectRequestView
  readonly approving: boolean
  readonly denying: boolean
  readonly approveError: unknown
  readonly denyError: unknown
  readonly onApprove: (answer: ConnectAnswer) => void
  readonly onDeny: () => void
  /** The name changed, so what the router said about the last one no longer holds. */
  readonly onNameEdit: () => void
}

/**
 * The question itself: who asks, what it may use, for how long, under what name.
 *
 * It opens answered, everything for the router's own default length, so a person who started the
 * login compares the code and presses Approve. The line beside the button says exactly what is about
 * to be granted, or what a narrower choice still misses.
 */
export function ConnectForm(props: ConnectFormProps) {
  const now = createNow()
  const pools = usePools()
  const accounts = useAllAccounts()
  const [kind, setKind] = createSignal<KeyScope>("all")
  // One set of ticks per choice, so looking at the other one does not cost the first.
  const [poolIds, setPoolIds] = createSignal<readonly string[]>([])
  const [accountIds, setAccountIds] = createSignal<readonly string[]>([])
  const [lifetime, setLifetime] = createSignal<KeyLifetime>(
    untrack(() => props.request.defaultLifetimeDays),
  )
  const [name, setName] = createSignal(untrack(() => props.request.suggestedName))
  let form: HTMLFormElement | undefined

  const groups = createMemo(() => connectAccountGroups(loadedData(accounts) ?? []))
  const offered = createMemo(() => groups().flatMap((group) => group.accounts))

  /** The ticks of the current choice that still name something: a deleted account is not sent. */
  const chosen = createMemo((): readonly string[] => {
    const [existing, ticks] =
      kind() === "pools" ? [loadedData(pools) ?? [], poolIds()] : [offered(), accountIds()]
    return existing.map((target) => target.id).filter((id) => ticks.includes(id))
  })
  const scope = createMemo(() => scopeInput(kind(), chosen()))
  const blocker = createMemo(
    () =>
      accessBlocker(kind(), chosen(), loadedData(pools)) ??
      (name().trim() === "" ? "Give the key a name." : null),
  )

  /** True while it could be approved and would then have nothing to answer with. Not a blocker. */
  const idle = createMemo(() => {
    const current = kind()
    const [poolList, accountList] = [loadedData(pools), loadedData(accounts)]
    if (blocker() !== null) return false
    if (poolList === undefined || accountList === undefined) return false
    const fleet = current === "all" ? offered() : accountList
    return scopeReachCounts(scopeView(current, chosen()), poolList, fleet).routable === 0
  })

  const nameTaken = () =>
    isKeyNameTaken(props.approveError) ? errorMessage(props.approveError) : null
  const failure = () => (nameTaken() === null ? props.approveError : null) ?? props.denyError
  createEffect(nameTaken, (taken) => {
    const field = form?.elements.namedItem("name")
    if (taken !== null && field instanceof HTMLInputElement) field.focus()
  })

  const submit = (event: SubmitEvent) => {
    event.preventDefault()
    const granted = scope()
    if (blocker() !== null || granted === undefined || props.approving || props.denying) return
    props.onApprove({ name: name().trim(), scope: granted, lifetimeDays: lifetime() })
  }

  return (
    <form class={styles.root} onSubmit={submit} ref={form}>
      <ConnectWho nowMs={now()} request={props.request} />

      <ConnectAccess
        accountIds={accountIds()}
        accounts={accounts}
        groups={groups()}
        kind={kind()}
        nowMs={now()}
        onAccounts={setAccountIds}
        onKind={setKind}
        onPools={setPoolIds}
        poolIds={poolIds()}
        pools={pools}
      />

      <SelectField
        hint="After that the client asks for a new login. You can end the key sooner on the Keys page."
        label="Key lifetime"
        name="lifetime"
        onChange={(event) => setLifetime(readLifetime(event.currentTarget.value))}
        options={lifetimeOptions(props.request.defaultLifetimeDays)}
        value={lifetimeValue(lifetime())}
      />

      <TextField
        autocomplete="off"
        error={nameTaken()}
        hint="The Keys page lists it under this name. There you can change what it may use, or revoke it."
        label="Key name"
        maxlength="120"
        name="name"
        onInput={(event) => {
          setName(event.currentTarget.value)
          props.onNameEdit()
        }}
        required
        spellcheck={false}
        value={name()}
      />

      <div class={styles.answer} data-connect-answer>
        <Show when={idle()}>
          <p class={styles.warning} role="status">
            {offered().length === 0
              ? "This router has no account yet. The key works as soon as it has one."
              : "None of these accounts can answer right now. The key works as soon as one can."}
          </p>
        </Show>
        <Show when={failure()}>
          {(error) => (
            <p class={styles.error} role="alert">
              {errorMessage(error())}
            </p>
          )}
        </Show>
        <div class={styles.bar}>
          <p aria-live="polite" class={styles.summary}>
            {blocker() ?? granting(props.request.clientId, scope(), lifetime())}
          </p>
          <div class={styles.buttons}>
            <Button
              busy={props.denying}
              disabled={props.approving}
              onClick={() => props.onDeny()}
              tone="neutral"
            >
              Deny
            </Button>
            <Button
              busy={props.approving}
              disabled={blocker() !== null || props.denying}
              tone="primary"
              type="submit"
            >
              Approve
            </Button>
          </div>
        </div>
      </div>
    </form>
  )
}

function granting(
  client: string,
  scope: ConnectAnswer["scope"] | undefined,
  lifetime: KeyLifetime,
): string {
  if (scope === undefined) return ""
  return `${client} will be able to use ${accessSummary(scope)} ${lifetimeSummary(lifetime)}.`
}

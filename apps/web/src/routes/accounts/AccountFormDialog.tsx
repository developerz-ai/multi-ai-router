import type { AccountBilling, Dialect, ProviderId } from "@multi-ai-router/core"
import { createEffect, createMemo, createSignal, on, Show } from "solid-js"
import { Button } from "../../components/Button"
import { SelectField, type SelectOption, TextField } from "../../components/Field"
import { Modal } from "../../components/Modal"
import { parseModelList } from "../../lib/account-models"
import type { CreateAccountInput } from "../../lib/api/accounts"
import { errorMessage } from "../../lib/api/errors"
import type { FreePreset } from "../../lib/api/free-tier"
import { findProvider } from "../../lib/api/providers"
import type { ProviderDescriptor } from "../../lib/api/types"
import type { VendPreset } from "../../lib/api/vend"
import { BILLING_OPTIONS, billingConsequence } from "../../lib/billing"
import { DIALECT_HINT, dialectChoices, providerOptionLabel } from "../../lib/provider-display"
import { EMPTY_VEND_DRAFT, profileFromDraft } from "../../lib/vend-profile"
import styles from "./AccountFormDialog.module.scss"
import { FreePresetField } from "./FreePresetField"
import { ProviderNotes } from "./ProviderNotes"
import { VendProfileFields } from "./VendProfileFields"

export interface AccountFormDialogProps {
  readonly open: boolean
  readonly providers: readonly ProviderDescriptor[]
  readonly busy: boolean
  readonly error: unknown
  readonly onSubmit: (input: CreateAccountInput) => void
  readonly onClose: () => void
}

/**
 * Attach an upstream account.
 *
 * The form is **built from `GET /providers`**, never from a list in this file:
 * which providers exist, which need an operator-supplied base URL, which carry
 * a `CLAUDE_CONFIG_DIR` instead of a router-held credential, and which dialects
 * each one serves all come off the descriptor. Adding a provider is one file
 * under `apps/api/src/providers/`; a copy of the list here would make it two.
 *
 * The credential goes up and never comes back. No response in this console has
 * a field that could carry it.
 *
 * **A provider with a connect flow takes no credential here at all.** The row is
 * created first precisely so the one-shot `state` has something to bind to, and
 * the authorization happens afterwards in the Connect dialog — for `oauth` by a
 * code exchange the router performs, for `claude-cli` by driving the `claude`
 * binary into this account's own `CLAUDE_CONFIG_DIR`. Offering a paste box for
 * either would invite an operator to hand-extract a token, which is the thing
 * CLAUDE.md's first non-negotiable exists to prevent.
 *
 * **A provider whose `authKind` is `none` takes one and does not need it.** A
 * local endpoint authenticates nobody, so the field stays — the same endpoint
 * behind a reverse proxy takes a key — and says it may be left empty. Read off
 * the descriptor like everything else here, never off an id.
 *
 * **How the account is billed is asked here because nothing else can answer it.**
 * z.ai, Kimi and MiniMax sell a flat-fee coding plan behind the same endpoint and
 * the same key shape as their metered API; no request the router makes tells the
 * two apart. Getting it wrong puts an invented per-token charge in a spend column,
 * so the operator states it once, at the moment they already know which they
 * bought. A provider sold only as a subscription answers for itself.
 *
 * **A `vend` provider is a key store, not an upstream.** Its key is leased to apps and never
 * routed, so it takes a vend profile (preset-filled, editable) and no billing or model list.
 */
export function AccountFormDialog(props: AccountFormDialogProps) {
  const [label, setLabel] = createSignal("")
  const [providerId, setProviderId] = createSignal("")
  const [credential, setCredential] = createSignal("")
  const [baseUrl, setBaseUrl] = createSignal("")
  const [dialect, setDialect] = createSignal("")
  const [supportedModels, setSupportedModels] = createSignal("")
  const [billing, setBilling] = createSignal<AccountBilling | "">("")
  const [vendDraft, setVendDraft] = createSignal(EMPTY_VEND_DRAFT)

  const clearProviderFields = () => {
    setCredential("")
    setBaseUrl("")
    setDialect("")
    setBilling("")
    setSupportedModels("")
    setVendDraft(EMPTY_VEND_DRAFT)
  }

  // A field the next provider hides still submits. A base URL typed for a compatible endpoint
  // would send the new provider's key to that host, so nothing crosses a provider change.
  const chooseProvider = (id: string) => {
    setProviderId(id)
    clearProviderFields()
  }

  // This dialog stays mounted, so the last account's key would otherwise sit in the box.
  createEffect(
    on(
      () => props.open,
      (open) => {
        if (open) return
        setLabel("")
        setProviderId("")
        clearProviderFields()
      },
      { defer: true },
    ),
  )

  const selected = createMemo(() => findProvider(props.providers, providerId()))
  const vend = createMemo(() => selected()?.transport === "vend")
  /** An upstream that authenticates nobody: the key is an option, not a requirement. */
  const credentialOptional = createMemo(() => selected()?.authKind === "none")
  /**
   * What this account will be billed as: the operator's answer where they gave one, the provider's
   * default otherwise — and the provider's answer outright where it is the only one there is.
   */
  const effectiveBilling = createMemo<AccountBilling | undefined>(() => {
    const provider = selected()
    if (provider === undefined || vend()) return undefined
    if (provider.billingFixed) return provider.defaultBilling
    const chosen = billing()
    return chosen === "" ? provider.defaultBilling : chosen
  })

  const providerOptions = createMemo<readonly SelectOption[]>(() => [
    { value: "", label: "Choose a provider…" },
    ...props.providers
      .map((provider) => ({
        value: provider.id,
        label: providerOptionLabel(provider),
        disabled: !provider.creatable,
      }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  ])

  const billingOptions = createMemo<readonly SelectOption[]>(() => [
    { value: "", label: `Provider default — ${selected()?.defaultBilling ?? "metered"}` },
    ...BILLING_OPTIONS,
  ])

  const submit = (event: SubmitEvent) => {
    event.preventDefault()
    const provider = selected()
    if (provider === undefined) return

    const models = parseModelList(supportedModels())

    props.onSubmit({
      label: label().trim(),
      provider: provider.id as ProviderId,
      ...(credential().length > 0 ? { credential: credential() } : {}),
      ...(baseUrl().length > 0 ? { baseUrl: baseUrl() } : {}),
      ...(dialect().length > 0 ? { dialect: dialect() as Dialect } : {}),
      ...(models.length > 0 && !vend() ? { supportedModels: models } : {}),
      ...(vend() ? { vendProfile: profileFromDraft(vendDraft()) } : {}),
      // Only sent when the operator overrode the provider's default. A subscription-only provider
      // is never sent at all — the API refuses a contradicting value, and agreeing with it is the
      // same write with an extra way to be wrong.
      ...(provider.billingFixed || billing() === "" || vend()
        ? {}
        : { billing: billing() as AccountBilling }),
    })
  }

  return (
    <Modal
      size="lg"
      description="Many accounts of the same provider is the normal case — five Claude subscriptions side by side is what this is for."
      footer={
        <>
          <Button onClick={() => props.onClose()} tone="ghost">
            Cancel
          </Button>
          <Button busy={props.busy} form="account-form" tone="primary" type="submit">
            Add account
          </Button>
        </>
      }
      onClose={() => props.onClose()}
      open={props.open}
      title="Add account"
    >
      <form class={styles.form} id="account-form" onSubmit={submit}>
        <TextField
          hint="How you will recognise it in a table of five near-identical subscriptions."
          label="Label"
          onInput={(event) => setLabel(event.currentTarget.value)}
          required
          value={label()}
        />

        <SelectField
          label="Provider"
          onChange={(event) => chooseProvider(event.currentTarget.value)}
          options={providerOptions()}
          required
          value={providerId()}
        />

        <ProviderNotes provider={selected()} />

        <FreePresetField
          onChoose={(preset) => {
            setBaseUrl(preset?.baseUrl ?? "")
            setSupportedModels(preset?.models.join(", ") ?? "")
          }}
          presets={selected()?.freePresets ?? NO_PRESETS}
        />

        <Show when={selected() !== undefined && selected()?.connectFlow === null}>
          <TextField
            autocomplete="new-password"
            hint={
              credentialOptional()
                ? "Optional — this upstream answers without one. Fill it in only if you hold a key for it, or put something in front of it that checks. Encrypted at rest and never returned by any endpoint, in any form."
                : "Encrypted at rest and never returned by any endpoint, in any form."
            }
            label={credentialOptional() ? "Credential (optional)" : "Credential"}
            onInput={(event) => setCredential(event.currentTarget.value)}
            required={!credentialOptional()}
            type="password"
            value={credential()}
          />
        </Show>

        <Show when={vend()}>
          <VendProfileFields
            draft={vendDraft()}
            onBaseUrl={setBaseUrl}
            onDraft={setVendDraft}
            presets={selected()?.vendPresets ?? NO_VEND_PRESETS}
          />
        </Show>

        <Show when={selected()?.requiresBaseUrl === true || vend()}>
          <TextField
            hint="This provider has no pinned endpoint — supply the one this account should reach."
            label="Base URL"
            onInput={(event) => setBaseUrl(event.currentTarget.value)}
            pattern="(?!https://api[.]cloudflare[.]com/client/v4/accounts/ACCOUNT_ID/).*"
            required
            title="Replace ACCOUNT_ID with your Cloudflare account ID if using Workers AI."
            type="url"
            value={baseUrl()}
          />
        </Show>

        <Show when={(selected()?.supportedDialects.length ?? 0) > 1}>
          <SelectField
            hint={DIALECT_HINT}
            label="Dialect"
            onChange={(event) => setDialect(event.currentTarget.value)}
            options={dialectChoices(selected())}
            value={dialect()}
          />
        </Show>

        <Show when={selected()?.billingFixed === false && !vend()}>
          <SelectField
            hint="How you pay for this account, which is the only thing that decides whether its usage reports as spend or as an attribution. The router cannot see this from the wire: a coding plan and a metered key use the same endpoint and the same key shape."
            label="Billing"
            onChange={(event) => setBilling(event.currentTarget.value as AccountBilling | "")}
            options={billingOptions()}
            value={billing()}
          />
        </Show>

        <Show when={effectiveBilling()}>
          {(mode) => <p class={styles.providerNote}>{billingConsequence(mode())}</p>}
        </Show>

        <Show when={selected()?.billingFixed === true}>
          <div class={styles.providerNote}>
            <p>
              This provider is sold only as a subscription, so there is nothing to choose: it has no
              per-token price to meter.
            </p>
          </div>
        </Show>

        <Show when={!vend()}>
          <TextField
            hint="Optional, and comma-separated. Leave empty and this account accepts any model a client names — but it then contributes nothing to GET /v1/models, so a tool filling its picker from the router sees an empty list. Discover fills this in from the provider's own listing once the account exists."
            label="Models it serves"
            onInput={(event) => setSupportedModels(event.currentTarget.value)}
            placeholder="glm-4.6, glm-4.7"
            value={supportedModels()}
          />
        </Show>

        <Show when={props.error !== undefined && props.error !== null}>
          <p class={styles.error} role="alert">
            {errorMessage(props.error)}
          </p>
        </Show>
      </form>
    </Modal>
  )
}

/** One identity each, or a provider change between two that have none would reset the field. */
const NO_PRESETS: readonly FreePreset[] = []
const NO_VEND_PRESETS: readonly VendPreset[] = []

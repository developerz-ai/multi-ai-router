import type { AccountBilling, QuotaWindowKind } from "@multi-ai-router/core"
import { Show } from "solid-js"
import { SelectField, TextField } from "../../components/Field"
import type { ProviderDescriptor } from "../../lib/api/types"
import { DIALECT_HINT, dialectChoices } from "../../lib/provider-display"
import { AutoAddModelsField } from "./AutoAddModelsField"
import { BillingFields } from "./BillingFields"
import { ModelAliasesField } from "./ModelAliasesField"
import { ProviderPreferencesField } from "./ProviderPreferencesField"
import { type CeilingInputs, QuotaCeilingFields } from "./QuotaCeilingFields"
import { RoutingNumberFields } from "./RoutingNumberFields"

export interface InferenceEditFieldsProps {
  readonly provider: ProviderDescriptor | undefined
  readonly storedBilling: AccountBilling | undefined
  readonly dialect: string
  readonly onDialect: (value: string) => void
  readonly supportedModels: string
  readonly onSupportedModels: (value: string) => void
  readonly autoAdd: boolean
  readonly onAutoAdd: (value: boolean) => void
  readonly billing: AccountBilling
  readonly onBilling: (value: AccountBilling) => void
  readonly aliases: string
  readonly onAliases: (value: string) => void
  readonly preferences: string
  readonly onPreferences: (value: string) => void
  readonly weight: string
  readonly onWeight: (value: string) => void
  readonly priority: string
  readonly onPriority: (value: string) => void
  readonly ceilings: CeilingInputs
  readonly onCeiling: (window: QuotaWindowKind, value: string) => void
}

/**
 * The edit form's fields that only mean something to an account that serves inference: its wire
 * dialect, its models and aliases, how it is billed, its routing weight and its quota ceilings. A
 * leased vend key has none of them, so the dialog leaves this whole block out for one.
 */
export function InferenceEditFields(props: InferenceEditFieldsProps) {
  return (
    <>
      <Show when={(props.provider?.supportedDialects.length ?? 0) > 1}>
        <SelectField
          hint={DIALECT_HINT}
          label="Dialect"
          onChange={(event) => props.onDialect(event.currentTarget.value)}
          options={dialectChoices(props.provider)}
          value={props.dialect}
        />
      </Show>

      <TextField
        hint="Comma-separated, upstream-side. Empty means this account accepts any model a client names — and contributes nothing to GET /v1/models."
        label="Models it serves"
        onInput={(event) => props.onSupportedModels(event.currentTarget.value)}
        placeholder="glm-4.6, glm-4.7"
        value={props.supportedModels}
      />
      <AutoAddModelsField
        onChange={props.onAutoAdd}
        shown={props.provider?.transport === "http"}
        value={props.autoAdd}
      />

      <BillingFields
        onChange={props.onBilling}
        provider={props.provider}
        stored={props.storedBilling}
        value={props.billing}
      />

      <ModelAliasesField onInput={props.onAliases} value={props.aliases} />

      <ProviderPreferencesField
        onInput={props.onPreferences}
        shown={props.provider?.providerPreferences === true}
        value={props.preferences}
      />

      <RoutingNumberFields
        onPriority={props.onPriority}
        onWeight={props.onWeight}
        priority={props.priority}
        weight={props.weight}
      />

      <QuotaCeilingFields
        onChange={props.onCeiling}
        transport={props.provider?.transport}
        values={props.ceilings}
      />
    </>
  )
}

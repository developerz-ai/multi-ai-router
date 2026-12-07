import { createSignal } from "solid-js"
import { SelectField, TextField } from "../../components/Field"
import type { VendPreset } from "../../lib/api/vend"
import { draftFromPreset, EMPTY_VEND_DRAFT, type VendProfileDraft } from "../../lib/vend-profile"

export interface VendProfileFieldsProps {
  /** From the provider descriptor — the presets live in the provider's one file, not here. */
  readonly presets: readonly VendPreset[]
  readonly draft: VendProfileDraft
  readonly onDraft: (draft: VendProfileDraft) => void
  /** A preset also names the platform's API base. */
  readonly onBaseUrl: (baseUrl: string) => void
}

const CUSTOM = ""

/**
 * How an app presents a leased key, and where the router reads its balance. A preset prefills
 * every field and the base URL; each stays editable, because a platform that moves its balance
 * endpoint should not wait for a release. Mounted only while a vend provider is chosen, so a
 * provider change or a closed dialog starts it over.
 */
export function VendProfileFields(props: VendProfileFieldsProps) {
  const [presetId, setPresetId] = createSignal(CUSTOM)
  const set = (patch: Partial<VendProfileDraft>) => props.onDraft({ ...props.draft, ...patch })

  const choose = (id: string) => {
    setPresetId(id)
    const preset = props.presets.find((candidate) => candidate.id === id)
    props.onDraft(preset === undefined ? EMPTY_VEND_DRAFT : draftFromPreset(preset))
    props.onBaseUrl(preset?.baseUrl ?? "")
  }

  return (
    <>
      <SelectField
        hint="Fills in the platform's base URL, auth header and balance probe. Every field stays editable."
        label="Platform"
        onChange={(event) => choose(event.currentTarget.value)}
        options={[
          ...props.presets.map((preset) => ({ value: preset.id, label: preset.name })),
          { value: CUSTOM, label: "Custom" },
        ]}
        value={presetId()}
      />
      <TextField
        hint="The platform this key belongs to, as apps name it when they lease."
        label="Service"
        onInput={(event) => set({ service: event.currentTarget.value })}
        required
        value={props.draft.service}
      />
      <TextField
        hint="The header an app sends the leased key in."
        label="Auth header"
        onInput={(event) => set({ authHeader: event.currentTarget.value })}
        required
        value={props.draft.authHeader}
      />
      <SelectField
        label="Auth scheme"
        onChange={(event) =>
          set({ authScheme: event.currentTarget.value === "raw" ? "raw" : "bearer" })
        }
        options={[
          { value: "bearer", label: "Bearer — Bearer <key>" },
          { value: "raw", label: "Raw — the key alone" },
        ]}
        value={props.draft.authScheme}
      />
      <TextField
        hint="Optional. A GET path under the base URL that answers the balance. Without it, an exhausted key comes back only through the bounded re-test or Re-check now."
        label="Balance path"
        onInput={(event) => set({ balancePath: event.currentTarget.value })}
        placeholder="/v1/balance"
        value={props.draft.balancePath}
      />
      <TextField
        hint="The numeric field in that answer. Above the refill threshold, the key is ready again."
        label="Balance field"
        onInput={(event) => set({ balanceField: event.currentTarget.value })}
        placeholder="credits"
        value={props.draft.balanceField}
      />
    </>
  )
}

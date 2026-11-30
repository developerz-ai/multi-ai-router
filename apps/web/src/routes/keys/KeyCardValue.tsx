import { createSignal, onCleanup, Show } from "solid-js"
import { Button } from "../../components/Button"
import type { ApiKeyView } from "../../lib/api/types"
import { copyText } from "../../lib/clipboard"
import { maskedValue } from "../../lib/key-describe"
import styles from "./KeyCardValue.module.scss"

export interface KeyCardValueProps {
  readonly apiKey: ApiKeyView
  /** The audited reveal. Resolves to the value, or `null` when it failed (the route says why). */
  readonly fetchValue: (key: ApiKeyView) => Promise<string | null>
  /** One gate shared by every card: of overlapping copies, only the last-pressed may write. */
  readonly claimCopy: () => () => boolean
}

type CopyState = "idle" | "copied" | "failed"

/**
 * The key's value, on the card: masked until Reveal, copyable at any time.
 *
 * Masked is not shown-once. The mask is the stored display prefix, so a screenshot of the grid
 * leaks nothing; Reveal decrypts through the same audited `POST /keys/:id/reveal` the dialog uses,
 * as often as the operator likes. The plaintext lives in this card's signal only while it is
 * shown, never in the query cache (the route resets the mutation the moment it lands).
 *
 * Copy works from the masked state too: it reveals, copies, and forgets. When the clipboard is
 * refused it falls back to showing the value, selectable, with a line saying so — a silent failure
 * would leave the previous clipboard contents to be pasted into a client config.
 */
export function KeyCardValue(props: KeyCardValueProps) {
  const [value, setValue] = createSignal<string | null>(null)
  const [busy, setBusy] = createSignal(false)
  const [copyState, setCopyState] = createSignal<CopyState>("idle")

  let resetTimer: number | undefined
  // Bumped by Hide. A copy still waiting on the clipboard checks it before its refusal fallback
  // shows the value, so a late failure cannot unmask a key the operator just hid.
  let hiddenAt = 0
  // A copy still in flight when the card unmounts (a filter, a refetch dropping the key) is the
  // operator's past intent on a card they can no longer see: it must not land on the clipboard.
  let disposed = false
  onCleanup(() => {
    disposed = true
  })
  onCleanup(() => window.clearTimeout(resetTimer))

  const load = async (): Promise<string | null> => {
    const shown = value()
    if (shown !== null) return shown
    setBusy(true)
    try {
      return await props.fetchValue(props.apiKey)
    } finally {
      setBusy(false)
    }
  }

  const toggle = async () => {
    if (value() !== null) {
      hiddenAt += 1
      setValue(null)
      return
    }
    setValue(await load())
  }

  const copy = async () => {
    const claim = props.claimCopy()
    const isLatest = () => claim() && !disposed
    const generation = hiddenAt
    const plaintext = await load()
    // A later Copy on any card superseded this one: its slower reveal must not overwrite the
    // clipboard, and its outcome is no longer what the operator is waiting on.
    if (plaintext === null || !isLatest()) return
    const copied = await copyText(plaintext)
    if (!isLatest()) return
    if (!copied && generation === hiddenAt) setValue(plaintext)
    setCopyState(copied ? "copied" : "failed")
    window.clearTimeout(resetTimer)
    resetTimer = window.setTimeout(() => setCopyState("idle"), 2500)
  }

  return (
    <div class={styles.root}>
      <Show
        fallback={
          <span class={styles.masked} title="Masked. Reveal decrypts it; the reveal is audited.">
            {maskedValue(props.apiKey)}
          </span>
        }
        when={value()}
      >
        {(plaintext) => (
          <output aria-label={`Value of router key ${props.apiKey.name}`} class={styles.value}>
            {plaintext()}
          </output>
        )}
      </Show>
      <div class={styles.actions}>
        <Button
          aria-label={`${value() === null ? "Reveal" : "Hide"} value of ${props.apiKey.name}`}
          busy={busy()}
          onClick={() => void toggle()}
          size="sm"
          tone="ghost"
        >
          {value() === null ? "Reveal" : "Hide"}
        </Button>
        <Button
          aria-label={`Copy value of ${props.apiKey.name}`}
          busy={busy()}
          onClick={() => void copy()}
          size="sm"
          tone="ghost"
        >
          Copy
        </Button>
      </div>
      {/* Polite, not assertive: a copy confirmation must not interrupt. */}
      <p aria-live="polite" class={styles.status}>
        <Show when={copyState() === "copied"}>Copied to clipboard.</Show>
        <Show when={copyState() === "failed"}>
          Could not copy — the clipboard is unavailable here. Select the value and copy it manually.
        </Show>
      </p>
    </div>
  )
}

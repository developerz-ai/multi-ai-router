import { createMemo, Show } from "solid-js"
import { Badge, type BadgeTone } from "../../components/Badge"
import { Button } from "../../components/Button"
import { Menu } from "../../components/Menu"
import type { ApiKeyView } from "../../lib/api/types"
import { cx } from "../../lib/cx"
import { formatDate, formatRelative, formatTimestamp, formatWindow } from "../../lib/format"
import { attributionLine } from "../../lib/key-describe"
import type { ScopeReachCounts } from "../../lib/key-scope"
import { EXPIRY_WARNING_DAYS, expiresSoon, type KeyState, keyState } from "../../lib/key-state"
import type { UsageRowSummary } from "../../lib/usage-index"
import styles from "./KeyCard.module.scss"
import { KeyCardScope } from "./KeyCardScope"
import { KeyCardUsage } from "./KeyCardUsage"
import { KeyCardValue } from "./KeyCardValue"

export interface KeyCardActions {
  /**
   * Shared across cards, and owned above the filters so a remount cannot reset it: a later Copy
   * drops any earlier copy that has not yet started writing to the clipboard (`key-latest.ts`).
   * A write already handed to the clipboard is not cancelled.
   */
  readonly claimCopy: () => () => boolean
  /** The audited reveal, for the card's own Reveal and Copy. Resolves `null` on failure. */
  readonly fetchValue: (key: ApiKeyView) => Promise<string | null>
  /** Reveals into the value dialog, whose per-client snippets carry the real base URL and value. */
  readonly onCopySnippet: (key: ApiKeyView) => void
  readonly onEdit: (key: ApiKeyView) => void
  /** Mints a fresh key carrying this one's attribution, scope and ceiling — never its name or value. */
  readonly onMintSuccessor: (key: ApiKeyView) => void
  readonly onOpenUsage: (key: ApiKeyView) => void
  readonly onRevoke: (key: ApiKeyView) => void
  readonly onDelete: (key: ApiKeyView) => void
}

export interface KeyCardProps extends KeyCardActions {
  readonly apiKey: ApiKeyView
  readonly nowMs: number
  readonly poolNames: ReadonlyMap<string, string> | undefined
  /** Precomputed per key by the list, so polling does not recount every card. */
  readonly reach: ScopeReachCounts | undefined
  readonly usage: UsageRowSummary
  readonly usageBucket: "hour" | "day"
  readonly usageLoading: boolean
  /** The key whose snippet dialog is being revealed into, if any. */
  readonly snippetBusy: boolean
}

const STATE_TONE: Readonly<Record<KeyState, BadgeTone>> = {
  active: "ok",
  expired: "warn",
  revoked: "danger",
}

/**
 * One router key. Every fact the table had is here, and every action: Copy snippet up front because
 * handing a key to a client is what an operator opens this screen for, the rest behind the overflow
 * menu. A revoked key is quieter but keeps its usage — the history stays attributable.
 */
export function KeyCard(props: KeyCardProps) {
  const state = () => keyState(props.apiKey, props.nowMs)
  const soon = () => expiresSoon(props.apiKey, props.nowMs)

  // Rebuilt only when the revoke door appears or goes: a poll replacing the key object must not
  // recreate the items under an open menu and drop the focus inside it.
  const revoked = createMemo(() => props.apiKey.revoked)
  const menuItems = createMemo(() => [
    { id: "edit", label: "Edit", onSelect: () => props.onEdit(props.apiKey) },
    {
      id: "successor",
      label: "Mint successor",
      onSelect: () => props.onMintSuccessor(props.apiKey),
    },
    { id: "usage", label: "Open usage", onSelect: () => props.onOpenUsage(props.apiKey) },
    ...(revoked()
      ? []
      : [
          {
            id: "revoke",
            label: "Revoke…",
            tone: "danger" as const,
            onSelect: () => props.onRevoke(props.apiKey),
          },
        ]),
    {
      id: "delete",
      label: "Delete…",
      tone: "danger" as const,
      onSelect: () => props.onDelete(props.apiKey),
    },
  ])

  return (
    <article
      aria-label={`Router key ${props.apiKey.name}`}
      class={cx(styles.card, state() === "revoked" && styles.quiet)}
      data-geometry="key-card"
      data-key-id={props.apiKey.id}
    >
      <header class={styles.head}>
        <div class={styles.identity}>
          <h3 class={styles.name}>{props.apiKey.name}</h3>
          <Show when={attributionLine(props.apiKey)}>
            {(line) => <span class={styles.attribution}>{line()}</span>}
          </Show>
        </div>
        <Badge title={stateTitle(props.apiKey, state())} tone={STATE_TONE[state()]}>
          {state()}
        </Badge>
      </header>

      <KeyCardValue
        apiKey={props.apiKey}
        claimCopy={props.claimCopy}
        fetchValue={props.fetchValue}
      />
      <KeyCardScope poolNames={props.poolNames} reach={props.reach} scope={props.apiKey.scope} />
      <KeyCardUsage
        bucket={props.usageBucket}
        keyName={props.apiKey.name}
        loading={props.usageLoading}
        usage={props.usage}
      />

      <dl class={styles.facts}>
        <div>
          <dt>Last used</dt>
          <dd>{formatRelative(props.apiKey.lastUsedAt, props.nowMs)}</dd>
        </div>
        <div>
          <dt>Expires</dt>
          <dd
            class={cx(soon() && styles.soon)}
            title={soon() ? `Expires within ${EXPIRY_WARNING_DAYS} days.` : undefined}
          >
            {expiryText(props.apiKey, props.nowMs, soon())}
          </dd>
        </div>
        <div>
          <dt>Rate limit</dt>
          <dd>
            <Show fallback="none" when={props.apiKey.rateLimit}>
              {(limit) => `${limit().requests} / ${formatWindow(limit().windowSeconds)}`}
            </Show>
          </dd>
        </div>
        <Show when={props.apiKey.revokedAt}>
          {(at) => (
            <div>
              <dt>Revoked</dt>
              <dd>{formatDate(at())}</dd>
            </div>
          )}
        </Show>
      </dl>

      <footer class={styles.foot}>
        <Button
          busy={props.snippetBusy}
          onClick={() => props.onCopySnippet(props.apiKey)}
          size="sm"
          tone={state() === "active" ? "primary" : "neutral"}
        >
          Copy snippet
        </Button>
        <Menu items={menuItems()} label={`More actions for ${props.apiKey.name}`} />
      </footer>
    </article>
  )
}

function stateTitle(key: ApiKeyView, state: KeyState): string | undefined {
  if (state === "revoked") return `Revoked ${formatDate(key.revokedAt)}`
  if (state === "expired") return `Expired ${formatTimestamp(key.expiresAt)}. Clients get a 401.`
  return undefined
}

/** The date, plus the countdown when it is close — the amber is never the only cue. */
function expiryText(key: ApiKeyView, nowMs: number, soon: boolean): string {
  if (key.expiresAt === null) return "never"
  const date = formatDate(key.expiresAt)
  return soon ? `${date} · ${formatRelative(key.expiresAt, nowMs)}` : date
}

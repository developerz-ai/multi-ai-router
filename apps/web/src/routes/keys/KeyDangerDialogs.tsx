import { Show } from "solid-js"
import { ConfirmDialog } from "../../components/ConfirmDialog"
import type { ApiKeyView } from "../../lib/api/types"
import { whoBreaks } from "../../lib/key-describe"

export interface KeyDangerDialogsProps {
  readonly pendingRevoke: ApiKeyView | null
  readonly pendingDelete: ApiKeyView | null
  /** For "used 35m ago" in the consequence lines. */
  readonly nowMs: number
  readonly revokeBusy: boolean
  readonly revokeError: unknown
  readonly deleteBusy: boolean
  readonly deleteError: unknown
  readonly onRevokeConfirm: (key: ApiKeyView) => void
  readonly onDeleteConfirm: (key: ApiKeyView) => void
  readonly onRevokeClose: () => void
  readonly onDeleteClose: () => void
}

/**
 * The two one-way doors on a router key, split out of `KeysRoute` so the route
 * stays wiring-only. What they say is load-bearing: a destructive action names
 * exactly what breaks — which clients stop working — rather than a generic
 * "this cannot be undone".
 */
export function KeyDangerDialogs(props: KeyDangerDialogsProps) {
  return (
    <>
      <Show when={props.pendingRevoke}>
        {(key) => (
          <ConfirmDialog
            busy={props.revokeBusy}
            confirmLabel="Revoke key"
            consequences={revokeConsequences(key(), props.nowMs)}
            error={props.revokeError}
            onClose={props.onRevokeClose}
            onConfirm={() => props.onRevokeConfirm(key())}
            open
            subject={key().name}
            title="Revoke this key?"
          />
        )}
      </Show>

      <Show when={props.pendingDelete}>
        {(key) => (
          <ConfirmDialog
            busy={props.deleteBusy}
            confirmLabel="Delete key"
            consequences={deleteConsequences(key(), props.nowMs)}
            error={props.deleteError}
            onClose={props.onDeleteClose}
            onConfirm={() => props.onDeleteConfirm(key())}
            open
            subject={key().name}
            title="Delete this key?"
          />
        )}
      </Show>
    </>
  )
}

/** Exactly what breaks — the owner, the tool and when it last ran, not "this cannot be undone". */
function revokeConsequences(key: ApiKeyView, nowMs: number): readonly string[] {
  return [
    `${whoBreaks(key, nowMs)} will get 401 on its next request. In-flight requests finish.`,
    "Revocation is one-way. Mint a replacement and hand it out before revoking, not after.",
    "The key stays listed and its usage history stays attributable.",
  ]
}

function deleteConsequences(key: ApiKeyView, nowMs: number): readonly string[] {
  return [
    `${whoBreaks(key, nowMs)} is removed outright — clients presenting it get 401 immediately.`,
    "Its usage stays attributed to its name, owner and tool until the usage history it labels ages out.",
    "Revoke is the softer door: it stops the key while keeping the row and its scope visible for the revoked-key grace period.",
  ]
}

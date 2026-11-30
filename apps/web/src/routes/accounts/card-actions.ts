import { hasSpentWindow, isCredentialRejected } from "../../lib/account-status"
import type { AccountView, ProviderDescriptor } from "../../lib/api/types"
import { connectLabel } from "./account-cells"

// Which press an account card leads with, and what goes behind its overflow menu. Pure: the
// account, its provider and one login fact in, actions out — the card only wires them up.

export type CardActionId =
  | "connect"
  | "recheck"
  | "test"
  | "discover"
  | "edit"
  | "enable"
  | "disable"
  | "delete"

export interface CardAction {
  readonly id: CardActionId
  readonly label: string
  readonly tone?: "danger"
  readonly disabled?: boolean
}

/**
 * The one press the card's state asks for. A lost login is Reconnect, a refused key is a rotation
 * in Edit, a switched-off account is Enable, anything a clock or a top-up clears is Re-check (the
 * top-up itself happens at the provider; Re-check is what brings the account back after it), and a
 * healthy account is Test now.
 */
export function primaryAction(
  account: AccountView,
  provider: ProviderDescriptor | undefined,
  loginLost: boolean,
): CardAction {
  // A state the hero leads with outranks the login: an exhausted card says "top up, then Re-check"
  // and a disabled one "Enable", so the button agrees. Reconnect stays in the overflow menu.
  if (account.status === "disabled") return { id: "enable", label: "Enable" }
  if (account.status === "exhausted") return { id: "recheck", label: "Re-check" }
  const canConnect = (provider?.connectFlow ?? null) !== null
  if (canConnect && (loginLost || connectLabel(account) === "Connect")) {
    return { id: "connect", label: connectLabel(account) }
  }
  if (isCredentialRejected(account) || account.status === "needs_reauth") {
    return { id: "edit", label: "Rotate key" }
  }
  if (account.status === "cooling_down" || hasSpentWindow(account.availability?.quotaWindows)) {
    return { id: "recheck", label: "Re-check" }
  }
  return { id: "test", label: "Test now" }
}

/** Everything else the card can do, in a fixed order; the primary press is not repeated. */
export function overflowActions(
  account: AccountView,
  provider: ProviderDescriptor | undefined,
  primary: CardActionId,
): readonly CardAction[] {
  const all: readonly CardAction[] = [
    { id: "test", label: "Test now" },
    { id: "recheck", label: "Re-check now" },
    // A Claude subscription's catalog belongs to the Agent SDK: listed, but not pressable.
    { id: "discover", label: "Discover models", disabled: provider?.transport !== "http" },
    ...((provider?.connectFlow ?? null) === null
      ? []
      : [{ id: "connect", label: connectLabel(account) } as const]),
    { id: "edit", label: "Edit" },
    account.status === "disabled"
      ? { id: "enable", label: "Enable" }
      : { id: "disable", label: "Disable…", tone: "danger" },
    { id: "delete", label: "Delete…", tone: "danger" },
  ]
  return all.filter((action) => action.id !== primary)
}

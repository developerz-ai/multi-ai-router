import { hasSpentWindow, isCredentialRejected } from "../../lib/account-status"
import type { AccountView, ProviderDescriptor } from "../../lib/api/types"
import { TOP_UP_LABEL } from "../../lib/top-up"
import { isVendAccount } from "../../lib/vend-status"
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
 * in Edit, a switched-off account is Enable, an out-of-credit one is Top up (the top-up itself happens
 * at the provider; the press is the Re-check that brings the account back after it), anything a
 * clock clears is Re-check, and a healthy account is Test now.
 */
export function primaryAction(
  account: AccountView,
  provider: ProviderDescriptor | undefined,
  loginLost: boolean,
  /** Still working, inside the warn window: reconnect before it dies, from the card itself. */
  loginExpiring = false,
): CardAction {
  // A state the hero leads with outranks the login: an exhausted card says "Top up at the provider"
  // and a disabled one "Enable", so the button agrees. Reconnect stays in the overflow menu.
  if (account.status === "disabled") return { id: "enable", label: "Enable" }
  if (account.status === "exhausted") return { id: "recheck", label: TOP_UP_LABEL }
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
  // A login still working is a proactive press: a hold the clock clears is the more urgent card
  // state, so Re-check leads there and Reconnect waits in the overflow menu.
  if (canConnect && loginExpiring) return { id: "connect", label: "Reconnect" }
  // A leased key serves no inference, so there is nothing to test it with.
  if (isVendAccount(account)) return { id: "edit", label: "Edit" }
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
  // Test and Discover send an inference request; a leased key has neither to answer.
  const inferenceOnly = isVendAccount(account) ? INFERENCE_ACTIONS : NONE
  return all.filter((action) => action.id !== primary && !inferenceOnly.has(action.id))
}

const INFERENCE_ACTIONS: ReadonlySet<CardActionId> = new Set(["test", "discover"])
const NONE: ReadonlySet<CardActionId> = new Set()

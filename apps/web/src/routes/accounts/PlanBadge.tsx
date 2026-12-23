import { Show } from "solid-js"
import { Badge } from "../../components/Badge"
import type { AccountView, ProviderDescriptor } from "../../lib/api/types"
import { credentialOf, isSubscriptionLogin, subscriptionBadge } from "../../lib/subscription-login"
import { credentialHint, credentialLabel, credentialTone } from "./account-cells"

export interface PlanBadgeProps {
  readonly account: AccountView
  readonly provider: ProviderDescriptor | undefined
  readonly nowMs: number
}

/**
 * The pill at a card's top right. A Claude subscription shows its plan ("Max 20×") — the fact that
 * says how much it can carry; every other account shows its credential in one word (stored,
 * missing, not needed, login lost), which is what decides whether it can serve at all.
 */
export function PlanBadge(props: PlanBadgeProps) {
  const configDir = () => props.account.configDir ?? "provisioned by the router"

  return (
    <Show
      fallback={
        <Badge
          title={credentialHint(props.account, props.provider, props.nowMs)}
          tone={credentialTone(props.account, props.provider, props.nowMs)}
        >
          {credentialLabel(props.account, props.provider, props.nowMs)}
        </Badge>
      }
      when={isSubscriptionLogin(props.account)}
    >
      <Badge
        title={`Plan and rate-limit tier as the subscription reports them. Agent SDK config directory: ${configDir()}`}
        tone="accent"
      >
        {subscriptionBadge(credentialOf(props.account)) ?? "subscription"}
      </Badge>
    </Show>
  )
}

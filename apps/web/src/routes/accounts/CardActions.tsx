import { createMemo } from "solid-js"
import { Button } from "../../components/Button"
import { Menu } from "../../components/Menu"
import type { AccountView, ProviderDescriptor } from "../../lib/api/types"
import type { AccountCardHandlers } from "./AccountCard"
import { type CardActionId, overflowActions, primaryAction } from "./card-actions"

export interface CardActionsProps extends Omit<AccountCardHandlers, "onOpenDetail"> {
  readonly account: AccountView
  readonly provider: ProviderDescriptor | undefined
  readonly loginLost: boolean
  readonly loginExpiring: boolean
  readonly rechecking: boolean
  readonly testing: boolean
  readonly discovering: boolean
  /** Whether the Test now panel is open; only meaningful where the press opens one in place. */
  readonly testOpen?: boolean
  /** Test now: the card opens its test panel in place; a list row opens the detail pane. */
  readonly onOpenTest: () => void
}

/**
 * The one press an account's state asks for, then everything else behind the overflow menu. One
 * component for the card footer and the list row, so the two always lead with the same press.
 */
export function CardActions(props: CardActionsProps) {
  const primary = createMemo(() =>
    primaryAction(props.account, props.provider, props.loginLost, props.loginExpiring),
  )
  const busy = (id: CardActionId) =>
    (id === "recheck" && props.rechecking) ||
    (id === "test" && props.testing) ||
    (id === "discover" && props.discovering)

  const run = (id: CardActionId) => {
    const account = props.account
    switch (id) {
      case "connect":
        return props.onConnect(account)
      case "recheck":
        return props.onRecheck(account.id)
      case "test":
        return props.onOpenTest()
      case "discover":
        return props.onDiscoverModels(account.id)
      case "edit":
        return props.onEdit(account)
      case "enable":
        return props.onEnable(account)
      case "disable":
        return props.onDisable(account)
      case "delete":
        return props.onDelete(account)
    }
  }

  return (
    <>
      <Button
        aria-expanded={
          primary().id === "test" && props.testOpen !== undefined
            ? props.testOpen
              ? "true"
              : "false"
            : undefined
        }
        busy={busy(primary().id)}
        onClick={() => run(primary().id)}
        size="sm"
        tone={primary().id === "connect" || primary().id === "edit" ? "primary" : "neutral"}
      >
        {primary().label}
      </Button>
      <Menu
        items={overflowActions(props.account, props.provider, primary().id).map((action) => ({
          ...action,
          disabled: action.disabled === true || busy(action.id),
          onSelect: () => run(action.id),
        }))}
        label={`More actions for ${props.account.label}`}
      />
    </>
  )
}

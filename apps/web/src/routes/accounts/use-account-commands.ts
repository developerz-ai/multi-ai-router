import type { AccountStatus } from "@multi-ai-router/core"
import { type Accessor, createEffect, onCleanup } from "solid-js"
import type { AccountView } from "../../lib/api/types"
import { type DeepLinkState, type ProvidersState, useAccountDeepLink } from "./deep-link"
import { clearParamsOnLeave, readAccountCommands } from "./palette-account-actions"

export interface AccountCommandInput {
  readonly accounts: Accessor<readonly AccountView[] | undefined>
  readonly status: Accessor<AccountStatus | "">
  readonly provider: Accessor<string>
  readonly providers: Accessor<ProvidersState>
  readonly clearStatus: () => void
  readonly clearProvider: () => void
  readonly onDelete: (account: AccountView) => void
  readonly onEdit: (account: AccountView) => void
  readonly onReconnect: (account: AccountView) => void
}

/**
 * Consume the palette's one-shot `/accounts` commands and Overview's account links together.
 * Both effects read the route's own accessors; on cleanup unspent params are stripped so a return
 * visit never replays a Test or re-opens a Delete confirmation.
 */
export function useAccountCommands(input: AccountCommandInput): DeepLinkState {
  const effect = createEffect(() => readAccountCommands(input))
  onCleanup(clearParamsOnLeave)
  void effect
  return useAccountDeepLink({
    accounts: input.accounts,
    providers: input.providers,
    onReconnect: input.onReconnect,
    onEdit: input.onEdit,
    onReveal: (account) => {
      if (input.status() !== "" && input.status() !== account.status) input.clearStatus()
      if (input.provider() !== "" && input.provider() !== account.provider) input.clearProvider()
    },
  })
}

import { createMemo } from "solid-js"
import type { RecheckResult } from "../../lib/api/accounts"
import type { AccountView } from "../../lib/api/types"
import { useLastRecheck } from "../../lib/queries/accounts"
import { recoveryPresentation } from "./recovery-presentation"

/**
 * One account's last check: the latest re-check result this tab saw, folded with the account's own
 * `lastCheckedAt` and recovery. The card footer and the list row read the same answer, so "checked
 * 2m ago" is one fact wherever it is printed.
 */
export function useRecheckState(account: () => AccountView) {
  const last = useLastRecheck(() => account().id)
  const result = (): RecheckResult | null => (last.isSuccess ? (last.data ?? null) : null)
  const presentation = createMemo(() =>
    recoveryPresentation(
      {
        requestedAt: account().availability?.lastCheckedAt ?? null,
        recovery: account().availability?.recovery,
      },
      result(),
    ),
  )
  return { result, presentation }
}

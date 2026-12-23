import type { AccountView } from "../../lib/api/types"
import { isVendAccount } from "../../lib/vend-status"

/**
 * Capacity is an inference question: a vend key is leased to apps, never routed, so it has no
 * runway or windows to draw. It still reaches the attention rows — an exhausted key needs a top-up.
 */
export function inferenceFleet(fleet: readonly AccountView[]): readonly AccountView[] {
  return fleet.filter((account) => !isVendAccount(account))
}

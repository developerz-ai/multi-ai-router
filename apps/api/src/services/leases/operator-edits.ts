import type { AccountsService } from "../accounts"
import type { VendTransitions } from "./transitions"

/**
 * The accounts service, with the edits that put a vend account back told to the apps waiting for
 * it: a new key, and an enable (`docs/idea/14-key-vending.md`, *Exits*). A disable is announced to
 * nobody, so it needs no place in the account's order.
 */
export function withVendEdits(
  inner: AccountsService,
  vend: Pick<VendTransitions, "operatorEdit" | "accountRemoved">,
): AccountsService {
  return {
    ...inner,
    update: (id, body) => vend.operatorEdit(id, () => inner.update(id, body)),
    remove: async (id) => {
      const result = await inner.remove(id)
      if (result.ok) await vend.accountRemoved(id)
      return result
    },
  }
}

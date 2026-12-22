import { providerIsVend } from "../../providers"
import type { AccountsService } from "../accounts"

/**
 * The accounts service, with the edits that put a vend account back told to the apps waiting for
 * it: a new key, and an enable (`docs/idea/14-key-vending.md`, *Exits*).
 */
export interface VendEditsDeps {
  readonly operatorEdited: (accountId: string) => Promise<void>
}

export function withVendEdits(inner: AccountsService, deps: VendEditsDeps): AccountsService {
  return {
    ...inner,
    update: async (id, body) => {
      const result = await inner.update(id, body)
      if (
        result.ok &&
        providerIsVend(result.value.provider) &&
        (body.credential !== undefined || body.status === "active")
      )
        await deps.operatorEdited(id)
      return result
    },
  }
}

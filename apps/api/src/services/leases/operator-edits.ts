import { providerIsVend } from "../../providers"
import type { AccountsService } from "../accounts"

/**
 * The accounts service, with the edits that put a vend account back told to the apps waiting for
 * it: a new key, and an enable (`docs/idea/14-key-vending.md`, *Exits*).
 */
export interface VendEditsDeps {
  readonly operatorEdited: (accountId: string, edit: { readonly rekeyed: boolean }) => Promise<void>
}

export function withVendEdits(inner: AccountsService, deps: VendEditsDeps): AccountsService {
  return {
    ...inner,
    update: async (id, body) => {
      const result = await inner.update(id, body)
      const rekeyed = body.credential !== undefined
      if (
        result.ok &&
        providerIsVend(result.value.provider) &&
        (rekeyed || body.status === "active")
      )
        await deps.operatorEdited(id, { rekeyed })
      return result
    },
  }
}

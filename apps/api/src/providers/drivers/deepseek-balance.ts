import { z } from "zod"
import type { ProviderBalanceRead } from "../balance-read"
import { pinnedReadUrl } from "../quota-read"

/**
 * The DeepSeek account's balance, off `GET /user/balance`. Sibling of `deepseek.ts`.
 *
 *   {"is_available":true,"balance_infos":[{"currency":"CNY","total_balance":"110.00",
 *     "granted_balance":"10.00","topped_up_balance":"100.00"}]}
 *
 * Provenance: api-docs.deepseek.com/api/get-user-balance, read 2026-12-05 — one entry per currency
 * the account holds (`CNY` or `USD`); `total_balance` is what can be spent (granted plus topped up),
 * as a decimal string. `granted_balance` and `topped_up_balance` are its two parts, not read.
 *
 * Blast radius: the balance line of every `deepseek` account. Nothing here takes an Account out of
 * rotation.
 */
const BALANCE_URL = "https://api.deepseek.com/user/balance"

const Decimal = z
  .string()
  .regex(/^-?\d+(\.\d+)?$/)
  .transform(Number)
  .refine(Number.isFinite)

/**
 * ISO 4217-shaped, not merely non-empty: whatever passes here is stored and shown to the operator,
 * so an upstream that echoed the bearer credential into this field must be refused, not kept.
 */
const Currency = z.string().regex(/^[A-Z]{3}$/)

const Balance = z.object({
  balance_infos: z
    .array(z.looseObject({ currency: Currency, total_balance: Decimal }))
    // One snapshot row per currency: a currency stated twice is a shape this build cannot read.
    .refine((infos) => new Set(infos.map((info) => info.currency)).size === infos.length),
})

export const deepSeekBalanceRead: ProviderBalanceRead = {
  url: (account) => pinnedReadUrl(account, BALANCE_URL),
  read: (body) => {
    const parsed = Balance.safeParse(body)
    if (!parsed.success) return null
    return parsed.data.balance_infos.map((info) => ({
      currency: info.currency,
      available: info.total_balance,
    }))
  },
}

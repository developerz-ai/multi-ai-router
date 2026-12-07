import { z } from "zod"

/**
 * Key vending: a `generic-key` Account holds a plain API key for a non-LLM platform, and the router
 * leases that key, raw, to apps whose router key is scoped to the pool
 * (docs/plans/2026/12/06/101-key-vending/overview.md). Nothing here is inference vocabulary.
 */

/** Header names are tokens (RFC 9110 §5.6.2); anything else could split a request. */
const HEADER_NAME = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/, "must be an HTTP header name")

/** A path on the account's `base_url`, never a URL of its own: the key goes to that host only. */
const BALANCE_PATH = z
  .string()
  .min(1)
  .max(500)
  .regex(/^\/[^\s?#]*$/, "must be an absolute path with no query string or fragment")

/**
 * How an app presents the leased key, and where the router may read the account's balance. The
 * balance read is a GET only: a probe never spends credit.
 */
export const VendProfile = z
  .object({
    /** The platform's name, as the app knows it (`kubeez`). Labels a lease; gates nothing. */
    service: z.string().trim().min(1).max(100),
    authHeader: HEADER_NAME,
    /** `raw`: the header carries the key as-is. `bearer`: `Bearer <key>`. */
    authScheme: z.enum(["raw", "bearer"]),
    balance: z
      .object({
        path: BALANCE_PATH,
        /** Top-level numeric field of the JSON answer. */
        field: z.string().trim().min(1).max(100),
      })
      .strict()
      .optional(),
  })
  .strict()
export type VendProfile = z.infer<typeof VendProfile>

/** What an app may report about a leased key. */
export const LeaseReportState = z.enum(["exhausted", "rate_limited", "invalid"])
export type LeaseReportState = z.infer<typeof LeaseReportState>

/** A vend account as apps see it. `ready` is the only state a lease is issued from. */
export const VendAccountState = z.enum([
  "ready",
  "cooling_down",
  "exhausted",
  "needs_reauth",
  "disabled",
])
export type VendAccountState = z.infer<typeof VendAccountState>

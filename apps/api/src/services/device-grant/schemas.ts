import { KEY_LABEL_SLUG } from "@multi-ai-router/core"
import { z } from "zod"
import { createKeyBody, keyScopeInput } from "../keys"

/**
 * What a client sends to `/v1/connect/*` (RFC 8628 §3.1 and §3.4) and what an operator sends to
 * approve it. An unknown field is ignored on the client's side, as RFC 6749 §3.1 asks, and refused
 * on the operator's, like every other admin body.
 */

/**
 * Rendered on the approval page, so nothing that hides or reorders the text beside it, and nothing
 * that shows as a blank. `Cs` is half a character: Postgres refuses one in the audit row, which
 * would make the request impossible to decide.
 */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u

const SHOWN_TEXT = z
  .string("must be text")
  .trim()
  .max(80, "must be at most 80 characters")
  .refine((value) => !INVISIBLE.test(value), "must not contain control or invisible characters")
  .transform((value) => (value === "" ? null : value))
  .nullish()
  .transform((value) => value ?? null)

/** The key's `tool`, so it is held to the same slug rule. */
const CLIENT_ID = z
  .string("is required")
  .regex(KEY_LABEL_SLUG, "must be a lowercase slug: a-z, 0-9, ., _, -")

export const deviceAuthorizationBody = z.object({
  client_id: CLIENT_ID,
  client_name: SHOWN_TEXT,
  device_name: SHOWN_TEXT,
  /** The name the client files this router under (`lol connect <url> work`). */
  profile: SHOWN_TEXT,
})

export const DEVICE_CODE_GRANT = "urn:ietf:params:oauth:grant-type:device_code"

export const deviceTokenBody = z.object({
  grant_type: z.string("is required"),
  device_code: z.string("is required"),
  client_id: z.string("is required"),
})

/** Ten years. A longer life is `null`, which says what it means. */
export const KEY_LIFETIME_MAX_DAYS = 3_650

/**
 * The mint's own body, with the scope stated: leaving it out there means every account. Its end is a
 * length and not an instant, so the router's clock counts it and not the approver's.
 */
export const approveConnectBody = createKeyBody.omit({ expiresAt: true }).extend({
  scope: keyScopeInput,
  /** `null` never expires. Omitted: `CONNECT_KEY_TTL_DAYS`. */
  lifetimeDays: z.number().int().min(1).max(KEY_LIFETIME_MAX_DAYS).nullable().optional(),
})
export type ApproveConnectBody = z.infer<typeof approveConnectBody>

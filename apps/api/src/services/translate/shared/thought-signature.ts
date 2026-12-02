import { z } from "zod"

// Optional provider metadata must never reject a request that previously stripped it.
export const geminiExtraContentSchema = z
  .object({
    google: z
      .object({ thought_signature: z.string().optional().catch(undefined) })
      .optional()
      .catch(undefined),
  })
  .optional()
  .catch(undefined)

export function geminiExtraContent(
  flat: unknown,
  nested: unknown,
): { google: { thought_signature: string } } | undefined {
  const parsed = geminiExtraContentSchema.parse(nested)
  const signature =
    parsed?.google?.thought_signature || (typeof flat === "string" ? flat || undefined : undefined)
  return signature === undefined ? undefined : { google: { thought_signature: signature } }
}

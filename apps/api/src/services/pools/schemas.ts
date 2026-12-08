import { RoutingPolicy } from "@multi-ai-router/core"
import { z } from "zod"
import { NO_NUL, noNul } from "../admin/parse"

/**
 * The pool write contract.
 *
 * `policy` is core's `RoutingPolicy` schema itself, never a restated list of
 * strings: the Postgres enum is built from the same `.options` array, so the
 * validated value and the column can only ever agree (docs/reusable-code.md,
 * "Things that must never be duplicated").
 *
 * A `PATCH` sends membership as a whole set, so it carries the pool's `revision`:
 * a set built from a stale read would drop a member another operator added, or
 * restore one they removed (multi-ai-router#580). Adding or removing one member
 * goes through the membership routes instead, which never read the set at all.
 */

const POOL_NAME = z.string().trim().min(1).max(120).refine(noNul, NO_NUL)
const WEIGHT = z.number().int().min(1).max(10_000)
const PRIORITY = z.number().int().min(0).max(10_000)

/** The most members a pool holds. A one-member add past it is refused, so a pool never outgrows its own `PATCH`. */
export const POOL_MEMBER_LIMIT = 200

export const poolMemberInput = z
  .object({
    accountId: z.uuid(),
    /** Bias for `weighted`, within this pool only. Absent inherits the account's own. */
    weight: WEIGHT.optional(),
    /** Order for `priority-failover`, within this pool only. Lower is tried first. */
    priority: PRIORITY.optional(),
  })
  .strict()

export type PoolMemberInputBody = z.infer<typeof poolMemberInput>

export const createPoolBody = z
  .object({
    name: POOL_NAME,
    policy: RoutingPolicy.optional(),
    members: z.array(poolMemberInput).max(POOL_MEMBER_LIMIT).optional(),
    /**
     * The member of last resort — one of `members`, held back from the policy until the pool
     * filters empty. `null` is the same as absent: no overflow.
     */
    overflowAccountId: z.uuid().nullable().optional(),
    /**
     * `cost-tier` only: `free`-billed members serve a named model, as the last tier. Absent is off,
     * and nothing turns it on but this field (`services/routing/free-tail.ts`).
     */
    freeTail: z.boolean().optional(),
    /**
     * `vend` for vend-only pools excluded from inference routing, `inference` for
     * inference-capable pools. Absent takes the column default, `inference`.
     */
    kind: z.enum(["vend", "inference"]).optional(),
  })
  .strict()

export type CreatePoolBody = z.infer<typeof createPoolBody>

export const updatePoolBody = z
  .object({
    name: POOL_NAME.optional(),
    policy: RoutingPolicy.optional(),
    members: z.array(poolMemberInput).max(POOL_MEMBER_LIMIT).optional(),
    /** `null` clears the overflow account; an absent key leaves it alone. */
    overflowAccountId: z.uuid().nullable().optional(),
    /** `cost-tier` only; absent leaves it as it is. */
    freeTail: z.boolean().optional(),
    /**
     * `vend` for vend-only pools, `inference` for inference-capable ones. Absent leaves it as it is.
     */
    kind: z.enum(["vend", "inference"]).optional(),
    /**
     * The `revision` the write was built from. A mismatch is a `409 pool_revision_conflict`;
     * absent skips the check, for a caller that is not editing a snapshot.
     */
    revision: z.string().min(1).max(64).optional(),
  })
  .strict()
  .refine((patch) => Object.keys(patch).some((field) => field !== "revision"), {
    message: "no fields to update",
  })

export type UpdatePoolBody = z.infer<typeof updatePoolBody>

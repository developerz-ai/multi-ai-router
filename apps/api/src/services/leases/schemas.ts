import { LeaseReportState } from "@multi-ai-router/core"
import { z } from "zod"
import { NO_NUL, noNul } from "../admin/parse"

/**
 * The `/v1/leases` request bodies. Zod at the boundary, once. A TTL above the configured ceiling is
 * accepted and clamped (`state.ts`), so an app need not know the operator's number.
 */

const TTL_SECONDS = z.number().int().min(1).max(31_536_000)

export const issueLeaseBody = z
  .object({
    /** The pool's name or id. */
    pool: z.string().trim().min(1).max(200).refine(noNul, NO_NUL),
    ttlSeconds: TTL_SECONDS.optional(),
    /**
     * Pin the lease to one account instead of the rotation: an app polling an async job it started
     * with key A must keep using key A. Must be a vend account of that pool.
     */
    accountId: z.uuid().optional(),
  })
  .strict()
export type IssueLeaseBody = z.infer<typeof issueLeaseBody>

export const renewLeaseBody = z.object({ ttlSeconds: TTL_SECONDS.optional() }).strict()
export type RenewLeaseBody = z.infer<typeof renewLeaseBody>

export const reportLeaseBody = z
  .object({
    state: LeaseReportState,
    /** A week at most: past that it is not a rate limit, and `exhausted` is the honest report. */
    retryAfterSeconds: z.number().int().min(1).max(604_800).optional(),
    detail: z.string().max(500).refine(noNul, NO_NUL).optional(),
  })
  .strict()
export type ReportLeaseBody = z.infer<typeof reportLeaseBody>

export const leaseListQuery = z
  .object({ limit: z.coerce.number().int().min(1).max(500).optional() })
  .strict()

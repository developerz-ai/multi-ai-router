import { InvalidRequestError, LeaseNotFoundError } from "@multi-ai-router/core"
import { Hono } from "hono"
import { streamSSE } from "hono/streaming"
import { z } from "zod"
import { holdIdleClock } from "../../middleware/idleClock"
import { type RouterKeyEnv, routerKeyAuth } from "../../middleware/routerKeyAuth"
import { readJsonBody, validate } from "../../services/admin"
import { presentedRouterKey, type RouterKeyVerifier } from "../../services/dataplane"
import {
  issueLeaseBody,
  type LeaseService,
  renewLeaseBody,
  reportLeaseBody,
  type VendEventHub,
} from "../../services/leases"
import { followPool } from "./pool-events"

/**
 * Key vending's data plane (docs/plans/2026/12/06/101-key-vending/overview.md): lease a pooled
 * non-LLM API key, renew, release, report what the platform said, and watch the pool. Router key
 * auth, both header forms, exactly like inference — and only a key scoped to `pools` that contains
 * the pool gets anywhere (`services/leases/pool-access.ts`).
 *
 * Thin: parse → validate → one service call → render. Failures are thrown `RouterError`s, rendered
 * by the app's error handler with their own status (`404`, `410`, `402`, `429` + `Retry-After`…).
 */

export interface LeaseRoutesDeps {
  readonly verifier: RouterKeyVerifier
  readonly leases: LeaseService
  readonly events: VendEventHub
  /** `VEND_EVENTS_KEEPALIVE_SECONDS`: the `: ping` cadence that keeps proxies from closing a quiet stream. */
  readonly keepaliveSeconds: number
  /** The idle clock an SSE stream holds off while open (`middleware/idleClock.ts`). */
  readonly serverIdleTimeoutSeconds: number
}

const LEASE_ID = z.uuid()

/** Small on purpose: the largest body is a report with a 500-character detail. */
const LEASE_BODY_MAX_BYTES = 16_384

/** `absent` stands in for a request with no body; one that is there and not JSON is refused. */
async function body<T>(request: Request, schema: z.ZodType<T>, absent: unknown): Promise<T> {
  const raw = await readJsonBody(request, { maximumBytes: LEASE_BODY_MAX_BYTES })
  const parsed = validate(schema, raw === undefined ? absent : raw)
  if (!parsed.ok) throw new InvalidRequestError(parsed.failure.message)
  return parsed.value
}

export function leaseRoutes(deps: LeaseRoutesDeps): Hono<RouterKeyEnv> {
  const routes = new Hono<RouterKeyEnv>()
  const guard = routerKeyAuth(deps.verifier)

  routes.post("/v1/leases", guard, async (c) => {
    const parsed = await body(c.req.raw, issueLeaseBody, null)
    return c.json(await deps.leases.issue(c.get("routerKey"), parsed), 201)
  })

  routes.post("/v1/leases/:id/renew", guard, async (c) => {
    const parsed = await body(c.req.raw, renewLeaseBody, {})
    return c.json(await deps.leases.renew(c.get("routerKey"), leaseId(c.req.param("id")), parsed))
  })

  routes.post("/v1/leases/:id/release", guard, async (c) => {
    await deps.leases.release(c.get("routerKey"), leaseId(c.req.param("id")))
    return c.body(null, 204)
  })

  routes.post("/v1/leases/:id/report", guard, async (c) => {
    const parsed = await body(c.req.raw, reportLeaseBody, null)
    return c.json(await deps.leases.report(c.get("routerKey"), leaseId(c.req.param("id")), parsed))
  })

  routes.get("/v1/pools/:pool/status", guard, async (c) =>
    c.json(await deps.leases.status(c.get("routerKey"), c.req.param("pool"))),
  )

  routes.get(
    "/v1/pools/:pool/events",
    guard,
    holdIdleClock(deps.serverIdleTimeoutSeconds),
    async (c) => {
      const pool = await deps.leases.subscribable(c.get("routerKey"), c.req.param("pool"))
      // Hono answers HEAD by running this handler and dropping the body, which nobody would end.
      if (c.req.method === "HEAD") return c.body(null, 200, { "content-type": "text/event-stream" })
      const watcher = {
        pool,
        // Read now: the request is gone by the time a ping asks for it.
        presented: presentedRouterKey(c.req.header("authorization"), c.req.header("x-api-key")),
        signal: c.req.raw.signal,
        log: c.get("log"),
      }
      return streamSSE(c, (stream) => followPool(deps, stream, watcher))
    },
  )

  return routes
}

/** A lease id that cannot be a uuid names no lease: `404`, never a database error. */
function leaseId(value: string): string {
  const parsed = validate(LEASE_ID, value)
  if (!parsed.ok) throw new LeaseNotFoundError(`no lease ${value} for this key`)
  return parsed.value
}

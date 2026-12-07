import { Hono, type MiddlewareHandler } from "hono"
import { DEFAULT_ADMIN_JSON_MAX_BYTES } from "../../config/admin-bodies"
import type { AdminAuthEnv } from "../../middleware/adminAuth"
import { notFound, ok, readJsonBody, validate, validateId } from "../../services/admin"
import { type LeaseService, leaseListQuery } from "../../services/leases"
import {
  createPoolBody,
  type PoolsService,
  poolMemberInput,
  updatePoolBody,
} from "../../services/pools"
import { render } from "./render"

/**
 * Pool CRUD: membership, per-member weight and priority, the routing policy, and
 * the optional overflow account — docs/idea/04-api-keys-and-access.md#admin-api-route-groups.
 *
 * Membership has two write shapes (multi-ai-router#580). `POST /:id/members` and
 * `DELETE /:id/members/:accountId` change one membership in one statement that
 * never reads the set, so they are atomic against any concurrent edit.
 * `PATCH /:id` with `members` replaces the whole set; it is guarded against a
 * stale read only when it sends the pool's `revision` — one that omits it can
 * still drop or restore another operator's members.
 */

export const ADMIN_POOLS_BASE_PATH = "/api/admin/pools"

export interface AdminPoolRoutesDeps {
  readonly maximumJsonBytes?: number
  readonly service: PoolsService
  /** `adminAuth(adminAuthService)`. Required, so no mount can forget the guard. */
  readonly guard: MiddlewareHandler<AdminAuthEnv>
  /** Key vending's console reads. Absent: the two vend paths are not mounted. */
  readonly leases?: Pick<LeaseService, "poolStatus" | "recentLeases">
}

/** The console's recent-leases page size when the query names none. */
const DEFAULT_LEASE_LIST_LIMIT = 100

export function adminPoolRoutes(deps: AdminPoolRoutesDeps): Hono<AdminAuthEnv> {
  const routes = new Hono<AdminAuthEnv>()
  routes.use("*", deps.guard)

  routes.get("/", async (c) => render(c, await deps.service.list()))

  routes.post("/", async (c) => {
    const body = validate(
      createPoolBody,
      await readJsonBody(c.req.raw, {
        maximumBytes: deps.maximumJsonBytes ?? DEFAULT_ADMIN_JSON_MAX_BYTES,
      }),
    )
    if (!body.ok) return render(c, body)
    return render(c, await deps.service.create(body.value), 201)
  })

  routes.get("/:id", async (c) => {
    const id = validateId(c.req.param("id"))
    if (!id.ok) return render(c, id)
    return render(c, await deps.service.get(id.value))
  })

  routes.patch("/:id", async (c) => {
    const id = validateId(c.req.param("id"))
    if (!id.ok) return render(c, id)
    const body = validate(
      updatePoolBody,
      await readJsonBody(c.req.raw, {
        maximumBytes: deps.maximumJsonBytes ?? DEFAULT_ADMIN_JSON_MAX_BYTES,
      }),
    )
    if (!body.ok) return render(c, body)
    return render(c, await deps.service.update(id.value, body.value))
  })

  routes.post("/:id/members", async (c) => {
    const id = validateId(c.req.param("id"))
    if (!id.ok) return render(c, id)
    const body = validate(
      poolMemberInput,
      await readJsonBody(c.req.raw, {
        maximumBytes: deps.maximumJsonBytes ?? DEFAULT_ADMIN_JSON_MAX_BYTES,
      }),
    )
    if (!body.ok) return render(c, body)
    return render(c, await deps.service.addMember(id.value, body.value), 201)
  })

  routes.delete("/:id/members/:accountId", async (c) => {
    const id = validateId(c.req.param("id"))
    if (!id.ok) return render(c, id)
    const accountId = validateId(c.req.param("accountId"))
    if (!accountId.ok) return render(c, accountId)
    return render(c, await deps.service.removeMember(id.value, accountId.value))
  })

  // Key vending: recent leases and the same status body apps read. No credential in either.
  const leases = deps.leases
  if (leases !== undefined) {
    routes.get("/:id/leases", async (c) => {
      const id = validateId(c.req.param("id"))
      if (!id.ok) return render(c, id)
      const query = validate(leaseListQuery, c.req.query())
      if (!query.ok) return render(c, query)
      const rows = await leases.recentLeases(
        id.value,
        query.value.limit ?? DEFAULT_LEASE_LIST_LIMIT,
      )
      return render(c, rows === undefined ? notFound(`no pool with id "${id.value}"`) : ok(rows))
    })

    routes.get("/:id/vend-status", async (c) => {
      const id = validateId(c.req.param("id"))
      if (!id.ok) return render(c, id)
      const status = await leases.poolStatus(id.value)
      return render(
        c,
        status === undefined ? notFound(`no pool with id "${id.value}"`) : ok(status),
      )
    })
  }

  routes.delete("/:id", async (c) => {
    const id = validateId(c.req.param("id"))
    if (!id.ok) return render(c, id)
    return render(c, await deps.service.remove(id.value))
  })

  return routes
}

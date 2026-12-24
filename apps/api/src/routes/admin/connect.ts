import { Hono, type MiddlewareHandler } from "hono"
import { DEFAULT_ADMIN_JSON_MAX_BYTES } from "../../config/admin-bodies"
import type { AdminAuthEnv } from "../../middleware/adminAuth"
import { readJsonBody, validate } from "../../services/admin"
import { approveConnectBody, type DeviceGrantService } from "../../services/device-grant"
import { render } from "./render"

/**
 * The operator's half of a client's login (`routes/v1/connect.ts` is the client's): look a user
 * code up, then approve it with a scope or deny it —
 * docs/idea/04-api-keys-and-access.md#connecting-a-client-by-url.
 *
 * The approval answers with the key's view and never its value: the client that asked is the one
 * that gets it, and an operator who wants to see it reveals the key like any other.
 */

export const ADMIN_CONNECT_BASE_PATH = "/api/admin/connect"

export interface AdminConnectRoutesDeps {
  readonly maximumJsonBytes?: number
  readonly service: Pick<DeviceGrantService, "find" | "approve" | "deny">
  /** `adminAuth(adminAuthService)`. Required, so no mount can forget the guard. */
  readonly guard: MiddlewareHandler<AdminAuthEnv>
}

export function adminConnectRoutes(deps: AdminConnectRoutesDeps): Hono<AdminAuthEnv> {
  const routes = new Hono<AdminAuthEnv>()
  routes.use("*", deps.guard)

  routes.get("/:userCode", async (c) => {
    const { username } = c.get("adminSession")
    return render(c, await deps.service.find(c.req.param("userCode"), username))
  })

  routes.post("/:userCode/approve", async (c) => {
    const body = validate(
      approveConnectBody,
      await readJsonBody(c.req.raw, {
        maximumBytes: deps.maximumJsonBytes ?? DEFAULT_ADMIN_JSON_MAX_BYTES,
      }),
    )
    if (!body.ok) return render(c, body)
    return render(c, await deps.service.approve(c.req.param("userCode"), body.value))
  })

  routes.post("/:userCode/deny", async (c) =>
    render(c, await deps.service.deny(c.req.param("userCode"))),
  )

  return routes
}

import { VERSION } from "@multi-ai-router/core"
import { Hono } from "hono"
import {
  checkReadiness,
  type ReadinessProbes,
  type ReadinessReport,
} from "../services/health/readiness"
import type { AppEnv } from "../types"

/**
 * Liveness and readiness are two different questions and two different endpoints.
 *
 * `GET /healthz` — the process is up and serving. Never touches the database: zero healthy
 *   accounts or an unreachable Postgres is an operator problem, not a reason for an
 *   orchestrator to restart a working process. It also names the build, because this is the one
 *   endpoint a deploy pipeline can already reach without a credential, and "did the new image
 *   actually roll out" is otherwise a question only a log tail answers.
 * `GET /readyz` — the database is reachable, startup account ownership has been acquired (or
 *   there are no local accounts), and a shutdown has not begun. `503` with a short reason
 *   otherwise; a replacement reports `account ownership handoff pending` until the incumbent
 *   drains and it owns every config-dir account. The account pool itself is **reported** but does
 *   not gate the answer: requiring a healthy account would deadlock a fresh install, which has none
 *   and needs traffic routed to its console in order to get one. See `services/health/readiness.ts`.
 *
 * `shutting_down` is a third status rather than a second flavour of `not_ready`, because the
 * remedy differs: not-ready wants somebody to look at the database, draining wants nothing at all
 * — it is the expected answer to a deploy, and the response carries no checks because none ran.
 *
 * docs/idea/08-observability.md#endpoints
 */
export function healthRoutes(probes: ReadinessProbes): Hono<AppEnv> {
  const routes = new Hono<AppEnv>()

  routes.get("/healthz", (c) => c.json({ status: "ok", version: VERSION }))

  routes.get("/readyz", async (c) => {
    const report = await checkReadiness(probes)
    return c.json(
      {
        status: readinessStatus(report),
        checks: report.checks,
        reason: report.reason,
      },
      report.ready ? 200 : 503,
    )
  })

  return routes
}

function readinessStatus(report: ReadinessReport): "ready" | "not_ready" | "shutting_down" {
  if (report.shuttingDown) return "shutting_down"
  return report.ready ? "ready" : "not_ready"
}

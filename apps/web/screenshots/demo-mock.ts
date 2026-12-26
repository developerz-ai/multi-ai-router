// The admin API as the browser sees it while bin/screenshots runs: Playwright route mocks over the
// demo fleet. Same fence as `ui-geometry/admin-mock.ts` — there is no router process, anything
// aimed at another origin is aborted before the network stack could emit it — but answered from
// the demo fixture, and `/usage` answers the window it was asked for so the 30-day calendar and
// the 7-day Overview each get their own series.
import type { BrowserContext } from "playwright"
import type { AuthMethods } from "../src/lib/api/auth"
import type { RecentPage } from "../src/lib/api/usage-recent"
import {
  approvedKey,
  CONNECT_CODE,
  connectRequest,
  connectRequestGone,
  EXPIRED_CODE,
} from "./demo-connect"
import { accounts, keys, pools, providers, session, settings } from "./demo-fixture"
import { largeFleet, largePools } from "./demo-fleet-large"
import { audit, egress, tasks } from "./demo-settings"
import { demoUsage } from "./demo-usage"

const authMethods: AuthMethods = { oidc: true, local: true }
const recent: RecentPage = { attempts: [], limit: 50 }

/** Every `GET /api/admin/<path>` a screenshot can trigger. */
const GET: Readonly<Record<string, (url: URL) => unknown>> = {
  "/api/admin/auth/session": () => session,
  "/api/admin/auth/methods": () => authMethods,
  "/api/admin/settings": () => settings,
  "/api/admin/providers": () => providers,
  "/api/admin/accounts": () => accounts,
  "/api/admin/keys": () => keys,
  "/api/admin/pools": () => pools,
  "/api/admin/usage": ({ searchParams }) =>
    demoUsage(searchParams.has("from") ? "custom" : (searchParams.get("window") ?? "7d")),
  "/api/admin/egress-proxies": () => egress,
  "/api/admin/tasks": () => tasks,
  "/api/admin/audit": () => audit,
  "/api/admin/usage/recent": () => recent,
  "/api/admin/usage/reports": () => ({ reports: [] }),
  [`/api/admin/connect/${CONNECT_CODE}`]: () => connectRequest,
}

/** The same API over a fleet the size of a busy deployment. */
const GET_LARGE: typeof GET = {
  ...GET,
  "/api/admin/accounts": () => largeFleet,
  "/api/admin/pools": () => largePools,
}

/** The one change a screenshot presses for: a client's request, approved. */
const APPROVE = `/api/admin/connect/${CONNECT_CODE}/approve`

/** Install the demo API and the egress fence; `violations()` names anything that slipped past. */
export async function installDemoMock(
  context: BrowserContext,
  origin: string,
  options: {
    readonly signedIn: boolean
    readonly largeFleet?: boolean
    readonly failing?: string
  },
): Promise<() => readonly string[]> {
  const violations: string[] = []
  const answers = options.largeFleet === true ? GET_LARGE : GET

  // Registered first so the admin handler below takes precedence (reverse registration order).
  await context.route("**/*", (route) => {
    if (new URL(route.request().url()).origin === origin) {
      void route.continue()
      return
    }
    violations.push(`cross-origin request: ${route.request().url()}`)
    void route.abort()
  })

  await context.route("**/api/admin/**", (route) => {
    const url = new URL(route.request().url())
    if (!options.signedIn && url.pathname === "/api/admin/auth/session") {
      void route.fulfill({ status: 401, contentType: "application/json", body: "{}" })
      return
    }
    if (url.pathname === options.failing) {
      void route.fulfill({ status: 502, json: { error: { message: "The router is restarting." } } })
      return
    }
    if (url.pathname === `/api/admin/connect/${EXPIRED_CODE}`) {
      void route.fulfill({ status: 404, json: connectRequestGone })
      return
    }
    if (url.pathname === APPROVE && route.request().method() === "POST") {
      void route.fulfill({ json: approvedKey })
      return
    }
    const answer = answers[url.pathname]
    if (url.origin !== origin || route.request().method() !== "GET" || answer === undefined) {
      // A screenshot run only reads; anything else is a fixture gap or a page acting on its own.
      violations.push(`unmocked admin call: ${route.request().method()} ${url.href}`)
      void route.fulfill({ status: 404, contentType: "application/json", body: "{}" })
      return
    }
    void route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(answer(url)),
    })
  })

  return () => violations
}

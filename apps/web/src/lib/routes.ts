import { createRouter, defineRoutes, type RouteSectionProps } from "@solidjs/router"
import { lazy } from "solid-js"
import type { IconName } from "../components/Icon"
import type { Component } from "../lib/solid-compat"

// The lazy route table. Every screen is a separate chunk, so the login page
// ships its own screen and the shared components, and no other screen: an
// operator console that hands the whole console to an unauthenticated visitor
// is doing it wrong.
//
// This module stays cheap on purpose: paths, labels, icon names and import
// thunks. The thunks are not called until a route matches, and the `IconName`
// import is types-only, so nothing here drags a screen into the entry chunk.

export interface ConsoleRoute {
  readonly path: string
  readonly component: Component<RouteSectionProps>
  /** Nav label. Every console route has one — the nav is derived from this table. */
  readonly label: string
  readonly icon: IconName
  /** `/` would otherwise match every path as a prefix and mark itself current. */
  readonly end?: boolean
}

export const LOGIN_PATH = "/login"

/** Where a client's code is approved. `routes/v1/connect.ts` hands it out, so the two must agree. */
export const CONNECT_PATH = "/connect"

/**
 * Where to send an operator whose session just ended, carrying the surface they
 * were on, query included, so signing back in returns them to the same view.
 *
 * The login screen itself is never a destination — a redirect loop back to
 * `/login?next=/login` is the bug this guard rules out.
 */
export function loginPathFor(pathname: string, search = ""): string {
  if (pathname === LOGIN_PATH || pathname === "/") return LOGIN_PATH
  return `${LOGIN_PATH}?next=${encodeURIComponent(`${pathname}${search}`)}`
}

/**
 * Reads `?next=` back, refusing anything that is not a path on this origin.
 * `//evil.example` is the case that matters: browsers treat a leading double
 * slash as protocol-relative, so it is an off-origin redirect wearing a path's
 * clothes. An open redirect on a login form is how a phished operator ends up
 * authenticating somewhere else entirely.
 *
 * A backslash or a control character is refused outright — browsers read
 * `/\evil.example` as `//evil.example` and strip a tab or newline from a URL — and
 * whatever is left must still resolve to this origin.
 */
export function safeNextPath(value: string | string[] | undefined): string {
  if (typeof value !== "string") return "/"
  if (!/^\/(?!\/)/.test(value)) return "/"
  if (hasUnsafeCharacter(value)) return "/"
  const base = "https://console.invalid"
  try {
    const resolved = new URL(value, base)
    if (resolved.origin !== base) return "/"
    return `${resolved.pathname}${resolved.search}${resolved.hash}`
  } catch {
    return "/"
  }
}

/** A backslash, or a C0 control / DEL — what a browser rewrites or strips inside a URL. */
function hasUnsafeCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.charCodeAt(0)
    if (char === "\\" || code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/** Rendered outside the authed shell. */
const LoginScreen = lazy(() => import("../routes/LoginRoute"))

/** One question from outside the console, so it has its own small frame and is not in the nav. */
const ConnectScreen = lazy(() => import("../routes/ConnectRoute"))

/** The authed shell itself: sidebar, drawer, skip link, theme toggle. */
const AppShell = lazy(() => import("../layout/AppLayout"))

const NotFoundScreen = lazy(() => import("../routes/NotFoundRoute"))

/**
 * The documented console surfaces, in the order an operator works through
 * them. Single source of truth for both the router and the navigation.
 */
export const CONSOLE_ROUTES: readonly ConsoleRoute[] = [
  {
    path: "/",
    label: "Overview",
    icon: "overview",
    end: true,
    component: lazy(() => import("../routes/OverviewRoute")),
  },
  {
    path: "/accounts",
    label: "Accounts",
    icon: "accounts",
    component: lazy(() => import("../routes/AccountsRoute")),
  },
  {
    path: "/pools",
    label: "Pools",
    icon: "pools",
    component: lazy(() => import("../routes/PoolsRoute")),
  },
  {
    path: "/keys",
    label: "Keys",
    icon: "keys",
    component: lazy(() => import("../routes/KeysRoute")),
  },
  {
    path: "/usage",
    label: "Usage",
    icon: "usage",
    component: lazy(() => import("../routes/UsageRoute")),
  },
  {
    path: "/settings",
    label: "Settings",
    icon: "settings",
    component: lazy(() => import("../routes/SettingsRoute")),
  },
]

/**
 * The route tree, in router 2's config form.
 *
 * The shell is a *layout route*: it owns `/` and its children, so it renders for
 * every console surface and for neither `/login` nor `/connect`. Mounting it as the router's
 * root child instead would put the nav around the login screen too.
 *
 * The console children are spread from `CONSOLE_ROUTES` rather than listed
 * twice: one table means a screen cannot appear in the nav and go unrouted. The
 * `*` leaf is the last child, so it only matches what no console screen claims.
 *
 * The router process answers these paths with the page and any other with a `404`, from its own list
 * (`apps/api/src/routes/console-paths.ts`). A new screen goes in both; a test holds them equal.
 */
export const ROUTE_TREE = defineRoutes([
  { path: LOGIN_PATH, component: LoginScreen },
  { path: CONNECT_PATH, component: ConnectScreen },
  {
    path: "/",
    component: AppShell,
    children: [...CONSOLE_ROUTES, { path: "*", component: NotFoundScreen }],
  },
])

/**
 * The app's single router instance: it is the provider component, and mounting
 * it needs no children — the outlet is rendered inside its route tree.
 */
export const Router = createRouter({ routes: ROUTE_TREE })

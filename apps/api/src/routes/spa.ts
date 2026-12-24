import { serveStatic } from "@hono/bun"
import { CONSOLE_POLICY } from "@multi-ai-router/core"
import type { MiddlewareHandler } from "hono"
import { Hono } from "hono"
import type { AppEnv } from "../types"
import { setPageHeaders } from "./page-headers"

/**
 * The built admin SPA, served by the router process itself.
 *
 * Same origin as `/api/admin/**` on purpose: the console authenticates with a `SameSite=Strict`
 * session cookie, so a second origin would mean CORS, a relaxed cookie policy, and a CSRF story
 * that is weaker than the one we have. One process, one origin, no proxy to configure.
 *
 * Two behaviours, and both are what makes a client-routed app work over plain HTTP:
 *
 * - **Files win.** `assets/<name>-<hash>.js` is answered from disk with its own MIME type.
 * - **Everything else is `index.html`** — except a missing `assets/` file and a dot-path, which
 *   are `404`s. `/accounts` is a route in the SolidJS router, not a file;
 *   a reload on it must return the shell and let the client decide. That is the history-API
 *   fallback, and without it every deep link is a 404.
 *
 * **It can never answer for the API.** The mount is registered last, after every API route, so a
 * path a route already claimed is answered by that route and the chain stops before it gets here.
 * The prefix guard below covers the other half — an *unknown* path under an API prefix, which
 * would otherwise be handed a page of HTML by the fallback. `POST /accounts` is not a document
 * request either, so a wrong-method call to a real API path still gets JSON rather than a page.
 */

/**
 * Prefixes the API owns. A path under one of these is never answered from disk and never gets the
 * shell: it falls through to `notFoundHandler`, which renders the dialect-appropriate JSON.
 *
 * Kept here rather than derived from the mounted routers because it must hold for paths no router
 * claims — the exact case a derived list could not see. It mirrors `apps/web/vite.config.ts`'s
 * `API_PREFIXES`, which is the same statement made to the dev proxy.
 */
const API_PREFIXES = [
  "/api",
  "/v1",
  "/healthz",
  "/readyz",
  "/metrics",
  "/.well-known/oauth-authorization-server",
] as const

/** The document methods a browser navigates with. Anything else is an API call, wrong. */
const DOCUMENT_METHODS = ["GET", "HEAD"]

const INDEX_DOCUMENT = "index.html"

/**
 * Vite content-hashes everything under `assets/`, so a byte change is a name change and the old
 * name is never reused. That makes a year-long immutable cache correct rather than optimistic.
 */
const IMMUTABLE_ASSET_PREFIX = "/assets/"
const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable"

/**
 * The shell, by contrast, is revalidated every time. It names the hashed bundles, so a cached copy
 * surviving an image upgrade points at files that no longer exist — a white screen an operator
 * cannot clear from the server side.
 */
const DOCUMENT_CACHE_CONTROL = "no-cache"

/**
 * Errors that mean *this path is not a filename*, rather than *this server is broken*.
 *
 * A path carrying a NUL byte or overrunning the platform's `PATH_MAX` cannot name a file, so the
 * read throws before it can look — and the throw escaped `serveStatic`, so an unauthenticated
 * `GET /%00` answered `500` and wrote a stack to the error log, one crafted URL at a time. It is a
 * request for a document that does not exist, which is exactly what the shell answers.
 *
 * Named rather than caught wholesale, and the list is deliberately short: an `EACCES` on a real
 * asset or an `EIO` off a failing volume is a fault the operator has to see, so it is rethrown and
 * rendered as the `500` it genuinely is. Deferring to the platform's own errno beats guessing its
 * limits — `PATH_MAX` is not ours to hard-code.
 */
const UNNAMEABLE_PATH_CODES: ReadonlySet<string> = new Set([
  "ERR_INVALID_ARG_VALUE",
  "ENAMETOOLONG",
])

export interface SpaRoutesDeps {
  /** Directory holding the Vite build — `index.html` plus `assets/`. */
  readonly root: string
}

export function spaRoutes(deps: SpaRoutesDeps): Hono<AppEnv> {
  const routes = new Hono<AppEnv>()

  const file = serveStatic({
    root: deps.root,
    onFound: (_path, c) => {
      c.header("Cache-Control", cacheControlFor(c.req.path))
      setPageHeaders(c, CONSOLE_POLICY)
    },
  })

  // A fixed `path` — never the request's — so the fallback cannot be steered at a file, whatever
  // the URL says. Hono's static middleware already refuses `..` segments; this needs no traversal
  // defence because it reads one name.
  const shell = serveStatic({
    root: deps.root,
    path: INDEX_DOCUMENT,
    onFound: (_path, c) => {
      c.header("Cache-Control", DOCUMENT_CACHE_CONTROL)
      setPageHeaders(c, CONSOLE_POLICY)
    },
  })

  // Two registrations, in this order: the file server answers what exists, and hands anything
  // missing to the shell by calling `next()`.
  routes.on(DOCUMENT_METHODS, "*", exceptApiPaths(exceptDotPaths(unnameableFallsThrough(file))))
  routes.on(DOCUMENT_METHODS, "*", exceptApiPaths(exceptDotPaths(exceptAssets(shell))))

  return routes
}

/**
 * Wraps the file server so a path the filesystem cannot name is treated as a miss — `next()`, on
 * to the shell — instead of a `500`. The lookup throws before it calls `next()`, so the shell is
 * still reached exactly once.
 */
function unnameableFallsThrough(handler: MiddlewareHandler): MiddlewareHandler {
  return async (c, next) => {
    try {
      return await handler(c, next)
    } catch (error) {
      if (!isUnnameablePath(error)) throw error
      return next()
    }
  }
}

function isUnnameablePath(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) return false
  const { code } = error
  return typeof code === "string" && UNNAMEABLE_PATH_CODES.has(code)
}

/** Wraps a static handler so a path the API owns is passed straight through, never answered. */
function exceptApiPaths(handler: MiddlewareHandler): MiddlewareHandler {
  return (c, next) => (isApiPath(c.req.path) ? next() : handler(c, next))
}

/**
 * A missing hashed asset is a `404`, not the shell. A tab left open across a release imports
 * `assets/Route-<oldhash>.js`; answered with `index.html` as `text/html`, the module load fails in a
 * way the console cannot tell from a broken build, and it goes blank. A `404` is what lets it see a
 * stale bundle and reload (09.2).
 */
function exceptAssets(handler: MiddlewareHandler): MiddlewareHandler {
  return (c, next) => (c.req.path.startsWith(IMMUTABLE_ASSET_PREFIX) ? next() : handler(c, next))
}

/**
 * A path with a dot-segment (`/.git/config`, `/.env`) is a scanner, never a console route, and the
 * build ships no such file. Answering it `200` with the shell told every scanner the file exists
 * (12.15); it falls through to the `404` instead.
 */
function exceptDotPaths(handler: MiddlewareHandler): MiddlewareHandler {
  return (c, next) =>
    c.req.path.split("/").some((segment) => segment.startsWith(".")) ? next() : handler(c, next)
}

function isApiPath(path: string): boolean {
  return API_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))
}

function cacheControlFor(path: string): string {
  return path.startsWith(IMMUTABLE_ASSET_PREFIX) ? IMMUTABLE_CACHE_CONTROL : DOCUMENT_CACHE_CONTROL
}

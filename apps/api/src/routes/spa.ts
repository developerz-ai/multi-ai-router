import { serveStatic } from "@hono/bun"
import { CONSOLE_POLICY } from "@multi-ai-router/core"
import type { MiddlewareHandler } from "hono"
import { Hono } from "hono"
import { etag } from "hono/etag"
import type { AppEnv } from "../types"
import { CONSOLE_PATHS } from "./console-paths"
import { setPageHeaders } from "./page-headers"

/**
 * The built admin SPA, served by the router process itself.
 *
 * Same origin as `/api/admin/**` on purpose: the console authenticates with a `SameSite=Strict`
 * session cookie, so a second origin would mean CORS, a relaxed cookie policy, and a CSRF story
 * that is weaker than the one we have. One process, one origin, no proxy to configure.
 *
 * It answers two things and nothing else:
 *
 * - **A console screen** (`CONSOLE_PATHS`) is `index.html`. `/accounts` is a route in the SolidJS
 *   router, not a file, so a deep link or a reload has to return the page and let it decide.
 * - **A built file** under `/assets/` is read from disk with its own MIME type.
 *
 * Every other path falls through to `notFoundHandler`. A page answered `200` for `/env` or
 * `/credentials.json` told every scanner the file exists, and a missing asset answered as HTML
 * fails its module load in a way the console cannot tell from a broken build; the `404` is what
 * lets a tab left open across a release see a stale bundle and reload. The mount is registered
 * last, so it can never answer for an API route either.
 */

/** The document methods a browser navigates with. Anything else is an API call, wrong. */
const DOCUMENT_METHODS = ["GET", "HEAD"]

const INDEX_DOCUMENT = "index.html"

/**
 * `/accounts/` is the screen `/accounts` is: the console's own router ignores the last slash. The
 * page also answers to its own filename.
 */
const SCREEN_PATHS = [
  ...CONSOLE_PATHS.flatMap((path) => (path === "/" ? [path] : [path, `${path}/`])),
  `/${INDEX_DOCUMENT}`,
]

/**
 * Vite content-hashes everything under `assets/`, so a byte change is a name change and the old
 * name is never reused. That makes a year-long immutable cache correct rather than optimistic.
 */
const ASSET_PATHS = "/assets/*"
const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable"

/**
 * The shell, by contrast, is revalidated every time. It names the hashed bundles, so a cached copy
 * surviving an image upgrade points at files that no longer exist — a white screen an operator
 * cannot clear from the server side.
 */
const DOCUMENT_CACHE_CONTROL = "no-cache"

export interface SpaRoutesDeps {
  /** Directory holding the Vite build — `index.html` plus `assets/`. */
  readonly root: string
  /** What the console calls this router; null leaves the page as it was built. */
  readonly name: string | null
}

export function spaRoutes(deps: SpaRoutesDeps): Hono<AppEnv> {
  const routes = new Hono<AppEnv>()

  // The build writes a `.br` and a `.gz` beside each script and stylesheet (`vite.config.ts`).
  const asset = serveStatic({
    root: deps.root,
    precompressed: true,
    onFound: (_path, c) => {
      c.header("Cache-Control", IMMUTABLE_CACHE_CONTROL)
      // Also on the plain copy, or a shared cache would hand that one to everybody.
      c.header("Vary", "Accept-Encoding")
      setPageHeaders(c, CONSOLE_POLICY)
    },
  })

  // A fixed `path` — never the request's — so it cannot be steered at another file, whatever the
  // URL says.
  const shell = serveStatic({
    root: deps.root,
    path: INDEX_DOCUMENT,
    onFound: (_path, c) => {
      c.header("Cache-Control", DOCUMENT_CACHE_CONTROL)
      setPageHeaders(c, CONSOLE_POLICY)
    },
  })

  routes.on(DOCUMENT_METHODS, ASSET_PATHS, unnameableIsMissing(asset))
  routes.on(DOCUMENT_METHODS, SCREEN_PATHS, etag(), named(deps.name), shell)

  return routes
}

/**
 * Writes the router's own name into the page: the tab has it before a script runs, and the console
 * reads it from there (`apps/web/src/lib/router-name.ts`), so the sign-in page has it too, without
 * an endpoint that answers strangers. `HTMLRewriter` escapes the title; of an attribute it escapes
 * only the quotes, and `&copy;` in a name would be read as a sign.
 */
function named(name: string | null): MiddlewareHandler {
  return async (c, next) => {
    await next()
    if (name === null || c.res.body === null) return
    // Its length is another one now.
    c.res.headers.delete("Content-Length")
    c.res = new HTMLRewriter()
      .on("title", { element: (title) => void title.setInnerContent(name) })
      .on('meta[name="application-name"]', {
        element: (meta) => void meta.setAttribute("content", name.replaceAll("&", "&amp;")),
      })
      .transform(c.res)
  }
}

/**
 * What a read throws for a path that is not a filename at all: a NUL byte, or past the platform's
 * `PATH_MAX`. Every other missing file is a miss, and uncaught these let an unauthenticated caller
 * mint a `500` and a stack in the error log one URL at a time. Only these two: an `EACCES` on a
 * real asset or an `EIO` off a failing volume is a fault the operator has to see.
 */
const UNNAMEABLE_PATH_CODES: ReadonlySet<unknown> = new Set([
  "ERR_INVALID_ARG_VALUE",
  "ENAMETOOLONG",
])

function unnameableIsMissing(handler: MiddlewareHandler): MiddlewareHandler {
  return async (c, next) => {
    try {
      return await handler(c, next)
    } catch (error) {
      const unnameable =
        error instanceof Error && "code" in error && UNNAMEABLE_PATH_CODES.has(error.code)
      if (!unnameable) throw error
      return next()
    }
  }
}

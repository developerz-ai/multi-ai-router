// The static file server a geometry run serves the built SPA from — the browser
// half of the "no router process exists" guarantee. It owns exactly one origin,
// 127.0.0.1 on an ephemeral port, and never proxies anywhere: the only things it
// can hand out are files under the built dist directory it is handed.
import { CONSOLE_POLICY, pageHeaders } from "@multi-ai-router/core"
import { serve } from "bun"

/**
 * Both stacks exist in `fonts-dejavu-core`; the gate fails if either is missing. A file of this
 * origin, not an inline style, because the pages carry the router's own content policy.
 */
export const FONT_PIN_PATH = "/__font-pin.css"
const FONT_PIN = `
  :root {
    --font-sans: "DejaVu Sans", sans-serif !important;
    --font-mono: "DejaVu Sans Mono", monospace !important;
  }
`
/** What the router sends with the console, so a page it would break breaks here first. */
const PAGE_HEADERS = pageHeaders(CONSOLE_POLICY)

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".map": "application/json",
}

export interface StaticServer {
  readonly origin: string
  stop: () => void
}

/**
 * Serve `distDir` with a history-API fallback: any path that is not a file
 * answers `index.html`, so `/accounts` and `/keys` deep links work. The router
 * itself answers `404` for a path with no screen (`apps/api/src/routes/spa.ts`);
 * here it reaches the console's own not-found page, which a link inside it can.
 */
export function startStaticServer(distDir: string): Promise<StaticServer> {
  return new Promise((resolve, reject) => {
    const server = serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 255,
      fetch(request): Response | Promise<Response> {
        const url = new URL(request.url)
        // Only GET is meaningful for static assets; anything else on this origin
        // is a bug in the harness, not something to paper over.
        if (
          request.method !== "GET" ||
          url.hostname !== "127.0.0.1" ||
          url.pathname.includes("..")
        ) {
          return new Response("not found", { status: 404 })
        }
        if (url.pathname === FONT_PIN_PATH)
          return new Response(FONT_PIN, { headers: { "content-type": "text/css" } })
        // Resolve inside dist only: a crafted path must not read outside it.
        const path = `${distDir}/${url.pathname}`.replace(/\/+$/, "")
        const file = Bun.file(path)
        return file.exists().then((exists) => {
          if (exists && url.pathname !== "/") return fileResponse(path)
          return fileResponse(`${distDir}/index.html`)
        })
      },
    })

    server.unref?.()
    if (!server.url) {
      reject(new Error("static server failed to bind"))
      return
    }
    resolve({ origin: server.url.toString().replace(/\/$/, ""), stop: () => server.stop(true) })
  })
}

function fileResponse(path: string): Response {
  const dot = path.lastIndexOf(".")
  const type =
    dot === -1
      ? "application/octet-stream"
      : (CONTENT_TYPES[path.slice(dot)] ?? "application/octet-stream")
  const file = Bun.file(path)
  return new Response(file, { headers: { ...PAGE_HEADERS, "content-type": type } })
}

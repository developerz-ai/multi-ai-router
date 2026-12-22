/**
 * What every page a browser renders from the router carries: the console's files and the two sign-in
 * callback pages. Never the data plane or the admin API, whose answers no browser renders.
 *
 * Here, and not in the server alone, because the layout gate serves the built console without the
 * server and has to hold it to the same policy (`apps/web/ui-geometry/server.ts`).
 *
 * `policy` names what the page itself may load. Around it, whatever the page: no other site may frame
 * it (`X-Frame-Options` says so to a browser that ignores `frame-ancestors`), and its URL, which on a
 * callback holds a code and a state, is never sent on as a referrer.
 */
export function pageHeaders(policy: string): Readonly<Record<string, string>> {
  return {
    "Content-Security-Policy": `${policy}; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  }
}

/**
 * The console: the Vite build loads nothing but its own files, and `index.html` holds no inline
 * script or style. `data:` is its icon.
 */
export const CONSOLE_POLICY = "default-src 'self'; img-src 'self' data:"

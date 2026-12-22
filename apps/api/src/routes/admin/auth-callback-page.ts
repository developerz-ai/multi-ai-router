import { createHash } from "node:crypto"
import type { Context } from "hono"
import type { ContentfulStatusCode } from "hono/utils/http-status"
import { setPageHeaders } from "../page-headers"

const PAGE_STYLE = `
:root { color-scheme: dark light }
body { font: 16px/1.6 system-ui, sans-serif; margin: 0; display: grid; place-items: center; min-height: 100vh }
main { max-width: 34rem; padding: 2rem }
h1 { font-size: 1.25rem; margin: 0 0 .5rem }
p { margin: 0; opacity: .75 }
a { color: inherit }
`
const RETURN_SCRIPT = `location.replace("/")`

/** By hash, so markup that slipped past the escaping could still neither run nor load anything. */
const PAGE_POLICY = `default-src 'none'; style-src ${sourceHash(PAGE_STYLE)}; script-src ${sourceHash(RETURN_SCRIPT)}`

function sourceHash(source: string): string {
  return `'sha256-${createHash("sha256").update(source, "utf8").digest("base64")}'`
}

/** Answers with one of the pages below, under the headers every page carries. */
export function sendCallbackPage(
  c: Context,
  html: string,
  status: ContentfulStatusCode = 200,
): Response {
  setPageHeaders(c, PAGE_POLICY)
  return c.html(html, status)
}

interface CallbackPageOptions {
  /**
   * Trusted markup appended inside `<main>`. Router-authored only — it is the one thing on this
   * page that does not go through {@link escapeHtml}, so nothing derived from the request may
   * reach it. `title` and `detail` are still escaped, and remain the only path anything external
   * could take.
   */
  readonly bodyExtra?: string
}

/**
 * A self-contained HTML page — no asset, no token, and no interpolation that is not escaped. The
 * one renderer for both browser-facing callbacks: the admin OIDC sign-in here and the provider
 * OAuth capture in `oauth-callback.ts`.
 */
export function callbackPage(
  title: string,
  detail: string,
  options: CallbackPageOptions = {},
): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${PAGE_STYLE}</style>
</head>
<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p>${options.bodyExtra ?? ""}</main></body>
</html>
`
}

/**
 * The success page, which exists only to leave itself: the browser navigated here from the IdP,
 * so landing on a dead end that says "you can close this tab" makes the operator finish the login
 * by hand. It sends them to the console instead.
 *
 * WHY A CLIENT-SIDE HOP AND NOT `c.redirect("/")`. The session cookie is `SameSite=Strict`, and
 * this request is the tail of a cross-site chain that began at the identity provider — the same
 * fact that makes this route deliberately unguarded (13-admin-oidc.md). A server-issued `302`
 * continues that chain, so the follow-up `GET /` can arrive *without* the cookie the response
 * just set, and the console bounces straight back to `/login` looking like the sign-in failed.
 * A navigation issued by this document is same-origin and self-initiated, which carries a Strict
 * cookie under any browser's reading of the rule.
 *
 * `location.replace` rather than `location.href`, so Back does not return to a consumed callback
 * URL — the state is one-shot, and re-entering it would render the generic failure to someone who
 * is in fact signed in. The link is the no-JS path and stays visible: a same-site click carries
 * the cookie exactly as the scripted hop does.
 */
export function callbackPageSignedIn(): string {
  return callbackPage("Signed in", "Returning you to the console…", {
    bodyExtra: `<p><a href="/">Continue to the console</a></p><script>${RETURN_SCRIPT}</script>`,
  })
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
}

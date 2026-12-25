/**
 * Preloaded into every router process of the release rig: the three hosts the drivers pin go to the
 * rig's fake provider, and any other address off this machine is refused, so the rig can never reach
 * a real provider.
 */
const provider = process.env.RIG_PROVIDER_URL ?? ""
const PINNED: Readonly<Record<string, string>> = {
  "auth.openai.com": "/issuer",
  "chatgpt.com": "/chatgpt",
  "api.anthropic.com": "/anthropic",
}
const real = globalThis.fetch

const routed = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const request =
    input instanceof Request ? new Request(input, init) : new Request(String(input), init)
  const url = new URL(request.url)
  if (url.hostname === "127.0.0.1") return real(request)
  const prefix = PINNED[url.hostname]
  if (prefix === undefined) throw new Error(`the release rig refuses ${url.hostname}`)
  return real(new Request(`${provider}${prefix}${url.pathname}${url.search}`, request))
}
globalThis.fetch = Object.assign(routed, { preconnect: () => {} })

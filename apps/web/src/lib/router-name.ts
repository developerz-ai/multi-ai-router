const PRODUCT = "multi-ai-router"

/**
 * What the operator calls this router (`ROUTER_NAME`), so that two consoles in two tabs are told
 * apart. The server writes it into the page: it is there before anybody has signed in.
 */
export function routerName(page: Document = document): string {
  const name = page.querySelector('meta[name="application-name"]')?.getAttribute("content")
  return name?.trim() || PRODUCT
}

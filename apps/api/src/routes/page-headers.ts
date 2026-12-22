import { pageHeaders } from "@multi-ai-router/core"
import type { Context } from "hono"

export function setPageHeaders(c: Context, policy: string): void {
  for (const [name, value] of Object.entries(pageHeaders(policy))) c.header(name, value)
}

import { z } from "zod"

/** What the console calls this router until its operator names it. */
export const DEFAULT_ROUTER_NAME = "multi-ai-router"

/** `ROUTER_NAME`: read in a heading and in a browser tab, so one line, short enough to be one. */
export const routerName = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^\P{C}*$/u, "must be one line of plain text")

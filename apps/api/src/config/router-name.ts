import { z } from "zod"

/** `ROUTER_NAME`: read in a heading and in a browser tab, so one line, short enough to be one. */
export const routerName = z
  .string()
  .trim()
  .min(1)
  // Zl and Zp are the two line breaks that are no control characters.
  .regex(/^[^\p{C}\p{Zl}\p{Zp}]*$/u, "must be one line of plain text")
  // `u` counts a character outside the first plane as one; `.max()` would count it as two.
  .regex(/^.{1,60}$/su, "must be at most 60 characters")

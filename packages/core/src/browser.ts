/**
 * `@multi-ai-router/core/browser` — the runtime values the console imports.
 *
 * The barrel reaches every Zod schema, so one value taken from it ships all of Zod to the browser.
 * Nothing exported here may import `zod`, directly or not; a test walks the graph. Types still come
 * from `@multi-ai-router/core`, where `import type` costs nothing.
 */

export {
  BILLING_SPEND_ORDER,
  DEFAULT_ACCOUNT_BILLING,
  QUOTA_WINDOW_SPAN_MS,
} from "./domain/account-constants"
export { isIsoDateTime } from "./iso-datetime"

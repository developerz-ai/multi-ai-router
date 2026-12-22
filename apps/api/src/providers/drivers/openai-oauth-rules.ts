import {
  type ClassificationRule,
  codeRule,
  messageRule,
  onStatus,
  typeRule,
} from "../failure/classify"
import {
  CODEX_DEACTIVATED_CODES,
  CODEX_LIMIT_CODES,
  CODEX_OVERLOAD_CODES,
  CODEX_OVERLOADED_WORDING,
  CODEX_QUOTA_CODES,
} from "./openai-oauth-stream-errors"

/**
 * The Codex driver's HTTP classification rules, evaluated in order. The code lists are shared with
 * the in-stream hook (`openai-oauth-stream-errors.ts`), which carries their provenance.
 */

const CODEX_MODEL_REFUSED = /model is not supported when using codex/i

/**
 * The token validator answering for itself, not for the token: a `401` whose body names the
 * validator's own throttle or outage status. Provenance: prod 2026-12-07,
 * `authentication failed (status=503): {"error":"Too many concurrent requests"}` on a ChatGPT
 * account serving 200s on either side of it. Read as `auth`, it parked a healthy account
 * `needs_reauth`; the refresh it earned succeeded and the revived credential is born spent, so the
 * next one stuck until a human reconnected. Blast radius: if OpenAI rewords it, the `401` falls back
 * to `auth` again — the old behaviour, a needless reconnect, never a lost credential.
 */
const CODEX_AUTH_BACKEND_THROTTLED = /^authentication failed \(status=(?:429|5\d\d)\)/i

/**
 * A page, not an answer: Cloudflare in front of chatgpt.com refused the call before the backend read
 * the token, so it says nothing about the credential. Provenance: openai/codex, `codex-rs` (read
 * 2026-12-22) retries a `403` that carries none of its terminal auth codes; the Claude transport reads
 * the same page the same way (`claude-sdk:edge-forbidden`). Blast radius: a real refusal that ever
 * arrives as HTML costs breaker strikes instead of a `needs_reauth`.
 */
const EDGE_PAGE = /^(?:<!doctype html|<html[\s>])/i

/** The two account-level types the CLI reads off a `429` (`codex-api/src/api_bridge.rs`). */
const QUOTA_TYPES: readonly string[] = ["insufficient_quota", "usage_not_included"]

export const CODEX_HTTP_RULES: readonly ClassificationRule[] = [
  typeRule("rate-limited", "openai-oauth:usage_limit_reached", CODEX_LIMIT_CODES),
  codeRule("rate-limited", "openai-oauth:usage_limit_reached", CODEX_LIMIT_CODES),
  typeRule("credits-exhausted", "openai-oauth:account_deactivated", CODEX_DEACTIVATED_CODES),
  codeRule("credits-exhausted", "openai-oauth:account_deactivated", CODEX_DEACTIVATED_CODES),
  // A spent balance on a 429; scope and the differences from the Codex CLI: CODEX_QUOTA_CODES.
  onStatus([429], typeRule("credits-exhausted", "openai-oauth:insufficient_quota", QUOTA_TYPES)),
  onStatus(
    [429],
    codeRule("credits-exhausted", "openai-oauth:insufficient_quota", CODEX_QUOTA_CODES),
  ),
  onStatus([503], codeRule("overloaded", "openai-oauth:overloaded", CODEX_OVERLOAD_CODES)),
  messageRule("overloaded", "openai-oauth:overloaded", CODEX_OVERLOADED_WORDING, {
    statuses: [503],
  }),
  messageRule("overloaded", "openai-oauth:auth-backend-throttled", CODEX_AUTH_BACKEND_THROTTLED, {
    statuses: [401],
  }),
  messageRule("server-error", "openai-oauth:edge-forbidden", EDGE_PAGE, { statuses: [403] }),
  // "The '<model>' model is not supported when using Codex with a ChatGPT account." (prod
  // 2026-10-04): the model is wrong, not the request, so fail over instead of `invalid-request`.
  messageRule("model-unsupported", "openai-oauth:model-unsupported", CODEX_MODEL_REFUSED, {
    statuses: [400, 404],
  }),
]

import type { Dialect, OpenAiChatCeiling } from "@multi-ai-router/core"
import { applyResponsesEgressRules, type ResponsesEgressRules } from "../translate"

/**
 * The smallest real call each dialect states. openai-chat's ceiling is the one field two vendors
 * name differently, and the account's own driver says which — an OpenAI reasoning model answers the
 * other name with a `400` the operator would read as "this account is broken"
 * (docs/idea/06-protocol-translation.md#the-output-ceiling-one-field-two-names).
 */
export function probeBody(
  dialect: Dialect,
  model: string,
  ceiling: OpenAiChatCeiling,
  responses: ResponsesEgressRules,
): Uint8Array {
  const text = new TextEncoder()
  if (dialect === "openai-responses") {
    // The surface's own rules, exactly as a translated request gets them: the Codex backend refuses
    // a ceiling, a non-streaming call and a missing `instructions` (`translate/shared/responses-egress.ts`).
    // A list of items, not the string shorthand: the Codex backend refuses a string with `400 Input
    // must be a list` (prod, 2026-10-04), and every Responses surface accepts the list.
    const input = [
      { type: "message", role: "user", content: [{ type: "input_text", text: "ping" }] },
    ]
    const body = { model, input, max_output_tokens: 16, store: false }
    return text.encode(JSON.stringify(applyResponsesEgressRules(body, responses, undefined)))
  }
  if (dialect === "anthropic") {
    return text.encode(
      JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "ping" }] }),
    )
  }
  return text.encode(
    JSON.stringify({
      model,
      [ceiling]: 1,
      messages: [{ role: "user", content: "ping" }],
    }),
  )
}

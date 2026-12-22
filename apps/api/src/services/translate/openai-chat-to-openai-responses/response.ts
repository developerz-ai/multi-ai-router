import { readOpenAiChatReasoning } from "../shared/openai-chat-reasoning"
import { openAiChatAnswerText, openAiChatCompletionSchema } from "../shared/openai-chat-wire"
import type { TranslatedResponse } from "../shared/response"
import type { ResponsesOutputItem } from "../shared/responses-body"
import { interleavedItemCut, responsesBodyJson, responsesItemId } from "../shared/responses-body"
import { readOpenAiFinishReason, toResponsesCompletion } from "../shared/stop-reason"
import { openAiChatUsageToResponses, parseOpenAiChatUsage } from "../shared/usage"

/**
 * A non-streaming `chat.completion` object → an openai-responses `response` object.
 *
 * The mirror of `stream.ts` for the request that did not ask to stream, and — like it — this is the
 * direction that has to **invent structure**: openai-chat states one flat `content` string and a
 * separate `tool_calls[]`, while Responses states an ordered array of *items*, each with an id. A
 * reasoning model's thinking becomes one `reasoning` item, then text becomes one `message` item,
 * then one `function_call` item per call — the order the model produced them in. The item ids are
 * ours, derived from the response id by `shared/responses-body.ts`, because openai-chat names none.
 *
 * The finish reason splits in two here: Responses says "the model stopped early" with a `status`
 * plus an `incomplete_details.reason`, and `shared/stop-reason.ts` owns that table so the streaming
 * and non-streaming halves cannot disagree about it.
 *
 * **Nothing here throws.** The upstream already answered, so a malformed field is reported as absent
 * rather than turned into a failure on a request that cannot be retried
 * (`docs/idea/06-protocol-translation.md`, "Rejected: nothing at stream time"). That is the one
 * place this module differs from `request.ts`, where the same field is a `400` naming it: there,
 * nothing has happened yet and refusing costs the caller nothing.
 */

export interface OpenAiChatToOpenAiResponsesResponseOptions {
  /** Unix **seconds**. A caller-supplied value, never `Date.now()`: a translator holds no clock. */
  readonly created: number
  /** Used when the upstream body names no id of its own. */
  readonly id?: string | undefined
  /** Used when the upstream body names no model. The client's requested name is the right value. */
  readonly model?: string | undefined
}

export function openAiChatToOpenAiResponsesResponse(
  body: unknown,
  options: OpenAiChatToOpenAiResponsesResponseOptions,
): TranslatedResponse {
  const parsed = openAiChatCompletionSchema.safeParse(body)
  const completion = parsed.success ? parsed.data : null
  // Ids pass through verbatim so one response is traceable across the seam, and every item id is
  // derived from this one.
  const id = completion?.id ?? options.id ?? ""

  // `n > 1` is refused at request time, so the one choice a translated response can carry is the
  // first; an upstream that answered with more anyway has its extras dropped, never interleaved.
  const choice = (completion?.choices ?? []).find((entry) => (entry.index ?? 0) === 0)

  const finish = readOpenAiFinishReason(choice?.finish_reason)
  const items: ResponsesOutputItem[] = []
  // First, as the streaming half emits it and as a native Responses body orders it: a model that
  // thought out loud had finished doing so before it began answering. Carried as a *summary* item —
  // the encrypted reasoning handle a native upstream also states cannot be synthesized, and is not.
  const summary = readOpenAiChatReasoning(choice?.message)
  if (summary.length > 0) {
    items.push({ type: "reasoning", id: responsesItemId("reasoning", id, items.length), summary })
  }
  const text = openAiChatAnswerText(choice?.message)
  // A completion that was only a tool call said nothing out loud, and an empty message item would
  // claim it answered with an empty string.
  if (text.length > 0) {
    items.push({ type: "message", id: responsesItemId("message", id, items.length), text })
  }
  for (const call of choice?.message?.tool_calls ?? []) {
    items.push({
      type: "function_call",
      id: responsesItemId("function_call", id, items.length),
      call_id: call.id ?? "",
      name: call.function?.name ?? "",
      arguments: call.function?.arguments ?? "",
    })
  }

  const completed = toResponsesCompletion(finish.value)
  const usage = parseOpenAiChatUsage(completion?.usage)

  return {
    body: responsesBodyJson({
      id,
      model: completion?.model ?? options.model ?? "",
      created: options.created,
      status: completed.status,
      incompleteReason: completed.incompleteReason,
      items,
      cut:
        completed.status === "incomplete"
          ? new Set(items.filter((item, at) => interleavedItemCut(item, at === items.length - 1)))
          : undefined,
      // Null rather than a block of zeroes when the upstream counted nothing: a response whose cost
      // nobody measured must not report as free.
      usage: usage === null ? null : openAiChatUsageToResponses(usage),
    }),
    unrecognizedStopReason: finish.unrecognized,
  }
}

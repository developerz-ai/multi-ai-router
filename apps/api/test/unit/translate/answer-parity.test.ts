import { describe, expect, test } from "bun:test"
import type { Dialect } from "@multi-ai-router/core"
import {
  createSseParser,
  encodeSseEvent,
  type SseFrame,
  type TranslationContext,
  type TranslationPair,
  translationPair,
} from "../../../src/services/translate"
import { readBody, readStream } from "./client-answers"
import { type Answer, DIALECTS, writeBody, writeStream } from "./wire-answers"

/**
 * Two properties every cross-dialect direction owes its client, over the same answers:
 *
 * - **How the network cut the stream changes nothing.** Every split point gives the unsplit stream's
 *   frames, which are all a translator is ever handed, and in every direction one byte at a time
 *   gives the unsplit stream's bytes.
 * - **Asking for a stream changes the framing, never the answer.** Text, calls, arguments, stop
 *   reason and usage add up to what the non-streamed body says, and to what the model wrote.
 */

const CONTEXT: TranslationContext = {
  created: 1,
  model: "m",
  fallbackId: "req-1",
  includeUsage: true,
}

const ANSWERS: Record<string, Answer> = {
  "text with multi-byte characters and SSE look-alikes": {
    text: "wörld 👩‍💻 日本\n\ndata: no\r\n\u2028end",
    stop: "end",
  },
  "text cut at the token limit": { text: "cut off he", stop: "length" },
  "an empty answer": { stop: "end" },
  "reasoning, text and parallel calls": {
    thinking: "hmm 🤔\nok",
    text: "Both.",
    calls: [
      { id: "a", name: "Read", args: '{"p":"/é \\"q\\""}' },
      { id: "b", name: "now", args: "{}" },
      { id: "c", name: "Read", args: '{"n":1.5}' },
    ],
    stop: "tool",
  },
  "calls that took no arguments": {
    calls: [
      { id: "a", name: "now", args: "" },
      { id: "b", name: "Read", args: '{"p":1}' },
      { id: "c", name: "now", args: "" },
    ],
    stop: "tool",
  },
}

/** Short on purpose: every byte of it is a split point. */
const SPLIT: Answer = {
  text: "é👩‍💻",
  calls: [{ id: "a", name: "f", args: '{"p":"ü"}' }],
  stop: "tool",
}

function framesOf(chunks: readonly Uint8Array[]): SseFrame[] {
  const parser = createSseParser()
  return [...chunks.flatMap((chunk) => parser.push(chunk)), ...parser.flush()]
}

function run(pair: TranslationPair, chunks: readonly Uint8Array[]): string {
  const stream = pair.stream(CONTEXT)
  return [...framesOf(chunks).flatMap((frame) => stream.push(frame)), ...stream.flush()]
    .map(encodeSseEvent)
    .join("")
}

const encode = (text: string) => new TextEncoder().encode(text)

const DIRECTIONS = DIALECTS.flatMap((ingress) =>
  DIALECTS.filter((egress) => egress !== ingress).map((egress): [Dialect, Dialect] => [
    egress,
    ingress,
  ]),
)

test.each([...DIALECTS])("%s upstream: every split point gives the unsplit frames", (egress) => {
  for (const newline of ["\n", "\r\n", "\r"]) {
    const bytes = encode(writeStream(egress, SPLIT, newline))
    const whole = JSON.stringify(framesOf([bytes]))
    expect(whole).toContain("👩")
    const changed: number[] = []
    for (let at = 1; at < bytes.length; at += 1)
      if (JSON.stringify(framesOf([bytes.subarray(0, at), bytes.subarray(at)])) !== whole)
        changed.push(at)
    expect(changed).toEqual([])
  }
})

describe.each(DIRECTIONS)("%s upstream, %s client", (egress, ingress) => {
  const pair = translationPair(ingress, egress)
  if (pair === null) throw new Error("missing pair")

  test.each(Object.entries(ANSWERS))("%s: streamed as answered whole", (_, answer) => {
    const whole = readBody[ingress](pair.response(writeBody[egress](answer), CONTEXT).body)
    expect(whole.text).toBe(answer.text ?? "")
    expect(whole.calls).toEqual(
      (answer.calls ?? []).map((call) => ({ ...call, args: call.args || "{}" })),
    )
    for (const newline of ["\n", "\r\n", "\r"])
      expect(
        readStream[ingress](run(pair, [encode(writeStream(egress, answer, newline))])),
      ).toEqual(whole)

    const bytes = encode(writeStream(egress, answer, "\r\n"))
    const single = Array.from(bytes, (byte) => Uint8Array.of(byte))
    expect(run(pair, single)).toBe(run(pair, [bytes]))
  })
})

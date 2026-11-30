/**
 * What signing foreign tool calls costs a Gemini-bound body (`drivers/gemini-thought-signature.ts`).
 *
 * The edit runs on the request-critical path for every Gemini body that names `"tool_calls"`, and
 * agent transcripts are routinely megabytes of history, so its per-body time is part of the <5 ms
 * p99 budget (CLAUDE.md non-negotiable 8). Bodies are agent-shaped: each step an assistant tool call
 * and a tool result, source-shaped (a quote every ~40 bytes, escaped). `reads` puts the bulk in tool
 * results, which the edit never walks; `writes` puts it in the calls' arguments, which it must.
 * `escaped` is `reads` with every `tool_calls` key spelled `tool_\u0063alls`, and `prose` is a
 * conversation with no tool calls whose text carries `\u` escapes (an ASCII-only JSON encoder): both
 * pass the native pre-check, so both are walked. `foreign` has no signature anywhere (every step is
 * signed), `signed` is Gemini's own history (nothing to do). Prints each round and the median of the
 * rounds, in ms per body.
 *
 *   bun apps/api/bench/gemini-signature.ts
 */
import { signForeignToolCalls } from "../src/providers/drivers/gemini-thought-signature"

const SIZES = [
  ["100 KB", 100_000],
  ["1 MB", 1_000_000],
  ["4 MB", 4_000_000],
] as const
const ROUNDS = 3
const TARGET_MS = 300

type Shape = "reads" | "writes" | "escaped" | "prose"

function transcript(bytes: number, shape: Shape, signed: boolean): Uint8Array {
  const messages: unknown[] = [{ role: "user", content: "fix the failing test" }]
  let size = 0
  for (let step = 0; size < bytes; step++) {
    const source =
      `import { read } from "./fs"\nexport const line = read("src/${step}.ts")\n`.repeat(45)
    const path = `src/file-${step}.ts`
    const call = {
      id: `call_${step}`,
      type: "function",
      function: {
        name: shape,
        arguments: JSON.stringify(shape === "writes" ? { path, content: source } : { path }),
      },
      ...(signed
        ? { extra_content: { google: { thought_signature: "CiQBjz1rX".repeat(20) } } }
        : {}),
    }
    messages.push(
      { role: "assistant", content: null, tool_calls: [call] },
      { role: "tool", tool_call_id: call.id, content: shape === "writes" ? "ok" : source },
    )
    size += 3200
  }
  const text = JSON.stringify({ model: "gemini-3.8-flash", messages })
  return new TextEncoder().encode(
    shape === "escaped" ? text.replaceAll('"tool_calls"', '"tool_\\u0063alls"') : text,
  )
}

function prose(bytes: number): Uint8Array {
  const messages: unknown[] = []
  const text = 'Caf\\u00e9 "menu" review, line by line.\n'.repeat(40)
  for (let size = 0; size < bytes; size += 2 * text.length)
    messages.push({ role: "user", content: text }, { role: "assistant", content: text })
  return new TextEncoder().encode(JSON.stringify({ model: "gemini-3.8-flash", messages }))
}

function msPerBody(body: Uint8Array): number {
  for (let i = 0; i < 5; i++) signForeignToolCalls(body)
  let runs = 0
  const start = performance.now()
  while (performance.now() - start < TARGET_MS) {
    signForeignToolCalls(body)
    runs++
  }
  return (performance.now() - start) / runs
}

const median = (values: readonly number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? Number.NaN

for (const shape of ["reads", "writes", "escaped", "prose"] as const) {
  for (const [label, bytes] of SIZES) {
    for (const signed of shape === "prose" ? [false] : [false, true]) {
      const body = shape === "prose" ? prose(bytes) : transcript(bytes, shape, signed)
      const rounds = Array.from({ length: ROUNDS }, () => msPerBody(body))
      const shown = rounds.map((ms) => ms.toFixed(3)).join(" / ")
      const kind = shape === "prose" ? "no tool" : signed ? "signed " : "foreign"
      process.stdout.write(
        `${shape.padEnd(7)} ${label.padEnd(6)} ${kind}  ${(body.length / 1e6).toFixed(2)} MB  rounds ${shown}  median ${median(rounds).toFixed(3)} ms\n`,
      )
    }
  }
}

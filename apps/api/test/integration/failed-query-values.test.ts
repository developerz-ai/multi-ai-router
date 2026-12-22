import { beforeAll, describe, expect, test } from "bun:test"
import { resolve } from "node:path"
import { z } from "zod"

/**
 * A failed statement's error quotes the values it was bound to. An OAuth `state` and a credential
 * envelope reached the `request failed` line and GlitchTip that way whenever Postgres did not
 * answer; the statement and the stack are what an operator needs, the values are not.
 */
const outputSchema = z.object({
  logs: z.array(z.string()),
  envelopes: z.array(z.string()),
  bodies: z.array(z.string()),
})
let output: z.infer<typeof outputSchema>
let stderr: string

beforeAll(async () => {
  const script = resolve(import.meta.dir, "../support/failed-query-leak.ts")
  const child = Bun.spawn(["bun", script], { stdout: "pipe", stderr: "pipe" })
  const [text, printed] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  stderr = printed
  expect(await child.exited).toBe(0)
  output = outputSchema.parse(JSON.parse(text))
}, 30_000)

describe("a statement Postgres did not answer", () => {
  test("no bound value reaches a log line, a GlitchTip event or a response", () => {
    expect(output.logs.join("\n")).not.toContain("CANARY")
    expect(output.envelopes.join("\n")).not.toContain("CANARY")
    expect(output.bodies.join("\n")).not.toContain("CANARY")
  })

  test("nor when nobody awaited it: a log line each, an event, nothing raw on stderr", () => {
    expect(stderr).not.toContain("CANARY")
    const naming = (lines: string[], text: string) => lines.filter((line) => line.includes(text))
    expect(naming(output.logs, "unhandled promise rejection")).toHaveLength(2)
    expect(naming(output.envelopes, "a background write failed")).toHaveLength(1)
  })

  test("the statement and the stack behind it still do", () => {
    const [insert, update] = output.logs.filter((line) => line.includes("request failed"))
    expect(insert).toContain("Failed query: insert into")
    expect(insert).toContain("\\n    at ")
    expect(update).toContain("Failed query: update")
    expect(update).toContain("$2")
    // The SDK drops an event it takes for a repeat of the last one, so the two are found by name.
    const events = output.envelopes.join("\n")
    expect(events).toContain("Failed query: insert into")
    expect(events).toContain("the sign-in could not be judged")
    expect(events).toContain('"frames"')
  })
})

import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { EgressMode } from "@multi-ai-router/core"
import { scheduledTask } from "@multi-ai-router/db"
import { createMetrics } from "../../src/observability"
import { AUDIT_KINDS } from "../../src/services/admin/audit"

/**
 * docs/idea/08-observability.md is what an operator builds dashboards, alerts and audit filters
 * from. A name it leaves out or misspells is a panel that shows nothing and says nothing, so every
 * name the router can emit has to be on the page, in the section that explains it.
 */

const PAGE = readFileSync(
  fileURLToPath(new URL("../../../../docs/idea/08-observability.md", import.meta.url)),
  "utf8",
)

/** The page's text under one `## ` heading. */
function section(heading: string): string {
  const [, rest = ""] = PAGE.split(`\n## ${heading}\n`)
  return rest.split("\n## ")[0] ?? ""
}

const undocumented = (names: readonly string[], text: string): readonly string[] =>
  names.filter((name) => !text.includes(`\`${name}\``) && !text.includes(`\`${name}{`))

describe("docs/idea/08-observability.md", () => {
  test("names every metric in the exposition", () => {
    const names = [
      ...createMetrics()
        .expose()
        .matchAll(/^# TYPE (\S+) /gm),
    ].map(([, name = ""]) => name)
    expect(names.length).toBeGreaterThan(0)
    expect(undocumented(names, PAGE)).toEqual([])
  })

  test("lists every `path` the overhead histogram is labelled with", () => {
    const row = PAGE.split("\n").find((line) => line.startsWith("| **`router_overhead_seconds`**"))
    const paths = EgressMode.options.map((mode) => mode.replaceAll("-", "_"))
    expect(undocumented(paths, row ?? "")).toEqual([])
  })

  test("lists every scheduled task", () => {
    expect(undocumented(scheduledTask.enumValues, section("Scheduled task visibility"))).toEqual([])
  })

  test("lists every audit event kind", () => {
    expect(undocumented(Object.values(AUDIT_KINDS), section("Audit events"))).toEqual([])
  })
})

import { describe, expect, test } from "bun:test"
import { CLAUDE_FAST_CLI_VERSION } from "../../../src/providers/claude-fast/integrity"
import {
  FAST_BETAS,
  fastHeaders,
  toolUsageHeader,
} from "../../../src/providers/claude-fast/profile"

function headers(toolNames?: readonly string[]) {
  return fastHeaders({
    accessToken: "private-token",
    sessionId: "session",
    contextTag: false,
    ...(toolNames ? { toolNames } : {}),
  })
}

describe("Claude fast profile (2.1.358)", () => {
  test("carries the tool-provenance beta and the native runtime version", () => {
    expect(FAST_BETAS).toContain("tool-provenance-2026-10-26")
    const out = headers()
    expect(out["User-Agent"]).toBe(`claude-cli/${CLAUDE_FAST_CLI_VERSION} (external, cli)`)
    expect(out["User-Agent"]).toContain("2.1.358")
    expect(out["X-Stainless-Runtime-Version"]).toBe("v26.12.1")
    expect(out["X-Stainless-Package-Version"]).toBe("0.128.0")
    expect(out["x-claude-1p-request-class"]).toBe("main")
  })

  test("tool search and interactive betas stay opt-in and appear only once", () => {
    const optional = [
      "advanced-tool-use-2025-11-20",
      "dangerous-tool-use-2026-09-03",
      "thinking-display-updates-2026-08-18",
      "afk-mode-2026-01-31",
    ]
    const base = headers()["anthropic-beta"]?.split(",") ?? []
    expect(base).toHaveLength(14)
    for (const beta of optional) expect(base).not.toContain(beta)
    const out = fastHeaders({
      accessToken: "private-token",
      sessionId: "session",
      contextTag: false,
      betas: [...optional, ...base, ...optional].join(","),
    })
    expect(out["anthropic-beta"]?.split(",")).toEqual([...base, ...optional])
  })

  test("first-party classes distinguish foreground agents from compaction", () => {
    const base = { accessToken: "private-token", sessionId: "session", contextTag: false }
    expect(fastHeaders({ ...base, requestClass: "compaction" })["x-claude-1p-request-class"]).toBe(
      "main",
    )
    expect(fastHeaders({ ...base, subagent: true })["x-claude-1p-request-class"]).toBe(
      "blocking-subagent",
    )
    expect(
      fastHeaders({ ...base, subagent: true, firstPartyRequestClass: "background-task" })[
        "x-claude-1p-request-class"
      ],
    ).toBe("background-task")
    expect(
      fastHeaders({ ...base, firstPartyRequestClass: "untrusted" })["x-claude-1p-request-class"],
    ).toBe("main")
  })

  test("sends the tool-usage header on every request, empty on a first turn", () => {
    expect(headers()["X-Claude-Code-Sandy-Plover"]).toBe("[]")
    expect(headers(["Bash"])["X-Claude-Code-Sandy-Plover"]).toBe('[{"name":"Bash"}]')
  })

  test("keeps the observed header order: provenance after request class, before request id", () => {
    const keys = Object.keys(headers())
    const at = (name: string) => keys.indexOf(name)
    expect(at("X-Claude-Code-Sandy-Plover")).toBeGreaterThan(at("x-claude-code-request-class"))
    expect(at("X-Claude-Code-Sandy-Plover")).toBeLessThan(at("x-client-request-id"))
  })

  test("lists used tools as JSON descriptors, client tools before built-ins", () => {
    expect(toolUsageHeader([])).toBe("[]")
    expect(toolUsageHeader(["Agent"])).toBe('[{"name":"Agent"}]')
    expect(toolUsageHeader(["Read", "mcp__trace__echo"])).toBe(
      '[{"name":"mcp__trace__echo"},{"name":"Read"}]',
    )
    expect(toolUsageHeader(["Bash", "Bash"])).toBe('[{"name":"Bash"}]')
  })

  test("a name a header cannot carry is escaped; every other name goes out as it did", () => {
    const value = toolUsageHeader(["查询", "🔎"])
    expect(new Headers({ x: value }).get("x")).toBe(value)
    expect(JSON.parse(value)).toEqual([{ name: "查询" }, { name: "🔎" }])
    expect(toolUsageHeader(["café"])).toBe('[{"name":"café"}]')
  })

  test("the byte cap counts the escaped form", () => {
    const names = Array.from({ length: 60 }, (_, i) => `${"查".repeat(80)}${i}`)
    expect(toolUsageHeader(names).length).toBeLessThanOrEqual(7170)
  })

  test("marks a truncated list with the native sentinel inside the same cap", () => {
    const names = Array.from({ length: 80 }, (_, i) => `tool_${i}`)
    const parsed = JSON.parse(toolUsageHeader(names)) as { name: string }[]
    expect(parsed).toHaveLength(64)
    expect(parsed[0]?.name).toBe("unreadable-tools-used-before-summary")
    expect(toolUsageHeader(["x".repeat(257)])).toBe("[]")
  })
})

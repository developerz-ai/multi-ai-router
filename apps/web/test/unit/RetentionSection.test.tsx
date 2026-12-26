import { expect, test } from "bun:test"
import { QueryClient, QueryClientProvider } from "@tanstack/solid-query"
import { render } from "solid-js/web"
import type { SettingsView } from "../../src/lib/api/settings"
import { queryKeys } from "../../src/lib/queries/query-keys"
import { RetentionSection } from "../../src/routes/settings/RetentionSection"

function settingsText(claudeTransport?: SettingsView["claudeTransport"]) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } })
  client.setQueryData(queryKeys.settings.detail(), {
    ...(claudeTransport && { claudeTransport }),
    retention: {
      usageDays: 30,
      auditDays: 90,
      sessionsHours: 24,
      revokedKeysDays: 30,
      oauthStateMinutes: 10,
    },
    logLevel: "info",
    janitorIntervalMinutes: 15,
  })
  const root = document.createElement("div")
  const dispose = render(
    () => (
      <QueryClientProvider client={client}>
        <RetentionSection />
      </QueryClientProvider>
    ),
    root,
  )
  try {
    return root.textContent
  } finally {
    dispose()
    client.clear()
  }
}

test("older servers omit Claude transport without hiding retention", () => {
  const text = settingsText()
  expect(text).toContain("Usage records")
  expect(text).not.toContain("Claude subscription transport")
})

test("usage totals are counted as rows are written, not rolled up by a task", () => {
  const text = settingsText()
  expect(text).toContain("added to its day's totals when it is written")
  expect(text).not.toMatch(/roll(s|ed)? ?up/i)
})

test("the log level says where text of a request can still reach the log", () => {
  const text = settingsText()
  expect(text).toContain("Bodies and credentials are never logged")
  expect(text).toContain(
    "quotes the start of its error message, which can repeat part of the prompt",
  )
  expect(text).not.toMatch(/prompts[^.]*never logged/i)
})

test("verified fast mode allows SDK fallback unless fast-only takes precedence", () => {
  expect(settingsText({ fastMode: true, fastOnly: false, profile: "verified" })).toContain(
    "Fast with SDK fallback",
  )
  expect(settingsText({ fastMode: false, fastOnly: true, profile: "verified" })).toContain(
    "Fast only",
  )
})

test("an unverified profile blocks fast-only inference and otherwise uses the SDK", () => {
  const blocked = settingsText({ fastMode: true, fastOnly: true, profile: "checksum" })
  expect(blocked).toContain("Unavailable")
  expect(blocked).toContain("checksum")
  expect(blocked).not.toContain("Using SDK fallback")
  expect(settingsText({ fastMode: true, fastOnly: false, profile: "runtime" })).toContain(
    "Using SDK fallback",
  )
  expect(settingsText({ fastMode: false, fastOnly: false, profile: "disabled" })).toContain(
    "SDK only",
  )
})

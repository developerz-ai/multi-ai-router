import { expect, test } from "bun:test"
import { createLogger } from "../../../src/logging/logger"
import { installCrashHandlers } from "../../../src/services/shutdown/crash-handlers"
import { shutdownPhases } from "../../../src/services/shutdown/phases"
import { runShutdownPhases } from "../../../src/services/shutdown/run-phases"
import { finishHandOver } from "../../../src/services/shutdown/transport"

// 12.2: admission used to close before the readiness grace, so the whole grace answered 503. Closed
// just before the drain, it still refused the requests the listener had accepted and not yet
// admitted. Event streams never end by themselves, so they end before the drain waits for them.
test("admission closes only once every accepted request is answered", async () => {
  const seen: string[] = []
  const step = (name: string) => () => void seen.push(name)
  const waited = (name: string) => async () => {
    await Promise.resolve()
    seen.push(name)
  }
  await runShutdownPhases(
    shutdownPhases({
      announceUnready: waited("grace"),
      endEventStreams: step("event-streams"),
      drainHttp: waited("drained"),
      finishHandOver: waited("handed-over"),
      closeAdmission: step("admission-closed"),
      stopRuntime: waited("runtime"),
      closeDatabase: waited("database"),
    }),
    () => undefined,
  )
  expect(seen).toEqual([
    "grace",
    "event-streams",
    "drained",
    "handed-over",
    "admission-closed",
    "runtime",
    "database",
  ])
})

// Traffic can end long before a background turn does, and what stops the runtime ends every CLI.
test("the runtime is stopped after the hand-over, or after its bound", async () => {
  const warned: string[] = []
  const logger = { warn: (message: string) => void warned.push(message) } as never
  const env = { background: { shutdownDrainMs: 40 } } as never
  const turn = Promise.withResolvers<void>()
  let finished = false
  const waiting = finishHandOver(turn.promise, env, logger).then(() => {
    finished = true
  })
  await Bun.sleep(5)
  expect(finished).toBe(false)
  turn.resolve()
  await waiting
  expect(warned).toEqual([])
  await finishHandOver(new Promise(() => {}), env, logger)
  expect(warned).toEqual(["claude accounts still in use after the drain — ending what uses them"])
})

// 01.13: a failed phase reported only its name.
test("a failed phase hands its reason to the reporter", async () => {
  const reasons: unknown[] = []
  const boom = new Error("usage writer refused")
  await runShutdownPhases(
    [
      {
        name: "runtime",
        run: () => {
          throw boom
        },
      },
    ],
    (_phase, error) => reasons.push(error),
  )
  expect(reasons).toEqual([boom])
})

function crashHarness() {
  const handlers = new Map<string, (reason: unknown) => void>()
  const lines: string[] = []
  const captured: unknown[] = []
  let shutdowns = 0
  installCrashHandlers({
    signals: { on: (event, callback) => handlers.set(event, callback) },
    logger: createLogger({ level: "debug", write: (line) => lines.push(line) }),
    capture: (error) => captured.push(error),
    shutdown: () => {
      shutdowns++
    },
  })
  return { handlers, lines, captured, shutdowns: () => shutdowns }
}

// 01.5: Bun exits on an unhandled rejection and prints it unredacted.
test("an unhandled rejection logs one redacted line, is captured, and does not shut down", () => {
  const harness = crashHarness()
  const reason = new Error("connect failed postgres://router:hunter2@db.internal:5432/router")
  harness.handlers.get("unhandledRejection")?.(reason)
  expect(harness.lines).toHaveLength(1)
  expect(harness.lines[0]).not.toContain("hunter2")
  expect(harness.captured).toEqual([reason])
  expect(harness.shutdowns()).toBe(0)
})

test("an uncaught exception logs, is captured, and runs the shutdown", () => {
  const harness = crashHarness()
  harness.handlers.get("uncaughtException")?.(new TypeError("boom"))
  expect(harness.lines).toHaveLength(1)
  expect(JSON.parse(harness.lines[0] ?? "{}").level).toBe("error")
  expect(harness.captured).toHaveLength(1)
  expect(harness.shutdowns()).toBe(1)
})

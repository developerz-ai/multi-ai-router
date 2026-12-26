import type { AccountRepository, AccountRow } from "@multi-ai-router/db"
import type { Logger } from "../../logging/logger"
import type {
  RateLimitSignal,
  SdkQuotaStore,
  SdkTestProbe,
  UpstreamFailureKind,
} from "../../providers"
import { UpstreamAdmissionRefused } from "../../providers/upstream-admission"
import { AUDIT_KINDS, AUDIT_SUBJECTS, type AuditRecorder } from "../admin/audit"
import { type AdminResult, invalid, notFound, ok } from "../admin/result"
import type { CredentialCipher } from "../crypto/cipher"
import type { FetchLike, HealthStore } from "../dataplane"
import { describeProvider } from "./providers"
import { type ProbeRules, runHttpProbe, runSdkProbe } from "./test-now-probes"

/**
 * The operator's **Test now** — a second, opt-in button beside "Re-check now"
 * (`recheck.ts`), and a deliberately different kind of answer.
 *
 * A re-check opens a recovery and answers before anything is sent: its one probe goes out later,
 * through this same transport, when no client spends the permit first (`dataplane/recovery-probe.ts`).
 * This is the button for the question a re-check's response cannot answer: "does
 * this credential actually complete a request?" It addresses **this one account directly** —
 * bypassing pool membership, key scope, and failover entirely, the same way `recheck.ts` reaches
 * past routing to touch one row — and sends the smallest real request the account's dialect can
 * make: one user turn, capped output.
 *
 * **It costs something, every time, and that is why it is not the default.** An HTTP account
 * spends a token or two of a real quota window; a Claude subscription spends a turn *and* spawns a
 * subprocess, which is why that path additionally refuses to run without `confirmed: true` on the
 * request — CLAUDE.md's "never on the Agent-SDK path without an explicit confirm" is enforced here,
 * not trusted to the console. The subprocess is bounded by the replica's own ceiling, not by this
 * button: the cooldown below is per Account and would not stop ten Accounts being tested at once,
 * so the probe takes a slot from the dispatch path's gate (`claude-sdk/test-probe.ts`).
 *
 * **Its own cooldown, not the re-check's.** Sharing one would let a free button's press block a
 * paid one's, or the reverse — an operator rechecking five accounts in a row must never find the
 * sixth "Test now" already spent. See `env.accountTestNowCooldownSeconds`.
 *
 * **The HTTP half reuses the real attempt path.** `runAttempt` is the same function a live request
 * takes — same header rules, same credential handling, same failure classification — addressed at
 * exactly one account instead of a failover chain, so what this button reports is not a second
 * opinion invented for the console but the one true answer the data plane itself would have gotten.
 */

export interface TestNowResult {
  readonly accountId: string
  readonly lastCheckedAt: string
  readonly nextAllowedAt: string
  /** False when the cooldown declined this press — a success, exactly like `RecheckResult`. */
  readonly tested: boolean
  /** Present only when `tested` is true: what the one real request answered. */
  readonly outcome?: "ok" | "failed"
  /**
   * Always safe to render: a router-authored sentence, the account's own short reply, or a
   * `FailureClassification.signal` — never a raw upstream body, a path, or a session id.
   */
  readonly message?: string
  /**
   * The failure's class, when the attempt named one — the shared routing vocabulary, so a caller
   * (the idle sweep) can tell a spent window from a broken turn without reading `message`'s prose.
   */
  readonly failureKind?: UpstreamFailureKind
  readonly latencyMs?: number
}

export interface TestNowService {
  test(
    accountId: string,
    input: {
      readonly model: string
      readonly confirmed?: boolean
      readonly backgroundExpectedAccount?: AccountRow
      /** The audit row's `trigger` for a background test that is not the idle sweep's. */
      readonly backgroundTrigger?: "model_discovery"
      /**
       * Internal, the router's own recovery probe only (`dataplane/recovery-probe.ts`).
       * `startGuard` is the designated permit's guard, run once at the final upstream start, because
       * running it spends the permit. `rateLimitSink` receives the reading instead of the health
       * store, so the caller folds it after its verdict. The press cooldown does not apply: the permit
       * already bounds it to one per generation. Exclusive with `backgroundExpectedAccount`.
       */
      readonly recovery?: {
        readonly startGuard: () => Promise<void>
        readonly rateLimitSink: (signal: RateLimitSignal) => void
        /** The audit row's `trigger`, when the router's reason is not the permit's own probe. */
        readonly trigger?: "cooldown_recheck"
        /** Aborts when a waiting client takes the permit back: cut short, and no failed test. */
        readonly signal?: AbortSignal
        /** HTTP only: a subscription's ping may first queue for a slot and boot a CLI. */
        readonly deadlineMs?: number
      }
    },
  ): Promise<AdminResult<TestNowResult>>
  /** Local opt-in test timestamp; independent of durable recovery cooldown. */
  lastCheckedAt(accountId: string): Date | null
}

export interface TestNowServiceDeps extends ProbeRules {
  /** Internal background-only factory; no admin DTO or ordinary request calls it. */
  readonly createBackgroundStartGuard?: (
    expected: AccountRow,
    signal: AbortSignal,
  ) => () => Promise<void>
  readonly accounts: Pick<AccountRepository, "findById">
  readonly cipher: Pick<CredentialCipher, "decrypt">
  readonly audit: AuditRecorder
  readonly cooldownSeconds: number
  /** Bounds the one outbound call — the same ceiling a normal attempt gets. */
  readonly timeoutMs: number
  readonly now: () => Date
  /** Injected so a test never opens a socket. Defaults to global `fetch`. */
  readonly fetch?: FetchLike
  /**
   * The Agent-SDK half. Omitted means a Claude subscription's test is refused by name rather than
   * silently doing nothing — the same rule `DispatcherDeps.invokeSdk` follows for the real path.
   */
  readonly sdkProbe?: SdkTestProbe
  /**
   * The **same** quota store the dispatch path writes to, so a tested account's windows are the
   * windows routing reads — never a second copy that could disagree. Omitted means the readings are
   * discarded, which is what this service did for every account before: correct, and useless.
   */
  readonly quota?: Pick<SdkQuotaStore, "ingest">
  /**
   * Where the ingested reading actually becomes visible. The console and routing both read a health
   * snapshot, not the quota store, so a reading that stops at `quota` is a reading nothing renders.
   */
  readonly health?: Pick<HealthStore, "applyRateLimit">
  /**
   * Optional, and only ever used for a **failed** test. A test that fails is the one outcome an
   * operator cannot debug from the response alone — it carries a router-authored sentence by
   * design, so an unrecognized upstream reason reads as "a reason this router does not recognize"
   * with nothing anywhere naming what that reason was. That is a dead end for the operator and for
   * whoever has to add the missing classification rule.
   */
  readonly log?: Pick<Logger, "warn">
  /** `LOG_REASON_MAX_CHARS`: how much of the upstream's own message a failure line quotes. */
  readonly reasonMaxChars?: number
}

const CONFIRMATION_REQUIRED =
  "testing a Claude subscription spawns a real claude subprocess and bills a turn — resend with confirmed: true"

export function createTestNowService(deps: TestNowServiceDeps): TestNowService {
  const lastChecked = new Map<string, Date>()
  const cooldownMs = deps.cooldownSeconds * 1_000
  const call = deps.fetch ?? ((request, init) => fetch(request, init))

  const refused = (accountId: string, previous: Date): TestNowResult => ({
    accountId,
    lastCheckedAt: previous.toISOString(),
    nextAllowedAt: new Date(previous.getTime() + cooldownMs).toISOString(),
    tested: false,
  })

  return {
    lastCheckedAt: (accountId) => lastChecked.get(accountId) ?? null,

    test: async (accountId, input) => {
      const backgroundExpectedAccount =
        input.backgroundExpectedAccount === undefined
          ? undefined
          : { ...input.backgroundExpectedAccount }
      if (backgroundExpectedAccount !== undefined && backgroundExpectedAccount.id !== accountId)
        return invalid("background account subject does not match", "background_admission_refused")
      if (backgroundExpectedAccount !== undefined && input.recovery !== undefined)
        return invalid(
          "a background test cannot also spend a recovery permit",
          "background_admission_refused",
        )
      const account = await deps.accounts.findById(accountId)
      if (account === undefined) return notFound("No account has that id")

      const descriptor = describeProvider(account.provider)
      // A vended key belongs to a platform that serves no inference: nothing to send it.
      if (descriptor.transport === "unimplemented" || descriptor.transport === "vend") {
        return invalid(
          `provider "${account.provider}" serves no inference to test`,
          "provider_unavailable",
        )
      }
      if (descriptor.transport === "agent-sdk" && input.confirmed !== true) {
        return invalid(CONFIRMATION_REQUIRED, "confirmation_required")
      }

      const backgroundGuard =
        backgroundExpectedAccount === undefined
          ? undefined
          : deps.createBackgroundStartGuard?.(
              backgroundExpectedAccount,
              AbortSignal.timeout(deps.timeoutMs),
            )
      if (backgroundExpectedAccount !== undefined && backgroundGuard === undefined)
        return invalid(
          "background account admission is not configured",
          "background_admission_refused",
        )
      if (backgroundGuard !== undefined) {
        try {
          await backgroundGuard()
        } catch (error) {
          if (!(error instanceof UpstreamAdmissionRefused)) throw error
          return invalid(
            "background account admission was declined",
            "background_admission_refused",
          )
        }
      }
      const now = deps.now()
      const previous = lastChecked.get(accountId)
      if (
        input.recovery === undefined &&
        previous !== undefined &&
        now.getTime() - previous.getTime() < cooldownMs
      ) {
        return ok(refused(accountId, previous))
      }
      // Only the operator's press spends the operator's cooldown: a router recovery probe or a
      // background turn stamping it refused a Test now nobody had pressed (plan 101, 03.8).
      if (input.recovery === undefined && backgroundExpectedAccount === undefined) {
        // An entry past its cooldown refuses nothing, so it is dropped: the map holds only
        // accounts pressed inside the window, never one per id ever seen (plan 101, 03.9).
        for (const [id, at] of lastChecked)
          if (now.getTime() - at.getTime() >= cooldownMs) lastChecked.delete(id)
        lastChecked.set(accountId, now)
      }

      const startGuard = input.recovery?.startGuard ?? backgroundGuard
      const fold =
        input.recovery?.rateLimitSink ??
        ((signal: RateLimitSignal) => deps.health?.applyRateLimit(accountId, signal, deps.now()))
      const started = performance.now()
      const outcome =
        descriptor.transport === "agent-sdk"
          ? await runSdkProbe(deps, account, input.model, fold, startGuard, input.recovery?.signal)
          : await runHttpProbe(deps, call, account, input.model, fold, startGuard, input.recovery)
      if (outcome.admissionRefused) {
        if (lastChecked.get(accountId) === now) {
          if (previous === undefined) lastChecked.delete(accountId)
          else lastChecked.set(accountId, previous)
        }
        return invalid("background account admission was declined", "background_admission_refused")
      }
      const latencyMs = Math.round(performance.now() - started)
      const gaveWay = !outcome.ok && input.recovery?.signal?.aborted === true

      await deps.audit.record({
        kind: AUDIT_KINDS.accountTested,
        subjectType: AUDIT_SUBJECTS.account,
        subjectId: account.id,
        // The model and the failure kind make a failed probe readable after the pod's log is gone:
        // a `cooldown_recheck` row saying only `failed` cannot tell "still walled" from "the probe
        // was refused" (prod 2026-11-20). Model ids and the routing vocabulary carry no secret.
        detail: {
          provider: account.provider,
          outcome: outcome.ok ? "ok" : gaveWay ? "gave_way" : "failed",
          model: input.model,
          ...(outcome.ok || outcome.failureKind === undefined
            ? {}
            : { failureKind: outcome.failureKind }),
          trigger:
            input.recovery !== undefined
              ? (input.recovery.trigger ?? "router_recovery")
              : backgroundExpectedAccount !== undefined
                ? (input.backgroundTrigger ?? "idle_probe")
                : "operator",
        },
      })

      // The answer's message is router-authored, so when the upstream says something this build has
      // no rule for, this line is the only copy of it: what makes the next rule writable.
      if (!outcome.ok && !gaveWay) {
        deps.log?.warn("account test failed", {
          component: "test-now",
          accountId: account.id,
          provider: account.provider,
          model: input.model,
          reason: outcome.message,
          // What the upstream itself said, when it said anything. This is the field that makes an
          // unrecognized failure diagnosable instead of a tautology.
          ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
          latencyMs,
        })
      }

      return ok({
        accountId,
        lastCheckedAt: now.toISOString(),
        nextAllowedAt: new Date(now.getTime() + cooldownMs).toISOString(),
        tested: true,
        outcome: outcome.ok ? "ok" : "failed",
        message: outcome.message,
        ...(outcome.failureKind === undefined ? {} : { failureKind: outcome.failureKind }),
        latencyMs,
      })
    },
  }
}

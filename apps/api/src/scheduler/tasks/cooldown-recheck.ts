import { describeError } from "@multi-ai-router/core"
import type { AccountRepository, AccountRow } from "@multi-ai-router/db"
import type { Logger } from "../../logging/logger"
import {
  accountLevelReading,
  httpDriver,
  type RateLimitSignal,
  type SdkUsageGaugeProbeOutcome,
} from "../../providers"
import { UpstreamAdmissionRefused } from "../../providers/upstream-admission"
import { describeProvider } from "../../services/accounts/providers"
import type { HealthStore } from "../../services/dataplane"
import { failoverKind } from "../../services/dataplane/attempt"
import { accountHealthFacts } from "../../services/dataplane/health-observation"
import { strikeProbeFailure } from "../../services/dataplane/probe-verdict"
import { probeModel, type RecoveryProbeSend } from "../../services/dataplane/recovery-probe"
import { modelFailure } from "../../services/dataplane/recovery-probe-verdict"
import type { RoutableAccount } from "../../services/dataplane/types"
import type { AccountSnapshot, BillingRule } from "../../services/routing"
import {
  cooldownRecheckDue,
  providerReportedSpent,
  readingReopened,
} from "../../services/routing/cooldown-recheck"
import type { ScheduledTask } from "../types"
import { createExhaustedRetest, type ExhaustedRetestPorts } from "./exhausted-retest"

/**
 * The look an account on a long cooldown gets while its stated reset is still days away. Providers
 * do reset windows early, and until this task a weekly window meant nothing checked until it ended.
 *
 * **The cheapest honest signal each transport has.** A Claude subscription answers a turn-free usage
 * read, so it is never sent a request: a real turn would bill usage, and the window it asks about is
 * the reason the account is out. Every HTTP account has no such read, so it gets one minimal real
 * request per interval through the admin plane's "Test now" transport.
 *
 * **An answer is a verdict, except "still limited".** Every other failure settles through the same
 * path as the recovery probe (`dataplane/probe-verdict.ts`): out of credits becomes `exhausted` and
 * leaves this lane for the bounded re-test below (`exhausted-retest.ts`), a rejected token parks and
 * so earns its one refresh. A `429` alone keeps its
 * window readings and drops its verdict, so the stated reset, its source and the failure streak all
 * stand. Folded as a verdict, a reset-less `429` would replace a provider's instant with our backoff
 * arithmetic, once an hour, for as long as the window lasted.
 *
 * **Not the recovery permit.** This hourly look is for clocks still running or unknown. Expired
 * cooldowns without a spent window go through durable automatic recovery instead, so a failed probe
 * observes its recovery deadline before another attempt.
 *
 * **Per replica, not per fleet.** Each replica keeps its own timer, and the advisory lock only stops
 * two runs overlapping. So every replica rechecks the cooldowns in its own memory, and "one per
 * account per interval" holds per replica: N replicas that all saw a `429` can send N requests. A
 * success clears the local breaker only. An hour is the nominal gap, jittered, not a guarantee.
 */

export interface CooldownRecheckPorts {
  /** The warm catalog. Selection is a read of memory, not of Postgres. */
  readonly accounts: () => readonly RoutableAccount[]
  /** The account with live health overlaid, so a verdict held only in memory counts. */
  readonly snapshot: (accountId: string) => AccountSnapshot | undefined
  readonly rows: Pick<AccountRepository, "findById">
  readonly health: Pick<
    HealthStore,
    | "captureAttempt"
    | "recordSuccess"
    | "recordFailure"
    | "applyRateLimit"
    | "probeHistory"
    | "completionAnswered"
    | "probeFailed"
  >
  /** The real-request half: `recoveryProbeSender` over the admin plane's "Test now". */
  readonly send: RecoveryProbeSend
  /** Final admission, built per account: `cooling_down` passes, every standing block refuses. */
  readonly startGuard: (row: AccountRow) => () => Promise<void>
  /** The turn-free half. Absent where no CLI is available: subscriptions wait for their reset. */
  readonly usage?: (row: AccountRow) => Promise<SdkUsageGaugeProbeOutcome>
  /** Each provider's fallback probe model, for accounts declaring none. */
  readonly models: Readonly<Record<string, string>>
  readonly billingRule?: BillingRule | undefined
  readonly quotaSpentThreshold: number
  /** "Re-check now" for an `exhausted` account, attributed to this task (`exhausted-retest.ts`). */
  readonly recheckExhausted: ExhaustedRetestPorts["recheck"]
  /** The persisted re-test ladder (`createExhaustedWatchRepository`). Absent: process memory. */
  readonly exhaustedWatches?: ExhaustedRetestPorts["store"]
}

export interface CooldownRecheckDeps extends CooldownRecheckPorts {
  /** `COOLDOWN_RECHECK_INTERVAL_MINUTES`, in milliseconds. The runner jitters it. */
  readonly intervalMs: number
  /** Accounts looked at per tick. Each may bill a request or spawn a subprocess. */
  readonly batchSize: number
  /** The bounded re-test clock `exhausted` accounts get. */
  readonly exhaustedSchedule: ExhaustedRetestPorts["schedule"]
}

type Verdict = "reopened" | "still-cooling" | "failed" | "skipped"

/** Nothing wired means no task, like every other sweep with nothing to spend. */
export function createCooldownRecheckTasks(
  ports: CooldownRecheckPorts | undefined,
  options: Pick<CooldownRecheckDeps, "intervalMs" | "batchSize" | "exhaustedSchedule">,
): readonly ScheduledTask[] {
  return ports === undefined ? [] : [createCooldownRecheckTask({ ...ports, ...options })]
}

export function createCooldownRecheckTask(deps: CooldownRecheckDeps): ScheduledTask {
  // Per account, so bounded by the account count: oldest look first, or a pool larger than the
  // batch would recheck the same few accounts forever.
  const lastLook = new Map<string, number>()
  const retestExhausted = createExhaustedRetest({
    recheck: deps.recheckExhausted,
    schedule: deps.exhaustedSchedule,
    ...(deps.exhaustedWatches === undefined ? {} : { store: deps.exhaustedWatches }),
  })

  return {
    name: "cooldown_recheck",
    intervalMs: deps.intervalMs,

    run: async ({ now, logger, signal }) => {
      const accounts = deps.accounts()
      const known = new Set(accounts.map((account) => account.id))
      for (const id of lastLook.keys()) if (!known.has(id)) lastLook.delete(id)

      const due = accounts
        .filter((account) => {
          const live = deps.snapshot(account.id)
          return (
            live !== undefined &&
            cooldownRecheckDue(live, now, deps.intervalMs, deps.quotaSpentThreshold)
          )
        })
        .sort((a, b) => (lastLook.get(a.id) ?? 0) - (lastLook.get(b.id) ?? 0))

      const tally: Record<Verdict, number> = {
        reopened: 0,
        "still-cooling": 0,
        failed: 0,
        skipped: 0,
      }
      const looked = (): number => tally.reopened + tally["still-cooling"] + tally.failed
      for (const account of due.slice(0, deps.batchSize)) {
        if (signal.aborted) {
          logger.info("cooldown recheck", { outcome: "partial", due: due.length, ...tally })
          return { outcome: "partial", itemsProcessed: looked() }
        }
        lastLook.set(account.id, now.getTime())
        tally[await recheck(deps, account, now, logger)] += 1
      }
      const exhausted = await retestExhausted({
        accounts: () => accounts,
        snapshot: deps.snapshot,
        now,
        logger,
        signal,
      })

      const outcome = due.length > deps.batchSize || signal.aborted ? "partial" : "success"
      logger.info("cooldown recheck", { outcome, due: due.length, ...tally, exhausted })
      return { outcome, itemsProcessed: looked() + exhausted }
    },
  }
}

async function recheck(
  deps: CooldownRecheckDeps,
  account: RoutableAccount,
  now: Date,
  logger: Logger,
): Promise<Verdict> {
  const fields = { accountId: account.id, provider: account.driver.provider }
  try {
    const before = deps.snapshot(account.id)
    const row = await deps.rows.findById(account.id)
    if (before === undefined || row === undefined) return "skipped"
    const verdict =
      describeProvider(row.provider).transport === "agent-sdk"
        ? await byUsageRead(deps, account, row, before, now)
        : await byRequest(deps, account, row, before, now)
    logger.info("account rechecked on cooldown", { ...fields, verdict })
    return verdict
  } catch (error) {
    if (error instanceof UpstreamAdmissionRefused) return "skipped"
    logger.warn("cooldown recheck failed", {
      ...fields,
      error: describeError(error, Number.POSITIVE_INFINITY),
    })
    return "failed"
  }
}

async function byUsageRead(
  deps: CooldownRecheckDeps,
  account: RoutableAccount,
  row: AccountRow,
  before: AccountSnapshot,
  now: Date,
): Promise<Verdict> {
  if (deps.usage === undefined) return "skipped"
  const observation = deps.health.captureAttempt(account.id, accountHealthFacts(account))
  if ((await deps.usage(row)) !== "read") return "skipped"
  const after = deps.snapshot(account.id)
  if (after === undefined || !readingReopened(before, after, now, deps.quotaSpentThreshold))
    return "still-cooling"
  deps.health.recordSuccess(account.id, observation)
  return "reopened"
}

async function byRequest(
  deps: CooldownRecheckDeps,
  account: RoutableAccount,
  row: AccountRow,
  before: AccountSnapshot,
  now: Date,
): Promise<Verdict> {
  const choice = probeModel(
    before,
    deps.models,
    deps.health.probeHistory(account.id),
    deps.billingRule,
  )
  if (choice === undefined) return "skipped"
  const observation = deps.health.captureAttempt(account.id, accountHealthFacts(account))
  const seen: { reading?: RateLimitSignal } = {}
  const result = await deps.send({
    accountId: account.id,
    model: choice.model,
    startGuard: deps.startGuard(row),
    rateLimitSink: (signal) => {
      seen.reading = signal
    },
    trigger: "cooldown_recheck",
  })
  if (result.kind !== "answered") return "skipped"
  const { reading } = seen
  // A limit on the probe model alone (a free NVIDIA, Gemini or OpenRouter model) is kept as a
  // reading and never as the account's verdict: folded `limited`, a 2xx probe re-cooled the very
  // account it had just reopened.
  const driver = httpDriver(before.provider)
  const fold = (signal: RateLimitSignal): void => {
    const held =
      driver === null
        ? signal
        : accountLevelReading(signal, { driver, upstreamModel: choice.model })
    if (held !== null) deps.health.applyRateLimit(account.id, held, now, observation)
  }
  if (result.ok) {
    deps.health.completionAnswered(account.id, choice.model)
    if (!spentByProvider(deps, account, now)) {
      deps.health.recordSuccess(account.id, observation)
      if (reading !== undefined) fold(reading)
      return "reopened"
    }
    // A 2xx says the probe model answered; it does not say a provider-reported window charged to
    // other models has refilled (10.8). The probe's own reading lands first — only it can lift it.
    if (reading !== undefined) fold(reading)
    if (spentByProvider(deps, account, now)) return "still-cooling"
    deps.health.recordSuccess(account.id, observation)
    return "reopened"
  }
  // The verdict first, as every other path records it; the reading lands after it.
  const kind = failoverKind(result.failureKind ?? null, 0)
  // A busy provider backend (`overloaded`) says nothing about this account: still cooling, no strike.
  const stillCooling = kind === "rate-limited" || kind === "overloaded"
  const failed = modelFailure(before.provider, choice.model, kind)
  if (failed !== null) deps.health.probeFailed(account.id, failed)
  // One model's failure is no strike while another is untried (`recovery-probe-verdict.ts`).
  if (!stillCooling && (failed === null || choice.others !== "untried"))
    strikeProbeFailure(
      deps.health,
      account,
      { kind, message: "cooldown recheck failed" },
      now,
      observation,
    )
  if (reading !== undefined) fold({ ...reading, limited: false })
  return stillCooling ? "still-cooling" : "failed"
}

/** A03's pure rule over the live snapshot; an account with no snapshot has nothing spent. */
function spentByProvider(deps: CooldownRecheckDeps, account: RoutableAccount, now: Date): boolean {
  const live = deps.snapshot(account.id)
  return live !== undefined && providerReportedSpent(live, now, deps.quotaSpentThreshold)
}

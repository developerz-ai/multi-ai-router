import {
  DEFAULT_FAILURE_THRESHOLD,
  DEFAULT_HUNG_MODEL_AFTER_MS,
  DEFAULT_HUNG_MODEL_HOLD_MS,
  DEFAULT_HUNG_MODEL_MAX_HOLD_MS,
  forgiveHung,
  type HungModel,
  type HungModelOptions,
  hungHold,
  isHung,
  strikeHung,
  type UnansweredAttempt,
} from "../routing"
import type { HealthStoreOptions } from "./health-options"
import type { AccountHealthState } from "./health-state"

/** Leave to send one request to a pair. `release` gives a probe's turn back; else it does nothing. */
export interface HungModelTurn {
  readonly admitted: boolean
  release(): void
}

/** `HealthStoreOptions.hungModelProbeMs` when unset: `UPSTREAM_TIMEOUT_MS`'s default. */
const DEFAULT_PROBE_MS = 600_000

/**
 * Models remembered per account beside the held ones, the least recently struck forgotten first. Over
 * any real list (OpenRouter's has 442): it bounds an account that takes every name a client makes up.
 * Held ones are not counted: each costs its client a long wait and lapses by itself.
 */
const MAX_IDLE = 500

const NOTHING_HELD = (): void => undefined
export const ADMITTED: HungModelTurn = { admitted: true, release: NOTHING_HELD }
const REFUSED: HungModelTurn = { admitted: false, release: NOTHING_HELD }

/** What the health store remembers of models that stopped answering (`routing/hung-model.ts`). */
export interface HungModelStore {
  /**
   * An attempt on this pair, sent at `startedAt`, ended with no response byte. `null`: too soon to say
   * it hung, and nothing is counted. `heldUntil`: this one started a hold.
   */
  modelUnanswered(
    accountId: string,
    upstreamModel: string,
    ending: UnansweredAttempt,
    startedAt: Date,
    now: Date,
  ): { readonly strikes: number; readonly heldUntil?: Date } | null
  /** The model produced output here, so whatever hung before it is over. */
  modelAnswered(accountId: string, upstreamModel: string): void
  /** Taken at attempt time, as the account's own gate (`probe.ts`): past a hold, one at a time. */
  admitHungModel(accountId: string, upstreamModel: string, now: Date): HungModelTurn
}

export function hungModelMethods(
  read: (accountId: string) => AccountHealthState,
  write: (accountId: string, patch: Partial<AccountHealthState>) => void,
  store: HealthStoreOptions,
): HungModelStore {
  const options: HungModelOptions = {
    afterMs: store.hungModelAfterMs ?? DEFAULT_HUNG_MODEL_AFTER_MS,
    threshold: store.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD,
    holdMs: store.hungModelHoldMs ?? DEFAULT_HUNG_MODEL_HOLD_MS,
    maxHoldMs: store.hungModelMaxHoldMs ?? DEFAULT_HUNG_MODEL_MAX_HOLD_MS,
  }
  const probeMs = store.hungModelProbeMs ?? DEFAULT_PROBE_MS
  let tokens = 0
  const of = (accountId: string, model: string) => read(accountId).hungModels?.get(model)
  /** Replaces one entry and puts it last, so the first is the one struck longest ago. */
  const put = (accountId: string, model: string, next: HungModel | null, now?: Date): void => {
    const hungModels = new Map(read(accountId).hungModels)
    hungModels.delete(model)
    if (next !== null) hungModels.set(model, next)
    if (now !== undefined && hungModels.size > MAX_IDLE) {
      const idle = [...hungModels].filter(([, hung]) => hungHold(hung, now) === null)
      for (const [name] of idle.slice(0, -MAX_IDLE)) hungModels.delete(name)
    }
    write(accountId, { hungModels })
  }
  return {
    modelUnanswered(accountId, model, ending, startedAt, now) {
      if (!isHung(ending, options)) return null
      const prior = of(accountId, model)
      const next = strikeHung(prior, { startedAt, endedAt: now }, options)
      if (next === prior) return { strikes: next.strikes }
      put(accountId, model, next, now)
      const { strikes, hold } = next
      const started = hold !== undefined && hold !== prior?.hold
      return started ? { strikes, heldUntil: hold.until } : { strikes }
    },
    modelAnswered(accountId, model) {
      const hung = of(accountId, model)
      if (hung !== undefined && hung.strikes > 0) put(accountId, model, forgiveHung(hung))
    },
    admitHungModel(accountId, model, now) {
      const hung = of(accountId, model)
      if (hungHold(hung, now) !== null) return REFUSED
      if (hung?.hold === undefined || hung.strikes < options.threshold) return ADMITTED
      const { strikes, hold } = hung
      const token = ++tokens
      const claim = { token, until: new Date(now.getTime() + probeMs) }
      put(accountId, model, { strikes, hold, probe: claim })
      return {
        admitted: true,
        release() {
          if (of(accountId, model)?.probe?.token === token) put(accountId, model, { strikes, hold })
        },
      }
    },
  }
}

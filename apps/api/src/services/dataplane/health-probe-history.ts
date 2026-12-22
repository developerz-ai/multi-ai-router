import type { AccountHealthState } from "./health-state"
import {
  type FailedProbe,
  NO_PROBES,
  type ProbeHistory,
  probeAnswered,
  probeFailed,
} from "./recovery-probe-model"

/** Which of an account's models to ask when only the router is asking (`recovery-probe-model.ts`). */
export interface ProbeHistoryStore {
  probeHistory(accountId: string): ProbeHistory
  /** `model` completed a chat request, whoever sent it. */
  completionAnswered(accountId: string, model: string): void
  /** A router-sent probe of `model` timed out, broke, or was refused. No verdict on the account. */
  probeFailed(accountId: string, probe: FailedProbe): void
}

export function probeHistoryMethods(
  read: (accountId: string) => AccountHealthState,
  write: (accountId: string, patch: Partial<AccountHealthState>) => void,
): ProbeHistoryStore {
  const of = (accountId: string): ProbeHistory => read(accountId).probes ?? NO_PROBES
  return {
    probeHistory: of,
    completionAnswered(accountId, model) {
      const held = of(accountId)
      const next = probeAnswered(held, model)
      if (next !== held) write(accountId, { probes: next })
    },
    probeFailed(accountId, probe) {
      write(accountId, { probes: probeFailed(of(accountId), probe) })
    },
  }
}

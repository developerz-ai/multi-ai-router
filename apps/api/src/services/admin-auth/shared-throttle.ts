import type {
  createAdminLoginThrottleRepository,
  LoginThrottleNamespace,
} from "@multi-ai-router/db"
import type { AdminAuthConfig } from "./config"
import { answered } from "./login-outcomes"
import { createLoginThrottle, type ThrottleDecision } from "./throttle"

export interface SharedThrottle {
  consume(namespace: LoginThrottleNamespace, key: string): Promise<ThrottleDecision>
  reset(namespace: LoginThrottleNamespace, key: string): Promise<void>
}

export function createSharedThrottle(
  repository: ReturnType<typeof createAdminLoginThrottleRepository>,
  config: AdminAuthConfig,
): SharedThrottle {
  return {
    consume: (namespace, key) => answered(repository.consume(namespace, key, config)),
    reset: (namespace, key) => answered(repository.reset(namespace, key)),
  }
}

/** Isolated service tests only. Production always injects Postgres. */
export function createMemorySharedThrottle(
  config: AdminAuthConfig,
  now: () => number,
  evictionIntervalMs?: number,
): SharedThrottle {
  const budgets = {
    local: createLoginThrottle(config, { evictionIntervalMs }),
    "oidc-start": createLoginThrottle(config, { evictionIntervalMs }),
    "oidc-callback": createLoginThrottle(config, { evictionIntervalMs }),
  }
  return {
    async consume(namespace, key) {
      const at = now()
      const decision = budgets[namespace].check([key], at)
      if (decision.allowed) budgets[namespace].recordFailure([key], at)
      return decision
    },
    async reset(namespace, key) {
      budgets[namespace].reset([key])
    },
  }
}

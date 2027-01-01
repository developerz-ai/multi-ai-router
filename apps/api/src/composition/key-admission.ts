import type { ApiKeyRepository } from "@multi-ai-router/db"
import type { DataPlaneConfig } from "../config/env-routing-types"
import { createRightsExchange } from "../services/dataplane/key-rate-authority"
import { createLocalKeyRights } from "../services/dataplane/key-rate-rights"

/** Warm rights before serving; dispatch only consumes the local snapshot. */
export function createKeyAdmission(
  config: DataPlaneConfig,
  keys: Pick<ApiKeyRepository, "listSummaries">,
  now: () => Date,
) {
  const authority = config.keyRateAuthority
  const keyRights =
    authority === undefined
      ? undefined
      : createLocalKeyRights({
          maxKeys: config.keyCacheMax,
          leaseMs: authority.rightsLeaseMs ?? 2000,
          refreshMs: authority.rightsRefreshMs ?? 100,
          exchange: createRightsExchange(authority),
        })
  return {
    keyRights,
    startKeyRights: async () => {
      if (!keyRights) return
      let warmed = 0
      for (const key of await keys.listSummaries()) {
        if (warmed >= config.keyCacheMax) break
        if (
          !key.revoked &&
          (!key.expiresAt || key.expiresAt.getTime() > now().getTime()) &&
          key.rateLimitRequests !== null &&
          key.rateLimitWindowSeconds !== null
        ) {
          keyRights.track(key)
          warmed++
        }
      }
      await keyRights.start()
    },
  }
}

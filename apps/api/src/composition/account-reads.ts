import { createAccountBalanceRepository, createUsageReadRepository } from "@multi-ai-router/db"
import { createCredentialMetadataReader } from "../providers"
import {
  type AccountsService,
  createCredentialPark,
  withAvailability,
  withBalance,
  withCredentialMetadata,
} from "../services/accounts"
import { createLastLoginLookup } from "../services/accounts/last-login"
import { loginLifetimePolicy } from "../services/accounts/login-lifetime"
import type { AuditRecorder } from "../services/admin"
import type { AdminPlaneDeps } from "./admin-types"
import { ownedCredentialMetadataReader } from "./credential-ownership"

/**
 * What an accounts read answers beyond the stored row, as three decorators in the order they must
 * run: what the router observes now, the prepaid balance `balance_read` last stored, and the
 * subscription login read off the Account's own directory. Writes go through undecorated.
 */
export function decorateAccountReads(
  service: AccountsService,
  deps: AdminPlaneDeps,
  audit: AuditRecorder,
): AccountsService {
  const { env, logger, now, accounts, catalog, health, configDirs } = deps
  const availableAccounts = withAvailability(service, {
    catalog,
    health,
    now,
    // Reads how many tokens the router itself recorded inside each configured window's span, so
    // the console can draw a bar where the provider reports no utilization. One query, and only
    // for accounts whose operator set a ceiling.
    usage: createUsageReadRepository(deps.database),
  })
  // One indexed query per list, display only. Stale past two read intervals: one missed tick is
  // tolerated, a dead endpoint is not.
  const balancedAccounts = withBalance(availableAccounts, {
    balances: createAccountBalanceRepository(deps.database),
    staleAfterMs: 2 * env.scheduler.balanceReadIntervalMinutes * 60_000,
    now,
  })
  // Outermost, so a dead login it parks is the status the read returns, not the warm catalog's
  // stale `active`.
  return withCredentialMetadata(balancedAccounts, {
    accounts,
    reader: ownedCredentialMetadataReader(
      createCredentialMetadataReader(),
      deps.ownership.manager,
      configDirs.root,
    ),
    configDirs,
    ttlMs: env.adminCredentialMetadataTtlSeconds * 1_000,
    now,
    park: createCredentialPark({ accounts, audit, refreshCatalog: deps.coherence.refreshCatalog }),
    logger,
    lifetime: {
      lastLogins: createLastLoginLookup(deps.auditEvents),
      policy: loginLifetimePolicy(env.claudeLogin),
      warnDays: env.claudeLogin.renewalWarnDays,
    },
  })
}

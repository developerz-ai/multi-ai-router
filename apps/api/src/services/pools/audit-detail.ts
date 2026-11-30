import { diffIds, namedAccounts } from "../admin/audit-diff"

export function labelsOf(
  accounts: Iterable<{ readonly id: string; readonly label: string }>,
): ReadonlyMap<string, string> {
  const labels = new Map<string, string>()
  for (const account of accounts) labels.set(account.id, account.label)
  return labels
}

/**
 * `pool.updated`'s member fields for a write that changed membership — a `PATCH` sending
 * `members` (multi-ai-router#454), or one add or remove (multi-ai-router#580).
 */
export function membershipChange(
  before: readonly string[],
  after: readonly string[],
  labels: ReadonlyMap<string, string>,
) {
  const diff = diffIds(before, after)
  return {
    memberCount: after.length,
    membersAdded: namedAccounts(diff.added, labels),
    membersRemoved: namedAccounts(diff.removed, labels),
  }
}

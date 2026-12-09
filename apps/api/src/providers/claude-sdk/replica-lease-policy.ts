import type { ReplicaLeaseConfig } from "./replica-lease-types"

export function validateReplicaLeasePolicy(config: ReplicaLeaseConfig): number {
  const safetyMarginMs = config.safetyMarginMs ?? 0
  if (
    !Number.isInteger(config.ttlMs) ||
    config.ttlMs < 100 ||
    config.ttlMs > 300_000 ||
    !Number.isInteger(config.heartbeatMs) ||
    config.heartbeatMs < 1 ||
    !Number.isInteger(safetyMarginMs) ||
    safetyMarginMs < 0 ||
    config.heartbeatMs * 3 + safetyMarginMs >= config.ttlMs ||
    !Number.isInteger(config.batchSize) ||
    config.batchSize < 1 ||
    config.batchSize > 1024
  )
    throw new RangeError("invalid replica lease policy")
  return safetyMarginMs
}

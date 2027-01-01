import { z } from "zod"
import {
  createKeyRateAuthority,
  KEY_RATE_BODY_BYTES,
  keyRateToken,
} from "../services/dataplane/key-rate-authority"

const settings = z.object({
  KEY_RATE_AUTHORITY_TOKEN: keyRateToken,
  KEY_RATE_LISTEN_PORT: z.coerce.number().int().min(1).max(65_535),
  KEY_RATE_MAX_KEYS: z.coerce.number().int().min(1).max(100_000),
  KEY_RATE_MAX_PENDING: z.coerce.number().int().min(1).max(1024),
  KEY_RATE_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1).max(1000),
  KEY_RATE_RIGHTS_LEASE_MS: z.coerce.number().int().min(1).max(60_000).default(2000),
  KEY_RATE_RIGHTS_BATCH_SIZE: z.coerce.number().int().min(1).max(1_000_000).default(32),
  KEY_RATE_RIGHTS_MAX_GRANTS: z.coerce.number().int().min(1).max(1_000_000).default(4096),
})

const parsed = settings.safeParse(process.env)
if (!parsed.success) {
  process.stderr.write("Invalid key admission authority configuration\n")
  process.exit(1)
}

const env = parsed.data
try {
  // A private TLS proxy in the authority's own network namespace is the production ingress.
  Bun.serve({
    hostname: "127.0.0.1",
    port: env.KEY_RATE_LISTEN_PORT,
    maxRequestBodySize: KEY_RATE_BODY_BYTES,
    idleTimeout: Math.ceil(env.KEY_RATE_REQUEST_TIMEOUT_MS / 1000),
    fetch: createKeyRateAuthority({
      token: env.KEY_RATE_AUTHORITY_TOKEN,
      maxKeys: env.KEY_RATE_MAX_KEYS,
      maxPending: env.KEY_RATE_MAX_PENDING,
      timeoutMs: env.KEY_RATE_REQUEST_TIMEOUT_MS,
      leaseMs: env.KEY_RATE_RIGHTS_LEASE_MS,
      batchSize: env.KEY_RATE_RIGHTS_BATCH_SIZE,
      maxGrants: env.KEY_RATE_RIGHTS_MAX_GRANTS,
    }),
  })
} catch {
  process.stderr.write("Cannot bind key admission authority listener\n")
  process.exit(1)
}

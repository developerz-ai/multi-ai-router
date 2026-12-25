import type { ConnectRequestView } from "../src/lib/api/client-connect"
import type { ApiKeyView } from "../src/lib/api/types"
import { iso, MINUTE } from "./demo-time"

// A client asking the demo router for a key, in the three states `/connect` has. Fake like the rest
// of the fleet; the address is from the block reserved for documentation.

export const CONNECT_CODE = "WDJB-MJHT"
/** A code the router no longer knows. */
export const EXPIRED_CODE = "BCDF-GHJK"

/** `GET /connect/:userCode`. */
export const connectRequest: ConnectRequestView = {
  userCode: CONNECT_CODE,
  clientId: "lol",
  clientName: "lol",
  deviceName: "alice@devbox-1",
  profile: "team",
  address: "203.0.113.24",
  requestedAt: iso(-MINUTE),
  expiresAt: iso(9 * MINUTE),
  suggestedName: "alice/lol/team@devbox-1",
  defaultLifetimeDays: 90,
}

/** `POST /connect/:userCode/approve`. */
export const approvedKey: ApiKeyView = {
  id: "demo-key-connected",
  name: connectRequest.suggestedName,
  prefix: "mar_demo_n1",
  owner: null,
  ownerKind: null,
  tool: connectRequest.clientId,
  purpose: null,
  scope: { kind: "accounts", poolIds: [], accountIds: ["demo-claude-1", "demo-openrouter"] },
  rateLimit: null,
  expiresAt: iso(90 * 24 * 60 * MINUTE),
  revoked: false,
  revokedAt: null,
  lastUsedAt: null,
  createdAt: iso(0),
  updatedAt: iso(0),
}

/** What the router answers for a code that is unknown, used or expired alike. */
export const connectRequestGone = {
  error: {
    message: "no pending connection has that code",
    type: "not_found_error",
    param: null,
    code: "connect_request_not_found",
  },
}

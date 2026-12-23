import { ADMIN_LOGIN_UNAVAILABLE_MESSAGE } from "../services/admin-auth"
import { type ErrorResponse, refusalBody } from "./render"

/** How long a caller waits after an admin credential the router could not judge. */
const RETRY_SECONDS = 5

/** The one `503` of the admin plane's own store or IdP being down, on a sign-in or a guarded route. */
export function adminAuthUnavailableResponse(requestId: string | null): ErrorResponse {
  return {
    status: 503,
    body: refusalBody(
      null,
      503,
      ADMIN_LOGIN_UNAVAILABLE_MESSAGE,
      "admin_auth_unavailable",
      { wall: "clock", scope: "request", retryAfterSeconds: RETRY_SECONDS },
      requestId,
    ),
    retryAfterSeconds: RETRY_SECONDS,
  }
}

import { useLocation, useNavigate } from "@solidjs/router"
import { createEffect } from "solid-js"
import { sessionLost } from "./api/session"
import { loginPathFor } from "./routes"

/**
 * **The single place a lost session becomes a redirect.** Any 401, from any endpoint, flips the
 * signal inside the API client; routing from here means no route has to decide for itself whether
 * its own 401 means "log in again", and no surface renders a page of error cards over a dead
 * cookie. Called once by whatever stands around a signed-in screen: the console's shell, `/connect`.
 */
export function createSessionRedirect(): void {
  const location = useLocation()
  const navigate = useNavigate()
  createEffect(
    () => sessionLost(),
    (lost) => {
      if (lost) navigate(loginPathFor(location.pathname, location.search), { replace: true })
    },
  )
}

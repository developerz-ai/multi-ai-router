import { expect, test } from "bun:test"
import { adoptSession, csrfToken, currentSignIn, takenOverBy } from "../../src/lib/api/session"
import type { SessionView } from "../../src/lib/api/types"

/** Point 8 of `test/support/solid-plugin.ts`: whoever a test signed in is gone before the next one. */
const as = (username?: string) => ({ username, csrfToken: "t" }) as SessionView

for (const operator of ["ops", undefined, "somebody else"]) {
  test(`a tab is nobody's when ${operator ?? "a session with no name"} is read on it`, () => {
    expect(csrfToken()).toBeNull()
    adoptSession(as(operator), currentSignIn())
    expect(takenOverBy()).toBeNull()
    expect(csrfToken()).toBe("t")
    // Left signed in on purpose.
  })
}

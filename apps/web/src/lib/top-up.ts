// The words for an out-of-credit account's one action. There is no billing integration: the
// operator pays at the provider, and the press here is the Re-check that brings the account back.
// The button says what the operator came to do (Top up); its description says what it runs.

export const TOP_UP_LABEL = "Top up"

/** Appended to the button's accessible name, after the account: "Top up acme: re-check after paying". */
export const TOP_UP_DETAIL = "re-check after paying"

/** The sentence beside it, on the card. */
export const TOP_UP_HINT = "Top up at the provider, then this re-check brings it back."

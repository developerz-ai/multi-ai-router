# Unreleased

## Added

- **A client can say which account is out without reading the sentence.** Each entry of `error.router.accounts[]` now has `label` and `provider`. `label` is the account's name exactly as `error.message` prints it, and `null` whenever the message does not name the account: one account's own refusal, a pool whose accounts are all at their in-flight limit, a session bound to one account, a stream that broke, an answer that could not be translated. `provider` is its provider id, there wherever the router knows it, with a `label` or without. A key still learns only what the message already told it, about accounts in its own scope. No existing field, message or status changed. Pinned by `test/unit/errors/router-object.test.ts`, `test/unit/routing/no-candidates.test.ts` and `test/integration/router-contract.test.ts`.

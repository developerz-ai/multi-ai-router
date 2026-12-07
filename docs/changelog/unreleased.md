# Unreleased

### Changed

- **Why an account was parked, and when no refresh follows.** `account parked by the router` now carries `previousStatus`, and a park whose refresh does not run logs `parked account was not refreshed; it waits for a sign-in or Re-check now` with `cause: refresh-spent` (this credential already had its one refresh) or `not-router-owned` (the CLI owns the refresh, as for Claude subscriptions). Before, a second park on a refreshed Codex credential was silent until someone reconnected it.
- **`bin/test` checks the database before any shard starts.** A `DATABASE_URL` that cannot be reached, or whose server refuses the password (another project's Postgres on the dev port), now fails in one line naming the host, the cause and the `DEV_DB_PORT` way out, instead of dozens of unrelated timeouts in one shard and a raw `PostgresError` in the other. A `bin/claude-trace` unit test no longer prints into the suite's output.
- **Release provenance keeps its storage record.** `release.yml`'s `merge` job grants `artifact-metadata: write`, which `attest-build-provenance` v4 needs to record where the image lives; the 2.87.0 run warned and dropped it.

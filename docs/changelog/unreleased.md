# Unreleased

- Claude trace supports paced PTY input with `--key-delay-ms` and reports request classes and body sizes.
- `router_quota_utilization` carries a `provider` label, so an alert can leave out or single out one kind of account without listing account ids. The metric is no longer keyed by `account_id` and `window` alone: a rule or join that matches on exactly those two labels has to aggregate the new one away.
- The test suite runs on parallel workers that take the next file when free, each with its own database, instead of two pre-split shards. CI's `test` job no longer waits for one overloaded shard. `ROUTER_TEST_SHARDS` is now `ROUTER_TEST_WORKERS`; the old name still works.
- `bun run lint` fails on warnings and runs shellcheck over every shell script in `bin/`.
- `bin/check` exits `75` when it could not grade the change (wrong Bun, no database, a database that refuses, a package registry that does not answer) and says why. Exit `1` now only means the change is red.

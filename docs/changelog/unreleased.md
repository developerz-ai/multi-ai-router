# Unreleased

- Claude trace supports paced PTY input with `--key-delay-ms` and reports request classes and body sizes.
- `router_quota_utilization` carries a `provider` label, so an alert can leave out or single out one kind of account without listing account ids. The metric is no longer keyed by `account_id` and `window` alone: a rule or join that matches on exactly those two labels has to aggregate the new one away.

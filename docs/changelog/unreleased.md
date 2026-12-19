# Unreleased

- Update the transitive Babel semver 6 dependency to 6.3.2 or later to address GHSA-rfgr-cjwv-66j6.

- Add `router_overhead_by_size_seconds`: the existing router overhead histogram split by a closed, six-value request-size bucket. The production baseline could not tell whether the translate p99 comes from long transcripts or a shared tail on short requests; this bounded, byte-count-only series makes that distinction measurable from the usage drain, with no transcript content, session state or added time-to-first-token. `router_overhead_seconds`, validation, byte passthrough and streaming are unchanged.

- `docs/idea/02-domain-model.md` now describes the persisted per-generation requester history on `account_replica_leases`: the pending `handoff_owner` / `handoff_requested_at` marker and the `handoff_seen` array of successor incarnations, and their reset on takeover. Documentation only; the behavior itself shipped in 2.89.0 (`docs/changelog/2.89.0.md`), and no schema, runtime behavior or version changed.

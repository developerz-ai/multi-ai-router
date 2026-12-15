# Unreleased

- Add `router_overhead_by_size_seconds`: the existing router overhead histogram split by a closed, six-value request-size bucket. The production baseline could not tell whether the translate p99 comes from long transcripts or a shared tail on short requests; this bounded, byte-count-only series makes that distinction measurable from the usage drain, with no transcript content, session state or added time-to-first-token. `router_overhead_seconds`, validation, byte passthrough and streaming are unchanged.

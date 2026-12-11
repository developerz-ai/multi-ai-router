# Unreleased

### Fixed

- Claude fast mode serves native Claude Code requests from CLI builds other than its pinned one.
  Developers' Claude Code auto-updated to `2.1.345` while the router pins `2.1.341`, and every
  native request fell back to the Agent SDK (`claude_fast_fallback_total{reason="profile"}`, about
  415 in 3 h on 2.90.0). The only field of the native billing header that depends on the client's
  build is its version suffix. The router now recomputes it under that build first: if it matches,
  the request is re-issued under the router's own calibrated `2.1.341` identity, with the suffix
  recomputed for it. If it does not match, the request falls back as before. 2.1.345 was checked
  against the 2.1.341 binary and in 10 live captures: same checksum seed, same suffix algorithm,
  same Stainless and header profile. `SEEDS` lists it so its captures verify. The pin, the SDK
  (`0.3.341`, npm `latest`) and the image are unchanged. Wire record:
  `docs/research/claude-wire.md#native-cli-21345-2026-12-11`.
- A fast-mode turn that falls back to the Agent SDK now resumes its conversation's SDK session.
  Fast mode never resolved a lineage plan, and the fallback forced `fresh`. Each fallback turn
  therefore re-sent the whole transcript as a new session and wrote it to the prompt cache again: 10–17M
  cache-write tokens against 2–3M reads, and 5-hour windows spent about 10× faster. The plan is now
  resolved lazily, only for a turn that falls back: binding read, then resume, fork or fresh. The
  SDK session id is recorded. Direct-HTTP turns read no binding, take no claim and do no Postgres
  I/O. Spec: `docs/idea/claude-fast-mode.md#histories-agents-and-caching`.
- Haiku 5.5 requests with `output_config.format` from current Claude Code clients are served
  natively again. About 96% failed on 2.90.0, because the profile fallback above sent them to the
  Agent SDK, which cannot carry structured output.

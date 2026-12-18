# Unreleased

- Refresh the free model ranking to 2026-12-16 (review date). Verified OpenRouter and Kilo live listings: added `scaledown/toolcall-fast:free`, `scaledown/toolcall:free`, `z-ai/glm-5.3:free`, `z-ai/glm-latest:free`; re-ranked nemotron-3.5-lightning above particle-1; updated NVIDIA catalog confirmation to 2026-12-16. Updated `FREE_RANKING_AS_OF` to 2026-12-16. Added Scaledown preset and updated Requesty, Z.ai, and NVIDIA free presets with newly verified models. Removed unverified `deepseek-v4.1-flash:free` and `mimo-v2.6-flash:free` from gateway-verified ranking (kept as OpenAI-compatible presets).
- Add `router_overhead_by_size_seconds`: the existing router overhead histogram split by a closed, six-value request-size bucket. The production baseline could not tell whether the translate p99 comes from long transcripts or a shared tail on short requests; this bounded, byte-count-only series makes that distinction measurable from the usage drain, with no transcript content, session state or added time-to-first-token. `router_overhead_seconds`, validation, byte passthrough and streaming are unchanged.

### Security

- **`semver` is pinned to `6.3.2`** through a root `overrides` entry, clearing GHSA-rfgr-cjwv-66j6 (MODERATE) in `semver@6.3.1`, which `@babel/core` and `@babel/helper-compilation-targets` resolved at build time. The live `advisory` job was red on every branch and would have blocked the next release's gate. No runtime code path changes. Closes #744.

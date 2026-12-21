# Unreleased

- Claude subscriptions list Opus 5.6 alongside 5.5. The shipped `opus` label follows Claude Code 2.1.354. Fast mode uses the matching Agent SDK 0.3.354 binary.
- Usage telemetry now preserves recognized provider-specific request refusals, such as Groq's
  `groq:unsupported-field`, on the failed attempt and its request terminal when that refusal is
  returned to the caller. Generic upstream `400` responses remain unclassified, distinct from
  local request validation failures. Routing, retries and cost accounting are unchanged.
- The console build uses parse5 8.1.1 to fix GHSA-wp8c-jm64-5g84.

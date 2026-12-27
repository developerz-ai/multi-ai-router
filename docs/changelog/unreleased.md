# Unreleased

- The usage grouping regression now detects repeated per-row scans with counted point reads,
  independent of shared-runner scheduling. It preserves the full 100-row, 400-bucket assertions
  and checks a quadratic negative control instead of taking the best of ten timed runs.

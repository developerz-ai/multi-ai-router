# Unreleased

## Fixed

- **`minimatch` moves to 11.0.25 for GHSA-p9q2-3w37-w9wr** (moderate, CPU time while a pattern is compiled), with the `brace-expansion` 5.1.6 and `@isaacs/nonrecursive-glob-match` 1.1.13 it needs. It is in the tree through Sentry's bundler plugin only and compiles no pattern a client sends.

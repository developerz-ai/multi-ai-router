# Unreleased

## Fixed

- The first `/metrics` scrape now includes zero baselines for usage-loss and other failure counters with known label combinations, even with `METRICS_MAX_SERIES_PER_METRIC=1`. These baselines do not count toward the limit on series created by observations. Once Prometheus has scraped the baseline, an `increase()` alert can detect the first queue drop or write discard.
- `router_request_outcomes_total` counts requests by outcome alone and starts every outcome at zero, preserving first-failure visibility after a baseline scrape even when runtime request labels hit their series ceiling. The observability reference includes failed-share and absent-success alerts over this counter.

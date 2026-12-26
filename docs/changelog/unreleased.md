# Unreleased

## Upgrade notes

- **Migration 0074 removes the legacy usage accounting objects.** The successor to 2.104.0 drops `usage_contributions`, `usage_daily`, their compatibility triggers and functions, and obsolete columns. Retained raw usage, daily totals and `raw_before_day` are preserved.
- **2.104.0 is the supported rollback floor. Do not start 2.103.0 on the new schema.** It still needs the removed objects; the 2.104.0 release notes' rollback guidance applies only before migration 0074.
- **Before this upgrade, fully upgrade every replica to 2.104.0, or stop every 2.103.0 replica.** A rolling upgrade straight from 2.103.0 applies migrations 0073 and 0074 while old replicas may still be draining; their usage writes require the removed `usage_contributions` table.

## Changed

- Retired the usage compatibility schema kept by 2.104.0. Upgrade regressions cover retained figures, migration replay and unchanged 2.104.0 usage operations on the successor schema.

## Fixed

- The first `/metrics` scrape now includes zero baselines for usage-loss and other failure counters with known label combinations, even with `METRICS_MAX_SERIES_PER_METRIC=1`. These baselines do not count toward the limit on series created by observations. Once Prometheus has scraped the baseline, an `increase()` alert can detect the first queue drop or write discard.
- `router_request_outcomes_total` counts requests by outcome alone and starts every outcome at zero, preserving first-failure visibility after a baseline scrape even when runtime request labels hit their series ceiling. The observability reference includes failed-share and absent-success alerts over this counter.

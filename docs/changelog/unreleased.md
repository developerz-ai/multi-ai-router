# Unreleased

## Fixed

- The first `/metrics` scrape now includes zero baselines for usage-loss and other failure counters with known label combinations, even with `METRICS_MAX_SERIES_PER_METRIC=1`. These baselines do not count toward the limit on series created by observations. Once Prometheus has scraped the baseline, an `increase()` alert can detect the first queue drop or write discard.

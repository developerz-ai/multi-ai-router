# Unreleased

## Upgrade notes

- **Migration 0074 removes the legacy usage accounting objects.** The successor to 2.104.0 drops `usage_contributions`, `usage_daily`, their compatibility triggers and functions, and obsolete columns. Retained raw usage, daily totals and `raw_before_day` are preserved.
- **2.104.0 is the supported rollback floor. Do not start 2.103.0 on the new schema.** It still needs the removed objects; the 2.104.0 release notes' rollback guidance applies only before migration 0074.
- **Before this upgrade, fully upgrade every replica to 2.104.0, or stop every 2.103.0 replica.** A rolling upgrade straight from 2.103.0 applies migrations 0073 and 0074 while old replicas may still be draining; their usage writes require the removed `usage_contributions` table.
- **A model that never answers is now skipped.** No migration and nothing to set. A key whose only account for a model is the one that hangs gets a `429` with a `Retry-After` after three silent attempts, where every request used to wait for minutes. A timeout with no response byte no longer cools the whole account.

## Added

- `ROUTING_HUNG_MODEL_AFTER_MS` (default `60000`), `ROUTING_HUNG_MODEL_HOLD_MS` (`120000`) and `ROUTING_HUNG_MODEL_MAX_HOLD_MS` (`900000`): from what wait on a client's hang-up or a gateway's `504` counts as silence, the first hold, and the longest. `0` is refused at boot.

## Changed

- Retired the usage compatibility schema kept by 2.104.0. Upgrade regressions cover retained figures, migration replay and unchanged 2.104.0 usage operations on the successor schema.

## Fixed

- **A model that takes requests and never answers no longer holds up every request.** NVIDIA's free `moonshotai/kimi-k3.1-pro` hung 307 attempts in a week for 861 minutes and answered none. Most ended when the client hung up, which counted as nothing, so the next request asked it again. Now three attempts in a row with no byte (a router deadline, or a client's hang-up or a gateway's `504` after a minute) hold that model off that account for 2 minutes. Then one request tries it, and each further silence doubles the hold, up to 15 minutes. One answer ends it, a quick hang-up never counts, and the account's other models keep serving. Each hold is one `model_hung` warn line. Pinned by `test/integration/hung-model.test.ts`, `test/unit/routing/hung-model.test.ts`, `test/unit/dataplane/health-hung-models.test.ts` and `test/unit/dataplane/hung-attempt.test.ts`.
- The first `/metrics` scrape now includes zero baselines for usage-loss and other failure counters with known label combinations, even with `METRICS_MAX_SERIES_PER_METRIC=1`. These baselines do not count toward the limit on series created by observations. Once Prometheus has scraped the baseline, an `increase()` alert can detect the first queue drop or write discard.
- `router_request_outcomes_total` counts requests by outcome alone and starts every outcome at zero, preserving first-failure visibility after a baseline scrape even when runtime request labels hit their series ceiling. The observability reference includes failed-share and absent-success alerts over this counter.

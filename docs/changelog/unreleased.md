# Unreleased

### Added

- **`GET /v1/models` and `GET /v1/models/:id` carry `billing_classes`** on both shapes: every billing class (`subscription`, `metered`, `free`) among the in-scope accounts that may serve the model, available or cooling down, in spend order. `billing_class` still names only the cheapest, so a model served by a subscription with a metered OpenRouter account behind it read `subscription` alone, and nothing told the user a request could be billed per token. Additive; `billing_class` is unchanged. Spec: `docs/idea/06-protocol-translation.md`. Regression: `apps/api/test/unit/dataplane/models-billing-class.test.ts`, `apps/api/test/integration/dataplane.test.ts`.

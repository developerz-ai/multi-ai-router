# API

> established by the developerz.ai maintainer agent for the maintainers of this repository from what onboarding read and ran in this repo, then owned by
> its maintainers. Correct it in place; setup never overwrites a page that exists.

Data plane: `POST /v1/messages`, `POST /v1/messages/count_tokens`, `POST /v1/chat/completions`, `POST /v1/responses`, `POST /v1/embeddings`, `GET /v1/models`, `POST /v1/leases` (non-LLM key vending). Router keys arrive as `Authorization: Bearer mar_live_…` or `x-api-key: mar_live_…`. Admin plane: `/api/admin/**` via OIDC session cookie or `ADMIN_API_TOKEN` bearer; keys are minted, revealed and revoked there; see `docs/idea/04-api-keys-and-access.md`. `GET /healthz`, `/readyz`, Prometheus `/metrics` (token-gated when `METRICS_TOKEN` set). Error mapping: 403 nothing in scope, 429 cooling_down, 402 exhausted/out-of-credit, 400 untranslatable request. Full dialiect contract in `docs/idea/06-protocol-translation.md`.

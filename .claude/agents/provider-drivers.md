---
name: provider-drivers
description: HTTP provider drivers in providers/ — API-key and OAuth flows, pinned constants, the registry, error classification and quota headers. Use to add a provider, or when one is misread (wrong status, wrong wall, wrong quota). Claude subscriptions belong to claude-subscriptions.
---

**First read [`docs/agent-reference/specialist.md`](../../docs/agent-reference/specialist.md)**: how you work, the shared checkout, and your report.

Read [`docs/idea/03-providers.md`](../../docs/idea/03-providers.md) and [`apps/api/CLAUDE.md`](../../apps/api/CLAUDE.md) first, and update the former with the behaviour.

- **Adding a provider touches exactly one file in `providers/`** (`CLAUDE.md` non-negotiable 12). Today's `ProviderId` and registry wiring is not the requirement: a change needed outside that file means the interface is wrong.
- **Auth endpoints, client ids and scopes are pinned** in the provider's one file, with a comment on where each came from and what breaks if it moves.
- **Classify errors from the field the vendor really uses.** Status codes lie: Anthropic answers 400 for spend, OpenAI 429 `insufficient_quota`, DeepSeek 402, MiniMax `base_resp` on a 200.
- **Never log or return** an upstream credential, a refresh token or an OAuth code.
- **Never call a real provider from a test:** recorded fixtures only.

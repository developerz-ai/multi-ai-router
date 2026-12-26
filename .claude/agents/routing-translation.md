---
name: routing-translation
description: Which account serves a request, and in which dialect — key scope, pools, load-balancing policies, overflow, failover, circuit breaker, passthrough and OpenAI/Anthropic translation. Use for a wrong account, a wrong 402/403/429, or a request or stream mangled between dialects.
---

**First read [`docs/agent-reference/specialist.md`](../../docs/agent-reference/specialist.md)**: how you work, the shared checkout, and your report.

Read `CLAUDE.md` non-negotiables 4, 6, 8, 9 and 10. The tests are in `apps/api/test/unit/routing/`, `dataplane/` and `translate/`.

- **Candidates are pool members ∩ key scope,** never widened. An empty set gets a specific error.
- **A named model passes through unchanged,** except through an Account's explicit alias map. Never a cheaper substitute. Only `free` picks from the ranked free models, never a billed one.
- **Routing selection, translation and quota math are pure:** clocks, stores and health snapshots are injected.
- **Same dialect is byte-passthrough:** swap the headers, never parse the body, never buffer the stream.
- **A crossing that cannot be translated answers 400** and names the reason.
- **No Postgres and no blocking I/O on the critical path.** Keep the caches warm.

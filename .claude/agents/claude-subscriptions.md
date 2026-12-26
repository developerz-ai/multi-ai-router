---
name: claude-subscriptions
description: Claude subscription accounts — the Agent SDK query path, direct HTTP fast mode, the tool allowlist, login and the per-account CLAUDE_CONFIG_DIR. Use for a change or bug in providers/claude-sdk or providers/claude-fast, subscription quota events, or an account stuck in needs_reauth.
---

**First read [`docs/agent-reference/specialist.md`](../../docs/agent-reference/specialist.md)**: how you work, the shared checkout, and your report.

Read `CLAUDE.md` non-negotiables 1, 2 and 13, [`apps/api/CLAUDE.md`](../../apps/api/CLAUDE.md) and [`docs/idea/claude-fast-mode.md`](../../docs/idea/claude-fast-mode.md) before you touch `apps/api/src/providers/claude-fast/` or `claude-sdk/`.

- **The SDK never executes a tool on the host.** Keep the named allowlist, `settingSources: []` and the stripped `ANTHROPIC_*` env. The test that rejects a host tool is a security gate.
- **Login and refresh stay with the SDK/CLI,** inside one Account's `CLAUDE_CONFIG_DIR`. Never read another Account's credentials, or those in `HOME`.
- **Fast mode reads the selected Account's token only under its ownership fence,** and falls back to `query()` when the account is cold, the alias unknown or the profile uncalibrated.
- **Quota signals feed health state.** Out of credit is not `cooling_down`: classify them apart.
- **CLI constants are pinned** with a comment on where each came from, one file per provider.
- **SDK output is re-synthesized** into the Anthropic or OpenAI wire format.
- **No real provider and no real `claude` CLI in a test:** stub at `query()`.

# AI-first scorecard

> This card is the repository's own — established by the developerz.ai maintainer agent for the maintainers of this repository; each onboarding run rewrites the file whole, the latest run wins, and the same card is stored on the platform.

- Run: `run_ed08249603b94aeab10893cbfcc3b02e`
- Computed: 2026-12-08T03:56:40.544Z
- Proof: **proved with gaps** — `bin/check` ran green at head; the head commands that did not are named below.
- Score: 13 of 15 items ok

## `policy` — ok

- .dz/maintainer/maintainer.yml already present, left alone
- .dz/maintainer/reviewer.md established, still the unfilled template

## `brain` — ok

- CLAUDE.md already present, left alone

## `roster` — ok

- .claude/agents/claude-subscriptions.md established
- .claude/agents/provider-drivers.md established
- .claude/agents/routing-translation.md established
- .claude/agents/postgres-migrations.md established

## `skills` — ok

- .claude/skills/verify-change/SKILL.md established
- .claude/skills/database-migrations/SKILL.md established
- .claude/skills/verification-gate/SKILL.md established
- .claude/skills/release-cut/SKILL.md established

## `scripts` — unprovable

- bin/setup already present, left alone
- bin/dev already present, left alone
- bin/check already present, left alone
- bin/stop established
- down: ./bin/stop (bin)
- ./bin/setup at head: red, exit 1 (2.1s)

## `wiring` — ok

- .mcp.json already present, left alone

## `commands` — ok

- .claude/commands already present, left alone

## `access` — gap

- landed 6 of 35 asked: DEVELOPERZ_LIVE_CHECK_API_TARGETS, DEVELOPERZ_LIVE_CHECK_KUBECONFIG, DEVELOPERZ_LIVE_CHECK_SSH_KEY, DEVELOPERZ_LIVE_CHECK_SSH_KNOWN_HOSTS, SENTRY_ACCESS_TOKEN, SENTRY_HOST
- still missing: ENCRYPTION_KEY, ADMIN_OIDC_ISSUER_URL, ADMIN_OIDC_CLIENT_ID, ADMIN_OIDC_REDIRECT_URI, ADMIN_OIDC_ADMIN_EMAIL, ADMIN_OIDC_CLIENT_SECRET, ADMIN_OIDC_REQUIRED_CLAIMS, ADMIN_LOCAL_LOGIN_ALLOW_PUBLIC, ADMIN_API_TOKEN, RECOVERY_REQUEST_WAIT_MS, CLAUDE_FAST_MODE, OAUTH_REFRESH_MIN_DELAY_SEC…

## `layout` — ok

- apps/ and packages/ at the repository root

## `smoke_test` — ok

- apps/web/test/unit/solid-jsx-build.test.ts in the repository
- run by ./bin/check exited 0 at head (234.8s)

## `env_example` — ok

- .env.example already present, left alone

## `agents_md` — ok

- AGENTS.md already present, left alone

## `per_workspace_brains` — ok

- apps/api/CLAUDE.md established
- apps/web/CLAUDE.md established
- packages/core/CLAUDE.md established
- packages/db/CLAUDE.md established

## `docs_readme` — ok

- docs/README.md established

## `gate_proved` — ok

- ./bin/check exited 0 at head (234.8s)

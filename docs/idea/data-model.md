# Data model

> established by the developerz.ai maintainer agent for the maintainers of this repository from what onboarding read and ran in this repo, then owned by
> its maintainers. Correct it in place; setup never overwrites a page that exists.

Authority is the Drizzle schema in `packages/db/src/schema/`; design contract in `docs/idea/02-domain-model.md`. A code-defined Provider has many Accounts (five Claude subs side by side is normal). Accounts belong to Pools (membership carries weight/priority and an optional overflow member). ApiKeys scope to `all`, pools, or an explicit Account list, enforced as an intersection. Sessions bind to Accounts (persisted on the SDK path, hashed on plain HTTP). UsageRecords attach to key, Account and Pool, one per upstream attempt, with tokens, cost, latency and outcome. Adjaxcent tables: AuditEvent, QuotaWindow, ScheduledTaskRun, OauthState; migrations are forward-only in `packages/db/migrations/` and run at boot.

# Documentation

New here? The [README](../README.md) runs the router in a few minutes. To change the code, start with
[CONTRIBUTING](../CONTRIBUTING.md); [`CLAUDE.md`](../CLAUDE.md) has the rules every change is held to.

## Use it

| Page | What it answers |
|---|---|
| [Clients](clients.md) | Settings for Claude Code, Codex, Cursor, OpenCode and others; errors, retries and timeouts |
| [Router keys](KEYS.md) | Handing out, rotating and revoking keys; what a key holder sees when a request fails |
| [Free models](free.md) | What costs nothing, and the order `"model": "free"` tries |

## Run it

| Page | What it answers |
|---|---|
| [Deployment](idea/09-deployment.md) | Starting the stack, every environment variable, retention, proxies, backups, upgrades, sizing, [troubleshooting](idea/09-deployment.md#troubleshooting) |
| [Admin sign-in](idea/13-admin-oidc.md) | Your identity provider, or a local password |
| [Observability](idea/08-observability.md) | Usage, cost, metrics, logs, alerts, the audit log |
| [Security](idea/07-security.md) | What is stored, encryption, the threat model, a hardening checklist |
| [Reporting a vulnerability](../SECURITY.md) | Where to send it, what is in scope |

## How it works, and why

| Page | What it answers |
|---|---|
| [00 Overview](idea/00-overview.md) | What this is, what it will not do, what is built, the console in pictures |
| [01 Architecture](idea/01-architecture.md) | Layers, request path, caches, background work |
| [02 Domain model](idea/02-domain-model.md) | Accounts, pools, keys, sessions, usage records |
| [03 Providers](idea/03-providers.md) | What each provider needs, how its failures are read, adding one |
| [04 API keys and access](idea/04-api-keys-and-access.md) | Key scope, admin API routes, connecting a client by URL |
| [05 Routing and failover](idea/05-routing-and-failover.md) | Policies, cooldowns, recovery, overflow |
| [06 Protocol translation](idea/06-protocol-translation.md) | Passthrough, translation between APIs, and what gets lost |
| [07 Security](idea/07-security.md) | Credentials, encryption, tool execution, threat model |
| [08 Observability](idea/08-observability.md) | What is measured and where it is stored |
| [09 Deployment](idea/09-deployment.md) | The operator's reference |
| [10 Roadmap](idea/10-roadmap.md) | What shipped, what is deferred, and why |
| [11 Claude Agent SDK](idea/11-anthropic-agent-sdk.md) | The SDK path for Claude subscriptions |
| [Claude fast mode](idea/claude-fast-mode.md) | The default path for Claude subscriptions, and its fallback |
| [12 Public hygiene](idea/12-public-hygiene.md) | The decision about a credential left in git history |
| [13 Admin OIDC](idea/13-admin-oidc.md) | The admin sign-in design |
| [14 Key vending](idea/14-key-vending.md) | Leasing non-LLM API keys to apps |

## Work on it

| Page | What it answers |
|---|---|
| [More commands](agent-reference/commands.md) | Bench, smoke, release, admin and trace scripts |
| [Reusable code](reusable-code.md) | Shared helpers to use before writing a new one |
| [Standards](standards/README.md) | Rules that need a page of their own |
| [Releasing](RELEASING.md) | Cutting and rolling out a version |
| [Specialist agents](agent-reference/specialist.md) | The rules every agent in `.claude/agents` follows |
| [/feature hive](agent-reference/feature-hive.md) | How `/feature` splits work across agents |
| [Plans](plans/README.md) | Execution plans and their layout |
| [`research/`](research/) | Captured client and provider behavior |
| [`audits/`](audits/) | Dated audit reports, kept as written |
| [Changelog](../CHANGELOG.md) | One file per release under [`changelog/`](changelog/) |

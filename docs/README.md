# Documentation

Start with the [README](../README.md) to run the router, [CONTRIBUTING](../CONTRIBUTING.md) to change it, and [`CLAUDE.md`](../CLAUDE.md) for the rules every change is held to.

## Running it

| Page | What it answers |
|---|---|
| [Deployment](idea/09-deployment.md) | Compose, every environment variable, retention, sizing, backups, upgrades, troubleshooting |
| [Admin sign-in](idea/13-admin-oidc.md) | OIDC and the local password |
| [Clients](clients.md) | Pointing Claude Code, Codex, OpenCode and others at the router |
| [Router keys](KEYS.md) | Minting, finding, rotating and revoking keys |
| [More commands](agent-reference/commands.md) | Bench, smoke, release, admin and trace scripts |
| [/feature hive](agent-reference/feature-hive.md) | How `/feature` splits work across agents |
| [Free models](free.md) | What costs nothing, and the order `"model": "free"` tries |
| [Observability](idea/08-observability.md) | Metrics, alerts, logs, usage, audit events |

## How it works, and why

| Page | What it answers |
|---|---|
| [00 Overview](idea/00-overview.md) | What this is, who it is for, what it will not do |
| [01 Architecture](idea/01-architecture.md) | Layers, request path, caches, background work |
| [02 Domain model](idea/02-domain-model.md) | Accounts, pools, keys, sessions, usage records |
| [03 Providers](idea/03-providers.md) | What each provider needs and how its failures are read |
| [04 API keys and access](idea/04-api-keys-and-access.md) | Key scope, routes, refusals |
| [05 Routing and failover](idea/05-routing-and-failover.md) | Policies, cooldowns, recovery, overflow |
| [06 Protocol translation](idea/06-protocol-translation.md) | Passthrough, cross-dialect conversion and its lossy edges |
| [07 Security](idea/07-security.md) | Credentials, encryption, tool execution, threat model |
| [08 Observability](idea/08-observability.md) | What is measured and where it is stored |
| [09 Deployment](idea/09-deployment.md) | The operator's reference |
| [10 Roadmap](idea/10-roadmap.md) | What shipped, what is deferred, and why |
| [11 Claude Agent SDK](idea/11-anthropic-agent-sdk.md) | The SDK path for Claude subscriptions |
| [Claude fast mode](idea/claude-fast-mode.md) | The default path for Claude subscriptions, and its fallback |
| [12 Public hygiene](idea/12-public-hygiene.md) | The decision about a credential left in git history |
| [13 Admin OIDC](idea/13-admin-oidc.md) | The admin sign-in design |
| [14 Key vending](idea/14-key-vending.md) | Leasing non-LLM API keys to apps |

## Working on it

| Page | What it answers |
|---|---|
| [Standards](standards/README.md) | Rules that need a page of their own |
| [Reusable code](reusable-code.md) | Shared helpers to use before writing a new one |
| [Releasing](RELEASING.md) | Cutting and rolling out a version |
| [Plans](plans/README.md) | Execution plans and their layout |
| [`research/`](research/) | Captured client and provider behavior |
| [`audits/`](audits/) | Dated audit reports, kept as written |
| [Changelog](../CHANGELOG.md) | One file per release under [`changelog/`](changelog/) |

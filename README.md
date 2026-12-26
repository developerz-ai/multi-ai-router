<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/logo-light.svg">
    <img alt="multi-ai-router" src="docs/assets/logo-light.svg" width="440">
  </picture>
</h1>

<p align="center"><strong>A server you host that puts all your AI subscriptions and API keys behind one address.</strong></p>

<p align="center">
  <a href="https://github.com/developerz-ai/multi-ai-router/actions/workflows/ci.yml?query=branch%3Amain"><img alt="CI on main" src="https://img.shields.io/github/actions/workflow/status/developerz-ai/multi-ai-router/ci.yml?branch=main&label=CI"></a>
  <a href="https://github.com/developerz-ai/multi-ai-router/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/developerz-ai/multi-ai-router?sort=semver"></a>
  <a href="https://github.com/developerz-ai/multi-ai-router/pkgs/container/multi-ai-router"><img alt="Container image on ghcr.io" src="https://img.shields.io/badge/image-ghcr.io-2496ED?logo=docker&logoColor=white"></a>
  <a href=".bun-version"><img alt="Bun version" src="https://img.shields.io/badge/dynamic/regex?url=https%3A%2F%2Fraw.githubusercontent.com%2Fdeveloperz-ai%2Fmulti-ai-router%2Fmain%2F.bun-version&search=.%2B&label=Bun&logo=bun"></a>
  <a href="docker-compose.yml"><img alt="PostgreSQL version" src="https://img.shields.io/badge/dynamic/regex?url=https%3A%2F%2Fraw.githubusercontent.com%2Fdeveloperz-ai%2Fmulti-ai-router%2Fmain%2Fdocker-compose.yml&search=image%3A%20postgres%3A(%5B%5Cd.%5D%2B)&replace=%241&label=PostgreSQL&logo=postgresql&logoColor=white"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/github/license/developerz-ai/multi-ai-router"></a>
</p>

You pay for a few Claude plans, a ChatGPT plan and some API keys. Each one is logged in on one machine,
stops at its own limit, and shows its usage in its own place. Add them all to this router instead. Your
team's tools and agents then use one URL, each with its own key. When an account hits its limit, the next
one answers. The real logins stay on your server.

```
Claude Code · Codex · Cursor · your agents · any OpenAI or Anthropic client
        │   one URL, one key per person or agent
        ▼
  multi-ai-router      picks an account, adds the real credential, counts usage
        │
        ▼
Claude plans · ChatGPT plans · Anthropic · OpenAI · OpenRouter · z.ai · Ollama · …
```

<p align="center">
  <img alt="Console overview with demo data: 19% of Claude capacity left, three accounts that need a person, and a timeline of when each subscription's limits reset" src="docs/assets/screenshots/overview.png" width="900">
</p>

More screens, all with demo data: [the console in pictures](docs/idea/00-overview.md#the-console-in-pictures).

## Quick start

You need Docker with Compose 2.24 or newer.

```bash
mkdir multi-ai-router && cd multi-ai-router
curl -fsSLO https://raw.githubusercontent.com/developerz-ai/multi-ai-router/main/docker-compose.yml
(umask 077 && echo "ENCRYPTION_KEY=$(openssl rand -base64 32)" > .env)

# asks for a console password, twice (12 characters or more)
docker compose run --rm --entrypoint bun router run dist/api/admin.js set-password
docker compose up -d
```

Open <http://localhost:8080> and sign in. The first page has three steps:

1. **Add account**, once per plan or API key. For a Claude plan, open the link and paste back the code. For
   a ChatGPT plan, enter the code it shows on OpenAI's page.
2. **New pool** with those accounts in it.
3. **Mint key** for the pool. The console then shows the settings for your tool, filled in.

Nothing to connect yet? In step 1, add **Kilo Gateway** and leave its credential empty. It serves free models
without an account, and may train on what you send. With the key from step 3, ask for the model `free`:

```bash
curl http://localhost:8080/v1/chat/completions \
  -H "Authorization: Bearer mar_live_…" -H "content-type: application/json" \
  -d '{"model": "free", "messages": [{"role": "user", "content": "Say hi."}]}'
```

Keep `.env` safe. Without `ENCRYPTION_KEY`, the stored credentials cannot be read again. The port is open
on this machine only. To serve a team, put HTTPS in front and use your identity provider for the console:
[deployment](docs/idea/09-deployment.md) and [admin sign-in](docs/idea/13-admin-oidc.md).

## What it does

| | |
|---|---|
| **Pools accounts** | Any number of accounts per provider. [Seven policies](docs/idea/05-routing-and-failover.md#comparison) choose the account; the default keeps a conversation on one account, so its prompt cache stays warm |
| **Fails over** | On a rate limit, an empty balance, a server error or a dropped connection, the next account gets the request, as long as no part of the answer was sent yet |
| **Speaks both APIs** | `/v1/messages`, `/v1/chat/completions`, `/v1/responses`, `/v1/embeddings` and `/v1/models`. An API-key account that speaks the client's API gets the request as it was sent. For any other, the router translates, and [what gets lost](docs/idea/06-protocol-translation.md#known-lossy-edges) is documented. Embeddings are not translated |
| **Keeps your model** | You get the model you asked for. The router never swaps in another one; only an alias you set can rename it. Ask for `free` and it picks a free one |
| **Issues keys** | One named key per person or agent, with its own accounts, rate limit and expiry date. Show it again or revoke it at any time |
| **Counts usage** | Requests, tokens, latency, errors and estimated cost, per key, account, pool and model |
| **Shows limits** | When each account comes back, and which ones need you: a login that expired, a balance to top up |

It is not a model picker, a response cache, an agent framework or a multi-tenant service. There is one
admin and no user accounts. [More on scope](docs/idea/00-overview.md#non-goals).

| Connect | Providers |
|---|---|
| By login | Claude Max and Pro, ChatGPT (Codex), OpenCode Console |
| By API key | Anthropic, OpenAI, OpenRouter, Google Gemini, z.ai, Kimi, MiniMax, Groq, DeepSeek, xAI, Mistral, Together, Cerebras, NVIDIA NIM, OpenCode Go |
| No key needed | Kilo Gateway, Ollama |
| Anything else | Any endpoint that speaks the OpenAI or the Anthropic API |

[Provider details](docs/idea/03-providers.md) · [free models](docs/free.md) ·
[leasing other API keys to your apps](docs/idea/14-key-vending.md)

## Point your tools at it

**Claude Code**, and other tools that read Anthropic's variables:

```bash
export ANTHROPIC_BASE_URL="http://localhost:8080"
export ANTHROPIC_AUTH_TOKEN="mar_live_…"
claude
```

**Codex**, in `~/.codex/config.toml`, with the key in `MULTI_AI_ROUTER_KEY`:

```toml
model_provider = "multi-ai-router"

[model_providers.multi-ai-router]
name = "Multi AI Router"
base_url = "http://localhost:8080/v1"
env_key = "MULTI_AI_ROUTER_KEY"
wire_api = "responses"
```

**OpenAI SDK**, and anything else with a base URL setting:

```python
client = OpenAI(base_url="http://localhost:8080/v1", api_key="mar_live_…")
```

Cursor, OpenCode, Cline, Aider, LangChain, LiteLLM, and how to handle errors and retries:
[docs/clients.md](docs/clients.md). Handing out and revoking keys: [docs/KEYS.md](docs/KEYS.md).

## Security and privacy

**The router stores counters, credentials and configuration. It never stores prompts or answers.** A usage
row holds ids, the model name, token counts, cost, timings and status. Per-request rows expire; daily counters
remain ([retention](docs/idea/09-deployment.md#cleanups--retention)). Two things outside the database can
hold conversation text:

- **Claude's own transcripts.** Claude plans are normally called directly over HTTPS, which writes nothing.
  When the router has to use Anthropic's Agent SDK instead, the `claude` CLI writes that conversation to
  the `claude-config` volume. The router deletes it about 24 hours after its last turn. The arm64 image
  always uses the SDK. With `CLAUDE_FAST_ONLY=true` no client request does; that needs the amd64 image.
- **Error lines in the log.** Prompts and answers are not logged. When a provider refuses a request, the log
  quotes the start of its error message, 200 characters by default, and a provider can repeat your text there.

Provider credentials and router keys are encrypted in the database with AES-256-GCM. A Claude login is the
exception: the `claude` CLI keeps it as a plain file in the `claude-config` volume, so protect that volume
like a password. No API returns a provider login or a model provider's key. Tools the model calls run on the
client, never on the router.

[Security model](docs/idea/07-security.md) · [report a vulnerability](SECURITY.md)

> Claude plans over direct HTTPS and ChatGPT plans rely on how the official clients behave, so a change at the
> provider can break them. Check your provider's terms on shared and programmatic use.

## Working on it

Use the Bun version in [`.bun-version`](.bun-version): CI and the image run that exact one, and the scripts
refuse another. `bin/setup` prepares a clone, `bin/dev` runs it, and `bin/check` is the gate to run before a
commit. If something does not run, `bin/doctor` says what is wrong and how to fix it. Start with
[CONTRIBUTING.md](CONTRIBUTING.md); the design is in [docs/idea](docs/README.md).

CI runs these gates: lint, typecheck, test, build, image, ui-geometry and advisory. A merge needs all of them
but advisory, which holds a release instead, and an approving review. The bench job is a report: it
measures the time the router adds, with a budget of 5 ms at p99.

## More

[All documentation](docs/README.md) · [troubleshooting](docs/idea/09-deployment.md#troubleshooting) ·
[changelog](CHANGELOG.md) · [releases](https://github.com/developerz-ai/multi-ai-router/releases)

Maintained by [developerz.ai](https://developerz.ai). [MIT license](LICENSE).

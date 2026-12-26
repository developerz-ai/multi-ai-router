# Security policy

## Supported versions

| Version | Supported |
|---|---|
| The [latest release](https://github.com/developerz-ai/multi-ai-router/releases/latest) | Yes |
| Anything older | No. Update first, then report what is still there |

There are no maintenance branches. A fix lands on `main` and ships in the next `v*` release; a fix for a
published advisory rated high or critical gets a release of its own.

## Report a vulnerability

**Report in private, through GitHub:
[Report a vulnerability](https://github.com/developerz-ai/multi-ai-router/security/advisories/new).**
Do not open a public issue. The report is visible only to you and the maintainers until a fix is out.

Please include:

- the version (`GET /healthz` shows it) or the commit;
- the steps to reproduce it;
- what an attacker gains. The [threat model](docs/idea/07-security.md#threat-model) and the
  [blast radius](docs/idea/07-security.md#blast-radius) table list the cases we already plan for.

Leave out real keys, tokens and prompts.

## What to expect

- An acknowledgement within **3 business days**.
- A first assessment and a severity within **7 days** after that.
- A date for the fix once it is assessed. Leaked credentials and tools running on the router host come
  before all other work.

There is no bug bounty.

## In scope

The code in this repository and the published image. For example:

- a router key that reaches an account, an admin route or another key's data outside its scope;
- an upstream credential, a refresh token or a router key in a response, a log line or an error, except where
  the [security model](docs/idea/07-security.md) says so;
- prompt or answer text stored or logged beyond
  [the documented exceptions](docs/idea/07-security.md#what-is-stored-and-what-is-not);
- a request that makes the Agent SDK run a tool on the router host;
- a way around the console sign-in: OIDC, PKCE, ID-token checks, the email, subject or claim rules, the local
  password, sessions or CSRF.

## Out of scope

- Setups that skip the [hardening checklist](docs/idea/07-security.md#hardening-checklist): no HTTPS, a
  misconfigured identity provider, a lost `ENCRYPTION_KEY`. A console on the internet behind OIDC is a
  supported setup, so its exposure alone is not a finding.
- Bugs at Anthropic, OpenAI or another provider. Report those to them.
- Social engineering, physical access, and attacks that start from control of the host.

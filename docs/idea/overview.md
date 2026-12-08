# Overview

> established by the developerz.ai maintainer agent for the maintainers of this repository from what onboarding read and ran in this repo, then owned by
> its maintainers. Correct it in place; setup never overwrites a page that exists.

Self-hosted router between AI tools and paid AI accounts. Two ingress dialects (Anthropic Messages, OpenAI Chat Completions/Responses) at one address; clients point at `/v1/**` with a router-issued `mar_live_…` key, the router selects an Account from the presenting key's Pool, injects the upstream credential and records usage. Pooling several Accounts of the same Provider is the product; named model requests pass through unchanged except for an Account's explicit alias map; the special name `free` selects from a ranked list of free models, never a billed model. Spec and non-goals: `docs/idea/00-overview.md`; shipped capabilities: `README.md#-status`.

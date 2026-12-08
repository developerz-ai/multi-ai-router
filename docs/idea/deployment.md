# Deployment

> established by the developerz.ai maintainer agent for the maintainers of this repository from what onboarding read and ran in this repo, then owned by
> its maintainers. Correct it in place; setup never overwrites a page that exists.

`bin/setup` prepares a checkout (frozen `bun install --frozen-lockfile`, native CLI ownership guardian, dev Postgres via `docker-compose.dev.yml` on `DEV_DB_PORT` default 5433, migrations, `.env` with generated `ENCRYPTION_KEY` and `DATABASE_URL`); `bin/dev` runs API on 8080 and Vite on 5173; `bin/check` is the offline gate. Production: `cp .env.example .env`, set OIDC (or `bin/admin set-password`) and `ENCRYPTION_KEY`, then `docker compose up -d`; router serves the built console and API at one origin. Compose requires v2.24+. Migrations run at boot and fail loudly. One admin sign-in method or the other must exist; local password on a non-loopback `PUBLIC_URL` needs `ADMIN_LOCAL_LOGIN_ALLOW_PUBLIC`. CI runs lint, typecheck, test with Postgres 18, advisory (network), ui-geometry (Chromium), bench (report), image, and release on `v*` tags only. Full matrix: `docs/idea/09-deployment.md`, workflow `.github/workflows/ci.yml`.

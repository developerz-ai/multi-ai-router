# Unreleased

- **`bin/setup` no longer dies when another service holds the dev database's default port 5433.** It observes the listener, selects the next free loopback port, and records `DEV_DB_PORT` and a matching `DATABASE_URL` in `.env` before starting the container, so `bin/check` runs its database-backed stages instead of skipping them. An explicit `DEV_DB_PORT` still wins; a free 5433 is unchanged; the occupying service is never stopped or rebound.

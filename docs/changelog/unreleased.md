# Unreleased

## Tooling

- `bin/test` runs three workers for every two cores, at most six, because most of the suite's time is spent waiting. `ROUTER_TEST_WORKERS=N` still sets the number.
- CI's Postgres keeps its data in RAM, and a pull request that cannot reach the PostgreSQL upgrade scripts skips the two tests that run them against real servers. `main` always runs both. The `test` check takes about half as long.

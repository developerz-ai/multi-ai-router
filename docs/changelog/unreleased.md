# Unreleased

- Bundle and develop against PostgreSQL 19.0, pinned by version and digest in both compose files. CI still uses PostgreSQL 18 pending a separate workflow update. The database now lives on fresh `postgres-data-19` and `dev-postgres-data-19` volumes mounted at `/var/lib/postgresql`. Existing 18 data is moved with `bin/pg-upgrade-18-to-19`, or `bin/pg-upgrade-18-to-19 --dev` for development. The helpers refuse to overwrite a populated target or a completed migration; an interrupted restore containing objects requires manual inspection before retrying.

# Unreleased

- Bundle and develop against PostgreSQL 19.0, pinned by version and digest in both compose files and CI. The database now lives on fresh `postgres-data-19` and `dev-postgres-data-19` volumes mounted at `/var/lib/postgresql`. Existing 18 data is moved with `bin/pg-upgrade-18-to-19`, which dumps the `postgres-data-18` volume and restores it into `postgres-data-19` with the newer image's data-directory layout. Closes #722.

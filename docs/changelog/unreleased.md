# Unreleased

### Fixed

- Dependency advisory gate: `cross-spawn` pin 7.1.0 → 7.1.1 for GHSA-w3gc-668g-rf8f and `minimatch` pin 11.0.8 → 11.0.10 for GHSA-3924-r96c-gp9w, both root `package.json` overrides with the resolutions in `bun.lock`. The unchanged `bin/advisory` gate now assesses the updated lockfile as clean: `status: clean`, 0 findings, exit 0.


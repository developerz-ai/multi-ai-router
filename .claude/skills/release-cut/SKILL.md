---
description: Move the version, verify the tag and cut a release through CI. Use for release, version bump, tag, changelog, verify-version, release gate.
applies: [typescript, javascript, bun]
---

> House skill — established by the developerz.ai maintainer agent for the maintainers of this repository from this repo's own evidence, then owned by its maintainers. Correct it in place; setup never overwrites a skill that exists.

1. Read docs/idea/10-roadmap.md and docs/changelog/unreleased.md; releases are weekly and decided by the Monday release-due checkup (.dz/schedules/release-due.md). 2. In the release PR, run `bin/bump X.Y.Z` once: moves source, manifests, bun.lock and image label, renames docs/changelog/unreleased.md to X.Y.Z.md, and updates the CHANGELOG.md index line and footer link. 3. Prove it with `bin/check`, then `bin/verify-version` (tree agrees on one version) and `bin/release-gate <sha>` (commit on main with required checks passed). 4. Tag `vX.Y.Z` and push it: `release.yml` re-runs `bin/verify-version vX.Y.Z` and publishes images only on a v* tag; pushes to main publish nothing. 5. `bin/bump --print-pin` prints the published tag@sha256:... for deployment pins. Do not bump or tag in feature PRs.

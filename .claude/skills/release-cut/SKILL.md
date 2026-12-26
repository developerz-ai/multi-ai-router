---
description: Cut a release — move the version, open the release PR, tag the merged commit, confirm the image. Use only for a Release due issue or when the owner asks for a release, and when bin/bump, bin/verify-version or the release gate refuses. Never for a feature PR.
applies: [typescript, javascript, bun]
---

[`docs/RELEASING.md`](../../../docs/RELEASING.md) has the reasons. Releases are weekly: the Monday checkup (`.dz/schedules/release-due.md`)
files the **Release due** issue.

1. **Pick the digit** from `docs/changelog/unreleased.md`: anything added is a minor, the rest a patch.
2. **On a release branch, run `bin/bump X.Y.Z` once.** It moves the version everywhere, turns `unreleased.md` into
   `docs/changelog/X.Y.Z.md` and indexes it. Then `bin/verify-version` and `bin/check`.
3. **Merge that pull request** through the normal checks.
4. **Tag the merged commit on `main`:** `git tag -a vX.Y.Z -m vX.Y.Z && git push origin vX.Y.Z`. Do not wait for CI:
   `release.yml` does, then checks the version and that it was never published. Only a `v*` tag publishes.
5. **Confirm** the workflow finished and the image pulls.
6. **Roll the deployments:** `bin/bump --print-pin` prints the `tag@sha256:…` to pin (`docs/RELEASING.md` section 6).

A bad release is fixed by the next patch, never by moving a tag.

# Releasing

Multi AI Router ships as a multi-arch container image
(`ghcr.io/developerz-ai/multi-ai-router`), built and published only when a
`v*` tag is pushed. Pushes to `main` run the CI quality gate and publish
nothing — a release is a deliberate, separate act.

## 1. Bump versions

`packages/core/src/version.ts` holds the `VERSION` constant — the string
surfaced at `/healthz`, in the `router_build_info` metric, the boot log, the
admin settings endpoint, and the console footer. Every workspace
`package.json` restates it, and all of them must move together:

- `packages/core/src/version.ts` — **the source**
- `package.json` (root)
- `apps/api/package.json`
- `apps/web/package.json`
- `packages/core/package.json`
- `packages/db/package.json`
- `Dockerfile` — the `org.opencontainers.image.version` label, which is what
  `docker inspect` answers without running the container

`bun.lock` restates the workspace versions too. One command moves all of them, opens the
changelog section (§2) and runs the check:

```sh
bin/bump 1.0.0              # every file above, bun.lock, docs/changelog/1.0.0.md + its index line and footer link
bin/verify-version          # (bin/bump already ran it) the tree agrees with itself
bin/verify-version v1.0.0   # …and the tag you are about to push names it
```

`bin/bump` writes no changelog prose, commits nothing and tags nothing.
It refuses absolute workspace patterns and any `..` component before discovery.
Concurrent bumps take a lock in the git metadata directory: `.git/.bump-lock`
in a normal checkout, `<main>/.git/worktrees/<name>/.bump-lock` in a linked worktree,
relative to the main checkout. A missing or symlinked `.git`, or metadata Git cannot
resolve for this checkout, falls back to `.bump-lock` in the checkout root, where it
can appear untracked. The
lock is held from the initial version read through
writeback: the loser is refused,
and can never overwrite the winner's changelog entry from a stale version read.
If TERM or INT arrives during writeback, every file touched by the bump is
restored to its pre-bump bytes and the new `docs/changelog/X.Y.Z.md` is removed,
leaving no partial version update. The trap releases the kernel flock on exit,
while the flock lock file persists to keep its inode
stable. On systems without flock, an interrupted process may leave a `lock.d`
token after SIGKILL; remove it only after confirming no bump is running.

`bin/check` catches a mismatch too (a drift test in `packages/core` walks the
workspace globs), and `release.yml` runs `bin/verify-version` against the tag
before it builds a single layer — so a tag that does not name the version the
code reports fails the release instead of publishing an image that lies about
what it is.

## 2. Update the changelog

`CHANGELOG.md` is an index: each release's entries live in their own file,
`docs/changelog/X.Y.Z.md`, opening with `# X.Y.Z — YYYY-MM-DD`, and every PR writes its entries to
`docs/changelog/unreleased.md`. `bin/bump` moves unreleased.md's body into
`docs/changelog/X.Y.Z.md` under that dated heading, leaves unreleased.md as its bare
`# Unreleased` title, lists the new file in `CHANGELOG.md` directly below
`- [Unreleased](docs/changelog/unreleased.md)` as
`- [X.Y.Z](docs/changelog/X.Y.Z.md) — YYYY-MM-DD · [vX.Y.Z][X.Y.Z]`, and appends the footer link. By
hand, do the same. Rows for releases cut before the split end in an `<a id="…"></a>` carrying
the old heading's GitHub fragment, so links to `CHANGELOG.md#…` still land; new rows need none.
`bin/bump` checks the changelog before writing any file, so a refusal leaves the tree untouched.
Follow [Keep a Changelog](https://keepachangelog.com/):
group entries under `Added` / `Changed` / `Fixed` / `Documentation` as
applicable. Pull the entries from the merged PRs since the last tag —
`git log --oneline <last-tag>..HEAD` and `gh pr list --state merged` are
the sources of truth, not memory.

The new version's link reference goes at the bottom of `CHANGELOG.md`
(`[X.Y.Z]: https://github.com/developerz-ai/multi-ai-router/releases/tag/vX.Y.Z`),
in ascending order after the previous last link. Ascending means full semver
precedence: a pre-release sorts before the release it precedes, so an rc
re-spin's links read `X.Y.Z-rc.1`, `X.Y.Z-rc.2`, …, `X.Y.Z` — rc sections do
enter the changelog, and the gate accepts them (#267). The link is not
decoration: `bin/verify-version` refuses a tree whose index does not list the version the code
reports, lists a file that is missing, listed twice or opens with another version, leaves a file in
`docs/changelog/` unlisted, or has no `docs/changelog/unreleased.md` opening with `# Unreleased`; it
refuses releases since 2.25.0 that lack their footer link, a row that does not show its footer link
as `[vX.Y.Z][X.Y.Z]` (or shows one with no definition), index rows not running Unreleased first and then
newest to oldest, and links that do not ascend — the 2.37.0–2.37.4 links
shipped missing once (#265), and this is what catches a repeat. It also refuses a
footer link whose release was never tagged: it reads the tags from `origin`, so it
needs the network, and failing to list them is a refusal (the test suite's run against
this repository sets `VERIFY_VERSION_OFFLINE=1` to skip that one check out loud, so
`bin/check` stays offline; `release.yml` never sets it). The version being released
is exempt, because its tag does not exist yet when you run the gate by hand. A
version superseded before its tag was cut keeps its file, and its index line says so,
`- [X.Y.Z](docs/changelog/X.Y.Z.md) — date (never tagged; first released in [vA.B.C](…))`, with no
footer link (#399).

## 3. Verify the gate is green

```sh
bin/check   # lint + typecheck + full test suite + build — the offline CI jobs, in order
bin/bench   # confirm the overhead budget hasn't regressed (non-blocking in CI, but check it here)
```

`bin/check` covers the jobs CI can run offline — lint, typecheck, test, build. CI runs three more
that it cannot: `ui-geometry` (headless Chromium against the built SPA, which needs a browser),
`image` (the release Dockerfile built for amd64 and never pushed, which needs Docker) and
`advisory` (the live OSV.dev dependency assessment, which needs the network). A green `bin/check`
is not a stand-in for them.

Branch protection on `main` requires `lint`, `typecheck`, `test`, `build`, `ui-geometry`, `image`
and `bench` (a report: the job is `continue-on-error`, though a red `bench` check can still hold a
merge until it is re-run green). `advisory` is deliberately not required for
a merge — a newly published advisory would otherwise block every unrelated PR — but it colours
`main`, and the release gate (§5) requires it, together with `image`, on the tagged commit.

Commit the version bump and changelog as their own PR, merge it to `main`
through the normal review flow — no direct pushes to `main`, no skipped
review for a release commit.

## 4. Tag and push

Once the version-bump PR is merged. Tag the merged commit on `main` — the release gate refuses
anything else — and you need not wait for `main`'s CI to finish: the gate waits for it.

```sh
git checkout main
git pull
git tag -a v1.0.0 -m "v1.0.0"
git push origin v1.0.0
```

Use an annotated tag (`-a`), matching semver, prefixed with `v`. A tag
containing a hyphen (`v1.0.0-rc.1`) is treated as a pre-release: the image
build still runs, but the `latest` tag is suppressed and the GitHub Release
is marked pre-release.

A version is published once. If `ghcr.io/…:X.Y.Z` already exists the gate fails; never delete and
re-push a tag to "fix" a release — cut the next patch.

## 5. What `release.yml` does from here

Pushing the tag triggers `.github/workflows/release.yml`, unattended:

1. **gate** — nothing is built until it passes. `bin/verify-version` (the tag
   names the version the tree reports); `bin/release-gate` (the commit is on
   `main`, and `lint`, `typecheck`, `test`, `build`, `ui-geometry`, `advisory`
   and `image` all concluded `success` on that exact commit — waiting up to
   `RELEASE_GATE_TIMEOUT_SECONDS`, 30 min, for runs still in flight, failing on
   any other conclusion); the version is not already in the registry; and
   whether this is the highest stable version, which decides `latest`.
2. **build** — native per-arch image build (`linux/amd64`, `linux/arm64`),
   each pushed to `ghcr.io` by digest. Reads the amd64 `tools` stage `main`'s
   `image` job caches; it writes none (a cache saved under a tag ref is
   invisible to every later tag).
3. **merge** — the two digests are combined into one multi-arch manifest
   list, tagged `X.Y.Z` and `X.Y`, plus `latest` only when this is the highest
   stable version — a patch on an older line cut after a newer release never
   moves `latest` backwards across a forward-only migration. The manifest list
   then gets a Sigstore-signed build-provenance attestation bound to this
   workflow's identity.
4. **github_release** — a GitHub Release is created against the tag, with
   auto-generated notes from the merged PRs since the previous tag, plus the
   `docker pull` line for the image; marked "Latest" by the same rule as the
   `latest` tag.

If the gate times out because `main`'s CI was slow, re-run the workflow once it
finishes. If a check failed, fix `main` and cut the next patch.

Nothing here is manual or ad hoc — if a step needs to change, it changes in
`release.yml`, not in a one-off command run by hand.

## 6. After the tag

- Confirm the release is visible: https://github.com/developerz-ai/multi-ai-router/releases
- Confirm the image pulls:
  `docker pull ghcr.io/developerz-ai/multi-ai-router:X.Y.Z`
- Confirm `docker compose up -d` against the freshly tagged image boots
  clean (migrations run at boot, healthcheck gates the router) — this is the
  same path a new operator takes from `README.md`.
- Confirm the image can explain itself without being run:

  ```sh
  docker buildx imagetools inspect --format '{{json .Manifest.Annotations}}' \
    ghcr.io/developerz-ai/multi-ai-router:X.Y.Z
  ```

  `org.opencontainers.image.version` must be `X.Y.Z` and
  `org.opencontainers.image.revision` the tagged commit's sha — the same sha
  `router_build_info{revision}` reports from inside.
- Confirm the provenance is signed by this repository's release workflow:

  ```sh
  gh attestation verify oci://ghcr.io/developerz-ai/multi-ai-router:X.Y.Z \
    --repo developerz-ai/multi-ai-router
  ```

- **Roll the deployments — a release is not done until they run it.** Nothing
  automates this. `bin/bump --print-pin` (or `bin/bump --print-pin X.Y.Z`) prints the published
  manifest-list pin, `ghcr.io/developerz-ai/multi-ai-router:X.Y.Z@sha256:…`, once `release.yml`
  has pushed it. Open an image-pin PR in every deployment repository that pins
  the router (the `ghcr.io/developerz-ai/multi-ai-router:X.Y.Z` image line in its
  deployment manifest; the operator keeps the list of those repositories, and this
  public document does not name them), update each stack README's "deployed" version in the same PR, and link the
  PRs from the GitHub Release. After they sync, confirm the pod reports the
  version: `curl -s https://<router>/healthz` → `"version":"X.Y.Z"`.

## Moving the base image pin

The `Dockerfile` pins `oven/bun` by **version and index digest** on both
stages, and `.github/workflows/ci.yml` pins `BUN_VERSION` to the same version.
The developer pin in `.bun-version` matches both; `bin/setup` and `bin/check`
refuse another version before installing dependencies or checking the database.
That is what makes the image run the bun the suite was tested on, and what
makes a rebuild of an old tag reproduce the old image rather than whatever
`:1` resolves to today.

Move the runtime pins together in one commit:

```sh
docker buildx imagetools inspect oven/bun:X.Y.Z        # copy the top-level Digest:
docker buildx imagetools inspect oven/bun:X.Y.Z-slim   # …and this one
```

Use the **top-level** `Digest:` (the manifest list), never a per-arch entry: a
per-arch digest resolves on one release runner and fails on the other. Then
update both `FROM` versions and digests plus their `bun --version` assertions,
`BUN_VERSION` in `ci.yml`, `.bun-version`, and `engines.bun` in the root
`package.json` if the supported floor moves. Select the new Bun binary in `PATH`
before running `bin/check`; the gate fails until all runtime pins agree
(`apps/api/test/integration/image-pins.test.ts`), and the build itself fails if
a digest turns out to name a bun other than the tag beside it.

## Updating delivery dependencies

Workflow actions are pinned to release commit SHAs with version comments. Resolve a new
release's tag to its commit, inspect its action manifest and migration notes, then update
all occurrences together. The actions use Node 24 on GitHub-hosted Ubuntu runners.
Artifact upload and download move together: keep `archive: true` on digest uploads and
`digest-mismatch: error` on downloads so the manifest merge receives the same named files.

The Dockerfile frontend and PostgreSQL images also carry version and index digest pins.
CI's service container and both Compose files pin the same PostgreSQL build, tag and digest
(`image-pins.test.ts` fails when the three disagree), on a fresh per-major volume (`postgres-data-19` / `dev-postgres-data-19`) mounted at
`/var/lib/postgresql`. Move the three pins in one commit and let the suite run on the new
build before merging. A Compose database major bump requires a separate data
migration, including the newer image's data-directory layout — the 18 → 19 move is
`bin/pg-upgrade-18-to-19`, which dumps the `postgres-data-18` volume and restores it into `postgres-data-19`.
A deployment that skipped the 18 releases still has its data in the `postgres-data` volume of PostgreSQL 16 (router
2.42.0 and older): `bin/pg-upgrade-16-to-18`, named for the release it came with, restores that straight into
`postgres-data-19`. Move both scripts to the new target with the pins.

Validate updated build actions and the frontend with native amd64 and arm64 builds.
Keep release publishing restricted to `v*` tags, with provenance and SBOM attestations;
record the actual Buildx and BuildKit versions alongside build evidence.

## Pre-releases

For a release candidate, bump the version to `X.Y.Z-rc.N` — the constant and
every manifest, exactly as in step 1 — and tag `vX.Y.Z-rc.N`. The pipeline
runs identically, publishes the versioned image tag, and creates a GitHub
pre-release, but never touches `latest` — safe to cut without affecting
anyone pulling the default tag.

The rc carries its pre-release suffix in `VERSION` on purpose: an rc whose
`/healthz` says `1.3.0` is indistinguishable from the release it precedes, and
that is precisely the build an operator most needs to identify. `bin/verify-version`
enforces the match, so an rc tag on a tree bumped to plain `1.3.0` fails.

### Promoting an `-rc` to stable

An `-rc` is not re-tagged into a release — it is superseded by a clean tag:

1. Prepare a reviewed stable-version commit even when application code is unchanged:
   change the source version, every workspace manifest and the OCI version label from
   `X.Y.Z-rc.N` to `X.Y.Z`, and finalize the changelog using steps 1–4 above.
2. Run `bin/verify-version vX.Y.Z` and `bin/check` on that commit. Merge only after
   review and CI pass, then tag the merged stable-version commit `vX.Y.Z`.
   The RC commit still declares `X.Y.Z-rc.N`; tagging it directly as stable is
   rejected by the release guard.
3. The stable tag rebuilds from source. Version and revision are artifact inputs,
   so do not expect its digest to equal the RC digest. Verify the stable image
   and deployment using the release checks above.
4. `latest` and the GitHub Release's "Latest" flag only land on the highest hyphen-free
   tag. Keep superseded RC tags and GitHub pre-releases as the validation record.

## Rollback

A bad tag is not un-published — `docker pull` will always find it again — but
`latest` and any environment that tracks it move back:

1. **Stop pointing `latest` at the bad version.** Never force-move an
   already-pushed tag (`git tag -f`) to make `latest` point somewhere else.
   The release gate refuses to publish a version that already exists in the
   registry, so a re-pushed tag fails instead of moving `X.Y.Z` to a new
   digest, and a tag ruleset refuses to move or delete a pushed `v*` tag
   ([`.github/SETTINGS.md`](../.github/SETTINGS.md)). Instead, cut a new
   tag (`vX.Y.(Z+1)`) from the last-known-good commit — or from a revert
   commit if the bad change already merged further work on top — and push it
   normally. `latest` moves forward onto that tag the same way it always
   does. A rollback is a forward release, not a rewind.
2. **Pin deployments to the explicit last-good version** while the fix lands:
   `image: ghcr.io/developerz-ai/multi-ai-router:X.Y.(Z-1)` in
   `docker-compose.yml`, not `:latest` — every operator following
   [`docs/idea/09-deployment.md`](idea/09-deployment.md) is already
   pinning a version tag for exactly this reason.
3. **Do not roll back a database migration to un-release a version.**
   Migrations run at boot and are additive/idempotent by convention; a
   version bump is not expected to require a schema rollback. If a migration
   itself is the defect, that's a `fix:` PR with its own new migration, not a
   reverted one — see the migrations convention in `CLAUDE.md`.
4. **Note the incident in the new release's changelog entry** (`docs/changelog/unreleased.md` until `bin/bump` moves it) — what
   broke, who's affected, what changed. A silent respin erodes the version
   number's meaning as a promise about what's inside.

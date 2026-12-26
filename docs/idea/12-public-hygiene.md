# Public hygiene: an old password in the git history

Status: decided (owner, 2026-11-23). This page records a decision about history. It rotates no credential and
rewrites no branch.

Early commits of this public repository carried the console password of a seeded local development database.
This page calls it `HISTORICAL_LOCAL_ADMIN_PASSWORD`; the value itself is not repeated here.

## The ruling

Recorded on [issue #405](https://github.com/developerz-ai/multi-ai-router/issues/405):

- The value was used for that throwaway database and nowhere else, so no other site had to change.
- The history stays as it is: no rewrite and no purge. The old copies remain readable and open nothing.
- The archive tag is deleted. GitHub still serves its unreferenced objects by SHA, and that is accepted
  ([issue #398](https://github.com/developerz-ai/multi-ai-router/issues/398)).

## Why not rewrite the history

A rewrite of `main` would not make the value unreadable. Pull-request refs (`refs/pull/*`) keep their own copies
of the commits, and so do forks. Only changing the credential makes an exposed value useless, and this one
already is.

## Where the value can still be read

- In `main`'s commits from 2026-07-31 to 2026-10-02, whose tracked file held it. No file in the current tree does.
- In the pull-request refs made from those commits, and in the objects of the deleted archive tag.

Two earlier attempts to record this, [#404](https://github.com/developerz-ai/multi-ai-router/issues/404) and
[#420](https://github.com/developerz-ai/multi-ai-router/pull/420), were closed before the ruling existed.

If a **live** credential is ever committed: revoke it at once, then report it as [SECURITY.md](../../SECURITY.md)
says. Deleting the commit is not enough.

Related: [00-overview.md](00-overview.md), [07-security.md](07-security.md).

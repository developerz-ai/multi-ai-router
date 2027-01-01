# Unreleased

- Added shared per-key admission so overlapping routers can keep one exact window through
  handoff and rollback. A loopback regression exercises isolated account storage and login reuse;
  cross-node storage and public availability still require a staging rehearsal.
- Upgrade requirement: existing `exclusive-reattach` deployments must start the private key-rate
  authority first, then configure `KEY_RATE_AUTHORITY_URL` and `KEY_RATE_AUTHORITY_TOKEN` on both
  forward and rollback routers before upgrading. Missing either setting now refuses boot. Follow
  the deployment guide's legacy-window cutover procedure before admitting limited traffic.
- Shared admission carries the verified key's update timestamp: newer policy edits retain live
  admitted instants, while stale or conflicting equal revisions fail closed instead of resetting usage.
- Shared admission now uses off-path fenced rights exchange and synchronous in-memory consumption,
  removing admission network latency from dispatch. Refills and stranded reservations return `503`;
  reported exhaustion uses conservative Retry-After. Forward and rollback images must use protocol
  v2 with the same running authority. Lost grants remain charged through the lease plus window.
- Shared admission retains idle rights until near expiry and keeps live rights usable during refills
  and exchange failures. Bounded concurrent sweeps skip empty idle keys, startup warming respects
  capacity, late replies are surrendered, and settled usage is compacted into conservative time buckets.

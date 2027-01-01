# Unreleased

- Added optional shared per-key admission so overlapping routers can keep one exact window through
  handoff and rollback. A loopback regression exercises isolated account storage and login reuse;
  cross-node storage and public availability still require a staging rehearsal.

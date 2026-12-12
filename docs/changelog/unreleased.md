# Unreleased

### Fixed

- A Claude account handed over to a second router process that then dies, or never manages to attach, goes back into rotation on the replica that gave it up. It used to stay out until a restart. A process that cannot lock the shared config volume no longer takes ownership of any account, and every handover is logged.

# Unreleased

### Fixed

- Claude fast-mode thinking refusals name the setting to correct. Production on 2026-11-30 logged eight 400s for unsupported adaptive thinking and six for enabled thinking missing its token budget. Both now carry distinct request-wall signals and actionable messages. Spec: `docs/idea/claude-fast-mode.md`.
- Calibrate Claude subscription fast mode for Claude Code 2.1.334 and Agent SDK 0.3.334. Cover a client tool call, result and streamed follow-up through `/v1/messages`. The trace proxy accepts `UV_PYTHON` to select a Python with compatible dependency wheels. Spec: `docs/idea/claude-fast-mode.md`.

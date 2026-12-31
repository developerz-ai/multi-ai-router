# Unreleased

## Fixed

- Claude SDK and fast mode now recognize Claude Code’s ended-plan or overdue-payment notice. Inference tries the next eligible account and reports a billing failure (402) if none can serve. Keepalive failures now identify the billing issue.

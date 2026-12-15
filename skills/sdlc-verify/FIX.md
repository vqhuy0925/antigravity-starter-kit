# Fix Review Findings (Level 4)

Fix only the `serious` findings listed in `.define/review.json` in a single focused pass.

## Rules
- Read `.define/review.json` and `.define/review.md`.
- Write a regression test first when a finding exposes a missing test, then apply the minimal fix.
- Do not refactor unrelated code or weaken any existing test.
- Run the exact `checkCommand` from `.define/context.json` (do NOT add `--tests` or partial-suite filters, so coverage/lint gates like `checkCoverage` are verified) and wait until it exits 0 before finishing.

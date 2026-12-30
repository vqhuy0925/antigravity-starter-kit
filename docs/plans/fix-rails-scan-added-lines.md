# Plan: Scan Only Added Lines for Secrets on Tracked Files (`fix/rails-scan-added-lines`)

## Goal
Prevent false-positive `Secret detected` rail failures when editing tracked files that already contain benign key-related strings on `HEAD` (such as `generateJwtKeys` in `build.gradle`), which previously forced `repair` into touching `protectedPaths` and failing with `needs-human`.

## Planned Changes
1. **`tools/sdlc-runner/lib/rails.js`**
   - In `verifyWorktreeRails`, when scanning a file that already exists on `HEAD`, extract added lines via `git diff -U0 HEAD -- <file>` (stripping the leading `+`) and run `findSecret` only on those added lines.
   - Fall back to scanning the full file content for untracked/new files or non-git test fixtures.
2. **Tests (`test/sdlc-runner/harness-self-heal.test.js`)**
   - Add a unit test verifying `verifyWorktreeRails` passes when an edited tracked file has a pre-existing `BEGIN PRIVATE KEY` string on `HEAD` and only a safe line is added, while still catching a newly added secret.

## Verification
- Run full `npm test` in WSL2 `Ubuntu` (`/tmp/kit-test`).

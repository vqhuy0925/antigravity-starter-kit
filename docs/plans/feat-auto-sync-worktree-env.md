# Plan: Auto-Sync Ignored Runtime Files to Worktrees (`feat/auto-sync-worktree-env`)

## Goal
Prevent false `base-red` / `environment` failures when git worktrees (`createProjectWorktrees` and `getBaseResult`) lack gitignored runtime files (`.env`, `*.pem`, `local.properties`) present in the source repository.

## Planned Changes
1. **`tools/sdlc-runner/stages/common.js`**
   - Add `syncIgnoredRuntimeFiles(repoPath, worktreePath)` helper that discovers gitignored runtime files (`.env`, `.env.*` excluding `*.example`/`*.template`, `*.pem`, `local.properties`) in `repoPath` (skipping `.git`, `node_modules`, `build`, `dist`, `.gradle`, `.quasar`) and symlinks them (with `copyFileSync` fallback on `EPERM`) into `worktreePath` if not already present.
   - Call `syncIgnoredRuntimeFiles(repo.repoPath, wtPath)` inside `createProjectWorktrees`.
2. **`tools/sdlc-runner/lib/base-check.js`**
   - Call `syncIgnoredRuntimeFiles(repo.repoPath, worktreePath)` right after `gh.createDetachedWorktree(...)` inside `getBaseResult` so base-branch verification also receives `.env` and `*.pem` files even when `setupCommand` is null.
3. **Tests**
   - Add unit tests in `test/sdlc-runner/harness-self-heal.test.js` verifying `syncIgnoredRuntimeFiles` links `.env` and nested `*.pem` files without overwriting tracked files or copying `.env.example`, and that `getBaseResult` syncs ignored files into the detached worktree.

## Verification
- Run full `npm test` in WSL2 `Ubuntu` (`/tmp/kit-test`).

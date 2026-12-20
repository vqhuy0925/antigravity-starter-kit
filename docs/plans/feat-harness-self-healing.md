# Implementation Plan: Closed-Loop Self-Healing Harness (`feat/harness-self-healing`)

## Goal
Implement the 3-phase Closed-Loop Self-Healing Harness per `spec.md` and `test_cases.md` (`TC01`–`TC34`), gated by human PR approval.

## Design Decisions (Resolving QA Spec Gaps)
1. **Error Normalization (`TC06`)**: `normalizeError(msg)` strips ISO timestamps, PIDs (`pid \d+`), hex hashes/UUIDs, temp worktree paths (`sdlc-runner-test-*`, `.sdlc-worktrees/*`), and `:line:col` numbers before hashing `stage + normalizedError + failingFile` into a 12-char SHA-256 `rootCauseId`.
2. **Merged Commit <-> `rootCauseId` Linkage (`TC32`)**: `harness-fix` embeds `Harness-Root-Cause: <rootCauseId>` in the commit/PR body and stores `branchName: "harness/fix-<shortHash>"` in `harness-incidents.json`. When `origin/main` advances, `supervisor.js` checks `git log <prevSha>..origin/main` for `Harness-Root-Cause:` trailers (or matching `gh pr list --state merged`) to clear holds on all linked cards.
3. **Non-Fast-Forward `main` (`TC31`)**: If `git merge --ff-only origin/main` fails, `supervisor.js` aborts the update, leaves `loop` running on `prevSha`, and sends a Telegram alert for manual intervention.

## Files to Create / Modify

### Phase 1 — `learn` Test Gate & `docs/lessons/*.md` Indexing (`TC26`–`TC29`)
- Modify `tools/sdlc-runner/lib/knowledge.js`: Index `docs/lessons/*.md` (ignoring non-`.md` files and deduplicating by heading/id) alongside `docs/lessons.md` and `docs/adr/`.
- Modify `tools/sdlc-runner/stages/learn.js`: Run `npm test` in the harness worktree before opening a PR and block PR creation if `npm test` fails.
- Update `test/sdlc-runner/questions-team.test.js` & `test/sdlc-runner/stages.test.js`: Add tests for `TC26`–`TC29`.

### Phase 2 — Signal Collector, Triage & `harness-fix` Stage (`TC01`–`TC25`)
- Create `tools/sdlc-runner/lib/harness-incidents.js`: `HarnessIncidentStore`, `computeRootCauseId`, threshold rules, and `pr-open`/`dismissed` circuit breaker.
- Create `tools/sdlc-runner/lib/harness-triage.js`: `classifyFailure(...)` returning `'harness' | 'app' | 'transient'`.
- Create `tools/sdlc-runner/stages/harness-fix.js`: Isolated `harness/fix-<shortHash>` worktree from `origin/main`, mandatory Red check, Protected Rails check, Self-Verify (`npm test` + `doctor` + `watch --dry-run` with `maxRepairRounds = 2`), deduplicated `docs/lessons/<id>.md`, AI-trailer commit + PR creation + Telegram alert on exhaustion.
- Create `skills/sdlc-harness-fix/SKILL.md`: Agent instructions for Red -> Green TDD and lesson recording.
- Create `test/sdlc-runner/harness-self-heal.test.js`: Automated tests covering `TC01`–`TC25`.

### Phase 3 — Supervisor & Canary Re-verify (`TC30`–`TC34`)
- Create `tools/sdlc-runner/supervisor.js`: Manages `cli.js loop`, polls `origin/main`, stops `loop` gracefully before fast-forward, runs canary (`npm test` + `cli.js doctor`), rolls back on failure, or clears linked card holds + triggers poll on pass.
- Create `test/sdlc-runner/supervisor.test.js`: Automated tests covering `TC30`–`TC34`.

## Verification
Run full test suite in WSL2 `Ubuntu` (`npm test`) and `node tools/sdlc-runner/cli.js doctor`.

# Plan: P0 SDLC Workflow Optimization (`feat/optimize-sdlc-workflow-p0`)

## Goal
Reduce stage latency, token consumption, and operational noise in `tools/sdlc-runner` and `skills/sdlc-*` without weakening any quality or safety gate.

## Planned Changes
1. **Skip `setupCommand` on doc-only stages**
   - `tools/sdlc-runner/lib/stage-engine.js`: add `if (!def.skipSetup)` guard around `wt.setupCommand` in `prepareWorkspace(run)`.
   - `tools/sdlc-runner/stages/define.js`, `stages/design.js`, `stages/learn.js`: pass `skipSetup: true` to `runStage(...)`.
2. **Consolidate 4 sequential `route-*` reviews into 1 read-only `route` pass**
   - `tools/sdlc-runner/stages/verify.js`: replace the 4-iteration sequential `ROUTE_ASPECTS` loop with a single `route-all` `readOnlyAgent` call (writing `.define/routes.json` with `{ votes: [...] }` covering `spec`, `security`, `scope`, `ux`), keeping fallback compatibility for single `.define/route.json` mocks in tests.
   - `skills/sdlc-verify/ROUTE.md`: document multi-aspect voting output in `.define/routes.json` (while preserving single-aspect fallback).
3. **Add fast-navigation guidance to `.define/knowledge.md` & stage skills**
   - `tools/sdlc-runner/lib/knowledge.js`: in `buildKnowledgeIndex`, detect `docs/project_profile.md` and `ksearch.mjs` (`docs/knowledge/tools/ksearch.mjs` or sibling `*-knowledge/tools/ksearch.mjs`) and emit a `## Fast navigation` hint in `.define/knowledge.md`.
   - `skills/sdlc-define/SKILL.md`, `skills/sdlc-design/SKILL.md`, `skills/sdlc-build-plan/SKILL.md`: instruct agents to use `.define/knowledge.md` + `ksearch.mjs` / targeted `rg` before `read_file` with line ranges, avoiding broad repo scans.
4. **Fix Telegram `/retry` stage mapping & stop Trello comment spam**
   - `tools/sdlc-runner/lib/telegram.js`: map `ai-*-failed`, `ai-specified`, `ai-built`, `ai-defined` labels to the right `targetStage`; when `finalParsed.action === 'retry'`, clear failure labels and `runnerState.clearBlocked(targetCardId)` without posting a `"retry"` comment onto the Trello card.
5. **Tests**
   - Update/add unit tests in `test/sdlc-runner/` covering `skipSetup`, `route-all` voting, `knowledge.js` fast-navigation section, and `/retry` without Trello comment spam.

## Verification
- Run full `npm test` in WSL2 `Ubuntu` (`/tmp/kit-test`) and confirm all tests pass.
- Open PR against `main` after commit approval.

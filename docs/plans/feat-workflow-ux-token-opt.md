# Plan: Workflow UX, Token Optimization & Clean E2E Evidence (`feat/workflow-ux-token-opt`)

## Goal
Make human escalation questions concise and actionable, prevent `.define/knowledge.md` and story docs from bloating token usage across stages, and ensure E2E evidence directories only contain fresh screenshots from the current run.

## Planned Changes
1. **Human-friendly Escalations & Compact Docs (`lib/policy.js`, `stages/build.js`, `skills/sdlc-{define,design,build-plan}/SKILL.md`)**
   - `tools/sdlc-runner/lib/policy.js`: avoid emitting duplicate `<category>: <raw_path>` lines when `## Escalations` in `plan.md` already explains that file with human context.
   - `tools/sdlc-runner/stages/build.js`: make `askTheTeam` prompt clearly state how to reply in one line (`"go on"` to accept AI proposals, or specific changes).
   - `skills/sdlc-define/SKILL.md`, `skills/sdlc-design/SKILL.md`, `skills/sdlc-build-plan/SKILL.md`: tighten word budgets (`intent.md <= 150`, `plan.md <= 200`, `notes.md <= 100`, 1-line `Self-answered`) and require plain-language questions (what changes + risk + default AI proposal).
2. **2-Level Knowledge Index & Stage Scoping (`lib/knowledge.js`, `lib/stage-engine.js`)**
   - `tools/sdlc-runner/lib/knowledge.js`: in `buildKnowledgeIndex`, keep full Q&A only for the latest `detailStories` (default `3`), compact older stories into a 1-line index entry, and omit `## Stories` for implementation/review stages (`build`, `review`, `route`, `fix`, `repair`).
   - `tools/sdlc-runner/lib/stage-engine.js`: pass `stage: run.def.name` to `writeKnowledgeIndex`.
3. **Clean E2E Evidence Directory (`stages/verify.js`)**
   - Clear `.define/evidence` before running `e2eCommand` inside `e2eGate` so stale screenshots from previous runs cannot leak into verification evidence.
4. **Tests (`test/sdlc-runner/harness-self-heal.test.js`)**
   - Add unit tests for `policy.js` escalation deduplication and `knowledge.js` 2-level index + stage scoping.

## Verification
- Run full `npm test` in WSL2 `Ubuntu` (`/tmp/kit-test`).

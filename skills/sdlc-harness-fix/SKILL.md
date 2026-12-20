---
name: sdlc-harness-fix
description: TDD self-healing workflow for fixing defects inside tools/sdlc-runner/ or skills/sdlc-*/ without modifying protected rails.
---

# Harness Self-Heal (`harness-fix`)

You are fixing a verified harness defect inside `antigravity-starter-kit` on an isolated branch (`harness/fix-<shortHash>`).

## Phases
1. **Red**: Read `.define/incident.json` and `.define/log-excerpt.txt`. Write a minimal regression test in `test/sdlc-runner/*.test.js` that reproduces the failure. Do NOT modify production code yet.
2. **Green**: After Red is confirmed failing, implement the minimal fix in `tools/sdlc-runner/` or `skills/sdlc-*/`, and record a deduplicated lesson in `docs/lessons/<rootCauseId>.md`.
3. **Repair (if Self-Verify fails)**: Fix only what caused `npm test`, `doctor`, or `watch --dry-run` to fail.

## Hard Rules
- NEVER modify `tools/sdlc-runner/lib/rails.js`, `tools/sdlc-runner/lib/policy.js`, or `tools/sdlc-runner/lib/team.js`.
- NEVER alter existing helpers in `test/**/fakes.js` (additive helpers only).
- NEVER delete or skip (`test.skip`) existing `test(...)` blocks.
- Write `.define/mr.md` summarizing the root cause, Red -> Green evidence, and linked card(s).

# Implementation Plan: Level 4 Autonomous SDLC Runner (Gemini CLI + Trello + GitHub)

**Source Spec:** Approved `implementation_plan.md` (reference: `C:\Learn\AI\ai-sdlc-kit`)
**Status:** In Progress
**Author:** Antigravity
**Date:** 2026-12-11

---

## 1. Files That Change

- `[NEW]` `docs/plans/feat-level4-gemini-runner.md`
- `[NEW]` `tools/sdlc-runner/cli.js`
- `[NEW]` `tools/sdlc-runner/README.md`
- `[NEW]` `tools/sdlc-runner/SETUP.md`
- `[NEW]` `tools/sdlc-runner/templates/config.example.json`
- `[NEW]` `tools/sdlc-runner/templates/plan-policy.example.json`
- `[NEW]` `tools/sdlc-runner/templates/roles.example.json`
- `[NEW]` `tools/sdlc-runner/templates/AI-WORKING-AGREEMENT.md`
- `[NEW]` `tools/sdlc-runner/lib/config.js`
- `[NEW]` `tools/sdlc-runner/lib/trello.js`
- `[NEW]` `tools/sdlc-runner/lib/github.js`
- `[NEW]` `tools/sdlc-runner/lib/gemini.js`
- `[NEW]` `tools/sdlc-runner/lib/rails.js`
- `[NEW]` `tools/sdlc-runner/lib/policy.js`
- `[NEW]` `tools/sdlc-runner/lib/route.js`
- `[NEW]` `tools/sdlc-runner/stages/define.js`
- `[NEW]` `tools/sdlc-runner/stages/design.js`
- `[NEW]` `tools/sdlc-runner/stages/build.js`
- `[NEW]` `tools/sdlc-runner/stages/verify.js`
- `[NEW]` `tools/sdlc-runner/stages/deploy.js`
- `[NEW]` `tools/sdlc-runner/stages/operate.js`
- `[NEW]` `tools/sdlc-runner/stages/learn.js`
- `[NEW]` `skills/sdlc-define/SKILL.md`
- `[NEW]` `skills/sdlc-design/SKILL.md`
- `[NEW]` `skills/sdlc-build-plan/SKILL.md`
- `[NEW]` `skills/sdlc-build/SKILL.md`
- `[NEW]` `skills/sdlc-verify/SKILL.md`
- `[NEW]` `skills/sdlc-verify/FIX.md`
- `[NEW]` `skills/sdlc-verify/ROUTE.md`
- `[NEW]` `skills/sdlc-deploy/SKILL.md`
- `[NEW]` `skills/sdlc-operate/SKILL.md`
- `[NEW]` `skills/sdlc-learn/SKILL.md`
- `[MODIFY]` `bin/cli.js`
- `[NEW]` `test/sdlc-runner/runner.test.js`

## 2. Order of Implementation

1. Core runner libraries (`config.js`, `trello.js`, `github.js`, `gemini.js`, `rails.js`, `policy.js`, `route.js`).
2. Stage executors (`define.js`, `design.js`, `build.js`, `verify.js`, `deploy.js`, `operate.js`, `learn.js`) and `cli.js`.
3. Gemini-native Level 4 stage skills (`skills/sdlc-*/`) and config templates.
4. `bin/cli.js` integration (`--level4` / `level4`).
5. Unit/integration tests in `test/sdlc-runner/runner.test.js` and full `npm test` verification.

## 3. Risks & Blast Radius

- **External CLI/API dependencies:** `gemini`, `gh`, `git`, and Trello API are external; all side-effecting calls are isolated behind injectable adapters so `node --test` tests run deterministically offline.
- **Kit content rules:** `test/kit-content.test.js` validates all `skills/**/*.md` files; new skills must use `GEMINI.md` (not `CLAUDE.md`) and avoid leaked domain terms.

## 4. Proof & Verification

- `npm test` (`node --test`) passes all existing tests and all new `test/sdlc-runner/runner.test.js` tests.
- `node tools/sdlc-runner/cli.js --help` and `node bin/cli.js --help` exit 0.

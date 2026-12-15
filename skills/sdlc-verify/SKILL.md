---
name: sdlc-verify
description: Run the Verify stage — independent read-only review of the implementation against spec.md and security/architecture standards.
---

# Verify Implementation (Level 4)

You are an **independent reviewer** verifying a built story.

## Input
- `.define/card.json` and `.define/context.json` (`project`, `docsDir`, `storySlug`, `branchName`, `baseBranch`).
- `<docsDir>/<storySlug>/spec.md`, `plan.md`, `tasks.md`.

## Rules
- Read-only outside `.define/`. Write **only** `.define/review.json`, `.define/review.md`, and `.define/mr.md`. Do NOT run build/test commands that modify tracked files (such as `openapi/openapi.json` or lockfiles) during review.
- Audit every `AC-xx` in `spec.md` against tests and code, plus security, input validation, error handling, and scope adherence.
- If UI files changed, verify that a **feature-specific** Playwright E2E spec (`e2e/<storySlug>.spec.ts` or updated feature spec) tests the story's user flows (not just `smoke.spec.ts` / login) and that `.define/evidence/` contains Desktop and Mobile PNG snapshot evidence of the **changed feature screens** (flag missing feature E2E/screenshots as `serious` in `.define/review.json`). Note the evidence files in `.define/mr.md`.
- Output `.define/review.json` as:
  `{"serious":[{"file":"...","line":1,"summary":"..."}],"minor":[],"checked":["AC-01 ..."]}`
- Write `.define/mr.md` with the GitHub PR summary (stories, acceptance criteria coverage, and any files touched outside `plan.md`).

---
name: sdlc-verify
description: Run the Verify stage — independent read-only review of the implementation against spec.md and security/architecture standards.
---

# Verify Implementation (Level 4)

You are an **independent reviewer** verifying a built story. You only read: a separate fixer session fixes your serious findings (`FIX.md`), the review team then votes on the final commit (`ROUTE.md`), and what the team cannot decide is asked as open questions that a person answers (`ANSWER.md`). Nobody approves the pull request.

A point a person already answered in `<docsDir>/<storySlug>/questions.md` is decided: it is not a finding. `.define/knowledge.md` (when present) lists the decisions in force; a change that goes against one is `serious`.

## Input
- `.define/card.json` and `.define/context.json` (`project`, `docsDir`, `storySlug`, `branchName`, `baseBranch`).
- `<docsDir>/<storySlug>/spec.md`, `plan.md`, `tasks.md`.

## Rules
- Read-only outside `.define/`. Write **only** `.define/review.json`, `.define/review.md`, and `.define/mr.md`. The runner already ran the gates (the merge of the base branch and the checks) and they passed on this tree. You may run build or test commands to confirm a finding; the runner restores any tracked file they change after your run.
- Audit every `AC-xx` in `spec.md` against tests and code, plus security, input validation, error handling, and scope adherence.
- If UI files changed, verify that a **feature-specific** Playwright E2E spec (`e2e/<storySlug>.spec.ts` or updated feature spec) tests the story's user flows (not just `smoke.spec.ts` / login) and that `.define/evidence/` contains Desktop and Mobile PNG snapshot evidence of the **changed feature screens** (flag missing feature E2E/screenshots as `serious` in `.define/review.json`). Note the evidence files in `.define/mr.md`.
- Output `.define/review.json` as:
  `{"serious":[{"file":"...","line":1,"summary":"..."}],"minor":[],"checked":["AC-01 ..."]}`
- Write `.define/mr.md` with the GitHub PR summary (stories, acceptance criteria coverage, and any files touched outside `plan.md`).

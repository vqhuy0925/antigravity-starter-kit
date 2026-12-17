---
name: sdlc-build-plan
description: Run the Build-Plan stage — writes plan.md, tasks.md, notes.md, and initial failing acceptance tests before implementation.
---

# Build Plan & Failing Tests (Level 4)

You run the **Build-Plan stage** before any production code is written.

## Input
- `.define/context.json` (`project`, `docsDir`, `storySlug`, `branchName`).
- `<docsDir>/<storySlug>/spec.md`.

## Rules
- Write **only** `<docsDir>/<storySlug>/plan.md`, `tasks.md`, `notes.md`, and test/test-tooling files. Never modify `src/` or production application code in this stage.
- In `plan.md`, include:
  - `## Files` listing every planned file path in backticks (e.g. `- \`src/routes/patients.ts\``) so `plan-policy.json` can check escalations.
  - `## Escalations` listing any infrastructure, security, schema, personal-data, new dependency, or spec-gap items — or `None.` if nothing escalates.
- In `tasks.md`, break the work into small, ordered TDD tasks (`- [ ] ...`).
- Write the acceptance tests for each `AC-xx` in `spec.md` and verify they fail before implementation begins.
- Do not commit; the runner commits. Do not run `git push`, `git config`, or `git remote`.

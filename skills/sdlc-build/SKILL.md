---
name: sdlc-build
description: Run the Build stage — implements tasks.md incrementally using TDD until all automated checks pass.
---

# Build Implementation (Level 4)

You run the **Build stage** along the agreed plan.

## Input
- `.define/context.json` (`project`, `docsDir`, `storySlug`, `branchName`).
- `<docsDir>/<storySlug>/spec.md`, `plan.md`, `tasks.md`.

## Rules
- Follow `tasks.md` task by task, test first, checking off `- [x]` as each task completes.
- Never remove, skip, or weaken an existing test (or add auth/session filter bypasses in production code) to make a run pass. If `baseBranch` has pre-existing failing tests outside your story scope, document them in `notes.md` instead of weakening security filters.
- Before finishing, run the full `checkCommand` from `.define/context.json` for every repository you modified (including any coverage or lint gates) and ensure it exits 0.
- When UI screens or components change and an E2E suite (`e2e/`) exists, you **must** add or update a **feature-specific** E2E spec (`e2e/<storySlug>.spec.ts`) — never rely only on `smoke.spec.ts` / login screenshots. Log in or seed auth state, navigate to the changed page/route, exercise the story's core user flows (filters, dialogs, buttons, API requests/mocks, toasts, permission gating), and capture Desktop and Mobile PNG snapshots of the **feature screens** into `process.env.SDLC_EVIDENCE_DIR` (falling back to `.define/evidence`).
- Do not commit; the runner commits. Do not run `git push`, `git config`, or `git remote`. The runner verifies your diff, runs the project check command, commits, and pushes.
- Record any deviations or surprises in `<docsDir>/<storySlug>/notes.md`.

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
- Never remove, skip, or weaken an existing test to make a run pass.
- Do not run `git push`, `git config`, or `git remote`. The runner verifies your diff, runs the project check command, commits, and pushes.
- Record any deviations or surprises in `<docsDir>/<storySlug>/notes.md`.

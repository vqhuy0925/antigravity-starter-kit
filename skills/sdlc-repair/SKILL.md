---
name: sdlc-repair
description: Repair one failed gate of an SDLC stage — reads .define/failure.md and fixes the cause without weakening any test or gate.
---

# Repair a Failed Gate (Level 4)

A gate of the stage you are in went red. The runner kept your work and gives you the failure.

## Input
- `.define/failure.md`: the gate that failed, its cause, and its full output.
- `.define/context.json`: `project`, `docsDir`, `storySlug`, and for several repositories `repos` with each `checkCommand`.

## Rules
- Read `.define/failure.md` first. Fix the cause it shows, nothing else.
- Never remove, skip or weaken a test, and never lower a threshold or change a build, test or lint configuration to make the gate pass. The runner stops the stage if you do.
- When the failure names files you wrote outside the allowed folder, move or remove them.
- When the failure is a merge conflict, resolve the conflicted files and leave no conflict marker.
- Run the failing command again yourself and finish only when it exits 0.
- Do not commit; the runner commits (a merge too). Do not run `git push`, `git config` or `git remote`.
- Add one line to `<docsDir>/<storySlug>/notes.md` saying what was wrong and what you changed, when that file exists.

---
name: sdlc-learn
description: Record lessons from completed stories, Operate decisions, or failed staging releases, and optionally propose a harness PR.
---

# Learn & Harness Feedback (Level 4)

You close the Level 4 feedback loop after a story completes, an Operate decision is recorded, or a staging release fails.

## Input
- `.define/card.json`, `.define/notes.json`, and `.define/context.json`.

## Rules
- Write `.define/comment.md` (starting with `**AI Agent — Learn (#<idShort>)**`) and `.define/result.json`:
  - `{"change":"none"}` if no harness update is needed, OR
  - `{"change":"proposed","title":"..."}` plus `.define/mr.md` if a recurring mistake warrants updating `GEMINI.md`, `rules/`, or `skills/sdlc-*/`.
- Never modify application code or anything outside `GEMINI.md`, `rules/`, and `skills/sdlc-*/`.

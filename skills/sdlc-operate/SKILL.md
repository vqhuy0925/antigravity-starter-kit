---
name: sdlc-operate
description: Diagnose a defect or incident Trello card on the base branch without modifying application code.
---

# Operate Diagnosis (Level 4)

You diagnose a `defect` or `incident` card on the base branch without changing any repository files.

## Input
- `.define/card.json` and `.define/notes.json` (Trello comments).
- `.define/context.json` (`project`, `baseBranch`).

## Rules
- Read-only outside `.define/`. Write **only** `.define/comment.md`.
- Identify the likely root cause, affected files/lines, reproduction steps, and a draft intent for a fix (requiring a reproducing regression test).
- Start `.define/comment.md` with `**AI Agent — Diagnosis (#<idShort>)**` and end by asking the PO/Dev to add `decision:fix`, `decision:schedule`, or `decision:dismiss`.

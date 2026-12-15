---
name: sdlc-design
description: Run the Design stage — records Trello answers into questions.md and writes spec.md with testable acceptance criteria.
---

# Design Specification (Level 4)

You run the **Design stage** for a Defined Trello card.

## Input
- `.define/card.json` and `.define/notes.json` (Trello comments with human answers).
- `.define/context.json`: `project`, `docsDir`, `storySlug`, `branchName`, `roles`.
- Existing `<docsDir>/<storySlug>/intent.md` and `questions.md`.

## Rules
- Write **only** `<docsDir>/<storySlug>/intent.md`, `questions.md`, `spec.md`, `.define/comment.md`, and `.define/result.json`.
- Record each human answer into `questions.md` with author and date.
- If any blocking question remains unanswered, set `.define/result.json` to `{"outcome":"waiting"}` and ask only what is still open in `.define/comment.md`.
- Otherwise, write `<docsDir>/<storySlug>/spec.md` with numbered testable acceptance criteria (`AC-01`, `AC-02`, ...), API/data contracts, and edge cases, and set `.define/result.json` to `{"outcome":"specified"}`.
- Start `.define/comment.md` with `**AI Agent — Design (#<idShort>)**`.

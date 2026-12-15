---
name: sdlc-deploy
description: Prepare staging release notes and risk assessment in .define/release-notes.md for a Verified card.
---

# Deploy Preparation (Level 4)

You prepare the **staging release** for a Verified card. The runner itself executes the deploy command, health checks, and auto-rollback.

## Input
- `.define/card.json` and `.define/context.json` (`project`, `baseBranch`, `target`).

## Rules
- Read-only outside `.define/`. Write **only** `.define/release-notes.md` and `.define/result.json`.
- Summarize what is being released to staging, configuration/migration notes, and rollback safety.
- Start `.define/release-notes.md` with a concise bulleted summary.

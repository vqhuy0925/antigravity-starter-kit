---
name: sdlc-deploy
description: Prepare staging release notes and judge whether the way back is safe, in .define/release-notes.md and .define/result.json, for a Verified card.
---

# Deploy Preparation (Level 4)

You prepare the **staging release** for a Verified card. You never release: the runner executes the deploy command, the health checks and the rollback. Your judgement decides whether it may do so without asking anyone: a release the runner can take back by itself needs nobody; any other is asked on the card and waits for a person in the team to reply `release`.

## Input
- `.define/card.json` and `.define/context.json` (`project`, `baseBranch`, `target`, `docsDir`, `storySlug`).
- `.define/knowledge.md` (when present): decisions in force.

## Rules
- Read-only outside `.define/`. Write **only** `.define/release-notes.md` and `.define/result.json`.
- `.define/release-notes.md`: start with a concise bulleted summary of what is released, then configuration or migration notes. At most 200 words. Name no person and no role.
- **Judge the way back.** Going back means running the version that ran before, on the data this release leaves behind. It is **not safe** when the change does any of these: a database migration or a change of stored data the old version cannot read; a change of a contract another system already relies on; a one-way action (a mail sent, a payment, a deleted file); a configuration or secret the old version does not have. When you cannot tell, it is not safe.
- `.define/result.json`:
  ```json
  {"risk":"low","rollbackSafe":true,"reasons":["only UI and its tests changed; no migration, no stored data"]}
  ```
  `risk`: `low`, `medium` or `high`. `reasons`: one line each, what you checked and what you found; with `rollbackSafe: false`, each reason is what the team is asked.
- Never write the reply `release`, and never run a deploy or rollback command.

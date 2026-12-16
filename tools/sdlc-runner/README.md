# Level 4 Autonomous SDLC Runner (Antigravity CLI `agy` + Trello + GitHub)

Runs the Level 4 AI SDLC loop unattended using **Antigravity CLI (`agy -p`)** (with optional `"cli": "gemini"` fallback for enterprise Gemini Code Assist users), **Trello** (stage board & approvals), and **GitHub** (`gh` CLI for branches, PRs, and merges).

## Quick Start (for `acme-app`)

See **[SETUP.md](SETUP.md)** for the full step-by-step setup guide (Antigravity CLI `agy`, Trello board & env vars, GitHub `gh`, dedicated runner clones, and Windows Task Scheduler).

1. **Install & sign in to prerequisites:**
   - Install `agy` (`irm https://antigravity.google/cli/install.ps1 | iex`) and run `agy` once to sign in.
   - Ensure `gh auth status` succeeds.
   - Set `TRELLO_API_KEY` and `TRELLO_TOKEN` environment variables.
2. **Copy templates** from `tools/sdlc-runner/templates/` into your runner directory:
   - `config.example.json` -> `sdlc-level4.config.json`
   - `plan-policy.example.json` -> `plan-policy.json`
   - `roles.example.json` -> `roles.json`
3. **Create Trello Lists** matching your config (`Idea`, `Defined`, `Specified`, `Planned`, `Built`, `Verified`, `Staging`, `Operate`, `Done`).
4. **Verify setup:**
   ```bash
   npx agy-kit level4 doctor --config ./sdlc-level4.config.json
   ```
5. **Run a dry-run poll or start the loop:**
   ```bash
   npx agy-kit level4 watch --config ./sdlc-level4.config.json --dry-run
   npx agy-kit level4 loop --config ./sdlc-level4.config.json
   ```

## How a stage runs

Every stage (Define, Design, Build, Verify, Deploy, Operate, Learn) goes through the same lifecycle:

1. **Preflight.** The runner checks the machine first: `requires`, each repository's `preflight`, and (for a release) `deployPreflight`. A red check blocks the card with `ai-blocked:env` before any agent run is spent, and the label clears by itself when the machine is fixed.
2. **Worktrees and setup.** One worktree per repository, then each `setupCommand` once.
3. **Agent steps and gates.** Each agent step is judged against a snapshot of the tree taken before it, so a file a tool touched earlier is never blamed on the agent. Generated files (`generatedPaths`) never fail a stage. Gates (rails, merge of the base branch, checks) run after the step.
4. **Checkpoints and repair rounds.** After each step the work is committed locally as a checkpoint. A red gate gets up to `maxRepairRounds` repair rounds in the same worktree, with the full gate output in `.define/failure.md`. A red the base branch shares is `base-red`: it costs no repair round and opens one `defect` card.
5. **Push and report.** The work is pushed even when the stage fails. A failure is reported once on the card with a class (`environment`, `base-red`, `story-red`, `needs-human`, `agent`, `harness`), the cause, the log path and the next step for a person. At the start of each poll the runner clears stale `ai-working:*` labels, unblocks cards whose cause has cleared, and posts reports Trello did not take.

[SETUP.md](SETUP.md) lists every config key, the labels, the files the runner keeps and what to do for each failure class.

## Tests

`npm test` runs the suite. On a machine short of memory run `node --test --test-concurrency=2` instead.

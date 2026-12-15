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

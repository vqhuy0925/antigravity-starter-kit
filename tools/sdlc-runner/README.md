# Level 4 Autonomous SDLC Runner (Gemini CLI + Trello + GitHub)

Runs the Level 4 AI SDLC loop unattended using **Gemini CLI** (`gemini -p`), **Trello** (stage board & approvals), and **GitHub** (`gh` CLI for branches, PRs, and merges).

## Quick Start (for `dental-crm`)

See **[SETUP.md](SETUP.md)** for the full step-by-step setup guide (Trello board & env vars, GitHub `gh`, Gemini CLI, dedicated clone, and Windows Task Scheduler).

1. **Set environment variables:**
   - `TRELLO_API_KEY` and `TRELLO_TOKEN`
   - Ensure `gh auth status` and `gemini --version` succeed.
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

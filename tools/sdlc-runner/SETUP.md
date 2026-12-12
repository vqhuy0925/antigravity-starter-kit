# Set Up the Level 4 Gemini SDLC Runner

A one-time setup (~15 minutes) to run the autonomous Level 4 SDLC loop on your machine using **Gemini CLI**, **Trello** (stage board & human approvals), and **GitHub** (`gh` CLI for branches & PRs), targeting **`dental-crm`** (or any other repository). For the runner overview, see [README.md](README.md).

## Prerequisites

| Requirement | Check |
|---|---|
| Node.js 18+ | `node -v` |
| Git | `git --version` |
| GitHub CLI (`gh`), logged in | `gh auth status` |
| Gemini CLI (`@google/gemini-cli`), logged in | `gemini --version` |
| Trello account & board | Have your Trello API key, token, and board ID ready |
| Staging runtime (for Deploy stage, e.g. Docker Compose) | `docker compose version` |

If you haven't installed Gemini CLI yet:

```bash
npm install -g @google/gemini-cli
gemini   # complete login in your terminal (or set GEMINI_API_KEY)
```

---

## 1. Authenticate GitHub CLI (`gh`)

In your own terminal (never paste tokens into chat):

```bash
gh auth login
gh auth status
```

Ensure the authenticated account has permission to push `sdlc/*` and `harness/*` branches and open Pull Requests on your target repository (e.g. `dental-crm`).

---

## 2. Set Up Trello Credentials & Board

1. Get your **API Key** and **Token** from Trello's Power-Up / Developer portal (`https://trello.com/power-ups/admin`).
2. Save them in your user environment variables (never inside `sdlc-level4.config.json`):

```powershell
# Windows PowerShell (user scope)
[Environment]::SetEnvironmentVariable('TRELLO_API_KEY', '<your-key>', 'User')
[Environment]::SetEnvironmentVariable('TRELLO_TOKEN', '<your-token>', 'User')
```

```bash
# macOS / Linux (~/.zshrc or ~/.bashrc)
export TRELLO_API_KEY="<your-key>"
export TRELLO_TOKEN="<your-token>"
```

3. Find your **Board ID**: open your Trello board URL and append `.json` (e.g. `https://trello.com/b/<shortLink>.json`), or copy the `id` field.
4. Create these **Lists** on the Trello board (must match `trello.lists` in your config):

   `Idea` → `Defined` → `Specified` → `Planned` → `Built` → `Verified` → `Staging` → `Operate` → `Done`

---

## 3. Create a Dedicated Clone for the Runner

Because the runner fetches, creates worktrees, and runs checks automatically, use a separate clone from the one you actively code in:

```powershell
$runnerHome = 'C:\sdlc-runner'
git clone https://github.com/<org>/dental-crm.git "$runnerHome\dental-crm"
git -C "$runnerHome\dental-crm" checkout develop
git -C "$runnerHome\dental-crm" push --dry-run origin HEAD
```

---

## 4. Create Your Config Files

Copy the starter templates into your runner home directory (keep config files with local paths out of git):

```powershell
New-Item -ItemType Directory -Force -Path $runnerHome
Copy-Item tools/sdlc-runner/templates/config.example.json "$runnerHome\sdlc-level4.config.json"
Copy-Item tools/sdlc-runner/templates/plan-policy.example.json "$runnerHome\plan-policy.json"
Copy-Item tools/sdlc-runner/templates/roles.example.json "$runnerHome\roles.json"
```

Edit `sdlc-level4.config.json` and update:

| Key | Value |
|---|---|
| `runBy` | Your GitHub username |
| `buildAuthors` | Trello usernames allowed to trigger unattended Build |
| `releaseAuthorizers` | Trello usernames allowed to approve `release:approved` |
| `trello.boardId` | Your Trello Board ID from Step 2 |
| `worktreeRoot`, `logDir`, `releaseRoot` | Paths inside `$runnerHome` (e.g. `./worktrees`, `./logs`, `./releases`) |
| `projects.dental-crm.repoPath` | Path to the dedicated clone from Step 3 |
| `projects.dental-crm.baseBranch` | Base branch (e.g. `develop` or `main`) |
| `projects.dental-crm.checkCommand` | Command the runner verifies after Build (e.g. `npm test`) |
| `projects.dental-crm.deployCommand` | Command that deploys staging (e.g. `docker compose -f docker-compose.staging.yml up -d --build`) |
| `projects.dental-crm.rollbackCommand` | Command run automatically if post-deploy health checks fail |
| `projects.dental-crm.healthChecks` | Array of `{ "url": "http://localhost:3000/api/health" }` endpoints |

Update `roles.json` with your `PO`, `Dev`, `QE`, and `Govern` usernames, and review `plan-policy.json` (which defaults to escalating `*patient*` and `*medical*` files for `dental-crm`).

---

## 5. Run `doctor` and Dry Run

Verify all CLIs, credentials, and target paths:

```bash
node tools/sdlc-runner/cli.js doctor --config C:\sdlc-runner\sdlc-level4.config.json
```

Run a safe dry-run poll (no Trello edits, pushes, or deploys):

```bash
node tools/sdlc-runner/cli.js watch --config C:\sdlc-runner\sdlc-level4.config.json --dry-run
```

---

## 6. Start the Level 4 Loop

Run continuously in a terminal (polls every `pollIntervalMinutes`, default 15):

```bash
node tools/sdlc-runner/cli.js loop --config C:\sdlc-runner\sdlc-level4.config.json
```

Or run a single stage manually for one card:

```bash
node tools/sdlc-runner/cli.js run --stage define --card <cardId> --config C:\sdlc-runner\sdlc-level4.config.json
```

### Windows Task Scheduler (Optional)

To run one poll every 15 minutes automatically on Windows:

```powershell
$action = New-ScheduledTaskAction -Execute 'node' `
  -Argument '"C:\Learn\antigravity-starter-kit\tools\sdlc-runner\cli.js" watch --config "C:\sdlc-runner\sdlc-level4.config.json"'
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 15)
Register-ScheduledTask -TaskName 'antigravity-sdlc-level4' -Action $action -Trigger $trigger
```

---

## Human-in-the-Loop Labels on Trello

| Label | Who adds it | Effect |
|---|---|---|
| `project:dental-crm` | Author / Runner | Associates the card with the `dental-crm` project config |
| `plan:approved` | Issue author / Dev | Unblocks an escalated plan in `Planned` to proceed to Build |
| `release:approved` | `ReleaseAuthorizers` | Triggers staging deploy + health checks for a `release-ready` card |
| `decision:fix` | PO | Sends a diagnosed `Operate` card back to `Idea` to be fixed |
| `decision:schedule` / `decision:dismiss` | PO | Closes the `Operate` finding and triggers `Learn` |

---

## Troubleshooting

- **`Missing Trello credentials`**: Restart your terminal after setting `TRELLO_API_KEY` / `TRELLO_TOKEN` so the new environment variables are loaded.
- **`ai-<stage>-failed` label on a card**: Check the JSONL session log under `<logDir>/runs/` for the error, fix the issue, remove the `ai-<stage>-failed` label from the card, and the next poll retries it.
- **`Rails rejected ... output`**: Gemini modified a file outside the stage's allowed boundary or wrote a secret-like string; inspect the card comment and session log before retrying.
- **Staging rollback triggered**: An `Incident` card is automatically created in the `Operate` list with the failing health-check URLs and rollback output.

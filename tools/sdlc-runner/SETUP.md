# Set Up the Level 4 Antigravity (`agy`) SDLC Runner

A one-time setup (~15 minutes) to run the autonomous Level 4 SDLC loop on your machine using **Antigravity CLI (`agy`)**, **Trello** (stage board & human approvals), and **GitHub** (`gh` CLI for branches & PRs), targeting **`acme-app`** (`acme-backend` + `acme-ui`) or any other repository. For the runner overview, see [README.md](README.md).

## Prerequisites

| Requirement | Check |
|---|---|
| Node.js 18+ | `node -v` |
| Git | `git --version` |
| GitHub CLI (`gh`), logged in | `gh auth status` |
| Antigravity CLI (`agy`), logged in | `agy --version` |
| Trello account & board | Have your Trello API key, token, and board ID ready |
| Staging runtime (optional, for Deploy stage) | `docker compose version` |

### Install Antigravity CLI (`agy`)

```powershell
# Windows PowerShell
irm https://antigravity.google/cli/install.ps1 | iex
```

Restart your terminal, then sign in once interactively (required before headless `-p` runs):

```powershell
agy
```

> **Enterprise Gemini Code Assist users:** If you prefer `@google/gemini-cli` (`gemini`) with `GEMINI_API_KEY` or an enterprise Code Assist license, set `"cli": "gemini"` in `sdlc-level4.config.json`.

---

## 1. Authenticate GitHub CLI (`gh`)

In your own terminal (never paste tokens into chat):

```powershell
winget install GitHub.cli   # if not installed yet
gh auth login
gh auth status
```

Ensure the authenticated account has permission to push `sdlc/*` and `harness/*` branches and open Pull Requests on your target repositories.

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

## 3. Create Dedicated Clones for the Runner

Because the runner fetches, creates worktrees, and runs checks automatically, use separate clones from the workspace you actively code in:

```powershell
$runnerHome = 'D:\Dev\sdlc-runner'
New-Item -ItemType Directory -Force -Path "$runnerHome\repos"

git clone https://github.com/<org>/acme-backend.git "$runnerHome\repos\acme-backend"
git clone https://github.com/<org>/acme-ui.git "$runnerHome\repos\acme-ui"

git -C "$runnerHome\repos\acme-backend" push --dry-run origin HEAD
git -C "$runnerHome\repos\acme-ui" push --dry-run origin HEAD
```

---

## 4. Create Your Config Files

Copy the starter templates into your runner home directory (keep config files with local paths out of git):

```powershell
Copy-Item tools/sdlc-runner/templates/config.example.json "$runnerHome\sdlc-level4.config.json"
Copy-Item tools/sdlc-runner/templates/plan-policy.example.json "$runnerHome\plan-policy.json"
Copy-Item tools/sdlc-runner/templates/roles.example.json "$runnerHome\roles.json"
```

Edit `sdlc-level4.config.json` and update:

| Key | Value |
|---|---|
| `runBy` | Your GitHub username |
| `cli` | `"agy"` (default) or `"gemini"` |
| `model` / `stageModels` | Leave `null` / `{}` to use your default `agy` model, or set exact model names from `agy models` |
| `buildAuthors` | Trello usernames allowed to trigger unattended Build |
| `releaseAuthorizers` | Trello usernames allowed to approve `release:approved` |
| `trello.boardId` | Your Trello Board ID from Step 2 |
| `worktreeRoot`, `logDir`, `releaseRoot` | Paths inside `$runnerHome` (e.g. `./.sdlc-worktrees`, `./.sdlc-logs`, `./.sdlc-releases`) |
| `projects.<name>.repoPath` | Path to each dedicated clone from Step 3 |
| `projects.<name>.baseBranch` | Base branch (`main` for `acme-backend` and `acme-ui`) |
| `projects.<name>.checkCommand` | Verification command (`.\gradlew.bat test` for backend; `npm run lint && npm run test:unit` for UI) |
| `projects.<name>.deployCommand` | Staging deploy command (or `null` while running Define → Verify only) |
| `projects.<name>.rollbackCommand` | Command run automatically if post-deploy health checks fail |
| `projects.<name>.healthChecks` | Array of `{ "url": "http://localhost:8092/..." }` endpoints |

Update `roles.json` with your `PO`, `Dev`, `QE`, and `Govern` usernames, and review `plan-policy.json` (which escalates `*customer*`, `*medical*`, `*changeLog*`, `*jwt*`, and `quasar.config.ts` by default).

---

## 5. Run `doctor` and Dry Run

Verify all CLIs, credentials, and target paths:

```powershell
node tools/sdlc-runner/cli.js doctor --config D:\Dev\sdlc-runner\sdlc-level4.config.json
```

Run a safe dry-run poll (no Trello edits, pushes, or deploys):

```powershell
node tools/sdlc-runner/cli.js watch --config D:\Dev\sdlc-runner\sdlc-level4.config.json --dry-run
```

---

## 6. Start the Level 4 Loop

Run continuously in a terminal (polls every `pollIntervalMinutes`, default 15):

```powershell
node tools/sdlc-runner/cli.js loop --config D:\Dev\sdlc-runner\sdlc-level4.config.json
```

Or run a single stage manually for one card:

```powershell
node tools/sdlc-runner/cli.js run --stage define --card <cardId> --config D:\Dev\sdlc-runner\sdlc-level4.config.json
```

### Windows Task Scheduler (Optional)

To run one poll every 15 minutes automatically on Windows:

```powershell
$action = New-ScheduledTaskAction -Execute 'node' `
  -Argument '"D:\Dev\Project\antigravity-starter-kit\tools\sdlc-runner\cli.js" watch --config "D:\Dev\sdlc-runner\sdlc-level4.config.json"'
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 15)
Register-ScheduledTask -TaskName 'antigravity-sdlc-level4' -Action $action -Trigger $trigger
```

---

## Human-in-the-Loop Labels on Trello

| Label | Who adds it | Effect |
|---|---|---|
| `project:acme-backend` / `project:acme-ui` | Author / Runner | Associates the card with the target repository config |
| `plan:approved` | Issue author / Dev | Unblocks an escalated plan in `Planned` to proceed to Build |
| `release:approved` | `ReleaseAuthorizers` | Triggers staging deploy + health checks for a `release-ready` card |
| `decision:fix` | PO | Sends a diagnosed `Operate` card back to `Idea` to be fixed |
| `decision:schedule` / `decision:dismiss` | PO | Closes the `Operate` finding and triggers `Learn` |

---

## Troubleshooting

- **`Missing Trello credentials`**: Restart your terminal after setting `TRELLO_API_KEY` / `TRELLO_TOKEN` so the new environment variables are loaded.
- **`invalid model selection` from `agy`**: Remove explicit model overrides (`"model": null`, `"stageModels": {}`) or pick exact names listed by `agy models`.
- **`ai-<stage>-failed` label on a card**: Check the JSONL session log under `<logDir>/runs/` for the error, fix the issue, remove the `ai-<stage>-failed` label from the card, and the next poll retries it.
- **`Rails rejected ... output`**: The agent modified a file outside the stage's allowed boundary or wrote a secret-like string; inspect the card comment and session log before retrying.
- **Staging rollback triggered**: An `Incident` card is automatically created in the `Operate` list with the failing health-check URLs and rollback output.

# Set Up the Level 4 Antigravity (`agy`) SDLC Runner

A one-time setup (~15 minutes) to run the autonomous Level 4 SDLC loop on your machine using **Antigravity CLI (`agy`)**, **Trello** (stage board, questions and answers), and **GitHub** (`gh` CLI for branches & PRs), targeting **`acme-app`** (`acme-backend` + `acme-ui`) or any other repository. For the runner overview, see [README.md](README.md).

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
Copy-Item tools/sdlc-runner/templates/team.example.json "$runnerHome\team.json"
```

Edit `sdlc-level4.config.json` and update:

| Key | Value |
|---|---|
| `runBy` | Your GitHub username |
| `cli` | `"agy"` (default) or `"gemini"` |
| `model` / `stageModels` | Leave `null` / `{}` to use your default `agy` model, or set exact model names from `agy models` |
| `buildAuthors` | Trello usernames allowed to trigger unattended Build |
| `teamPath` | The team file (default `./team.json`): `{ "team": ["trello-username", ...] }`. Only a comment from someone in it answers an open question or starts a release that was asked. No file or an empty list: nobody answers, and every question waits. Without a team file an older `rolesPath` file is read and everyone it names is in the team |
| `designCheck` | `true` (default): before a specification is published a separate read-only session checks it once and reports; the Design agent corrects what the documents settle, and what only a person can decide is asked (`[Design: check]`). `false` switches the check off |
| `projects.<name>.adrDir` | Where the decision records are, in the documents repository (default `docs/adr`). Template: `templates/adr.md` |
| `projects.<name>.autoMerge` | `true`: when the review team leaves nothing open the runner merges the pull request at the reviewed commit. `false` (default): the pull request is left for a person in the team to merge. The review team votes either way |
| `projects.<name>.deployAutoRollback` | `true`: a release whose way back the deploy agent judged safe goes out without asking anyone, and is taken back by `rollbackCommand` when the check fails. `false` (default): every release is asked on the card |
| `trello.boardId` | Your Trello Board ID from Step 2 |
| `worktreeRoot`, `logDir`, `releaseRoot` | Paths inside `$runnerHome` (e.g. `./.sdlc-worktrees`, `./.sdlc-logs`, `./.sdlc-releases`) |
| `projects.<name>.repoPath` | Path to each dedicated clone from Step 3 |
| `projects.<name>.baseBranch` | Base branch (`main` for `acme-backend` and `acme-ui`) |
| `requires` | Versions the machine must have, for example `{ "node": ">=22.22.0" }`. Only `node` and only `>=x.y.z` are understood. Checked before every stage |
| `maxRepairRounds` | How many times the agent may repair a red gate in the same worktree before a person is called (default `2`). Give a number, or an object such as `{ "default": 2, "build": 3 }` for one value per stage |
| `checkTimeoutMinutes`, `e2eTimeoutMinutes`, `deployTimeoutMinutes` | Time limits in minutes (defaults `20`, `15`, `30`). The first two can also be set per project and per repository. A command that runs longer is stopped together with everything it started |
| `projects.<name>.repos.<repo>.checkCommand` | Verification command (`.\gradlew.bat test` for backend; `npm run lint && npm run test:unit` for UI) |
| `projects.<name>.repos.<repo>.setupCommand` | Run once in each new worktree before the agent starts (install packages, generate test keys). Keep it out of `checkCommand`. A failing setup blocks the card as `environment` |
| `projects.<name>.repos.<repo>.preflight` | List of `{ "name", "command" }`. The runner runs each one before Build and Verify; exit code 0 is green |
| `projects.<name>.repos.<repo>.generatedPaths` | Globs for tracked files that tools rewrite (a generated `openapi.json`, a lock file). They never fail a stage. In a stage that writes code they are committed when the agent changed them; in a read-only stage the runner puts them back |
| `projects.<name>.repos.<repo>.protectedPaths` | Globs for files the gates depend on (build files, test and lint configuration). If a repair round changes one, the runner stops and calls a person. A change the Build agent makes is allowed, and is named in the "Build Done" comment (`Protected files changed: ...`). The pull request body of Verify names the protected files the story changed and the test files it deleted (`Test files deleted: ...`) |
| `projects.<name>.deployCommand` | Staging deploy command (or `null` while running Define → Verify only) |
| `projects.<name>.deployRepo` | The clone that `deployCommand` and `rollbackCommand` run in. Required when the project has several repositories and a `deployCommand` |
| `projects.<name>.deployPreflight` | Same shape as `preflight`, run before the release (registry login, SSH to the host) |
| `projects.<name>.rollbackCommand` | Command run automatically if the deploy or the post-deploy health checks fail |
| `projects.<name>.healthChecks` | Array of `{ "url": "http://localhost:8092/..." }` endpoints |
| `projects.<name>.healthTimeoutSeconds` | How long the runner keeps probing the health checks, every 10 seconds, before it calls them red (default `180`). `0` means one probe and no waiting |

`*` in `generatedPaths` and `protectedPaths` matches any characters, slashes included. There is no `**`. Write `*openapi.json`, not `**/openapi.json`.

The story's `checkCommand` and `e2eCommand` gates get these environment variables (`setupCommand` and the check of the base branch do not get them): `CI=1`, `SDLC_CARD` (the card number), `SDLC_STORY_SLUG` and `SDLC_EVIDENCE_DIR` (where the story's screenshots go). The deploy and rollback commands get `SDLC_CHANGED_REPOS`, and `{changedRepos}` in the command text is replaced by the same list: the repositories whose pull request for this story is merged.

Put the Trello usernames of your team in `team.json` (one flat list, no roles), and review `plan-policy.json` (which escalates `*customer*`, `*medical*`, `*changeLog*`, `*jwt*`, and `quasar.config.ts` by default).

---

## 5. Run `doctor` and Dry Run

Verify all CLIs, credentials, and target paths:

```powershell
node tools/sdlc-runner/cli.js doctor --config D:\Dev\sdlc-runner\sdlc-level4.config.json
```

`doctor` also runs every `requires`, `preflight` and `deployPreflight` entry and prints one line for each. The runner runs the same checks before each stage, so a green `doctor` means the stages will not stop for the machine.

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

Run **one runner per board**. Two runners on the same board are not supported.

At the start of each poll the runner first tidies up. It posts failure reports that Trello would not take earlier. It removes an `ai-working:<stage>` label when no runner holds it any more: the runner stopped, or the claim is older than `lockMinutes` (default 60). It also checks the cards that carry `ai-blocked:env` or `ai-blocked:base-red` and removes the label when the cause has cleared. With `--dry-run` it only reports what it would do.

---

## Where a person answers

A stage stops only for an open question. The runner asks it in a comment on the card (and on Telegram when enabled); anyone in `team.json` answers. No label approves anything.

| The comment starts with | What it asks | How to answer |
|---|---|---|
| `**AI Agent — Define` / `**AI Agent — Design` | what is built, what the code leaves open, what the spec check cannot settle | a comment on the card |
| `**AI Agent — Build: open questions` | each escalation of the plan (the card gets `ai-planned`) | a comment: go on, or what to change |
| `**AI Agent — Verify: open questions` | what the review team cannot decide (the card gets `ai-verify-waiting`) | a comment: go on, or what to change. Code unchanged: the story goes on at once. Code changed: the check and the whole review run again |
| `**AI Agent — Deploy: open question` | a release the runner cannot take back by itself, with the reasons | a comment whose first word is `release`. Any other reply leaves it waiting |
| `**AI Agent — Diagnosis` | what to do with a defect or incident | a label (below) |

The answers are copied into the story's `questions.md` with their source. To change a specification that is already written: comment what is wrong and remove `ai-specified`.

On Telegram, a reply to the runner's message (or `#<card> <text>`) is posted on the card as a comment. `/release <card>` writes the comment `release`. Replies arrive on the card under the Trello account whose token the runner uses, so they count when that account is in `team.json`: treat membership of the Telegram group as membership of the team.

## Labels on Trello

| Label | Who adds it | Effect |
|---|---|---|
| `project:acme-backend` / `project:acme-ui` | Author / Runner | Associates the card with the target repository config |
| `decision:fix` | A person in the team, after the diagnosis | Sends a diagnosed `Operate` card back to `Idea` to be fixed. A decision label added before the diagnosis is removed with a comment |
| `decision:schedule` / `decision:dismiss` | A person in the team, after the diagnosis | Closes the `Operate` finding and triggers `Learn` |
| `ai-planned` | Runner | The plan asked the team; Build goes on when the questions are answered |
| `ai-verify-waiting` | Runner | The review asked the team; removed when the questions are answered |
| `route:agent` / `route:human` | Runner | How the story got through review: nobody was asked, or the team answered. Count them weekly |
| `plan:approved`, `release:approved` | nobody | No longer read. Remove them from the board when you like |
| `ai-blocked:env` | Runner | The machine does not meet a requirement. Clears by itself when the runner finds the cause fixed (see Troubleshooting) |
| `ai-blocked:base-red` | Runner | The base branch fails the same command as the story. Clears by itself when the base is green again |
| `ai-<stage>-failed` | Runner | The stage failed after its repair rounds. A person reads the comment and removes the label to run the stage again |
| `defect` + `base-red` | Runner | One card in the backlog list for a red base branch (see Troubleshooting). A person may add `base-red` to a card that repairs the base; that card is not blocked by the red base |

The author of a comment is checked against `team.json`. The author of a label is not: the runner posts to Trello with a person's own token, so it cannot tell a person's label from its own; for the `decision:*` labels treat the board's permissions as the control. `buildAuthors` and `releaseAuthorizers` are not enforced.

---

## Files the runner keeps

All under `logDir` unless noted.

| File | What it holds | If you delete it |
|---|---|---|
| `runs/` | The full output of every command and agent run | Safe. You lose the logs the failure comments point to |
| `base-checks/` | Results of the base-branch check, one file per repository, commit and command | Safe. The runner measures the base again |
| `cards/<card>.jsonl` | One line per step, gate, repair round and outcome for the card. Learn reads it | Safe. Learn then has only the comments |
| `runner-state.json` | Which card a runner is working on, which cards are blocked and why, failure reports not yet posted | Safe while no runner is running. Blocked cards are then checked with every preflight set; a report not yet posted is lost |
| `verdicts/<card>-waiting.json` | The commits the review team voted on while a story waits for an answer | The next answer brings the check and the whole review again |
| `checks/<card>-<time>.json` | The reports of the spec check | Safe |
| `<releaseRoot>/<project>/cards/<card>-judgement.json` | The deploy agent's judgement of the way back | The release is asked on the card |
| `<releaseRoot>/<project>/cards/<card>.json` | What the release did for the card: deployed, released, rolled back, or rollback failed | Do not delete. It is what stops a card from being deployed or rolled back twice |

---

## Troubleshooting

- **`Missing Trello credentials`**: Restart your terminal after setting `TRELLO_API_KEY` / `TRELLO_TOKEN` so the new environment variables are loaded.
- **`invalid model selection` from `agy`**: Remove explicit model overrides (`"model": null`, `"stageModels": {}`) or pick exact names listed by `agy models`.
- **`ai-<stage>-failed` label on a card**: Read the comment (it names the class, the cause and what to do next) and the log it points to, fix the cause, remove the `ai-<stage>-failed` label from the card, and the next poll retries it.
- **`Rails rejected ... output`**: The agent modified a file outside the stage's allowed boundary or wrote a secret-like string. The runner first asks the agent to repair it; if the rounds run out, inspect the card comment and the log before retrying.
- **Staging rollback triggered**: An `Incident` card is automatically created in the backlog list with the failing health-check URLs and rollback output. The card gets `release-failed` and `ai-release-failed`. To release again, fix the cause, then remove `ai-release-failed`; a release that was asked is asked again and needs a new `release` reply. Until then the release record stops a second deploy or rollback.

Every failure comment starts with a class. What to do for each:

- **`environment`** (label `ai-blocked:env`): The machine is not ready: a `requires` entry, a `preflight` or `deployPreflight` command, a `setupCommand`, a command that cannot start or times out, or a release clone that is not clean. Read the cause and fix the machine (install the version, log in to the registry, remove local changes in the clone). Do nothing to the card: the runner checks again at each poll (`requires`, the preflight commands, and whether `git`, `gh` and the agent CLI start), removes the label itself and goes on. A block found by preflight or `setupCommand` spent no agent run; a gate command that could not start or timed out after the agent did, and the agent's work is kept on the story branch. A cause the poll does not measure (a red `setupCommand`, a gate that cannot start or times out) may block the card again on the next try: the label comes back without a second comment, and each repeat of the same cause waits longer before the next try (the poll interval, doubled per repeat, at most 6 hours). A blocked card does not count toward `maxIssuesPerRun`. Removing the label yourself runs the card at the next poll and starts the count anew.
- **`base-red`** (label `ai-blocked:base-red`): The base branch fails the same command as the story, so the story is not at fault. The runner opens one card with labels `defect` and `base-red` in the backlog list, with the failing output, and no second one while it is open. Repair the base through that card. The card that repairs the base must carry the label `base-red` (add it yourself); it skips the base check, and its own checks must be fully green. When the base is green again the runner removes `ai-blocked:base-red` from the blocked cards and comments on the defect card. Closing the defect card is your decision.
- **`story-red`** (label `ai-<stage>-failed`): A gate was still red after `maxRepairRounds` rounds. The work is kept and pushed on the story branch; the comment gives the branch and the last commit. Read the full log, fix by hand on that branch or correct the card, then remove the label.
- **`needs-human`** (label `ai-<stage>-failed`): A repair round changed a `protectedPaths` file or deleted a test. The runner will not let the agent decide that. Look at the commit on the branch, keep or revert the change, then remove the label.
- **`agent`** (label `ai-<stage>-failed`): The agent CLI exited with an error or timed out, twice. Run `agy --version`, check your login and quota, then remove the label.
- **`harness`** (label `ai-<stage>-failed`): The runner itself failed: Trello, GitHub or git. Work that was already pushed is kept. Read the comment, fix the access or network problem, remove the label. If Trello was not reachable, the runner keeps the report and posts it at the next poll; the stage is not run again before that.

Release. A release deploys only the repositories whose pull request for the story is merged. While a pull request is still open the release waits. The release clones must have no local changes and no commits that are not on `origin/<base>`. If `deployCommand` ran and the runner stopped before the health result was written, the next poll sets `ai-release-failed`, comments once ("deployed, health result unknown: check staging") and sends a Telegram notice; it never deploys or rolls back by itself from there. Check staging: healthy, set `released` and move the card to the staging list; not healthy, roll back by hand. To run the release again, remove `ai-release-failed`; a release that was asked is asked again.

Learn pushes a branch only when it proposes a change to the harness. A lesson without a change is only a comment on the card.

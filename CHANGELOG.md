# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

Level 4 runner (`tools/sdlc-runner`): a stage stops only for an open question. Ported from the AI SDLC kit's harness changes of 2026-12-18.

### Changed
- **One team, no roles.** `team.json` (`{ "team": [...] }`, config key `teamPath`) lists the Trello usernames whose comments count. Anyone in it answers any question; a comment from anyone else starts nothing. `doctor` fails on an empty team.
- **No approval labels.** `plan:approved` and `release:approved` are no longer read. A plan that escalates asks: the runner writes each escalation into `questions.md` as `[Build: <kind>]`, and a team comment answers it. The review team's reasons are asked the same way (`[Verify: <reason>]`, label `ai-verify-waiting`).
- **Verify:** the review team (spec, security, scope, UX) votes on every story, not only on defect fixes, and whether or not `autoMerge` is on. An escalated plan and the kind of work are no longer rails; a comment from outside the team and a changed protected file are. With `autoMerge` on and nothing open the runner merges the pull request at the reviewed commit.
- **Deploy:** the deploy agent judges whether the way back is safe (`.define/result.json`: `risk`, `rollbackSafe`, `reasons`). A release the runner can take back by itself goes out without asking (new project key `deployAutoRollback`, default off); any other is asked on the card and starts on a team comment whose first word is `release`.
- **Define and Design:** the runner counts open questions itself, fail closed (a `Q-` heading that does not say `answered` is open). Design gets only the team's comments since the Define comment.
- **Operate:** a `decision:*` label counts only after the diagnosis.
- **Telegram:** a reply is a comment on the card; it adds no approval label. `/release <card>` writes the word `release`.
- Stage comments are short: Done, Open, Details.

### Added
- **Spec check:** before a specification is published a separate read-only session checks it once (`skills/sdlc-design/CHECK.md`, config `designCheck`). The Design agent corrects what the documents settle; what only a person can decide is asked as `[Design: check]`.
- **Answer run for Verify** (`skills/sdlc-verify/ANSWER.md`): records the team's answers and changes code only when an answer asks. Code unchanged: the story goes on at once; code changed: the check and the whole review run again.
- **Knowledge index:** before each agent run the runner writes `.define/knowledge.md` from the documents repository: decisions in force (`docs/adr/`, template `tools/sdlc-runner/templates/adr.md`), each story's questions with their answers, the lessons. A decision in force binds.
- `tools/sdlc-runner/templates/team.example.json`.

### Migration
- Create `team.json` beside your config. Until you do, an existing `roles.json` (`rolesPath`) is read and everyone it names is in the team.
- A card waiting on `plan:approved` or `release:approved` is asked again as a question on its next poll; answer in a comment.
- Every release is asked until you set `deployAutoRollback: true` and a `rollbackCommand` for the project.
- Verify now spends four specialist runs on every story.

## [1.7.0] - 2026-11-20

### Changed
- `rules/AGENTS.md` defines the Cross-Layer Rule, replacing the 3-Layer Rule: test cases assert at the layers the change touches (see `rules/AGENTS.md`), not a fixed Database / DTO / UI trio. The layers are listed in the project profile (`templates/project_profile_template.md` gained a `## Layers` section).
- Agents read `docs/project_profile.md` first when it exists. Projects create it from `templates/project_profile_template.md`.
- Lint, type-check and test commands come from the project profile; without one, agents detect them from the manifest and say which they used. `./gradlew`, `vue-tsc` and `build-local-with-test.bat` are no longer defaults.
- Product-domain examples (attendance, penalties) in the rules, skills and templates are replaced by a neutral order-with-coupon example.
- The frontend taste rules are removed from `rules/AGENTS.md` section 5 and live in the `responsive-frontend-expert` skill; `landing-page-design` points there.
- Layering follows the project's existing layering; the default for a new backend service is Controller -> Service -> Repository -> Entity.
- `fix-bug` writes the failing test first only at a correct seam (per `diagnosing-bugs` Phase 5); otherwise the missing seam is recorded as a finding.
- `writing-for-agents` targets `GEMINI.md` instead of `CLAUDE.md`.

### Fixed
- Dangling references: `tdd` points to `review-code`; `ai-native-sdlc` no longer cites a nonexistent `/deploy`; `wait-what` points to `domain-modeling`; `implement` states the vertical-slice order.

### Added
- `test/kit-content.test.js` guards against leaked domain vocabulary, hard-coded stack commands and dangling references.
- README: a "Project profile" note.

### Migration
- Teams that relied on the global frontend rules in `AGENTS.md` now get them only when the `responsive-frontend-expert` skill is used.
- Copy `templates/project_profile_template.md` to `docs/project_profile.md` and list your layers and commands there.
- Existing `test_cases.md` files that say "3-Layer" keep working; the new name is Cross-Layer.

## [1.6.0] - 2026-11-19

### Fixed
- `git-guardrail`: force push is denied on any branch (`--force`, `-f`, short clusters such as `-fu`, `+refspec`); `--force-with-lease` is allowed except to `main`/`master`.
- `git-guardrail`: pushes to `main`/`master` are denied via any remote, `HEAD:main`, `--all`/`--mirror`, or a bare `git push` (or `HEAD` / `@` as the refspec) while on main.
- `git-guardrail`: every segment of a chained command is checked (`&&`, `||`, `;`, `|`, `&`, newline, `$(...)`, backticks), plus a second pass with quotes stripped. Common wrappers are seen through (`sudo`, `env`, `VAR=x`, `command`, `time`, `nohup`, `xargs`, `exec`, absolute paths, `git.exe`, `eval`, and `bash`/`sh`/`zsh`/`pwsh`/`powershell`/`cmd` with `-c`), including wrapper options that take a value (`sudo -u git`, `env -u X`, `xargs -n 1`); behind any other prefix command (`timeout`, `nice`, `doas`, ...) the first `git`, shell or delete command is checked. `plan-boundary` sees commits behind the same prefixes.
- `git-guardrail`: root-delete guard covers recursive `rm`, `Remove-Item`/`ri`, `rd`/`rmdir` and `del`/`erase` of `/`, `/*`, `//`, `/.`, `~`, `$HOME`, `$env:USERPROFILE`, and a drive root (`C:\`, `C:\*`).
- `secret-scan`: also blocks `sk-ant-`, `sk-proj-`, `sk-svcacct-`, `sk-admin-` and legacy hyphen-free `sk-` keys, Google `AIza` keys, `github_pat_` tokens, and literal `Bearer <token>` values (any case). `Bearer $ENV_VAR` stays allowed, and names containing `sk-` (such as branch `feature/sk-1234-login`) are not flagged.
- `plan-boundary`: finds the plan at `docs/plans/<branch>.md`, then `implementation_plan.md`; matches files by repo-relative path (a trailing `/` covers a directory); catches `git add` in the same chain (`git add <paths>` checks those paths; `-A`, `-u`, `.`, `:/`, a `git add` with no written-out paths such as `xargs git add`, computed paths such as `$FILES` or `$(...)`, and paths added in a different directory from the commit check the whole worktree), `commit -a`, commit pathspecs, and `git -C <dir>`.
- Hook prompts use Antigravity's `force_ask` decision instead of `ask`. Antigravity's `ask` "respects 'Always Allow' settings", so with terminal commands set to run without review, the no-plan, scope-creep and `git reset --hard` prompts were approved silently. `force_ask` always prompts.
- `git-guardrail` and `plan-boundary` follow literal `cd` / `Set-Location` / `pushd` earlier in the command and `git -C`, so they check the right repo when the workspace is a parent folder of it (Antigravity passes the workspace folder as the working directory). Before, `cd repo; git commit` from a parent folder skipped the plan check, and `cd repo; git push` on `main` was not denied.
- Installers: `hooks.json` gets absolute hook paths at install, so the hooks run from any workspace. Each hook command names the Node executable by absolute path too, so hooks run even when the hook runner has no `node` on `PATH`. The CLI and `install.ps1` fail loudly if hook linking fails or links nothing; the shell installers only warn when Node is missing.
- `--global` / `--local` from a working copy no longer copy `.git`, `node_modules`, `.superpowers`, `.agents` or `.worktrees`. Copying `.git` failed with `EPERM` over an earlier git-clone install and left `hooks.json` unlinked.

### Changed
- `plan-boundary` asks when no plan exists for the branch, instead of allowing the commit silently, in repos that opt in by having a `docs/plans/` directory at the repo root. Repos without it are not prompted, so a global install does not prompt on every commit machine-wide.
- `rules/AGENTS.md` section 2 is now a single approval ladder; skills and templates point to `docs/plans/<branch>.md`.
- Tests run with the built-in runner: `npm test` is `node --test`.
- Shell installers honour an `AGY_KIT_REPO` environment override for the clone URL.
- README documents that the hooks inspect `run_command` calls only.

### Added
- `bin/link-hooks.js` for Git submodule installs: `node .agents/plugins/antigravity-starter-kit/bin/link-hooks.js`.
- `docs/checklists/antigravity-live-check.md`, a manual check against a real Antigravity install.

### Migration
- Re-run the installer to get absolute hook paths in `hooks.json`. Git submodule and committed local installs: every developer must run `node <install-dir>/bin/link-hooks.js` (for example `node .agents/plugins/antigravity-starter-kit/bin/link-hooks.js`) after each clone, pull, submodule update or move of the install folder.
- A committed `hooks.json` with absolute paths will not work on other machines: the hook files it names do not exist there. Add the link step to your project's own workflow (a `postinstall` script or a setup note). `bin/cli.js --verify` now warns, prints the fix command and exits 1 when a hook path or the Node executable in `hooks.json` does not exist.
- `hooks.json` names the Node executable that ran the installer. After moving or upgrading Node to a different path (for example switching versions with nvm), re-run the installer or `link-hooks.js`.
- Move plans to `docs/plans/<branch>.md` (each `/` in the branch name becomes `-`).
- Commits with no plan now prompt for approval instead of passing silently, but only in repos that have a `docs/plans/` directory. Create `docs/plans/` (for example with a `.gitkeep`) to opt a repo in.
- `--force-with-lease` is now allowed on feature branches; plain force push stays denied.
- `rmdir /s` / `rd /s` of a folder below a drive root is no longer denied (1.5.0 denied every such path on `C:`, including `C:\work\build`). This also allows `rmdir /s C:\Users\<you>`; only a drive root such as `C:\` is denied.
- Updating an existing install (re-running the CLI, `install.sh` or `install.ps1` over a git clone) runs `git checkout -- hooks.json` before pulling, which discards any custom hooks your team added to the installed `hooks.json`. Back them up before updating and add them back afterwards.

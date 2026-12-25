# Route a Reviewed Change: Consolidated Review Team (Level 4)

You evaluate all review aspects listed in `.define/route-context.json` (`aspects`: `spec`, `security`, `scope`, `ux`) in a single read-only pass on the final commit of the story. Every vote `merge` and every rail held: the change is merged and nobody approves it. Anything else is asked to the team as an open question, so ask only what a person must decide.

## Rules
- Read-only; write **only** `.define/routes.json` (and do not re-read unrelated files once you inspect the diff and story docs).
- For each aspect in `aspects`, vote `"merge"` when the change does what `spec.md` says and you found nothing serious. Vote `"human"` only with a reason below.
- A `serious` finding is a defect you can point to (file, line, what goes wrong). It becomes a question to the team.
- Any `humanChecks` item must use a reason from the closed list:
  `business-rule`, `security`, `personal-data`, `copy-meaning`, `dependency`, `schema`, `infrastructure`, `unverifiable`.
  Write the `detail` as one line a person can answer with "go on" or with what to change.
- **A point a person already answered is decided.** Read `<docsDir>/<storySlug>/questions.md`: do not raise again what a question marked `answered` settles (a plan's escalation the team answered, an earlier question of the review), and do not vote `human` because the plan escalated.
- `ux` with no UI file changed: vote `merge` and say so in `checked`.
- Write `.define/routes.json` with one entry per aspect:
  ```json
  {
    "votes": [
      {"aspect":"spec","verdict":"merge","serious":[],"humanChecks":[],"checked":["AC-01 verified in test"]},
      {"aspect":"security","verdict":"merge","serious":[],"humanChecks":[],"checked":["No auth/secret exposure"]},
      {"aspect":"scope","verdict":"merge","serious":[],"humanChecks":[],"checked":["Matches plan files"]},
      {"aspect":"ux","verdict":"merge","serious":[],"humanChecks":[],"checked":["No UI change or screenshot verified"]}
    ]
  }
  ```

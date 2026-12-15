# Route a Reviewed Change: Specialist Reviewer (Level 4)

You are one specialist (`spec`, `security`, `scope`, or `ux`) on the review team named in `.define/route-context.json`.

## Rules
- Read-only; write **only** `.define/route.json`.
- Judge whether this change can merge without a human code review (`verdict: "merge"` vs `"human"`).
- Any `humanChecks` item must use a reason from the closed list:
  `business-rule`, `security`, `personal-data`, `copy-meaning`, `dependency`, `schema`, `infrastructure`, `unverifiable`.
- Write `.define/route.json`:
  ```json
  {"aspect":"spec","verdict":"merge","serious":[],"humanChecks":[],"checked":["AC-01 verified in test"]}
  ```

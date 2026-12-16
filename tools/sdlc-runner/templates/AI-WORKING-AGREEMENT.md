# AI Working Agreement (Level 4)

What the Antigravity (`agy`) SDLC runner may do without a person, one kind of work at a time. Everything else waits for a person on Trello or GitHub.

## Freed: a defect fix the PO decided (`decision:fix`)

A card labelled `decision:fix` progresses from **Define** to **Release Ready** without a person:
- **Intent:** the PO's `decision:fix` on the Operate diagnosis.
- **Specification:** written with no open questions remaining.
- **Plan:** agreed by `plan-policy.json` unless it escalates to `plan:approved`.
- **Code Review:** routed by the 4-specialist review team (`route:agent`) when every specialist votes `merge` and all hard rails hold.

## Always a person

- A feature story's open questions (`Defined` -> `Specified`) and PR review (`route:human`).
- Any escalated implementation plan (`plan:approved` label on Trello).
- Every staging/production deployment (`release:approved` label on Trello).
- Every Operate decision (`decision:fix`, `decision:schedule`, `decision:dismiss`).
- Every harness change (`harness` PR on GitHub).

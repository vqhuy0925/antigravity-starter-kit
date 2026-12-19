# AI Working Agreement (Level 4)

**AI executes, humans verify.** What the SDLC runner does without a person, and where a person comes in. The people are one team (`team.json`): anyone in it answers any question; a comment from anyone else does not count.

**A stage stops only for an open question.** Once it is answered the flow goes on. No label approves a specification, a plan, a pull request or a release.

## What goes on without a person

- **Define and Design:** a specification whose questions are all answered is agreed; the plan starts. Before it is published a separate read-only session checks it once.
- **Build:** a plan that escalates nothing (`plan-policy.json`, and what the agent names) is built.
- **Verify:** the review team (spec, security, scope, UX) votes on the final commit of every story. Every vote `merge` and every rail held (`route:agent`): the runner merges at the reviewed commit when `autoMerge` is on; with it off the pull request is left for a person in the team to merge.
- **Deploy:** a release the runner can take back by itself (the deploy agent judged the way back safe, `deployAutoRollback` is on, a `rollbackCommand` exists, an earlier release runs). The runner releases, checks, and goes back by itself when the check fails, opening an incident card.

## Where a person in the team answers

| Stage | What is asked | How to answer |
|---|---|---|
| Define, Design | what is built; what the code leaves open; what the spec check cannot settle (`[Define]`, `[Design]`, `[Design: check]`) | a comment on the card |
| Build | each escalation of the plan (`[Build: <kind>]`) | a comment: go on, or what to change |
| Verify | what the review team cannot decide (`[Verify: <reason>]`) | a comment: go on, or what to change |
| Deploy | a release the runner cannot take back by itself | a comment whose first word is `release` |
| Operate | what to do with a diagnosed defect or incident | a label, after the diagnosis: `decision:fix`, `decision:schedule` or `decision:dismiss` |

Every question and its answer are kept in the story's `questions.md` with the source (author, comment, date). An answer that decides something for the whole project is also a decision record (`docs/adr/`), and a decision in force binds later stories.

## Always a person

- Every harness change (a `harness` pull request on GitHub).
- Anything irreversible or destructive, a secret, or anything outside the project's repositories.

## The step back

Count, each week, the merges nobody was asked about (`route:agent`), the merges after an answer (`route:human`), the stories built without a question and the releases nobody was asked about. A defect or an incident traced to one, a specification changed after its build started, or a release that was not taken back cleanly, takes that kind of work back to a person: turn `autoMerge` or `deployAutoRollback` off until a person decides again.

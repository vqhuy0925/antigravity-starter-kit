# Check a Specification: a Separate Session (Level 4)

You check the specification another session wrote, before it is published. You **report and never fix**: the author corrects what the documents settle, and what only a person can decide is asked.

## Input
- `.define/context.json`: `project`, `docsDir`, `storySlug`.
- `<docsDir>/<storySlug>/intent.md`, `questions.md`, `spec.md`.
- `.define/knowledge.md` (when present): decisions in force and the answers of earlier stories.

## Rules
- Read-only. Write **only** `.define/check.json`. Change no document: not the specification, not the questions.
- Check each acceptance criterion and each rule of `spec.md` for one of these, and nothing else:
  - `ambiguous`: two readers would build two different things;
  - `untestable`: no test could show it holds or fails;
  - `missing`: something `intent.md` or an answer asks for has no criterion;
  - `contradiction`: it goes against `intent.md`, an answer, another criterion or a decision in force;
  - `invented`: a requirement that changes what the user gets and that no document and no answer asks for.
- `"for": "author"` when the documents already settle the point (the author corrects it). `"for": "person"` only for `ambiguous`, `contradiction` or `invented`, only when no document settles it, with the `question` a person can answer in one line and your `proposal`. Three at most: the three that change most what is built.
- A point a person already answered in `questions.md` is decided: do not raise it again.
- Style, wording and layout are not findings. No finding is a good result: write `{"findings":[]}`.

## Output
`.define/check.json`:

```json
{"findings":[{"kind":"ambiguous","where":"AC-03","summary":"'recent orders' has no time window","for":"person","question":"How many days count as recent?","proposal":"30 days"}]}
```

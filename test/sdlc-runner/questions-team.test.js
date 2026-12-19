'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { loadTeam, isTeamNote, replyNotes, hasReply, noteText } = require('../../tools/sdlc-runner/lib/team');
const {
  listQuestions, countOpen, addStageQuestions, addCheckQuestions, questionLine, QUESTION_MARKERS,
} = require('../../tools/sdlc-runner/lib/questions');
const { isDesignReady, NO_OPEN_QUESTIONS_MARKER } = require('../../tools/sdlc-runner/lib/trello');
const { evaluateRouteDecision } = require('../../tools/sdlc-runner/lib/route');
const { evaluatePlanEscalation } = require('../../tools/sdlc-runner/lib/policy');
const { readCheckResult, checkLine } = require('../../tools/sdlc-runner/lib/spec-check');
const { buildKnowledgeIndex, isDecisionRecordPath } = require('../../tools/sdlc-runner/lib/knowledge');
const { isPathAllowedForStage } = require('../../tools/sdlc-runner/lib/rails');
const { getReleaseAsk, getReleaseGo, RELEASE_QUESTION } = require('../../tools/sdlc-runner/stages/deploy');
const { parseTelegramReplyText } = require('../../tools/sdlc-runner/lib/telegram');

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-q-'));
}

// Trello gives comments newest first.
function newestFirst(...oldestFirst) {
  return oldestFirst.map((c, i) => ({ id: `c${i + 1}`, date: `2026-12-0${i + 1}`, ...c })).reverse();
}

// --- team ---

test('team: read from team.json; a name that is not a username throws', () => {
  const dir = tmp();
  const teamPath = path.join(dir, 'team.json');
  fs.writeFileSync(teamPath, JSON.stringify({ team: ['ann', 'bob', 'ann'] }));
  assert.deepStrictEqual(loadTeam({ teamPath }), ['ann', 'bob']);
  fs.writeFileSync(teamPath, JSON.stringify({ team: ['ann smith'] }));
  assert.throws(() => loadTeam({ teamPath }), /not a Trello username/);
});

test('team: no file is an empty team; an older roles file gives everyone it names', () => {
  const dir = tmp();
  assert.deepStrictEqual(loadTeam({ teamPath: path.join(dir, 'team.json') }), []);
  const rolesPath = path.join(dir, 'roles.json');
  fs.writeFileSync(rolesPath, JSON.stringify({ '*': { PO: ['ann'], Dev: ['bob'] }, app: { QE: ['ann', 'cy'] } }));
  assert.deepStrictEqual(loadTeam({ teamPath: path.join(dir, 'team.json'), rolesPath }), ['ann', 'bob', 'cy']);
});

test('team: only a comment from the team counts, never the AI\'s, and nobody\'s with an empty team', () => {
  assert.strictEqual(isTeamNote({ author: 'ann', text: 'yes' }, ['ann']), true);
  assert.strictEqual(isTeamNote({ author: 'eve', text: 'yes' }, ['ann']), false);
  assert.strictEqual(isTeamNote({ author: 'ann', text: '**AI Agent — Define (#1)**' }, ['ann']), false);
  assert.strictEqual(isTeamNote({ author: 'ann', text: 'yes' }, []), false);
  assert.strictEqual(isTeamNote({ text: 'yes' }, ['ann']), false);
});

test('team: the replies are the team\'s comments after the newest question comment', () => {
  const marker = QUESTION_MARKERS.Build;
  const comments = newestFirst(
    { author: 'ann', text: 'early talk' },
    { author: 'ann', text: `${marker} (#7)**\n\n- Q-003` },
    { author: 'eve', text: 'go on' },
    { author: 'ann', text: '**AI Agent — Build failed (#7): agent**' },
    { author: 'bob', text: '**Human Reply (Telegram @bob)**\n\ngo on' }
  );
  const notes = replyNotes(comments, marker, ['ann', 'bob']);
  assert.deepStrictEqual(notes.map((n) => [n.author, n.text]), [['bob', 'go on']]);
  assert.strictEqual(hasReply(comments, marker, ['ann']), false);
  assert.strictEqual(hasReply(comments, marker, []), false);
  assert.strictEqual(replyNotes([{ author: 'ann', text: 'go on' }], marker, ['ann']).length, 0);
  assert.strictEqual(noteText({ text: '**Human Reply (Telegram @x)**\n\nrelease now' }), 'release now');
});

test('design is ready on a team reply or a Define comment without open questions, for nobody else', () => {
  const define = { author: 'runner', text: '**AI Agent — Define (#1)**\n\nQ-001?' };
  const team = ['ann'];
  assert.strictEqual(isDesignReady(newestFirst(define), team), false);
  assert.strictEqual(isDesignReady(newestFirst(define, { author: 'eve', text: 'A' }), team), false);
  assert.strictEqual(isDesignReady(newestFirst(define, { author: 'ann', text: 'A' }), team), true);
  assert.strictEqual(isDesignReady(newestFirst(define, { author: 'ann', text: 'A' }), []), false);
  const none = { author: 'runner', text: `**AI Agent — Define (#1)**\n\nok\n\n${NO_OPEN_QUESTIONS_MARKER}` };
  assert.strictEqual(isDesignReady(newestFirst(none), []), true);
  // A Design comment that still asks waits for a new reply; a failure report does not hide the answer.
  const asks = { author: 'runner', text: '**AI Agent — Design (#1)**\n\nStill open: Q-002' };
  assert.strictEqual(isDesignReady(newestFirst(define, { author: 'ann', text: 'A' }, asks), team), false);
  const failed = { author: 'runner', text: '**AI Agent — Design failed (#1): agent**' };
  assert.strictEqual(isDesignReady(newestFirst(define, { author: 'ann', text: 'A' }, failed), team), true);
  assert.strictEqual(isDesignReady([], team), false);
});

// --- questions ---

test('questions: a heading that does not say answered is open (fail closed)', () => {
  const text = [
    '# Questions', '## Open',
    '### Q-001 [Define] open: which login?', 'AI proposal: Google', 'Answer:',
    '### Q-002 [Build: security] answered: the plan needs a decision', 'Answer: go on (ann, comment c9, 2026-12-18)',
    '### Q-003 whatever shape this has',
    '### S-001 self-answered: language',
  ].join('\n');
  assert.strictEqual(countOpen(text), 2);
  const all = listQuestions(text);
  assert.deepStrictEqual(all.map((q) => [q.id, q.stage, q.kind, q.open]), [
    ['Q-001', 'Define', '', true], ['Q-002', 'Build', 'security', false], ['Q-003', '', '', true],
  ]);
  assert.strictEqual(listQuestions(text, 'Build').length, 1);
  assert.strictEqual(countOpen('None: the card settles everything this story builds.\n'), 0);
});

test('questions: the runner writes each escalation once, numbered after the last id', () => {
  const file = path.join(tmp(), 'questions.md');
  fs.writeFileSync(file, '# Questions\n\n### S-004 self-answered: x\n\n### Q-002 [Define] answered: y\nAnswer: z\n');
  const ids = addStageQuestions(file, 'Build', ['security: src/auth/jwt.ts', 'dependency: adds `zod`\nsecond line', 'security: src/auth/jwt.ts']);
  assert.deepStrictEqual(ids, ['Q-005', 'Q-006']);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /### Q-005 \[Build: security\] open: the plan needs a decision/);
  assert.match(text, /yes: `dependency: adds 'zod' second line`\./);
  // Asked once, also after it was answered; another text is a new question.
  fs.writeFileSync(file, text.replace('### Q-005 [Build: security] open:', '### Q-005 [Build: security] answered:'));
  assert.deepStrictEqual(addStageQuestions(file, 'Build', ['security: src/auth/jwt.ts']), []);
  assert.deepStrictEqual(addStageQuestions(file, 'Verify', ['security: spec: token never expires']), ['Q-007']);
  const open = listQuestions(fs.readFileSync(file, 'utf8')).filter((q) => q.open);
  assert.deepStrictEqual(open.map((q) => q.id), ['Q-006', 'Q-007']);
  assert.strictEqual(questionLine(open[1]), '- **Q-007**: security: spec: token never expires');
});

test('questions: no file throws unless create is asked; an unknown stage throws', () => {
  const file = path.join(tmp(), 'docs', 'questions.md');
  assert.throws(() => addStageQuestions(file, 'Build', ['schema: x']), /not found/);
  assert.deepStrictEqual(addStageQuestions(file, 'Build', ['schema: x'], { create: true }), ['Q-001']);
  assert.throws(() => addStageQuestions(file, 'Define', ['x']), /no questions are written/);
});

test('questions: a finding of the spec check for a person becomes a [Design: check] question', () => {
  const file = path.join(tmp(), 'questions.md');
  fs.writeFileSync(file, '# Questions\n\n### Q-001 [Define] answered: a\nAnswer: b\n');
  const ids = addCheckQuestions(file, [{ where: 'AC-03', summary: 'no time window.', question: 'How many days?', proposal: '30' }]);
  assert.deepStrictEqual(ids, ['Q-002']);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /### Q-002 \[Design: check\] open: How many days\?/);
  assert.match(text, /Why it matters: no time window \(found by the spec check at AC-03\)\./);
  assert.match(text, /AI proposal: 30\nAnswer:/);
});

// --- plan escalations, route, spec check ---

test('plan: each bullet under Escalations and each policy match is one reason; none means none', () => {
  const plan = '## Files\n- `src/a.ts`\n\n## Escalations\n- dependency: adds zod\n- spec gap: AC-02 has no error case\n\n## Proof\n';
  const res = evaluatePlanEscalation({ files: [], planMarkdown: plan, policy: {} });
  assert.deepStrictEqual(res.reasons, ['dependency: adds zod', 'spec gap: AC-02 has no error case']);
  for (const none of ['None.', '- none', 'None: nothing escalates.']) {
    assert.strictEqual(evaluatePlanEscalation({ files: [], planMarkdown: `## Escalations\n${none}\n`, policy: {} }).escalates, false);
  }
});

test('route: every vote merge and every rail held needs nobody, for any kind of work', () => {
  const merge = (aspect) => ({ aspect, verdict: 'merge', serious: [], humanChecks: [] });
  const votes = ['spec', 'security', 'scope', 'ux'].map(merge);
  const ok = evaluateRouteDecision({ votes, diffLines: 10 });
  assert.strictEqual(ok.route, 'route:agent');
  assert.deepStrictEqual(ok.questions, []);
});

test('route: what the team cannot decide becomes one question per reason', () => {
  const votes = [
    { aspect: 'spec', verdict: 'merge', serious: [], humanChecks: [] },
    { aspect: 'security', verdict: 'human', serious: [{ summary: 'token never expires' }], humanChecks: [{ reason: 'personal-data', detail: 'stores the birth date' }] },
    { aspect: 'scope', verdict: 'human', humanChecks: [{ reason: 'because', detail: 'odd' }] },
    { aspect: 'ux', verdict: 'human' },
  ];
  const res = evaluateRouteDecision({ votes, diffLines: 500, maxLines: 300, uiChanged: true, hasScreenshots: false });
  assert.strictEqual(res.route, 'route:human');
  assert.deepStrictEqual(res.questions, [
    'rail: code diff size: Diff size (500 lines) exceeds AutoMergeMaxLines (300)',
    'rail: a UI change has its screenshots: UI files changed without verification screenshots',
    'serious finding: security: token never expires',
    'personal-data: security: stores the birth date',
    'unverifiable: scope: odd',
    'unverifiable: ux: the vote was not merge and gave no reason',
  ]);
  assert.deepStrictEqual(evaluateRouteDecision({ votes: [] }).questions, ['unverifiable: no specialist vote']);
});

test('spec check: findings are read fail closed; only three kinds, with a question, reach a person', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, '.define'));
  const write = (v) => fs.writeFileSync(path.join(dir, '.define', 'check.json'), typeof v === 'string' ? v : JSON.stringify(v));
  assert.strictEqual(readCheckResult(dir).ok, false);
  write('not json');
  assert.strictEqual(readCheckResult(dir).ok, false);
  write({ findings: [{ kind: 'style', summary: 'x' }] });
  assert.match(readCheckResult(dir).error, /unknown kind/);
  write({ findings: [{ kind: 'ambiguous', summary: 'x', for: 'person' }] });
  assert.match(readCheckResult(dir).error, /no question/);
  const person = (n) => ({ kind: 'invented', summary: `s${n}`, for: 'person', question: `q${n}?` });
  write({ findings: [{ kind: 'untestable', summary: 'u', for: 'person', question: 'q?' }, person(1), person(2), person(3), person(4)] });
  const res = readCheckResult(dir);
  assert.strictEqual(res.ok, true);
  assert.deepStrictEqual(res.person.map((f) => f.summary), ['s1', 's2', 's3']);
  assert.deepStrictEqual(res.author.map((f) => f.summary), ['u', 's4']);
  assert.match(checkLine(0), /nothing found/);
  assert.match(checkLine(3, ['Q-004']), /corrected 2 in a new run; 1 only a person can decide and is asked as Q-004/);
});

// --- knowledge index ---

test('knowledge index: decisions in force, each story\'s questions with their answers, the lessons', () => {
  const dir = tmp();
  const w = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  w('README.md', '# App\n');
  w('docs/adr/0001-money-in-cents.md', '# 1. Money is kept in cents\n\n## Status\n\nAccepted\n\n## Decision\nCents.\n');
  w('docs/adr/0002-old.md', '# 2. Old way\n\n## Status\n\nSuperseded by ADR-0001.\n');
  w('docs/stories/12-login/intent.md', '# Intent: Login with Google\n');
  w('docs/stories/12-login/questions.md', '### Q-001 [Define] answered: which provider?\nAnswer: Google only (ann, comment c1, 2026-12-01)\n\n### Q-002 [Build: security] open: the plan needs a decision\n');
  w('docs/stories/3-setup/spec.md', '# Spec\n');
  w('docs/lessons.md', '# Lessons\n- Keep migrations apart.\n');
  const index = buildKnowledgeIndex({ projectDir: dir, name: 'app' });
  assert.match(index, /^# Knowledge index: app/);
  assert.match(index, /## Decisions in force\n\n- ADR-0001 Money is kept in cents \(accepted\): `docs\/adr\/0001-money-in-cents\.md`/);
  assert.match(index, /## Decisions no longer in force\n\n- ADR-0002 Old way \(superseded by ADR-0001\)/);
  assert.ok(index.indexOf('### #12 login: Login with Google') < index.indexOf('### #3 setup'));
  assert.match(index, /- Q-001 \[Define\] which provider\? → Google only \(ann, comment c1, 2026-12-01\)/);
  assert.match(index, /- Q-002 \[Build: security\] the plan needs a decision → \*\*open\*\*/);
  assert.match(index, /No question was asked\./);
  assert.match(index, /- Keep migrations apart\./);
  assert.match(buildKnowledgeIndex({ projectDir: tmp() }), /No decision is recorded yet\.[\s\S]*No story yet\./);
});

test('rails: a decision record may be written by Design, the plan and the answer run, by Define never', () => {
  const opts = { docsDir: 'docs/stories', storySlug: '7-x', adrDir: 'docs/adr' };
  assert.strictEqual(isDecisionRecordPath('docs/adr/0003-money.md'), true);
  assert.strictEqual(isDecisionRecordPath('docs/adr/deep/0003-money.md'), false);
  assert.strictEqual(isDecisionRecordPath('docs/adr/notes.md'), false);
  assert.strictEqual(isPathAllowedForStage('docs/adr/0003-money.md', 'design', opts), true);
  assert.strictEqual(isPathAllowedForStage('docs/adr/0003-money.md', 'build-plan', opts), true);
  assert.strictEqual(isPathAllowedForStage('docs/adr/0003-money.md', 'define', opts), false);
  assert.strictEqual(isPathAllowedForStage('docs/adr/0003-money.md', 'design', { docsDir: 'docs/stories', storySlug: '7-x' }), false);
  assert.strictEqual(isPathAllowedForStage('src/a.js', 'answer', opts), true);
  assert.strictEqual(isPathAllowedForStage('src/a.js', 'spec-check', opts), false);
});

// --- release ---

test('release: needs nobody only when the runner can take it back by itself', () => {
  const safe = { risk: 'low', rollbackSafe: true, reasons: [] };
  const proj = { deployAutoRollback: true, rollbackCommand: 'undo' };
  assert.deepStrictEqual(getReleaseAsk({ judgement: safe, proj, hasEarlierRelease: true }), []);
  assert.match(getReleaseAsk({ judgement: null, proj, hasEarlierRelease: true })[0], /no readable judgement/);
  assert.match(getReleaseAsk({ judgement: { rollbackSafe: false, reasons: ['a migration'] }, proj, hasEarlierRelease: true })[0], /not safe: a migration/);
  assert.strictEqual(getReleaseAsk({ judgement: safe, proj: { rollbackCommand: 'undo' }, hasEarlierRelease: true }).length, 1);
  assert.strictEqual(getReleaseAsk({ judgement: safe, proj: { deployAutoRollback: true }, hasEarlierRelease: true }).length, 1);
  assert.match(getReleaseAsk({ judgement: safe, proj, hasEarlierRelease: false })[0], /first release/);
});

test('release: the go is a team comment whose first word is release, after the newest question', () => {
  const q = { author: 'runner', text: `${RELEASE_QUESTION} (#5)**\n\nwhy` };
  const team = ['ann'];
  assert.deepStrictEqual(getReleaseGo(newestFirst({ author: 'ann', text: 'release' }), team), { asked: false, by: null });
  assert.deepStrictEqual(getReleaseGo(newestFirst(q), team), { asked: true, by: null });
  assert.strictEqual(getReleaseGo(newestFirst(q, { author: 'ann', text: 'Release it, please' }), team).by, 'ann');
  assert.strictEqual(getReleaseGo(newestFirst(q, { author: 'ann', text: '**Human Reply (Telegram @ann)**\n\nrelease' }), team).by, 'ann');
  for (const text of ['ok', 'please release', 'release-notes look fine', 'released?']) {
    assert.strictEqual(getReleaseGo(newestFirst(q, { author: 'ann', text }), team).by, null, text);
  }
  assert.strictEqual(getReleaseGo(newestFirst(q, { author: 'eve', text: 'release' }), team).by, null);
  assert.strictEqual(getReleaseGo(newestFirst(q, { author: 'ann', text: 'release' }), []).by, null);
  // A release that stopped is asked again: the earlier answer is spent.
  const failed = { author: 'runner', text: '**AI Agent — Staging Release Failed (#5)**' };
  assert.deepStrictEqual(getReleaseGo(newestFirst(q, { author: 'ann', text: 'release' }, failed), team), { asked: false, by: null });
  assert.strictEqual(getReleaseGo(newestFirst(q, { author: 'ann', text: 'release' }, failed, q), team).by, null);
  // A machine that was not ready deployed nothing: the answer stands.
  const env = { author: 'runner', text: '**AI Agent — Release failed (#5): environment**\n\nCause: x' };
  assert.strictEqual(getReleaseGo(newestFirst(q, { author: 'ann', text: 'release' }, env), team).by, 'ann');
});

test('telegram: no reply approves; /release writes the word, a decision stays a decision', () => {
  assert.deepStrictEqual(parseTelegramReplyText('approve', 'plan'), { cardShort: null, action: 'comment', text: 'approve' });
  assert.deepStrictEqual(parseTelegramReplyText('ok', 'deploy'), { cardShort: null, action: 'comment', text: 'ok' });
  assert.deepStrictEqual(parseTelegramReplyText('/release 12'), { cardShort: 12, action: 'comment', text: 'release' });
  assert.deepStrictEqual(parseTelegramReplyText('/approve 12'), { cardShort: 12, action: 'comment', text: 'approve' });
  assert.strictEqual(parseTelegramReplyText('fix', 'operate').action, 'fix');
});

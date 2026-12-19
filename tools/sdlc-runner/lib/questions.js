'use strict';

const fs = require('fs');
const path = require('path');

/**
 * The questions of a story, by stage. `questions.md` is the one record:
 * `### Q-00n [<Stage>] open: ...` or `### Q-00n [<Stage>: <kind>] open: ...`. A person in the team
 * answers in a comment on the card; the stage's agent copies the answer with its source and writes
 * `answered` in the heading. The runner reads the headings itself and never trusts what an agent says
 * about them: a heading that does not say `answered` is open (fail closed).
 */

const HEADING = /^#{2,4}\s*(Q-\d+)\b\s*(?:\[\s*([^\]:]+?)\s*(?::\s*([^\]]+?)\s*)?\])?\s*(.*)$/;
const ANY_ID = /^#{2,4}\s*[QS]-(\d+)\b/gm;

/** The comment that asks a stage's questions starts with this; a team reply after it runs the stage again. */
const QUESTION_MARKERS = {
  Build: '**AI Agent — Build: open questions',
  Verify: '**AI Agent — Verify: open questions',
};

const STAGE_WORDS = {
  Build: { title: 'the plan needs a decision', lead: "The plan touches something that needs a person's", read: 'Read `plan.md`.' },
  Verify: { title: 'the review needs a decision', lead: "The review found something that needs a person's", read: 'Read the pull request.' },
};

/** Every Q- heading as { id, stage, kind, title, detail, open }, or those of one stage. */
function listQuestions(text, stage = null) {
  const lines = String(text || '').split(/\r?\n/);
  const found = [];
  for (let n = 0; n < lines.length; n++) {
    const m = HEADING.exec(lines[n]);
    if (!m) continue;
    const next = lines[n + 1];
    const q = {
      id: m[1],
      stage: m[2] || '',
      kind: m[3] || '',
      title: (m[4] || '').trim(),
      detail: next && next.trim() && !next.startsWith('#') ? next.trim() : '',
      open: !/\banswered\b/.test(lines[n]),
    };
    if (!stage || q.stage === stage) found.push(q);
  }
  return found;
}

function openQuestions(text, stage = null) {
  return listQuestions(text, stage).filter((q) => q.open);
}

/** How many questions are open. A heading that drifts from the shape still counts as open. */
function countOpen(text) {
  return openQuestions(text).length;
}

function readQuestions(filePath) {
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
}

/** One line, no backtick and no heading mark, at most `max` characters: an agent's or a file's text is data. */
function oneLine(text, max = 400) {
  const t = String(text || '').replace(/`/g, "'").replace(/#{2,}/g, '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 3)}...` : t;
}

function nextNumber(text) {
  let n = 0;
  for (const m of String(text).matchAll(ANY_ID)) n = Math.max(n, Number(m[1]));
  return n;
}

function questionId(n) {
  return `Q-${String(n).padStart(3, '0')}`;
}

function appendBlocks(filePath, text, blocks) {
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const out = `${text.trimEnd()}\n\n${blocks.join('\n\n')}\n`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, out.replace(/\r?\n/g, nl), 'utf8');
}

function quoted(item) {
  return `yes: \`${item}\`.`;
}

/** The items (`<kind>: <what>`) that `questions.md` does not ask yet, made one line each. */
function newItems(text, items) {
  const clean = [...new Set((items || []).map((i) => oneLine(i)).filter(Boolean))];
  return clean.filter((item) => !String(text).includes(quoted(item)));
}

/**
 * Each item (`<kind>: <what>`) that `questions.md` does not ask yet is appended as an open question of
 * the stage. Written by the runner, so nothing depends on an agent remembering to ask. The same text is
 * asked once, also after it was answered; another text of the same kind is a new question.
 * Returns the ids added. No `questions.md`: throws, or with `create` starts one.
 */
function addStageQuestions(filePath, stage, items, { create = false } = {}) {
  const words = STAGE_WORDS[stage];
  if (!words) throw new Error(`no questions are written for stage '${stage}'`);
  let text = readQuestions(filePath);
  const fresh = newItems(text, items);
  if (fresh.length === 0) return [];
  if (!fs.existsSync(filePath)) {
    if (!create) throw new Error(`questions.md not found: ${filePath}`);
    text = '# Questions\n\n## Open\n';
  }
  let n = nextNumber(text);
  const ids = [];
  const blocks = fresh.map((item) => {
    n += 1;
    const id = questionId(n);
    ids.push(id);
    const kind = item.includes(':') ? item.slice(0, item.indexOf(':')).trim() : item;
    return `### ${id} [${stage}: ${kind}] open: ${words.title}\n${words.lead} ${quoted(item)} ${words.read} Answer in a comment on the card: go on, or what to change.`;
  });
  appendBlocks(filePath, text, blocks);
  return ids;
}

/**
 * Each finding of the spec check that only a person can decide, as `### Q-00n [Design: check] open: ...`
 * in the shape of the Design stage's own questions. Returns the ids added.
 */
function addCheckQuestions(filePath, findings) {
  const items = (findings || []).filter(Boolean);
  if (items.length === 0) return [];
  const text = fs.existsSync(filePath) ? readQuestions(filePath) : '# Questions\n';
  let n = nextNumber(text);
  const ids = [];
  const blocks = items.map((f) => {
    n += 1;
    const id = questionId(n);
    ids.push(id);
    const where = oneLine(f.where, 40);
    const lines = [
      `### ${id} [Design: check] open: ${oneLine(f.question, 300)}`,
      `Why it matters: ${oneLine(f.summary, 400).replace(/\.+$/, '')} (found by the spec check${where ? ` at ${where}` : ''}).`,
    ];
    const proposal = oneLine(f.proposal, 300);
    if (proposal) lines.push(`AI proposal: ${proposal}`);
    lines.push('Answer:');
    return lines.join('\n');
  });
  appendBlocks(filePath, text, blocks);
  return ids;
}

/** What a question asks, in one line for a comment: the quoted item, else its first line, else its title. */
function questionLine(q) {
  const m = /yes: `([^`]+)`/.exec(q.detail || '');
  return `- **${q.id}**: ${m ? m[1] : q.detail || q.title}`;
}

module.exports = {
  QUESTION_MARKERS,
  listQuestions,
  openQuestions,
  countOpen,
  readQuestions,
  newItems,
  addStageQuestions,
  addCheckQuestions,
  questionLine,
  oneLine,
};

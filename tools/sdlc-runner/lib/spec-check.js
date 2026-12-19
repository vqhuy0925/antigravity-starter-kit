'use strict';

const fs = require('fs');
const path = require('path');

/**
 * The spec check: before a specification is published, a separate read-only session checks it
 * (`skills/sdlc-design/CHECK.md`) and reports; it never fixes. What the documents already settle goes
 * back to the Design agent, which runs once more with the report. What only a person can decide is
 * written by the runner as an open question of the Design stage, `[Design: check]`. Once for each
 * story. A check that gives no usable report never holds a story.
 */

const KINDS = ['ambiguous', 'untestable', 'missing', 'contradiction', 'invented'];
/** Only these can need a person; an untestable or missing criterion is the author's to correct. */
const PERSON_KINDS = ['ambiguous', 'contradiction', 'invented'];
const MAX_QUESTIONS = 3;

function fail(error) {
  return { ok: false, findings: [], author: [], person: [], error };
}

/**
 * `.define/check.json` as { ok, findings, author, person, error }. A finding: kind, where, summary, for,
 * question, proposal. For a person: only the kinds a person can decide, with a question, and three at
 * most; any other finding is the Design agent's.
 */
function readCheckResult(worktreePath) {
  const file = path.join(worktreePath, '.define', 'check.json');
  if (!fs.existsSync(file) || fs.statSync(file).size === 0) return fail('missing or empty .define/check.json');
  let json;
  try {
    json = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return fail('check.json is not valid JSON');
  }
  if (!json || typeof json !== 'object' || !Array.isArray(json.findings)) return fail('check.json has no findings list');
  const findings = [];
  let asked = 0;
  for (const x of json.findings.filter((f) => f !== null && f !== undefined)) {
    const kind = String(x.kind || '').trim();
    if (!KINDS.includes(kind)) return fail(`unknown kind '${kind}' in check.json`);
    const summary = String(x.summary || '').trim();
    if (!summary) return fail('a finding in check.json has no summary');
    const question = String(x.question || '').trim();
    let who = String(x.for || '').trim() === 'person' && PERSON_KINDS.includes(kind) ? 'person' : 'author';
    if (who === 'person' && !question) return fail('a finding for a person in check.json has no question');
    if (who === 'person') {
      asked += 1;
      if (asked > MAX_QUESTIONS) who = 'author';
    }
    findings.push({ kind, where: String(x.where || '').trim(), summary, for: who, question, proposal: String(x.proposal || '').trim() });
  }
  return {
    ok: true,
    findings,
    author: findings.filter((f) => f.for === 'author'),
    person: findings.filter((f) => f.for === 'person'),
    error: null,
  };
}

/** What the runner adds under the Design comment: that a separate session checked, and what came of it. */
function checkLine(findings, ids = []) {
  const head = '**Checked** by a separate read-only session, which reports and never fixes:';
  if (findings <= 0) return `${head} nothing found.`;
  const asked = ids.filter(Boolean);
  const corrected = findings - asked.length;
  const line = `${head} ${findings} finding(s).`;
  const askedText = `${asked.length} only a person can decide and is asked as ${asked.join(', ')}.`;
  if (corrected > 0 && asked.length > 0) return `${line} The Design agent corrected ${corrected} in a new run; ${askedText}`;
  if (asked.length > 0) return `${line} ${askedText}`;
  return `${line} The Design agent corrected ${corrected} in a new run.`;
}

/** The report, kept under `<logDir>/checks/` for the count of what the check finds. Never fails a stage. */
function keepCheckReport(logDir, idShort, worktreePath) {
  try {
    const dir = path.join(logDir, 'checks');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
    fs.copyFileSync(path.join(worktreePath, '.define', 'check.json'), path.join(dir, `${idShort}-${stamp}.json`));
  } catch (_) {
    // A record, never a reason to stop.
  }
}

module.exports = { KINDS, PERSON_KINDS, MAX_QUESTIONS, readCheckResult, checkLine, keepCheckReport };

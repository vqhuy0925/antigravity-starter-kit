'use strict';

const fs = require('fs');
const path = require('path');
const { listQuestions } = require('./questions');

/**
 * The index of what a project already knows and decided, built from files alone: the map and the rules
 * (`AGENTS.md`, `GEMINI.md`, `README.md`), the decisions that bind every story (`<adrDir>/<4 digits>-<name>.md`),
 * the stories (`<docsDir>/<n>-<slug>/`, each question with the first line of its answer) and the lessons
 * (`docs/lessons.md`). No network, no git, no model. The runner writes it to `.define/knowledge.md`
 * before every agent run; it is generated each time and never committed, so it cannot go stale.
 */

const PLACES = [
  { file: 'AGENTS.md', says: 'the map and the rules agents follow in this repository' },
  { file: 'GEMINI.md', says: 'the map and the rules agents follow in this repository' },
  { file: 'README.md', says: 'the rules of the product, its interfaces, known risks, the way back' },
  { file: 'docs/project_profile.md', says: 'the project layers, verification commands, and repository layout' },
];

function oneLine(text, max) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max).trimEnd()}…` : t;
}

function firstHeading(filePath) {
  if (!fs.existsSync(filePath)) return '';
  const line = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).find((l) => /^# /.test(l));
  return line ? line.replace(/^#\s+/, '').trim() : '';
}

function isDir(p) {
  return fs.existsSync(p) && fs.statSync(p).isDirectory();
}

/** A decision record's path, relative to its repository: `<adrDir>/<4 digits>-<name>.md`, nothing deeper. */
function isDecisionRecordPath(filePath, adrDir = 'docs/adr') {
  const norm = String(filePath || '').replace(/\\/g, '/');
  const dir = `${String(adrDir).replace(/\/+$/, '')}/`;
  return norm.startsWith(dir) && /^\d{4}-[a-z0-9][a-z0-9-]*\.md$/.test(norm.slice(dir.length));
}

function readDecisions(adrPath, rel) {
  if (!isDir(adrPath)) return [];
  return fs.readdirSync(adrPath)
    .filter((name) => /^\d+-.*\.md$/.test(name))
    .sort()
    .map((name) => {
      const full = path.join(adrPath, name);
      const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
      const heading = lines.find((l) => /^# /.test(l)) || '';
      const title = heading.replace(/^#\s+(\d+\.\s*|ADR-\d+:?\s*)?/, '').trim();
      let status = '';
      for (let i = 0; i < lines.length; i++) {
        const inline = /^\s*\**Status\**\s*:\s*(.+)$/.exec(lines[i]);
        if (inline) { status = inline[1]; break; }
        if (/^##\s+Status\s*$/.test(lines[i])) {
          status = lines.slice(i + 1).find((l) => l.trim()) || '';
          break;
        }
      }
      status = status.trim().replace(/\.+$/, '') || 'no status';
      return {
        id: `ADR-${/^(\d+)/.exec(name)[1]}`,
        title,
        status: status[0].toLowerCase() + status.slice(1),
        file: rel(full),
        inForce: /^\s*accepted/i.test(status),
      };
    });
}

function readStories(storiesPath) {
  if (!isDir(storiesPath)) return [];
  return fs.readdirSync(storiesPath, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^\d+-.+$/.test(e.name))
    .map((e) => ({ number: Number(/^(\d+)/.exec(e.name)[1]), slug: e.name.replace(/^\d+-/, ''), dir: path.join(storiesPath, e.name) }))
    .sort((a, b) => b.number - a.number);
}

/** The questions of one story with the first line of each answer; a question not marked answered is open. */
function storyQuestionLines(storyDir, answerLength) {
  const file = path.join(storyDir, 'questions.md');
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/);
  return listQuestions(text).map((q) => {
    let answer = '';
    const at = lines.findIndex((l) => new RegExp(`^#{2,4}\\s*${q.id}\\b`).test(l));
    for (let i = at + 1; i < lines.length && !/^#{2,4}\s/.test(lines[i]); i++) {
      const m = /^\s*Answer:\s*(.+)$/.exec(lines[i]);
      if (m) { answer = m[1]; break; }
    }
    const shown = q.open ? '**open**' : answer ? oneLine(answer, answerLength) : 'answered (see the file)';
    const tag = q.stage ? `[${q.stage}${q.kind ? `: ${q.kind}` : ''}] ` : '';
    const title = q.title.replace(/^(open|answered)\s*:\s*/i, '');
    return `- ${q.id} ${tag}${title} → ${shown}`;
  });
}

/**
 * The index as Markdown. `projectDir`: the folder that holds the project's documents (the documents
 * repository); `docsDir` and `adrDir` are relative to it; paths in the index are relative to `rootDir`.
 */
const CODE_ONLY_STAGES = new Set(['build', 'review', 'route', 'fix', 'repair']);

function buildKnowledgeIndex({
  projectDir, docsDir = 'docs/stories', adrDir = 'docs/adr', rootDir = null, name = null, answerLength = 240, lessonLines = 30,
  stage = null, detailStories = 3,
}) {
  const root = rootDir || projectDir;
  const rel = (p) => path.relative(root, p).replace(/\\/g, '/');
  const storiesPath = path.join(projectDir, docsDir);
  const adrPath = path.join(projectDir, adrDir);
  const lessonsPath = path.join(projectDir, 'docs', 'lessons.md');
  const lessonsDirPath = path.join(projectDir, 'docs', 'lessons');
  const out = [
    `# Knowledge index: ${name || path.basename(projectDir)}`,
    '',
    'Generated from the files below; not committed, never edited. Read it first, then open only what your work touches. A decision in force binds new work: what would go against it is a question for a person, not a choice.',
    '',
    '## Where the knowledge lives',
    '',
  ];
  for (const place of PLACES) {
    const full = path.join(projectDir, place.file);
    if (fs.existsSync(full)) out.push(`- \`${rel(full)}\`: ${place.says}`);
  }
  if (isDir(adrPath)) out.push(`- \`${rel(adrPath)}/\`: decisions that hold for the whole project (one file each, with its status)`);
  if (fs.existsSync(lessonsPath)) out.push(`- \`${rel(lessonsPath)}\`: what review and production taught`);
  if (isDir(lessonsDirPath)) out.push(`- \`${rel(lessonsDirPath)}/\`: individual harness & project lessons (one file each)`);
  out.push(`- \`${rel(storiesPath)}/<n>-<slug>/\`: one folder per story (intent, questions with their answers, spec, plan)`, '');

  const ksearchCandidates = [
    path.join(projectDir, 'docs', 'knowledge', 'tools', 'ksearch.mjs'),
    path.join(projectDir, 'tools', 'ksearch.mjs'),
  ];
  try {
    for (const entry of fs.readdirSync(projectDir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.endsWith('-knowledge')) {
        ksearchCandidates.push(path.join(projectDir, entry.name, 'tools', 'ksearch.mjs'));
      }
    }
  } catch (_) {}
  const ksearchPath = ksearchCandidates.find((p) => fs.existsSync(p));
  out.push('## Fast navigation (read before searching)', '');
  if (ksearchPath) {
    out.push(`- Run \`node ${rel(ksearchPath)} "<query>"\` first to locate domain specs and traceability paths before grepping.`);
  }
  out.push('- Locate exact symbols/files with `rg -n` (or `grep -rn`) first, then read only the targeted line ranges (`<= 150` lines) instead of scanning whole directories.', '');

  const decisions = readDecisions(adrPath, rel);
  const inForce = decisions.filter((d) => d.inForce);
  out.push('## Decisions in force', '');
  if (inForce.length > 0) for (const d of inForce) out.push(`- ${d.id} ${d.title} (${d.status}): \`${d.file}\``);
  else out.push('No decision is recorded yet.');
  out.push('');
  const replaced = decisions.filter((d) => !d.inForce);
  if (replaced.length > 0) {
    out.push('## Decisions no longer in force', '');
    for (const d of replaced) out.push(`- ${d.id} ${d.title} (${d.status}): \`${d.file}\``);
    out.push('');
  }

  if (!CODE_ONLY_STAGES.has(stage)) {
    out.push('## Stories', '');
    const stories = readStories(storiesPath);
    if (stories.length === 0) out.push('No story yet.', '');
    const recentStories = stories.slice(0, detailStories);
    const olderStories = stories.slice(detailStories);
    for (const s of recentStories) {
      const raw = firstHeading(path.join(s.dir, 'intent.md')) || firstHeading(path.join(s.dir, 'spec.md'));
      const title = raw.replace(/^(Intent|Spec|Specification)\s*:\s*/, '');
      const named = title && !['Intent', 'Spec', 'Specification'].includes(title) ? `: ${title}` : '';
      out.push(`### #${s.number} ${s.slug}${named}`);
      const files = fs.readdirSync(s.dir).filter((f) => f.endsWith('.md')).sort();
      out.push(`Documents: \`${rel(s.dir)}/\`${files.length ? ` (${files.join(', ')})` : ''}`);
      const questions = storyQuestionLines(s.dir, answerLength);
      if (questions.length > 0) out.push(...questions);
      else out.push('No question was asked.');
      out.push('');
    }
    if (olderStories.length > 0) {
      out.push('### Older stories (1-line index; use ksearch or read folder if needed)', '');
      for (const s of olderStories) {
        const raw = firstHeading(path.join(s.dir, 'intent.md')) || firstHeading(path.join(s.dir, 'spec.md'));
        const title = raw.replace(/^(Intent|Spec|Specification)\s*:\s*/, '');
        const named = title && !['Intent', 'Spec', 'Specification'].includes(title) ? `: ${title}` : '';
        out.push(`- #${s.number} ${s.slug}${named} → \`${rel(s.dir)}/\``);
      }
      out.push('');
    }
  }

  const lessonEntries = [];
  const seenLessonIds = new Set();
  if (fs.existsSync(lessonsPath)) {
    const lessons = fs.readFileSync(lessonsPath, 'utf8').split(/\r?\n/).filter((l) => l.trim() && !/^# /.test(l)).slice(-lessonLines);
    lessonEntries.push(...lessons);
  }
  if (isDir(lessonsDirPath)) {
    const files = fs.readdirSync(lessonsDirPath).filter((f) => f.endsWith('.md')).sort();
    for (const f of files) {
      const id = f.replace(/\.md$/i, '');
      if (seenLessonIds.has(id)) continue;
      seenLessonIds.add(id);
      const full = path.join(lessonsDirPath, f);
      const title = firstHeading(full) || id;
      lessonEntries.push(`- ${oneLine(title, answerLength)} (\`${rel(full)}\`)`);
    }
  }
  if (lessonEntries.length > 0) {
    out.push('## Lessons', '');
    if (fs.existsSync(lessonsPath)) out.push(`From \`${rel(lessonsPath)}\` (the newest ${lessonLines} lines) and \`${rel(lessonsDirPath)}/\`:`, '');
    else out.push(`From \`${rel(lessonsDirPath)}/\`:`, '');
    out.push(...lessonEntries, '');
  }
  return `${out.join('\n').trimEnd()}\n`;
}

/**
 * Write `.define/knowledge.md` for a stage workspace, from the worktree of the documents repository.
 * Called just before an agent starts. Never stops a stage: returns false when nothing was written.
 */
function writeKnowledgeIndex({ worktreePath, worktrees, proj, stage = null }) {
  try {
    const docs = (worktrees || []).find((wt) => wt.isDocsRepo) || (worktrees || [])[0];
    if (!docs || !proj || !proj.docsDir) return false;
    const adrDir = proj.adrDir || 'docs/adr';
    if (!isDir(path.join(docs.wtPath, proj.docsDir)) && !isDir(path.join(docs.wtPath, adrDir)) && !isDir(path.join(docs.wtPath, 'docs', 'lessons'))) return false;
    const index = buildKnowledgeIndex({
      projectDir: docs.wtPath, docsDir: proj.docsDir, adrDir, rootDir: worktreePath, name: proj.name, stage,
    });
    const defineDir = path.join(worktreePath, '.define');
    fs.mkdirSync(defineDir, { recursive: true });
    fs.writeFileSync(path.join(defineDir, 'knowledge.md'), index, 'utf8');
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = { buildKnowledgeIndex, writeKnowledgeIndex, isDecisionRecordPath };

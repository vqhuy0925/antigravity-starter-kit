'use strict';

const fs = require('fs');
const path = require('path');
const { getStageModel } = require('../lib/config');
const { StageFailure } = require('../lib/failure');
const { commitWithAiIdentity } = require('../lib/rails');
const { buildKnowledgeIndex } = require('../lib/knowledge');
const { startFromBase, readOptionalFile, runShellCommand } = require('./common');

const HARNESS_BASE = 'main';
const HARD_PROTECTED_FILES = new Set([
  'tools/sdlc-runner/lib/rails.js',
  'tools/sdlc-runner/lib/policy.js',
  'tools/sdlc-runner/lib/team.js',
]);

function changedFiles(gh, worktreePath, baseRef) {
  const committed = gh.git(['diff', '--name-only', `${baseRef}...HEAD`], worktreePath)
    .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const statusLines = gh.git(['status', '--porcelain'], worktreePath)
    .split(/\r?\n/).filter(Boolean).map((l) => l.replace(/^[ MARCUD?!]{1,2}\s+/, '').trim().replace(/^.* -> /, ''));
  return [...new Set([...committed, ...statusLines].map((p) => p.replace(/\\/g, '/')))];
}

function diffText(gh, worktreePath, baseRef, file) {
  const a = gh.git(['diff', '-U0', `${baseRef}...HEAD`, '--', file], worktreePath);
  const b = gh.git(['diff', '-U0', '--', file], worktreePath);
  return `${a}\n${b}`;
}

/**
 * Enforce hard rails for `harness-fix`:
 * - `rails.js`, `policy.js`, `team.js` are never modified.
 * - `test/.../fakes.js` allows additive helpers only (no deleted/altered lines).
 * - `test/.../*.test.js` never deletes or skips existing `test(...)` blocks.
 */
function checkProtectedHarnessRails({ gh, worktreePath, baseRef = `origin/${HARNESS_BASE}` }) {
  const files = changedFiles(gh, worktreePath, baseRef);
  for (const file of files) {
    if (HARD_PROTECTED_FILES.has(file)) {
      throw new StageFailure({
        failureClass: 'rails',
        cause: `protected harness file modified: ${file}`,
      });
    }
    if (/^test\/.*\/fakes\.js$/.test(file)) {
      const lines = diffText(gh, worktreePath, baseRef, file).split(/\r?\n/);
      const removed = lines.some((l) => l.startsWith('-') && !l.startsWith('---'));
      if (removed) {
        throw new StageFailure({
          failureClass: 'rails',
          cause: `non-additive edit to protected test helper: ${file}`,
        });
      }
    }
    if (/^test\/.*\.test\.js$/.test(file)) {
      const lines = diffText(gh, worktreePath, baseRef, file).split(/\r?\n/);
      const deletedTest = lines.some((l) => l.startsWith('-') && !l.startsWith('---') && /\btest\s*\(/.test(l));
      const skippedTest = lines.some((l) => l.startsWith('+') && !l.startsWith('+++') && /\b(test|it)\.skip\s*\(/.test(l));
      if (deletedTest || skippedTest) {
        throw new StageFailure({
          failureClass: 'rails',
          cause: `existing test deleted or skipped in ${file}`,
        });
      }
    }
  }
}

function writeDeduplicatedLesson(worktreePath, incident, customLesson = null) {
  const lessonsDir = path.join(worktreePath, 'docs', 'lessons');
  fs.mkdirSync(lessonsDir, { recursive: true });
  const file = path.join(lessonsDir, `${incident.rootCauseId}.md`);
  const content = customLesson || [
    `# ${incident.rootCauseId}: ${incident.stage || 'harness'} failure`,
    '',
    `- **Root Cause ID**: \`${incident.rootCauseId}\``,
    `- **Failing File**: \`${incident.failingFile || 'unknown'}\``,
    `- **Error**: ${incident.normalizedError || 'see PR'}`,
    `- **Linked Cards**: ${(incident.cards || []).join(', ') || 'none'}`,
    '',
  ].join('\n');
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

async function runSelfVerify({ worktreePath, configPath, execCmd }) {
  const cmds = [
    'npm test',
    `node tools/sdlc-runner/cli.js doctor --config ${configPath}`,
    `node tools/sdlc-runner/cli.js watch --config ${configPath} --dry-run`,
  ];
  for (const cmd of cmds) {
    const res = await execCmd(cmd, worktreePath, 10 * 60 * 1000);
    if (!res || !res.ok) {
      return { ok: false, failedCmd: cmd, output: (res && (res.stderr || res.stdout)) || `${cmd} failed` };
    }
  }
  return { ok: true };
}

/**
 * Execute the closed-loop TDD `harness-fix` stage in an isolated worktree of `antigravity-starter-kit`.
 */
async function runHarnessFixStage({
  incident,
  card = null,
  config,
  configPath = 'sdlc-level4.config.json',
  gh,
  gemini,
  telegram = null,
  dryRun = false,
  incidentStore = null,
  runCmd = null,
  harnessRepo = null,
}) {
  const execCmd = runCmd || runShellCommand;
  const repoPath = harnessRepo || path.resolve(__dirname, '../../..');
  const shortHash = String(incident.rootCauseId).slice(0, 8);
  const branchName = `harness/fix-${shortHash}`;
  const wtRoot = config.worktreeRoot || path.join(repoPath, '.sdlc-worktrees');
  const wtPath = path.join(wtRoot, `harness-fix-${shortHash}`);

  gh.git(['fetch', 'origin', HARNESS_BASE], repoPath);
  if (!fs.existsSync(wtPath)) {
    fs.mkdirSync(wtRoot, { recursive: true });
    gh.git(['worktree', 'add', '-B', branchName, wtPath, `origin/${HARNESS_BASE}`], repoPath);
  }
  const baseSha = gh.git(['rev-parse', `origin/${HARNESS_BASE}`], wtPath).trim();
  const commitMerge = () => commitWithAiIdentity({
    ghClient: gh,
    worktreePath: wtPath,
    message: `merge(harness): ${HARNESS_BASE} into ${branchName}`,
    model: getStageModel(config, 'learn'),
    harnessVersion: config.harnessVersion,
    runBy: config.runBy,
    cli: config.cli,
  });
  startFromBase({ gh, wt: { wtPath, branchName, baseBranch: HARNESS_BASE }, dryRun, commitMerge });

  const defineDir = path.join(wtPath, '.define');
  fs.mkdirSync(defineDir, { recursive: true });
  fs.writeFileSync(path.join(defineDir, 'incident.json'), JSON.stringify(incident, null, 2));
  fs.writeFileSync(path.join(defineDir, 'log-excerpt.txt'), String(incident.logExcerpt || incident.normalizedError || ''));
  const knowledge = buildKnowledgeIndex({ projectDir: wtPath, docsDir: 'docs/stories', rootDir: wtPath, name: 'antigravity-starter-kit' });
  fs.writeFileSync(path.join(defineDir, 'knowledge.md'), knowledge, 'utf8');

  // 1. Mandatory Red step
  await gemini.runStage({
    stage: 'harness-fix-red',
    skill: 'sdlc-harness-fix',
    worktreePath: wtPath,
    promptOverride: 'Phase 1 (Red): write a failing regression test in test/sdlc-runner/ reproducing .define/incident.json.',
  });
  const redTestFiles = changedFiles(gh, wtPath, baseSha).filter((f) => /^test\/.*\.test\.js$/.test(f));
  if (redTestFiles.length === 0) {
    return { status: 'not-reproducible', reason: 'no regression test file added' };
  }
  const redCmd = `node --test ${redTestFiles.join(' ')}`;
  const redRes = await execCmd(redCmd, wtPath, 5 * 60 * 1000);
  if (redRes && redRes.ok) {
    return { status: 'not-reproducible', reason: 'regression test passed before fix' };
  }

  // 2. Green step
  await gemini.runStage({
    stage: 'harness-fix-green',
    skill: 'sdlc-harness-fix',
    worktreePath: wtPath,
    promptOverride: 'Phase 2 (Green): implement the minimal fix in tools/sdlc-runner/ or skills/ without touching protected rails.',
  });
  checkProtectedHarnessRails({ gh, worktreePath: wtPath, baseRef: baseSha });
  writeDeduplicatedLesson(wtPath, incident);

  // 3. Self-Verify with maxRepairRounds (default 2)
  const maxRepairRounds = Number.isInteger(config.maxRepairRounds) ? config.maxRepairRounds : 2;
  let verify = await runSelfVerify({ worktreePath: wtPath, configPath, execCmd });
  for (let round = 1; !verify.ok && round <= maxRepairRounds; round++) {
    await gemini.runStage({
      stage: 'harness-fix-repair',
      skill: 'sdlc-harness-fix',
      worktreePath: wtPath,
      promptOverride: `Repair round ${round}/${maxRepairRounds}: fix failure from ${verify.failedCmd}:\n${verify.output}`,
    });
    checkProtectedHarnessRails({ gh, worktreePath: wtPath, baseRef: baseSha });
    verify = await runSelfVerify({ worktreePath: wtPath, configPath, execCmd });
  }

  if (!verify.ok) {
    if (telegram && telegram.isConfigured()) {
      await telegram.sendMessage(`❌ Harness self-heal failed for ${incident.rootCauseId} after ${maxRepairRounds} repair rounds (${verify.failedCmd}).`).catch(() => {});
    }
    return { status: 'failed', reason: `self-verify failed: ${verify.failedCmd}`, output: verify.output };
  }

  // 4. Commit with AI trailers + Harness-Root-Cause trailer & open PR
  const linkedCards = (incident.cards || []).join(', ') || (card ? `#${card.idShort}` : 'none');
  const title = `fix(harness): ${incident.stage || 'runner'} (${incident.rootCauseId})`;
  const commitMsg = `${title}\n\nHarness-Root-Cause: ${incident.rootCauseId}\nLinked-Cards: ${linkedCards}`;
  gh.git(['add', '-A'], wtPath);
  try { gh.git(['reset', '-q', 'HEAD', '--', '.define'], wtPath); } catch (_) {}
  commitWithAiIdentity({
    ghClient: gh,
    worktreePath: wtPath,
    message: commitMsg,
    model: getStageModel(config, 'learn'),
    harnessVersion: config.harnessVersion,
    runBy: config.runBy,
    cli: config.cli,
  });

  if (!dryRun) {
    gh.git(['push', '-u', 'origin', branchName], wtPath);
  }
  const mrExtra = readOptionalFile(path.join(defineDir, 'mr.md')) || '';
  const body = [
    `## Harness Self-Heal (${incident.rootCauseId})`,
    `- **Linked Cards**: ${linkedCards}`,
    `- **Red Test**: \`${redCmd}\` (failed before fix)`,
    `- **Green / Self-Verify**: \`npm test\`, \`doctor\`, \`watch --dry-run\` passed`,
    `Harness-Root-Cause: ${incident.rootCauseId}`,
    mrExtra ? `\n${mrExtra}` : '',
  ].join('\n');

  let prUrl = null;
  if (!dryRun) {
    const pr = gh.ensurePullRequest({
      worktreePath: wtPath,
      branchName,
      baseBranch: HARNESS_BASE,
      title,
      body,
      labels: ['harness', 'self-heal'],
    });
    prUrl = (pr && pr.url) || null;
    if (incidentStore) incidentStore.markPrOpen(incident.rootCauseId, { prUrl, branchName });
  }

  return { status: 'pr-open', branchName, prUrl, rootCauseId: incident.rootCauseId };
}

module.exports = {
  runHarnessFixStage,
  checkProtectedHarnessRails,
  writeDeduplicatedLesson,
};

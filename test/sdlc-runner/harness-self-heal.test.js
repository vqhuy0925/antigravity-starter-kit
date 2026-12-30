'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { makeTempDir, makeGitFixture, fakeTrello, fakeAgent, git } = require('./fakes');
const { HarnessIncidentStore, computeRootCauseId, normalizeError } = require('../../tools/sdlc-runner/lib/harness-incidents');
const { classifyFailure } = require('../../tools/sdlc-runner/lib/harness-triage');
const { buildKnowledgeIndex } = require('../../tools/sdlc-runner/lib/knowledge');
const { runLearnStage } = require('../../tools/sdlc-runner/stages/learn');
const { runHarnessFixStage, checkProtectedHarnessRails, writeDeduplicatedLesson } = require('../../tools/sdlc-runner/stages/harness-fix');
const { GitHubClient } = require('../../tools/sdlc-runner/lib/github');
const { loadConfig } = require('../../tools/sdlc-runner/lib/config');

// ---------------------------------------------------------------------------
// Section 1: Signal Collector & Incident Deduplication (TC01 - TC08)
// ---------------------------------------------------------------------------

test('TC01-TC04: incident thresholds for stage-error, environment (1 vs 2), and needs-human', () => {
  const dir = makeTempDir();
  const store = new HarnessIncidentStore({ logDir: dir, now: () => '2026-12-20T00:00:00.000Z' });

  // TC01: non-environment, non-needs-human triggers on count 1
  const r1 = store.recordFailure({ cardId: 'card-101', stage: 'verify', failureClass: 'stage-error', error: 'Boom at verify', failingFile: 'tools/sdlc-runner/stages/verify.js' });
  assert.strictEqual(r1.shouldTrigger, true);
  assert.strictEqual(r1.incident.count, 1);
  assert.deepStrictEqual(r1.incident.cards, ['card-101']);

  // TC02: single environment failure does not trigger
  const r2 = store.recordFailure({ cardId: 'card-102', stage: 'build', failureClass: 'environment', error: 'env timeout', failingFile: 'tools/sdlc-runner/lib/proc.js' });
  assert.strictEqual(r2.shouldTrigger, false);
  assert.strictEqual(r2.incident.count, 1);

  // TC03: second environment failure reaches threshold 2 and triggers
  const r3 = store.recordFailure({ cardId: 'card-103', stage: 'build', failureClass: 'environment', error: 'env timeout', failingFile: 'tools/sdlc-runner/lib/proc.js' });
  assert.strictEqual(r3.shouldTrigger, true);
  assert.strictEqual(r3.incident.count, 2);
  assert.deepStrictEqual(r3.incident.cards, ['card-102', 'card-103']);

  // TC04: needs-human never triggers even when repeated
  const nh1 = store.recordFailure({ cardId: 'card-104', stage: 'verify', failureClass: 'needs-human', error: 'conflict in protected path' });
  const nh2 = store.recordFailure({ cardId: 'card-105', stage: 'verify', failureClass: 'needs-human', error: 'conflict in protected path' });
  assert.strictEqual(nh1.shouldTrigger, false);
  assert.strictEqual(nh2.shouldTrigger, false);
});

test('TC05-TC08: operate flag, deterministic rootCauseId, and pr-open/dismissed circuit breaker', () => {
  const dir = makeTempDir();
  const store = new HarnessIncidentStore({ logDir: dir });

  // TC05: operate app vs harness
  const appOp = store.recordFailure({ cardId: 'c1', stage: 'operate', failureClass: 'stage-error', error: 'app 500', operateFlag: 'app' });
  assert.strictEqual(appOp.shouldTrigger, false);
  const harnessOp = store.recordFailure({ cardId: 'c2', stage: 'operate', failureClass: 'stage-error', error: 'probeLogChecks bug', operateFlag: 'harness' });
  assert.strictEqual(harnessOp.shouldTrigger, true);

  // TC06: deterministic hashing + normalization
  const idA = computeRootCauseId({ stage: 'verify', error: '2026-12-20T10:00:00Z pid 1234 failed at .sdlc-worktrees/wt-1/file.js:12:4', failingFile: 'tools/sdlc-runner/stages/verify.js' });
  const idB = computeRootCauseId({ stage: 'verify', error: '2026-12-21T11:22:33Z pid 9999 failed at .sdlc-worktrees/wt-9/file.js:88:1', failingFile: 'tools/sdlc-runner/stages/verify.js' });
  assert.strictEqual(idA, idB);
  assert.notStrictEqual(idA, computeRootCauseId({ stage: 'build', error: normalizeError('same'), failingFile: 'tools/sdlc-runner/stages/verify.js' }));

  // TC07: pr-open circuit breaker preserves newly linked cards without re-triggering
  store.markPrOpen(harnessOp.rootCauseId, { prUrl: 'https://github.com/org/repo/pull/99', branchName: 'harness/fix-123' });
  const dup = store.recordFailure({ cardId: 'card-109', stage: 'operate', failureClass: 'stage-error', error: 'probeLogChecks bug', operateFlag: 'harness' });
  assert.strictEqual(dup.shouldTrigger, false);
  assert.strictEqual(dup.incident.status, 'pr-open');
  assert.deepStrictEqual(dup.incident.cards, ['c2', 'card-109']);

  // TC08: dismissed circuit breaker
  const d1 = store.recordFailure({ cardId: 'c3', stage: 'design', failureClass: 'stage-error', error: 'minor warning' });
  store.markDismissed(d1.rootCauseId);
  const d2 = store.recordFailure({ cardId: 'c4', stage: 'design', failureClass: 'stage-error', error: 'minor warning' });
  assert.strictEqual(d2.shouldTrigger, false);
  assert.strictEqual(d2.incident.status, 'dismissed');
});

// ---------------------------------------------------------------------------
// Section 2: Triage Classifier (TC09 - TC13)
// ---------------------------------------------------------------------------

test('TC09-TC13: classifyFailure separates harness, app, and transient signals', () => {
  assert.strictEqual(classifyFailure({ error: 'TypeError', stack: 'at tools/sdlc-runner/lib/git.js:42:5' }), 'harness');
  assert.strictEqual(classifyFailure({ error: 'Mismatch', failingFile: 'skills/sdlc-verify/SKILL.md' }), 'harness');
  assert.strictEqual(classifyFailure({ error: 'AssertionFailedError in PinServiceTest', targetRepo: 'dental-crm-backend' }), 'app');
  assert.strictEqual(classifyFailure({ error: 'Vitest failed in ReportPage.spec.ts', targetRepo: 'dental-crm-ui' }), 'app');
  assert.strictEqual(classifyFailure({ error: 'connect ETIMEDOUT 1.2.3.4:443' }), 'transient');
  assert.strictEqual(classifyFailure({ error: 'HTTP 429 Too Many Requests' }), 'transient');
  assert.strictEqual(classifyFailure({ error: 'HTTP 503 Service Unavailable', stack: 'at TrelloClient (tools/sdlc-runner/lib/trello.js:55:11)' }), 'transient');
  assert.strictEqual(classifyFailure({ error: 'runCmd is not a function', failureClass: 'harness' }), 'harness');
});

// ---------------------------------------------------------------------------
// Section 3: Harness Self-Heal Stage & Phase 1 learn.js (TC14 - TC26)
// ---------------------------------------------------------------------------

function makeHarnessFixture() {
  const fixture = makeGitFixture({
    files: {
      'package.json': '{"name":"kit","scripts":{"test":"echo ok"}}\n',
      'tools/sdlc-runner/lib/rails.js': '// rails\n',
      'tools/sdlc-runner/lib/policy.js': '// policy\n',
      'tools/sdlc-runner/lib/team.js': '// team\n',
      'tools/sdlc-runner/lib/proc.js': 'exports.ok = false;\n',
      'test/sdlc-runner/fakes.js': 'exports.helper = () => 1;\n',
      'test/sdlc-runner/sample.test.js': "const test = require('node:test');\ntest('existing', () => {});\n",
      'docs/adr/0001-keep.md': '# 1. Keep\n\n## Status\n\nAccepted\n',
      'docs/stories/1-init/intent.md': '# Intent: Init\n',
    },
  });
  const root = makeTempDir();
  const configPath = path.join(root, 'config.json');
  fs.writeFileSync(path.join(root, 'team.json'), JSON.stringify({ team: ['huyvu27'] }));
  fs.writeFileSync(configPath, JSON.stringify({
    worktreeRoot: path.join(root, 'worktrees'),
    logDir: path.join(root, 'logs'),
    releaseRoot: path.join(root, 'releases'),
    branchPrefix: 'sdlc/',
    harnessVersion: '1.0.0',
    runBy: 'tester',
    learnEnabled: true,
    teamPath: './team.json',
    projects: {
      'acme': {
        docsDir: 'docs/stories',
        repos: { app: { repoPath: fixture.repoPath, baseBranch: 'main' } },
      },
    },
  }));
  const config = loadConfig(configPath);
  const prCalls = [];
  const execFn = (bin, args, opts) => {
    if (bin === 'gh') {
      prCalls.push({ args, cwd: opts.cwd });
      return { status: 0, stdout: 'https://github.com/vqhuy0925/antigravity-starter-kit/pull/77\n', stderr: '' };
    }
    return undefined;
  };
  const gh = new GitHubClient();
  gh.ensurePullRequest = (args) => { prCalls.push(args); return { url: 'https://github.com/vqhuy0925/antigravity-starter-kit/pull/77' }; };
  return { fixture, root, config, configPath, gh, prCalls };
}

test('TC14-TC16: harness-fix uses isolated worktree, aborts not-reproducible if Red passes', async () => {
  const { fixture, config, configPath, gh, prCalls } = makeHarnessFixture();
  const headBefore = git(['rev-parse', 'HEAD'], fixture.repoPath).trim();
  const store = new HarnessIncidentStore({ logDir: config.logDir });
  const { incident } = store.recordFailure({ cardId: 'card-101', stage: 'verify', error: 'proc bug', failingFile: 'tools/sdlc-runner/lib/proc.js' });

  const agent = fakeAgent([
    ({ worktreePath }) => {
      fs.writeFileSync(path.join(worktreePath, 'test/sdlc-runner/repro.test.js'), "const test = require('node:test');\ntest('repro', () => {});\n");
      return { exitCode: 0 };
    },
  ]);

  const res = await runHarnessFixStage({
    incident,
    config,
    configPath,
    gh,
    gemini: agent,
    incidentStore: store,
    harnessRepo: fixture.repoPath,
    runCmd: async () => ({ ok: true, exitCode: 0, stdout: 'ok', stderr: '' }),
  });

  assert.strictEqual(res.status, 'not-reproducible');
  assert.strictEqual(prCalls.length, 0);
  assert.strictEqual(git(['rev-parse', 'HEAD'], fixture.repoPath).trim(), headBefore);
  assert.strictEqual(store.get(incident.rootCauseId).status, 'open');
});

test('TC17-TC21: Protected Rails block rails.js, policy.js, team.js, non-additive fakes.js, and deleted/skipped tests', () => {
  const { fixture, gh } = makeHarnessFixture();
  const baseSha = git(['rev-parse', 'HEAD'], fixture.repoPath).trim();

  for (const file of ['tools/sdlc-runner/lib/rails.js', 'tools/sdlc-runner/lib/policy.js', 'tools/sdlc-runner/lib/team.js']) {
    fs.writeFileSync(path.join(fixture.repoPath, file), '// tampered\n');
    assert.throws(() => checkProtectedHarnessRails({ gh, worktreePath: fixture.repoPath, baseRef: baseSha }), /protected harness file/);
    git(['checkout', '--', file], fixture.repoPath);
  }

  // Non-additive edit to fakes.js fails
  fs.writeFileSync(path.join(fixture.repoPath, 'test/sdlc-runner/fakes.js'), 'exports.helper = () => 2;\n');
  assert.throws(() => checkProtectedHarnessRails({ gh, worktreePath: fixture.repoPath, baseRef: baseSha }), /non-additive edit/);
  git(['checkout', '--', 'test/sdlc-runner/fakes.js'], fixture.repoPath);

  // Additive edit to fakes.js passes
  fs.appendFileSync(path.join(fixture.repoPath, 'test/sdlc-runner/fakes.js'), 'exports.extra = () => 99;\n');
  checkProtectedHarnessRails({ gh, worktreePath: fixture.repoPath, baseRef: baseSha });
  git(['checkout', '--', 'test/sdlc-runner/fakes.js'], fixture.repoPath);

  // Deleting or skipping existing test fails
  fs.writeFileSync(path.join(fixture.repoPath, 'test/sdlc-runner/sample.test.js'), "const test = require('node:test');\ntest.skip('existing', () => {});\n");
  assert.throws(() => checkProtectedHarnessRails({ gh, worktreePath: fixture.repoPath, baseRef: baseSha }), /deleted or skipped/);
});

test('TC22-TC25: harness-fix Red->Green->Self-Verify->Repair(2)->PR and Telegram alert on exhaustion', async () => {
  // Happy path within 2 repair rounds -> opens PR & sets pr-open
  const h1 = makeHarnessFixture();
  const store1 = new HarnessIncidentStore({ logDir: h1.config.logDir });
  const { incident: inc1 } = store1.recordFailure({ cardId: 'card-101', stage: 'verify', error: 'proc bug', failingFile: 'tools/sdlc-runner/lib/proc.js' });

  const agent1 = fakeAgent([
    ({ worktreePath }) => {
      fs.writeFileSync(path.join(worktreePath, 'test/sdlc-runner/repro.test.js'), "const test = require('node:test');\ntest('repro', () => { throw new Error('red'); });\n");
      return { exitCode: 0 };
    },
    ({ worktreePath }) => {
      fs.writeFileSync(path.join(worktreePath, 'tools/sdlc-runner/lib/proc.js'), 'exports.ok = true;\n');
      return { exitCode: 0 };
    },
    () => ({ exitCode: 0 }), // repair 1
    () => ({ exitCode: 0 }), // repair 2
  ]);

  let verifyCalls = 0;
  const runCmd1 = async (cmd) => {
    if (cmd.startsWith('node --test ')) return { ok: false, exitCode: 1, stderr: 'red failed as expected' };
    verifyCalls += 1;
    // Fail initial npm test and repair 1, pass on repair 2 (calls 3..5)
    if (verifyCalls <= 2) return { ok: false, exitCode: 1, stderr: 'lint/test fail' };
    return { ok: true, exitCode: 0, stdout: 'ok', stderr: '' };
  };

  const res1 = await runHarnessFixStage({
    incident: inc1,
    config: h1.config,
    configPath: h1.configPath,
    gh: h1.gh,
    gemini: agent1,
    incidentStore: store1,
    harnessRepo: h1.fixture.repoPath,
    runCmd: runCmd1,
  });
  assert.strictEqual(res1.status, 'pr-open');
  assert.strictEqual(h1.prCalls.length, 1);
  assert.match(h1.prCalls[0].body, /card-101/);
  assert.match(h1.prCalls[0].body, new RegExp(`Harness-Root-Cause: ${inc1.rootCauseId}`));
  assert.strictEqual(store1.get(inc1.rootCauseId).status, 'pr-open');

  // Exhaustion after 2 repair rounds -> fails closed + Telegram alert, no PR
  const h2 = makeHarnessFixture();
  const store2 = new HarnessIncidentStore({ logDir: h2.config.logDir });
  const { incident: inc2 } = store2.recordFailure({ cardId: 'card-202', stage: 'build', error: 'still broken', failingFile: 'tools/sdlc-runner/lib/proc.js' });
  const tgMessages = [];
  const telegram = { isConfigured: () => true, sendMessage: async (m) => tgMessages.push(m) };
  const agent2 = fakeAgent([
    ({ worktreePath }) => {
      fs.writeFileSync(path.join(worktreePath, 'test/sdlc-runner/repro2.test.js'), "const test = require('node:test');\ntest('r', () => {});\n");
      return { exitCode: 0 };
    },
    ({ worktreePath }) => {
      fs.writeFileSync(path.join(worktreePath, 'tools/sdlc-runner/lib/proc.js'), 'exports.ok = 1;\n');
      return { exitCode: 0 };
    },
    () => ({ exitCode: 0 }),
    () => ({ exitCode: 0 }),
  ]);

  const res2 = await runHarnessFixStage({
    incident: inc2,
    config: h2.config,
    configPath: h2.configPath,
    gh: h2.gh,
    gemini: agent2,
    telegram,
    incidentStore: store2,
    harnessRepo: h2.fixture.repoPath,
    runCmd: async () => ({ ok: false, exitCode: 1, stderr: 'always red' }),
  });
  assert.strictEqual(res2.status, 'failed');
  assert.strictEqual(h2.prCalls.length, 0);
  assert.strictEqual(tgMessages.length, 1);
  assert.strictEqual(store2.get(inc2.rootCauseId).status, 'open');
});

test('TC26: Phase 1 learn.js runs npm test before opening PR and blocks PR when npm test fails', async () => {
  const { fixture, config, gh, prCalls } = makeHarnessFixture();
  const trello = fakeTrello();
  const card = { id: 'card-55', idShort: 55, name: 'Learn test', labels: [] };

  const agent = fakeAgent([
    ({ worktreePath }) => {
      fs.mkdirSync(path.join(worktreePath, '.define'), { recursive: true });
      fs.writeFileSync(path.join(worktreePath, '.define/result.json'), JSON.stringify({ change: 'proposed', title: 'Update skill' }));
      fs.writeFileSync(path.join(worktreePath, '.define/comment.md'), '**AI Agent — Learn (#55)**\n\nProposed.');
      fs.writeFileSync(path.join(worktreePath, 'GEMINI.md'), '# Updated\n');
      return { exitCode: 0 };
    },
  ]);

  const cmds = [];
  const res = await runLearnStage({
    card,
    config,
    trello,
    gh,
    gemini: agent,
    harnessRepo: fixture.repoPath,
    runCmd: async (cmd) => { cmds.push(cmd); return { ok: false, exitCode: 1, stderr: 'test failed' }; },
  });
  assert.strictEqual(res.status, 'failed');
  assert.ok(cmds.includes('npm test'));
  assert.strictEqual(prCalls.length, 0);
});

// ---------------------------------------------------------------------------
// Section 4: Knowledge & Lesson Memory (TC27 - TC29)
// ---------------------------------------------------------------------------

test('TC27-TC29: knowledge.js indexes docs/lessons/*.md, deduplicates, and ignores non-md/missing', () => {
  const dir = makeTempDir();
  fs.mkdirSync(path.join(dir, 'docs', 'adr'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'docs', 'lessons'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs', 'adr', '0001-sample.md'), '# 1. Sample ADR\n\n## Status\n\nAccepted\n');
  fs.writeFileSync(path.join(dir, 'docs', 'lessons', '001-sample-lesson.md'), '# 001: Always check EPERM on Windows\n');
  fs.writeFileSync(path.join(dir, 'docs', 'lessons', '.gitkeep'), '');
  fs.writeFileSync(path.join(dir, 'docs', 'lessons', 'notes.txt'), 'ignore me');

  // Write deduplicated lesson twice -> single file, single entry
  writeDeduplicatedLesson(dir, { rootCauseId: 'abc123', stage: 'verify', failingFile: 'lib/proc.js', normalizedError: 'err', cards: ['#1'] });
  writeDeduplicatedLesson(dir, { rootCauseId: 'abc123', stage: 'verify', failingFile: 'lib/proc.js', normalizedError: 'err', cards: ['#1'] });

  const index = buildKnowledgeIndex({ projectDir: dir });
  assert.match(index, /0001-sample\.md/);
  assert.match(index, /001: Always check EPERM on Windows/);
  assert.doesNotMatch(index, /\.gitkeep/);
  assert.doesNotMatch(index, /notes\.txt/);
  assert.strictEqual((index.match(/abc123\.md/g) || []).length, 1);

  // Empty/missing docs/lessons does not throw
  const emptyDir = makeTempDir();
  fs.mkdirSync(path.join(emptyDir, 'docs', 'adr'), { recursive: true });
  fs.writeFileSync(path.join(emptyDir, 'docs', 'adr', '0001-only.md'), '# 1. Only\n\n## Status\n\nAccepted\n');
  const idx2 = buildKnowledgeIndex({ projectDir: emptyDir });
  assert.match(idx2, /0001-only\.md/);
});

test('operateProbeIntervalMinutes throttles Operate probes separately from pollIntervalMinutes', () => {
  const { shouldRunOperateProbes, recordOperateProbeRun } = require('../../tools/sdlc-runner/cli');
  const logDir = makeTempDir();
  const cfg = { logDir, operateProbeIntervalMinutes: 5 };

  const g1 = shouldRunOperateProbes({ config: cfg, dryRun: false, now: 1_000_000 });
  assert.strictEqual(g1.run, true);
  recordOperateProbeRun(g1.stateFile, 1_000_000);

  // 30 seconds later: skipped
  const g2 = shouldRunOperateProbes({ config: cfg, dryRun: false, now: 1_030_000 });
  assert.strictEqual(g2.run, false);

  // 5 minutes later: runs again
  const g3 = shouldRunOperateProbes({ config: cfg, dryRun: false, now: 1_300_000 });
  assert.strictEqual(g3.run, true);
});

test('Telegram /retry clears failure labels and stage-engine notifies Telegram on failure', async () => {
  const { TelegramClient, parseTelegramReplyText } = require('../../tools/sdlc-runner/lib/telegram');
  const parsed = parseTelegramReplyText('/retry 137 fix again');
  assert.deepStrictEqual(parsed, { cardShort: 137, action: 'retry', text: 'fix again' });

  const trello = fakeTrello();
  trello.getCardByShortId = async () => ({ id: 'c137', idShort: 137, labels: [{ name: 'ai-build-failed' }] });
  const sent = [];
  const tg = new TelegramClient({
    enabled: true,
    botToken: 'tok',
    chatId: '-100',
    allowedUserIds: ['42'],
    fetchImpl: async (url, opts) => {
      if (url.endsWith('/getUpdates')) {
        return { ok: true, json: async () => ({ ok: true, result: [{ update_id: 1, message: { message_id: 9, chat: { id: -100 }, from: { id: 42, username: 'huy' }, text: '/retry 137' } }] }) };
      }
      sent.push(JSON.parse(opts.body));
      return { ok: true, json: async () => ({ ok: true, result: { message_id: 10 } }) };
    },
  });
  const actions = await tg.syncReplies({ trello });
  assert.strictEqual(actions[0].action, 'retry');
  assert.strictEqual(actions[0].stage, 'build');
  assert.ok(trello.calls.some((c) => c[0] === 'removeLabelFromCard' && c[1] === 'c137' && c[2] === 'ai-build-failed'));
  assert.ok(!trello.calls.some((c) => c[0] === 'addComment' && c[1] === 'c137'), 'retry must not spam Trello comments');
  assert.match(sent[0].text, /Cleared failure labels on #137 \(build\)/);
});

test('knowledge index includes Fast navigation and ksearch hint when present', () => {
  const { buildKnowledgeIndex } = require('../../tools/sdlc-runner/lib/knowledge');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-nav-'));
  try {
    fs.mkdirSync(path.join(tmp, 'docs', 'knowledge', 'tools'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'docs', 'knowledge', 'tools', 'ksearch.mjs'), '// ksearch\n');
    const md = buildKnowledgeIndex({ projectDir: tmp, name: 'demo' });
    assert.match(md, /## Fast navigation/);
    assert.match(md, /docs\/knowledge\/tools\/ksearch\.mjs/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('stage-engine skips setupCommand when skipSetup is true', async () => {
  const { runStage } = require('../../tools/sdlc-runner/lib/stage-engine');
  const { RunnerState } = require('../../tools/sdlc-runner/lib/claims');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'skip-setup-'));
  try {
    let setupRan = false;
    const gh = {
      git: () => '',
      createWorktree: () => {},
      removeWorktree: () => {},
      getChangedFiles: () => [],
    };
    const res = await runStage({
      name: 'define',
      ctx: {
        card: { id: 'c1', idShort: 1, name: 'Demo', desc: '', labels: [] },
        config: { worktreeRoot: tmp, logDir: tmp, maxRepairRounds: 1, stageTimeoutMinutes: 5 },
        trello: fakeTrello(),
        gh,
        gemini: {},
        dryRun: true,
        state: new RunnerState({ logDir: tmp }),
        runCmd: async () => { setupRan = true; return { ok: true, exitCode: 0 }; },
      },
      proj: { name: 'demo', repoPath: tmp, baseBranch: 'main', docsDir: 'docs/stories', setupCommand: 'npm ci' },
      branchName: 'sdlc/1-demo',
      storySlug: '1-demo',
      worktreeName: '1-define',
      skipSetup: true,
      steps: [],
      onSuccess: async () => ({ status: 'ok' }),
    });
    assert.strictEqual(res.status, 'dry-run');
    assert.strictEqual(setupRan, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('syncIgnoredRuntimeFiles links .env and nested .pem files without copying .env.example or overwriting tracked files', () => {
  const { syncIgnoredRuntimeFiles } = require('../../tools/sdlc-runner/stages/common');
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-src-'));
  const dst = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-dst-'));
  try {
    fs.writeFileSync(path.join(src, '.env'), 'SECRET=1\n');
    fs.writeFileSync(path.join(src, '.env.example'), 'SECRET=\n');
    fs.mkdirSync(path.join(src, 'service', 'src', 'main', 'resources'), { recursive: true });
    fs.writeFileSync(path.join(src, 'service', 'src', 'main', 'resources', 'privateKey.pem'), 'PEM\n');
    fs.writeFileSync(path.join(dst, '.env'), 'EXISTING=1\n');

    const synced = syncIgnoredRuntimeFiles(src, dst);
    assert.deepStrictEqual(synced, ['service/src/main/resources/privateKey.pem']);
    assert.strictEqual(fs.readFileSync(path.join(dst, '.env'), 'utf8'), 'EXISTING=1\n');
    assert.strictEqual(fs.existsSync(path.join(dst, '.env.example')), false);
    assert.strictEqual(fs.readFileSync(path.join(dst, 'service', 'src', 'main', 'resources', 'privateKey.pem'), 'utf8'), 'PEM\n');
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(dst, { recursive: true, force: true });
  }
});

test('evaluatePlanEscalation deduplicates raw file paths already explained in ## Escalations', () => {
  const { evaluatePlanEscalation } = require('../../tools/sdlc-runner/lib/policy');
  const res = evaluatePlanEscalation({
    files: ['db/changelog/054-master.sql', 'db/changeLog.xml'],
    planMarkdown: '## Escalations\n- schema: Create new master_data table without touching existing data (054-master.sql, changeLog.xml) — Proposal: go on\n',
    policy: { default: { schema: ['*.sql', '*changeLog*'] }, projects: {} },
  });
  assert.strictEqual(res.escalates, true);
  assert.deepStrictEqual(res.reasons, [
    'schema: Create new master_data table without touching existing data (054-master.sql, changeLog.xml) — Proposal: go on',
  ]);
});

test('buildKnowledgeIndex uses 1-line index for older stories and omits ## Stories for code-only stages', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'knowledge-scope-'));
  try {
    for (let i = 1; i <= 4; i++) {
      const dir = path.join(tmp, 'docs', 'stories', `${i}-story-${i}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'intent.md'), `# Intent: Story ${i}\n`);
      fs.writeFileSync(path.join(dir, 'questions.md'), `### Q-001 [Define] answered: Q${i}?\nAnswer: A${i}\n`);
    }
    const defineIdx = buildKnowledgeIndex({ projectDir: tmp, stage: 'define', detailStories: 2 });
    assert.match(defineIdx, /### Older stories/);
    assert.match(defineIdx, /- #1 story-1: Story 1/);
    assert.doesNotMatch(defineIdx, /Q1\?/);
    assert.match(defineIdx, /Q3\?/);

    const buildIdx = buildKnowledgeIndex({ projectDir: tmp, stage: 'build' });
    assert.doesNotMatch(buildIdx, /^## Stories/m);
    assert.match(buildIdx, /## Decisions in force/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('verifyWorktreeRails ignores pre-existing benign key strings on HEAD and still catches added secrets', () => {
  const { execFileSync } = require('child_process');
  const { verifyWorktreeRails } = require('../../tools/sdlc-runner/lib/rails');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rails-diff-'));
  try {
    execFileSync('git', ['init'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 't@example.com'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'pipe' });
    const pemHeader = '-----BEGIN ' + 'PRIVATE KEY-----';
    fs.writeFileSync(path.join(dir, 'build.gradle'), `dependencies {}\n// ${pemHeader}\n`);
    execFileSync('git', ['add', 'build.gradle'], { cwd: dir, stdio: 'pipe' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });

    fs.writeFileSync(path.join(dir, 'build.gradle'), `dependencies { implementation 'a:b:1' }\n// ${pemHeader}\n`);
    const safeRes = verifyWorktreeRails({ worktreePath: dir, changedFiles: ['build.gradle'], stage: 'build' });
    assert.strictEqual(safeRes.ok, true);

    fs.writeFileSync(path.join(dir, 'build.gradle'), `dependencies { implementation 'a:b:1' }\nconst k = "${pemHeader}";\n// ${pemHeader}\n`);
    const badRes = verifyWorktreeRails({ worktreePath: dir, changedFiles: ['build.gradle'], stage: 'build' });
    assert.strictEqual(badRes.ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('writeWatcherStatus mirrors status JSON and summarizePollState prioritizes failed > waiting > idle', () => {
  const { summarizePollState, writeWatcherStatus } = require('../../tools/sdlc-runner/lib/watcher-status');
  assert.strictEqual(summarizePollState([{ card: 1, stage: 'learn', status: 'skipped' }]).state, 'idle');
  assert.strictEqual(summarizePollState([{ card: 1, stage: 'operate', status: 'waiting' }]).state, 'waiting');
  assert.strictEqual(summarizePollState([{ card: 1, stage: 'operate', status: 'waiting' }, { card: 2, stage: 'build', status: 'failed' }]).state, 'failed');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'watcher-stat-'));
  const mirror = path.join(tmp, 'mirror', 'watcher-status.json');
  try {
    const ok = writeWatcherStatus({
      config: { logDir: tmp, statusMirrorPath: mirror },
      payload: { state: 'working', active: { card: 198, stage: 'build' } },
    });
    assert.strictEqual(ok, true);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(tmp, 'watcher-status.json'), 'utf8')).active.card, 198);
    assert.strictEqual(JSON.parse(fs.readFileSync(mirror, 'utf8')).state, 'working');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

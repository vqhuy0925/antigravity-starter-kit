'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir, makeGitFixture, fakeTrello, fakeAgent, git } = require('./fakes');
const { GitHubClient } = require('../../tools/sdlc-runner/lib/github');
const { loadConfig } = require('../../tools/sdlc-runner/lib/config');
const { RunnerState } = require('../../tools/sdlc-runner/lib/claims');
const { readCardEvents } = require('../../tools/sdlc-runner/lib/events');
const { runStage, reportFailure } = require('../../tools/sdlc-runner/lib/stage-engine');
const { StageFailure } = require('../../tools/sdlc-runner/lib/failure');

const BRANCH = 'sdlc/7-x';

function write(dir, rel, content) {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function read(dir, rel) {
  const full = path.join(dir, rel);
  return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : null;
}

/** An agent script entry that writes files (null deletes) and exits 0. */
function writes(files, exitCode = 0) {
  return async ({ worktreePath }) => {
    for (const [rel, content] of Object.entries(files)) {
      if (content === null) fs.rmSync(path.join(worktreePath, rel), { force: true });
      else write(worktreePath, rel, content);
    }
    return { exitCode, timedOut: false };
  };
}

/**
 * A single-repository def on a real git fixture. `opts`: files (fixture), repo (project keys),
 * raw (top-level config keys), agent (script), card (card fields), def (def fields).
 */
function makeDef(opts = {}) {
  const fixture = makeGitFixture({ files: opts.files || { 'README.md': 'x\n' } });
  const root = makeTempDir();
  const configPath = path.join(root, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    worktreeRoot: path.join(root, 'worktrees'),
    logDir: path.join(root, 'logs'),
    branchPrefix: 'sdlc/',
    harnessVersion: 'test',
    runBy: 'tester',
    ...(opts.raw || {}),
    projects: { 'acme-app': { repoPath: fixture.repoPath, baseBranch: 'main', docsDir: 'docs/stories', ...(opts.repo || {}) } },
  }));
  const config = loadConfig(configPath);
  const proj = config.projects['acme-app'];
  const trello = fakeTrello();
  const agent = fakeAgent(opts.agent || []);
  const state = new RunnerState({ logDir: config.logDir });
  const card = { id: 'card-7', idShort: 7, name: 'x', labels: [], ...(opts.card || {}) };
  const def = {
    name: 'build',
    ctx: { card, config, trello, gh: new GitHubClient(), gemini: agent, telegram: null, dryRun: false, state, runCmd: opts.runCmd },
    proj,
    branchName: BRANCH,
    storySlug: '7-x',
    worktreeName: '7-build',
    fromOrigin: false,
    preflight: null,
    steps: [],
    onSuccess: async () => ({ status: 'built' }),
    nextOnFailure: 'Read the log, then remove the label to try again.',
    ...(opts.def || {}),
  };
  return { def, config, proj, trello, agent, state, card, ...fixture, worktreePath: path.join(config.worktreeRoot, '7-build') };
}

function agentStep(extra = {}) {
  return { type: 'agent', name: 'build-agent', stage: 'build', skill: 'sdlc-build', files: () => ({ 'context.json': {} }), ...extra };
}

function gateStep(run, extra = {}) {
  return { type: 'gate', name: 'check', run, ...extra };
}

const alwaysRed = async () => ({ ok: false, cause: 'tests failed', output: 'FAIL src/a.test.js' });

function originBranchExists(originPath) {
  return Boolean(git(['branch', '--list', BRANCH], originPath).trim());
}

function originLog(originPath) {
  return git(['log', '--format=%s', BRANCH], originPath);
}

function originFiles(originPath) {
  return git(['log', '--name-only', '--format=', 'main..' + BRANCH], originPath);
}

function labelCalls(trello) {
  return trello.calls.filter((c) => c[0] === 'addLabelToCard').map((c) => c[2]);
}

function commentCalls(trello) {
  return trello.calls.filter((c) => c[0] === 'addComment').map((c) => c[2]);
}

test('green run: agent, gate, push, onSuccess', async () => {
  const t = makeDef({ agent: [writes({ 'src/a.js': 'a\n' })] });
  t.def.steps = [agentStep(), gateStep(async () => ({ ok: true }))];
  t.def.onSuccess = async (run) => ({ status: 'built', checkpoints: run.checkpoints.length });
  const result = await runStage(t.def);
  assert.deepStrictEqual(result, { status: 'built', checkpoints: 1 });
  assert.match(originFiles(t.originPath), /src\/a\.js/);
  assert.ok(!labelCalls(t.trello).includes('ai-build-failed'));
  assert.ok(!fs.existsSync(t.worktreePath), 'worktree removed');
  assert.ok(t.trello.calls.some((c) => c[0] === 'releaseClaim'));
});

test('preflight red blocks without an agent run', async () => {
  const t = makeDef({ raw: { requires: { node: '>=999.0.0' } } });
  t.def.preflight = 'repo';
  t.def.steps = [agentStep()];
  const result = await runStage(t.def);
  assert.strictEqual(result.status, 'blocked');
  assert.strictEqual(result.failureClass, 'environment');
  assert.strictEqual(t.agent.calls.length, 0);
  assert.ok(labelCalls(t.trello).includes('ai-blocked:env'));
  assert.strictEqual(t.state.getBlocked(t.card.id).label, 'ai-blocked:env');
  assert.ok(!fs.existsSync(t.worktreePath), 'no worktree directory left');
});

test('stage preflight checks that git, gh and the agent CLI can start; one that cannot blocks without a run', async () => {
  const commands = [];
  const t = makeDef({
    runCmd: async (command) => {
      commands.push(command);
      return command === 'agy --version'
        ? { ok: false, startFailed: true, exitCode: 9009, stdout: '', stderr: "'agy' is not recognized" }
        : { ok: true, exitCode: 0, stdout: '', stderr: '' };
    },
  });
  t.def.preflight = 'repo';
  t.def.steps = [agentStep()];
  const result = await runStage(t.def);
  assert.strictEqual(result.status, 'blocked');
  assert.strictEqual(result.failureClass, 'environment');
  assert.match(result.error, /agy/);
  assert.deepStrictEqual(commands, ['git --version', 'gh --version', 'agy --version']);
  assert.strictEqual(t.agent.calls.length, 0);
  assert.ok(!fs.existsSync(t.worktreePath), 'no worktree');
});

test('a blocked card that blocks again for the same cause gets the label and no second comment', async () => {
  const t = makeDef({ repo: { setupCommand: 'setup' }, runCmd: async () => ({ ok: false, exitCode: 2, stdout: 'no keys', stderr: '' }) });
  t.def.steps = [agentStep()];
  await runStage(t.def);
  assert.strictEqual(commentCalls(t.trello).length, 1);
  // The pre-pass unblocks it; the stage runs again and blocks for the same reason.
  t.state.releaseBlocked(t.card.id);
  const again = await runStage(t.def);
  assert.strictEqual(again.status, 'blocked');
  assert.deepStrictEqual(labelCalls(t.trello).filter((l) => l === 'ai-blocked:env').length, 2);
  assert.strictEqual(commentCalls(t.trello).length, 1);
  assert.strictEqual(t.state.getBlocked(t.card.id).repeats, 1);
});

test('dryRun pushes nothing and writes nothing to Trello', async () => {
  const t = makeDef({ agent: [writes({ 'src/a.js': 'a\n' })] });
  t.def.ctx.dryRun = true;
  t.def.steps = [agentStep(), gateStep(alwaysRed)];
  await runStage(t.def);
  assert.ok(!originBranchExists(t.originPath));
  assert.deepStrictEqual(t.trello.calls.map((c) => c[0]), ['claimCard', 'releaseClaim']);
});

test('every step lands in the card event log', async () => {
  const t = makeDef({ agent: [writes({ 'src/a.js': 'a\n' })] });
  t.def.steps = [agentStep(), gateStep(async () => ({ ok: true }))];
  await runStage(t.def);
  const events = readCardEvents(t.config.logDir, t.card.idShort);
  const names = events.map((e) => e.name);
  assert.ok(names.includes('build-agent'));
  assert.ok(names.includes('check'));
  assert.ok(names.includes('outcome'));
  for (const e of events) {
    assert.strictEqual(e.stage, 'build');
    assert.ok(typeof e.ms === 'number');
    assert.ok('result' in e);
  }
});

test('agent failing once is retried, failing twice is class agent', async () => {
  const once = makeDef({ agent: [writes({}, 1), writes({ 'src/a.js': 'a\n' })] });
  once.def.steps = [agentStep()];
  const ok = await runStage(once.def);
  assert.strictEqual(ok.status, 'built');
  assert.strictEqual(once.agent.calls.length, 2);

  const twice = makeDef({ agent: [writes({}, 1), writes({}, 1)] });
  twice.def.steps = [agentStep()];
  const failed = await runStage(twice.def);
  assert.strictEqual(failed.status, 'failed');
  assert.strictEqual(failed.failureClass, 'agent');
  assert.ok(labelCalls(twice.trello).includes('ai-build-failed'));
});

test('work is kept and repaired when a gate is red', async () => {
  let failureDuringRepair = null;
  const t = makeDef({
    agent: [
      writes({ 'src/a.js': 'bad' }),
      async (args) => {
        failureDuringRepair = read(args.worktreePath, '.define/failure.md');
        return writes({ 'src/a.js': 'good' })(args);
      },
    ],
  });
  let rounds = null;
  t.def.steps = [
    agentStep(),
    gateStep(async (run) => (read(run.worktreePath, 'src/a.js') === 'good'
      ? { ok: true }
      : { ok: false, cause: 'tests failed', output: 'expected good, got bad' })),
  ];
  t.def.onSuccess = async (run) => {
    rounds = run.roundsUsed;
    return { status: 'built' };
  };
  const result = await runStage(t.def);
  assert.strictEqual(result.status, 'built');
  assert.strictEqual(t.agent.calls[1].stage, 'repair');
  assert.ok(failureDuringRepair, '.define/failure.md existed during the repair call');
  assert.match(failureDuringRepair, /^# check failed: tests failed/);
  assert.match(failureDuringRepair, /expected good, got bad/);
  const log = originLog(t.originPath);
  assert.match(log, /build checkpoint for #7/);
  assert.match(log, /build repair 1 for #7/);
  assert.strictEqual(rounds, 1);
});

test('rounds used up ends story-red with the work pushed', async () => {
  const t = makeDef({ agent: [writes({ 'src/a.js': 'a\n' })] });
  t.def.steps = [agentStep(), gateStep(alwaysRed)];
  const result = await runStage(t.def);
  assert.strictEqual(result.status, 'failed');
  assert.strictEqual(result.failureClass, 'story-red');
  assert.strictEqual(t.agent.calls.length, 3);
  assert.ok(labelCalls(t.trello).includes('ai-build-failed'));
  const comments = commentCalls(t.trello);
  assert.strictEqual(comments.length, 1);
  assert.ok(comments[0].startsWith('**AI Agent — Build failed (#7): story-red**'), comments[0]);
  assert.ok(comments[0].includes('Tried: 2 repair round(s)'));
  assert.match(originFiles(t.originPath), /src\/a\.js/);
});

test('a gate that cannot start is environment, not a repair', async () => {
  const t = makeDef({ agent: [writes({ 'src/a.js': 'a\n' })] });
  t.def.steps = [agentStep(), gateStep(async () => ({ ok: false, startFailed: true, command: 'chk', output: "'chk' is not recognized" }))];
  const result = await runStage(t.def);
  assert.strictEqual(result.failureClass, 'environment');
  assert.strictEqual(result.status, 'blocked');
  assert.strictEqual(t.agent.calls.length, 1);
  assert.ok(labelCalls(t.trello).includes('ai-blocked:env'));
});

function baseRedRunCmd(worktreeRoot) {
  return async (command, cwd) => {
    if (command === 'chk' && path.resolve(cwd).startsWith(path.resolve(worktreeRoot))) {
      return { ok: false, exitCode: 1, stdout: 'base is red too', stderr: '' };
    }
    return { ok: true, exitCode: 0, stdout: '', stderr: '' };
  };
}

test('base red stops with base-red and no repair round', async () => {
  const t = makeDef({ agent: [writes({ 'src/a.js': 'a\n' })] });
  t.def.ctx.runCmd = baseRedRunCmd(t.config.worktreeRoot);
  t.def.steps = [agentStep(), gateStep(async () => ({ ok: false, repo: 'default', command: 'chk', output: 'red' }), { blameBase: true })];
  const result = await runStage(t.def);
  assert.strictEqual(result.status, 'blocked');
  assert.strictEqual(result.failureClass, 'base-red');
  assert.ok(labelCalls(t.trello).includes('ai-blocked:base-red'));
  assert.strictEqual(t.state.getBlocked(t.card.id).label, 'ai-blocked:base-red');
  assert.strictEqual(t.agent.calls.length, 1);
  assert.match(commentCalls(t.trello)[0], /base is red too/);
});

test('a base-red gate calls onBaseRed with the failure; a throwing hook keeps the class', async () => {
  const t = makeDef({ agent: [writes({ 'src/a.js': 'a\n' })] });
  t.def.ctx.runCmd = baseRedRunCmd(t.config.worktreeRoot);
  const seen = [];
  t.def.onBaseRed = async (run, failure) => {
    seen.push({ worktreePath: run.worktreePath, failure });
  };
  t.def.steps = [agentStep(), gateStep(async () => ({ ok: false, repo: 'default', command: 'chk', output: 'red' }), { blameBase: true })];
  const result = await runStage(t.def);
  assert.strictEqual(result.failureClass, 'base-red');
  assert.strictEqual(seen.length, 1);
  assert.strictEqual(seen[0].worktreePath, t.worktreePath);
  assert.strictEqual(seen[0].failure.failureClass, 'base-red');
  assert.deepStrictEqual(seen[0].failure.repos, ['default']);
  assert.match(seen[0].failure.sha, /^[0-9a-f]{40}$/);
  assert.match(seen[0].failure.output, /base is red too/);

  const throwing = makeDef({ agent: [writes({ 'src/a.js': 'a\n' })] });
  throwing.def.ctx.runCmd = baseRedRunCmd(throwing.config.worktreeRoot);
  throwing.def.onBaseRed = async () => { throw new Error('Trello down'); };
  throwing.def.steps = [agentStep(), gateStep(async () => ({ ok: false, repo: 'default', command: 'chk', output: 'red' }), { blameBase: true })];
  const second = await runStage(throwing.def);
  assert.strictEqual(second.failureClass, 'base-red');
  assert.strictEqual(second.status, 'blocked');
});

test('a repair round runs with the time limit of the step it repairs', async () => {
  const t = makeDef({ agent: [writes({ 'src/a.js': 'a\n' })], raw: { maxRepairRounds: 1 } });
  t.def.steps = [agentStep({ timeoutMinutes: 90 }), gateStep(alwaysRed)];
  await runStage(t.def);
  assert.strictEqual(t.agent.calls.length, 2);
  assert.strictEqual(t.agent.calls[0].timeoutMinutes, 90);
  assert.strictEqual(t.agent.calls[1].stage, 'repair');
  assert.strictEqual(t.agent.calls[1].timeoutMinutes, 90);

  const plain = makeDef({ agent: [writes({ 'src/a.js': 'a\n' })], raw: { maxRepairRounds: 1 } });
  plain.def.steps = [agentStep(), gateStep(alwaysRed)];
  await runStage(plain.def);
  assert.ok(!('timeoutMinutes' in plain.agent.calls[1]), 'no step limit: the agent runner chooses');
});

test('a card labelled base-red is not blocked by a red base', async () => {
  const t = makeDef({ agent: [writes({ 'src/a.js': 'a\n' })], card: { labels: [{ name: 'base-red' }] }, raw: { maxRepairRounds: 1 } });
  t.def.ctx.runCmd = baseRedRunCmd(t.config.worktreeRoot);
  t.def.steps = [agentStep(), gateStep(async () => ({ ok: false, repo: 'default', command: 'chk', output: 'red' }), { blameBase: true })];
  const result = await runStage(t.def);
  assert.strictEqual(result.failureClass, 'story-red');
  assert.strictEqual(t.agent.calls.length, 2);
});

test('a repair round that edits a protected path stops as needs-human', async () => {
  const t = makeDef({
    files: { 'README.md': 'x\n', 'build.config.js': 'strict\n' },
    repo: { protectedPaths: ['build.config.js'] },
    agent: [writes({ 'src/a.js': 'a\n' }), writes({ 'build.config.js': 'lenient\n' })],
  });
  t.def.steps = [agentStep(), gateStep(alwaysRed)];
  const result = await runStage(t.def);
  assert.strictEqual(result.failureClass, 'needs-human');
  assert.strictEqual(t.agent.calls.length, 2);
  assert.match(commentCalls(t.trello)[0], /build\.config\.js/);
  assert.match(originFiles(t.originPath), /build\.config\.js/);
  assert.match(originLog(t.originPath), /build repair 1 for #7/);
});

test('a repair round that deletes a test file stops as needs-human', async () => {
  const t = makeDef({
    files: { 'README.md': 'x\n', 'test/a.test.js': 'assert(false)\n' },
    agent: [writes({ 'src/a.js': 'a\n' }), writes({ 'test/a.test.js': null })],
  });
  t.def.steps = [agentStep(), gateStep(alwaysRed)];
  const result = await runStage(t.def);
  assert.strictEqual(result.failureClass, 'needs-human');
  assert.match(commentCalls(t.trello)[0], /test\/a\.test\.js/);
});

test('read-only agent step: changes are restored and the stage goes on', async () => {
  const t = makeDef({
    files: { 'README.md': 'x\n', 'api/openapi.json': '{}\n' },
    repo: { generatedPaths: ['api/openapi.json'] },
    agent: [writes({ 'api/openapi.json': '{"changed":true}\n', 'README.md': 'rewritten\n' })],
  });
  let status = null;
  let restored = null;
  t.def.steps = [agentStep({ name: 'review', stage: 'review', skill: 'sdlc-verify', readOnly: true })];
  t.def.onSuccess = async (run) => {
    status = run.def.ctx.gh.getChangedFiles(run.worktreePath).filter((f) => !f.startsWith('.define/'));
    restored = run.restored;
    return { status: 'reviewed' };
  };
  const result = await runStage(t.def);
  assert.strictEqual(result.status, 'reviewed');
  assert.deepStrictEqual(status, []);
  assert.deepStrictEqual(restored, ['README.md']);
});

test('rails red on a writing step is repaired', async () => {
  let failureDuringRepair = null;
  const t = makeDef({
    agent: [
      writes({ 'src/oops.js': 'x\n' }),
      async (args) => {
        failureDuringRepair = read(args.worktreePath, '.define/failure.md');
        return writes({ 'src/oops.js': null, 'docs/stories/7-x/intent.md': '# Intent\n' })(args);
      },
    ],
  });
  t.def.name = 'define';
  t.def.steps = [agentStep({ name: 'define-agent', stage: 'define', skill: 'sdlc-define' })];
  t.def.onSuccess = async () => ({ status: 'defined' });
  const result = await runStage(t.def);
  assert.strictEqual(result.status, 'defined');
  assert.match(failureDuringRepair, /src\/oops\.js/);
  const files = originFiles(t.originPath);
  assert.match(files, /docs\/stories\/7-x\/intent\.md/);
  assert.doesNotMatch(files, /oops/);
});

test('files a gate dirties are not committed', async () => {
  const t = makeDef({ files: { 'README.md': 'x\n', 'yarn.lock': 'v1\n' }, agent: [writes({ 'src/a.js': 'a\n' })] });
  let status = null;
  t.def.steps = [agentStep(), gateStep(async (run) => {
    write(run.worktreePath, 'yarn.lock', 'v2 rewritten by the tool\n');
    return { ok: true };
  })];
  t.def.onSuccess = async (run) => {
    status = run.def.ctx.gh.getChangedFiles(run.worktreePath).filter((f) => !f.startsWith('.define/'));
    return { status: 'built' };
  };
  const result = await runStage(t.def);
  assert.strictEqual(result.status, 'built');
  assert.doesNotMatch(originFiles(t.originPath), /yarn\.lock/);
  assert.deepStrictEqual(status, []);
});

test('onSuccess throwing twice is harness and the work stays pushed', async () => {
  const t = makeDef({ agent: [writes({ 'src/a.js': 'a\n' })] });
  let calls = 0;
  t.def.steps = [agentStep()];
  t.def.onSuccess = async () => {
    calls += 1;
    throw new Error('gh pr create failed');
  };
  const result = await runStage(t.def);
  assert.strictEqual(result.failureClass, 'harness');
  assert.strictEqual(calls, 2);
  assert.match(originFiles(t.originPath), /src\/a\.js/);
  assert.ok(labelCalls(t.trello).includes('ai-build-failed'));
});

test('onSuccess throwing once is called again and succeeds', async () => {
  const t = makeDef({ agent: [writes({ 'src/a.js': 'a\n' })] });
  let calls = 0;
  t.def.steps = [agentStep()];
  t.def.onSuccess = async () => {
    calls += 1;
    if (calls === 1) throw new Error('flaky');
    return { status: 'built' };
  };
  const result = await runStage(t.def);
  assert.deepStrictEqual(result, { status: 'built' });
  assert.strictEqual(calls, 2);
});

test('unreachable Trello stores a pending report', async () => {
  const t = makeDef({ raw: { maxRepairRounds: 0 } });
  t.def.steps = [gateStep(alwaysRed)];
  t.trello.failNext('addLabelToCard', new Error('fetch failed'));
  t.trello.failNext('addComment', new Error('fetch failed'));
  const result = await runStage(t.def);
  assert.strictEqual(result.failureClass, 'story-red');
  const pending = t.state.getPendingReports();
  assert.strictEqual(pending.length, 1);
  assert.strictEqual(pending[0].cardId, t.card.id);
  assert.deepStrictEqual(pending[0].labels, ['ai-build-failed']);
  assert.ok(pending[0].comment.startsWith('**AI Agent — Build failed (#7): story-red**'));
});

test('a failed push keeps the worktree and names its path', async () => {
  const t = makeDef({ raw: { maxRepairRounds: 0 }, agent: [writes({ 'src/a.js': 'a\n' })] });
  t.def.steps = [agentStep(), gateStep(async () => {
    fs.renameSync(t.originPath, `${t.originPath}-gone`);
    return { ok: false, cause: 'tests failed', output: 'FAIL' };
  })];
  const result = await runStage(t.def);
  assert.strictEqual(result.failureClass, 'story-red');
  assert.ok(fs.existsSync(path.join(t.worktreePath, 'src', 'a.js')), 'worktree kept');
  const texts = [...commentCalls(t.trello), ...t.state.getPendingReports().map((r) => r.comment)];
  assert.ok(texts.some((c) => c.includes(t.worktreePath)), texts.join('\n---\n'));
});

test('the same failure comment is not posted twice', async () => {
  const t = makeDef({ raw: { maxRepairRounds: 0 } });
  t.def.steps = [gateStep(alwaysRed)];
  await runStage(t.def);
  const posted = commentCalls(t.trello)[0];
  assert.ok(posted);

  t.trello.calls.length = 0;
  t.trello.comments = [{ id: 'c1', author: 'ai', text: posted }, { id: 'c0', author: 'po', text: 'older' }];
  const result = await runStage(t.def);
  assert.strictEqual(result.failureClass, 'story-red');
  assert.strictEqual(commentCalls(t.trello).length, 0);
  assert.ok(labelCalls(t.trello).includes('ai-build-failed'));
});

test('a stage interrupted before the push resumes from its local checkpoints', async () => {
  // Run 1 stops for good inside the gate, after the agent's checkpoint and before the push,
  // as a killed process would: the promise never settles and nothing after it runs.
  // No newline in the content: a checkout may turn it into CRLF.
  const t = makeDef({ agent: [writes({ 'src/a.js': 'checkpointed' })] });
  let reachedGate;
  const atGate = new Promise((resolve) => { reachedGate = resolve; });
  t.def.steps = [agentStep(), gateStep(() => {
    reachedGate();
    return new Promise(() => {});
  })];
  runStage(t.def);
  await atGate;
  assert.ok(!originBranchExists(t.originPath), 'nothing was pushed');

  let seen = null;
  const agent2 = fakeAgent([async ({ worktreePath }) => {
    seen = read(worktreePath, 'src/a.js');
    return { exitCode: 0, timedOut: false };
  }]);
  const state2 = new RunnerState({ logDir: t.config.logDir });
  const def2 = { ...t.def, ctx: { ...t.def.ctx, gemini: agent2, trello: fakeTrello(), state: state2 }, steps: [agentStep()] };
  const result = await runStage(def2);
  assert.strictEqual(seen, 'checkpointed');
  assert.strictEqual(result.status, 'built');
  assert.match(originFiles(t.originPath), /src\/a\.js/);
});

test('a red setupCommand is environment; tracked files it dirtied are restored', async () => {
  const red = makeDef({ repo: { setupCommand: 'setup' }, runCmd: async () => ({ ok: false, exitCode: 2, stdout: 'no keys', stderr: '' }) });
  red.def.steps = [agentStep()];
  const result = await runStage(red.def);
  assert.strictEqual(result.failureClass, 'environment');
  assert.strictEqual(red.agent.calls.length, 0);

  let lockSeenByAgent = null;
  const dirty = makeDef({
    files: { 'README.md': 'x\n', 'yarn.lock': 'v1' },
    repo: { setupCommand: 'setup' },
    runCmd: async (command, cwd) => {
      write(cwd, 'yarn.lock', 'v2');
      return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    },
    agent: [async (args) => {
      lockSeenByAgent = read(args.worktreePath, 'yarn.lock');
      return writes({ 'src/a.js': 'a\n' })(args);
    }],
  });
  dirty.def.steps = [agentStep()];
  const ok = await runStage(dirty.def);
  assert.strictEqual(ok.status, 'built');
  assert.strictEqual(lockSeenByAgent, 'v1');
  assert.doesNotMatch(originFiles(dirty.originPath), /yarn\.lock/);
});

test('a repair round is judged by the rails of the step it repairs', async () => {
  // Define may write only its story folder; a repair that writes source code instead stays red.
  const t = makeDef({
    agent: [
      writes({ 'src/oops.js': 'x\n' }),
      writes({ 'src/oops.js': null, 'src/other.js': 'y\n' }),
      writes({ 'src/third.js': 'z\n' }),
    ],
  });
  t.def.name = 'define';
  t.def.steps = [agentStep({ name: 'define-agent', stage: 'define', skill: 'sdlc-define' })];
  const result = await runStage(t.def);
  assert.strictEqual(result.failureClass, 'story-red');
  assert.strictEqual(t.agent.calls.length, 3);
  assert.ok(!originBranchExists(t.originPath), 'nothing outside the story folder was committed or pushed');
  assert.ok(fs.existsSync(path.join(t.worktreePath, 'src', 'other.js')), 'worktree kept: rails red at the end');
  assert.match(commentCalls(t.trello)[0], /Worktree kept at/);
});

test('an agent failing twice in a writing step keeps its partial work as a checkpoint', async () => {
  const t = makeDef({ agent: [writes({ 'src/a.js': 'a\n' }, 1), writes({}, 1)] });
  t.def.steps = [agentStep()];
  const result = await runStage(t.def);
  assert.strictEqual(result.failureClass, 'agent');
  assert.match(originFiles(t.originPath), /src\/a\.js/);
  assert.match(originLog(t.originPath), /build partial work for #7/);
  assert.match(commentCalls(t.trello)[0], /[Pp]artial work/);
});

test('pushOnFailure false: a failed stage commits no partial work and pushes nothing', async () => {
  const t = makeDef({ agent: [writes({ 'src/a.js': 'a\n' }, 1), writes({}, 1)] });
  t.def.steps = [agentStep()];
  t.def.pushOnFailure = false;
  const result = await runStage(t.def);
  assert.strictEqual(result.failureClass, 'agent');
  assert.strictEqual(git(['ls-remote', '--heads', '.', BRANCH], t.originPath).trim(), '');
  assert.ok(labelCalls(t.trello).includes('ai-build-failed'));
});

test('a repair agent failing twice keeps its partial fix as a checkpoint', async () => {
  const t = makeDef({ agent: [writes({ 'src/a.js': 'a\n' }), writes({ 'src/fix.js': 'fix\n' }, 1), writes({}, 1)] });
  t.def.steps = [agentStep(), gateStep(alwaysRed)];
  const result = await runStage(t.def);
  assert.strictEqual(result.failureClass, 'agent');
  assert.match(originFiles(t.originPath), /src\/fix\.js/);
});

test('a gate throwing a plain error is harness; the claim is released and the work pushed', async () => {
  const t = makeDef({ agent: [writes({ 'src/a.js': 'a\n' })] });
  t.def.steps = [agentStep(), gateStep(async () => { throw new Error('boom'); })];
  const result = await runStage(t.def);
  assert.strictEqual(result.failureClass, 'harness');
  assert.ok(t.trello.calls.some((c) => c[0] === 'releaseClaim'));
  assert.deepStrictEqual(t.state.getBlocked(t.card.id), null);
  assert.match(originFiles(t.originPath), /src\/a\.js/);
});

test('partial work that fails rails is not committed; the worktree is kept and named', async () => {
  const t = makeDef({ agent: [writes({ 'src/oops.js': 'x\n' }, 1), writes({}, 1)] });
  t.def.name = 'define';
  t.def.steps = [agentStep({ name: 'define-agent', stage: 'define', skill: 'sdlc-define' })];
  const result = await runStage(t.def);
  assert.strictEqual(result.failureClass, 'agent');
  assert.ok(!originBranchExists(t.originPath), 'nothing from it on origin');
  assert.ok(fs.existsSync(path.join(t.worktreePath, 'src', 'oops.js')), 'worktree kept');
  assert.ok(commentCalls(t.trello)[0].includes(t.worktreePath));
});

// ---- gate hooks, budgets and protected paths (Verify on the engine) ---------------------------

test('a gate result with needsHuman stops as needs-human without a repair round', async () => {
  const t = makeDef({ agent: [writes({ 'src/a.js': 'a\n' })] });
  t.def.steps = [agentStep(), gateStep(async () => ({ ok: false, needsHuman: true, cause: 'conflict in protected path build.config.js' }))];
  const result = await runStage(t.def);
  assert.strictEqual(result.failureClass, 'needs-human');
  assert.strictEqual(t.agent.calls.length, 1);
  assert.match(commentCalls(t.trello)[0], /conflict in protected path build\.config\.js/);
  assert.match(commentCalls(t.trello)[0], /Tried: 0 repair round/);
});

test('afterRepair finishes a red gate after each repair round instead of running it again', async () => {
  const t = makeDef({ agent: [writes({ 'src/b.js': 'b1\n' }), writes({ 'src/b.js': 'b2\n' })] });
  let gateRuns = 0;
  const afterCalls = [];
  const answers = [{ ok: false, cause: 'markers left', output: 'src/b.js' }, { ok: true }];
  t.def.steps = [gateStep(async () => {
    gateRuns += 1;
    return {
      ok: false,
      cause: 'conflict',
      output: 'src/b.js',
      afterRepair: async (run, changed) => {
        afterCalls.push(changed.default.slice());
        return answers.shift();
      },
    };
  }, { keepsTree: true })];
  const result = await runStage(t.def);
  assert.strictEqual(result.status, 'built');
  assert.strictEqual(gateRuns, 1, 'the gate is not run again');
  assert.deepStrictEqual(afterCalls, [['src/b.js'], ['src/b.js']]);
  assert.deepStrictEqual(t.agent.calls.map((c) => c.stage), ['repair', 'repair']);
  assert.match(originFiles(t.originPath), /src\/b\.js/, 'what the round changed is committed after afterRepair');
});

test('a gate that keeps its tree: the repair round is judged only on what the agent changed', async () => {
  let seenByRepair = null;
  const t = makeDef({
    files: { 'README.md': 'x\n', 'src/base.js': 'old' },
    agent: [
      writes({ 'docs/stories/7-x/intent.md': '# Intent\n' }),
      async (args) => {
        seenByRepair = read(args.worktreePath, 'src/base.js');
        return writes({ 'docs/stories/7-x/notes.md': 'resolved\n' })(args);
      },
    ],
  });
  t.def.name = 'define';
  t.def.steps = [
    agentStep({ name: 'define-agent', stage: 'define', skill: 'sdlc-define' }),
    gateStep(async (run) => {
      write(run.worktreePath, 'src/base.js', 'from base');
      return { ok: false, cause: 'conflict', output: '', afterRepair: async () => ({ ok: true }) };
    }, { keepsTree: true }),
  ];
  t.def.onSuccess = async () => ({ status: 'defined' });
  const result = await runStage(t.def);
  assert.strictEqual(result.status, 'defined', 'src/base.js came from the gate, not from the agent');
  assert.strictEqual(seenByRepair, 'from base');
});

test('repairBudget: the gates after a step share its own rounds', async () => {
  // First segment uses both stage rounds; the fix segment still gets its one round.
  let firstRuns = 0;
  const t = makeDef({ agent: [writes({ 'src/a.js': 'a\n' })] });
  let secondRuns = 0;
  t.def.steps = [
    agentStep(),
    gateStep(async () => {
      firstRuns += 1;
      return firstRuns <= 2 ? { ok: false, cause: 'red' } : { ok: true };
    }),
    agentStep({ name: 'fix', stage: 'fix', repairBudget: 1 }),
    gateStep(async () => {
      secondRuns += 1;
      return secondRuns <= 1 ? { ok: false, cause: 'red after fix' } : { ok: true };
    }, { name: 'check-again' }),
  ];
  const result = await runStage(t.def);
  assert.strictEqual(result.status, 'built');
  assert.deepStrictEqual(t.agent.calls.map((c) => c.stage), ['build', 'repair', 'repair', 'fix', 'repair']);
  assert.strictEqual(firstRuns, 3, 'gates before the budget step are not run again in its segment');

  const t2 = makeDef({ agent: [writes({ 'src/a.js': 'a\n' })] });
  t2.def.steps = [agentStep(), agentStep({ name: 'fix', stage: 'fix', repairBudget: 1 }), gateStep(alwaysRed)];
  const red = await runStage(t2.def);
  assert.strictEqual(red.failureClass, 'story-red');
  assert.deepStrictEqual(t2.agent.calls.map((c) => c.stage), ['build', 'fix', 'repair']);
});

test('gateEnv gives CI, the card, the story and the evidence directory', async () => {
  const t = makeDef();
  let seen = null;
  t.def.steps = [gateStep(async (run) => {
    seen = run.gateEnv();
    return { ok: true };
  })];
  await runStage(t.def);
  const evidenceDir = path.join(t.worktreePath, '.define', 'evidence');
  assert.deepStrictEqual(seen, {
    evidenceDir,
    env: { CI: '1', SDLC_CARD: '7', SDLC_STORY_SLUG: '7-x', SDLC_EVIDENCE_DIR: evidenceDir },
  });
});

test('a protected path changed by a writing step outside repair rounds is listed, not stopped', async () => {
  const t = makeDef({
    files: { 'README.md': 'x\n', 'build.config.js': 'strict\n' },
    repo: { protectedPaths: ['build.config.js'] },
    agent: [writes({ 'build.config.js': 'with plugin\n', 'src/a.js': 'a\n' })],
  });
  let listed = null;
  t.def.steps = [agentStep()];
  t.def.onSuccess = async (run) => {
    listed = run.protectedChanged;
    return { status: 'built' };
  };
  const result = await runStage(t.def);
  assert.strictEqual(result.status, 'built');
  assert.deepStrictEqual(listed, ['build.config.js']);
});

test('a writing step that counts as a repair round and changes a protected path is needs-human', async () => {
  const t = makeDef({
    files: { 'README.md': 'x\n', 'build.config.js': 'strict\n' },
    repo: { protectedPaths: ['build.config.js'] },
    agent: [writes({ 'build.config.js': 'lenient\n' })],
  });
  t.def.steps = [agentStep({ name: 'fix', stage: 'fix', countsAsRepair: true })];
  const result = await runStage(t.def);
  assert.strictEqual(result.failureClass, 'needs-human');
  assert.match(commentCalls(t.trello)[0], /build\.config\.js/);
  assert.match(originFiles(t.originPath), /build\.config\.js/, 'the change is kept as a checkpoint');
});

test('a merge left in progress is aborted before the failure is reported', async () => {
  const t = makeDef({ files: { 'README.md': 'x' } });
  git(['checkout', '-b', 'side'], t.repoPath);
  write(t.repoPath, 'README.md', 'side');
  git(['commit', '-am', 'side'], t.repoPath);
  git(['checkout', 'main'], t.repoPath);
  write(t.repoPath, 'README.md', 'main');
  git(['commit', '-am', 'main'], t.repoPath);
  let mergeHeadAtReport = null;
  const addLabel = t.trello.addLabelToCard;
  t.trello.addLabelToCard = async (...args) => {
    mergeHeadAtReport = fs.existsSync(path.join(t.repoPath, '.git', 'worktrees', '7-build', 'MERGE_HEAD'));
    return addLabel(...args);
  };
  t.def.steps = [gateStep(async (run) => {
    try { git(['merge', 'side'], run.worktrees[0].wtPath); } catch (_) { /* conflict expected */ }
    assert.ok(fs.existsSync(path.join(t.repoPath, '.git', 'worktrees', '7-build', 'MERGE_HEAD')), 'merge in progress');
    return { ok: false, needsHuman: true, cause: 'conflict' };
  }, { keepsTree: true })];
  const result = await runStage(t.def);
  assert.strictEqual(result.failureClass, 'needs-human');
  assert.strictEqual(mergeHeadAtReport, false);
});

test('readOnlyAgent from a runner step restores what the agent changed', async () => {
  const t = makeDef({ agent: [writes({ 'README.md': 'rewritten\n', 'src/new.js': 'n\n', '.define/route.json': '{}' })] });
  let status = null;
  t.def.steps = [{
    type: 'runner',
    name: 'route',
    run: async (run) => {
      await run.readOnlyAgent({ name: 'route-spec', stage: 'route', skill: 'sdlc-verify', files: () => ({ 'route-context.json': { aspect: 'spec' } }) });
      return null;
    },
  }];
  t.def.onSuccess = async (run) => {
    status = run.def.ctx.gh.getChangedFiles(run.worktreePath).filter((f) => !f.startsWith('.define/'));
    return { status: 'built', restored: run.restored.slice().sort() };
  };
  const result = await runStage(t.def);
  assert.deepStrictEqual(result, { status: 'built', restored: ['README.md', 'src/new.js'] });
  assert.deepStrictEqual(status, []);
  assert.strictEqual(t.agent.calls[0].stage, 'route');
});

test('a gate whose skipIf is true does not run', async () => {
  const t = makeDef();
  t.def.steps = [gateStep(async () => { throw new Error('must not run'); }, { skipIf: () => true })];
  const result = await runStage(t.def);
  assert.strictEqual(result.status, 'built');
});

test('repair has a prompt and may write like build', () => {
  const { STAGE_PROMPTS } = require('../../tools/sdlc-runner/lib/gemini');
  const { isPathAllowedForStage } = require('../../tools/sdlc-runner/lib/rails');
  assert.strictEqual(STAGE_PROMPTS.repair, 'Follow .define/skill/SKILL.md to repair the failure described in .define/failure.md.');
  assert.strictEqual(isPathAllowedForStage('src/a.js', 'repair', {}), true);
});

// ---- smaller items of the final review (S1, S2, S5) ---------------------------------------------

test('readCardEvents skips a line that does not parse (a write cut short)', () => {
  const logDir = makeTempDir();
  write(logDir, 'cards/7.jsonl', '{"stage":"build","name":"check","result":"green"}\n{"stage":"build","na');
  assert.deepStrictEqual(readCardEvents(logDir, 7), [{ stage: 'build', name: 'check', result: 'green' }]);
});

test('a gate command that timed out is environment: no base measurement, no repair round', async () => {
  const commands = [];
  const t = makeDef({ agent: [writes({ 'src/a.js': 'a\n' })], runCmd: async (command) => { commands.push(command); return { ok: true, exitCode: 0, stdout: '', stderr: '' }; } });
  t.def.steps = [agentStep(), gateStep(async () => ({
    ok: false, timedOut: true, repo: 'default', command: 'chk', cause: 'checkCommand timed out in default: chk', output: 'still running',
  }), { blameBase: true })];
  const result = await runStage(t.def);
  assert.strictEqual(result.status, 'blocked');
  assert.strictEqual(result.failureClass, 'environment');
  assert.match(result.error, /check: command timed out in default: chk/);
  assert.deepStrictEqual(commands, [], 'the base branch is not measured');
  assert.strictEqual(t.agent.calls.length, 1);
});

test('the failure comment says the work is kept on the branch only when it was pushed', async () => {
  const kept = makeDef({ agent: [writes({ 'src/a.js': 'a\n' }, 1), writes({}, 1)] });
  kept.def.steps = [agentStep()];
  await runStage(kept.def);
  assert.match(commentCalls(kept.trello)[0], /Tried: 0 repair round\(s\); work kept on `sdlc\/7-x`/);

  const none = makeDef({ agent: [writes({ 'src/a.js': 'a\n' }, 1), writes({}, 1)] });
  none.def.steps = [agentStep()];
  none.def.pushOnFailure = false;
  await runStage(none.def);
  const comment = commentCalls(none.trello)[0];
  assert.match(comment, /Tried: 0 repair round\(s\)/);
  assert.doesNotMatch(comment, /work kept on/);
});

// ---- an agent that commits its own change (final review F1) ------------------------------------

/** An agent script entry that writes files, then commits them itself, as the runner never asked it to. */
function commits(files, message = 'agent self-commit') {
  return async (args) => {
    await writes(files)(args);
    git(['add', '-A', '--', ...Object.keys(files)], args.worktreePath);
    git(['commit', '-m', message], args.worktreePath);
    return { exitCode: 0, timedOut: false };
  };
}

test('a repair agent that commits a protected-path change itself ends needs-human; its commit never reaches origin', async () => {
  const t = makeDef({
    files: { 'README.md': 'x\n', 'build.gradle': 'minimum = 0.80\n' },
    repo: { protectedPaths: ['build.gradle'] },
    agent: [writes({ 'src/a.js': 'a\n' }), commits({ 'build.gradle': 'minimum = 0.10\n', 'src/extra.js': 'e\n' })],
  });
  let gateRuns = 0;
  t.def.steps = [agentStep(), gateStep(async () => (++gateRuns === 1 ? { ok: false, cause: 'coverage', output: 'low' } : { ok: true }))];
  const result = await runStage(t.def);
  assert.strictEqual(result.failureClass, 'needs-human', JSON.stringify(result));
  assert.match(commentCalls(t.trello)[0], /build\.gradle \(protected path\)/);
  const log = originLog(t.originPath);
  assert.doesNotMatch(log, /agent self-commit/, 'the agent commit itself is never pushed');
  // Spec 3.6: the protected change is kept for a person only as the runner's own checkpoint.
  assert.match(log, /build repair 1 for #7/);
});

test('a writing agent that commits a secret itself: rails see it and nothing of it reaches origin', async () => {
  const key = `AKIA${'ABCDEFGHIJKLMNOP'}`;
  const t = makeDef({ agent: [commits({ 'src/cfg.js': `module.exports = '${key}';\n` })] });
  t.def.steps = [agentStep()];
  const result = await runStage(t.def);
  assert.strictEqual(result.failureClass, 'story-red', JSON.stringify(result));
  assert.match(result.error, /Secret detected/);
  assert.ok(!originBranchExists(t.originPath), 'nothing was pushed');
  assert.match(commentCalls(t.trello)[0], /Worktree kept at/);
});

test('an agent that commits an allowed change ends as if it had left it uncommitted', async () => {
  const outcome = async (script) => {
    const t = makeDef({ agent: [script] });
    t.def.steps = [agentStep(), gateStep(async () => ({ ok: true }))];
    t.def.onSuccess = async (run) => ({ status: 'built', checkpoints: run.checkpoints.length });
    const result = await runStage(t.def);
    return { result, log: originLog(t.originPath), files: originFiles(t.originPath) };
  };
  const left = await outcome(writes({ 'src/a.js': 'a\n' }));
  const committed = await outcome(commits({ 'src/a.js': 'a\n' }));
  assert.deepStrictEqual(committed.result, left.result);
  assert.deepStrictEqual(committed.result, { status: 'built', checkpoints: 1 });
  assert.strictEqual(committed.log, left.log);
  assert.strictEqual(committed.files, left.files);
  assert.doesNotMatch(committed.log, /agent self-commit/);
});

test('a repair agent that commits the merge it resolves: the runner still makes the merge commit', async () => {
  const t = makeDef({ files: { 'README.md': 'x' } });
  git(['checkout', '-b', 'side'], t.repoPath);
  write(t.repoPath, 'README.md', 'side');
  git(['commit', '-am', 'side'], t.repoPath);
  git(['checkout', 'main'], t.repoPath);
  write(t.repoPath, 'README.md', 'main');
  git(['commit', '-am', 'main'], t.repoPath);
  const agent = fakeAgent([async (args) => {
    write(args.worktreePath, 'README.md', 'resolved');
    git(['add', '-A'], args.worktreePath);
    git(['commit', '-m', 'agent self-commit', '--no-edit'], args.worktreePath);
    return { exitCode: 0, timedOut: false };
  }]);
  t.def.ctx.gemini = agent;
  let mergeInProgressAfterRound = null;
  t.def.steps = [gateStep(async (run) => {
    const wt = run.worktrees[0].wtPath;
    try { git(['merge', 'side'], wt); } catch (_) { /* conflict expected */ }
    return {
      ok: false,
      cause: 'conflict',
      output: 'README.md',
      afterRepair: async () => {
        mergeInProgressAfterRound = fs.existsSync(path.join(t.repoPath, '.git', 'worktrees', '7-build', 'MERGE_HEAD'));
        git(['add', '-A'], wt);
        git(['commit', '-m', 'runner merge', '--no-edit'], wt);
        return { ok: true };
      },
    };
  }, { keepsTree: true })];
  const result = await runStage(t.def);
  assert.strictEqual(result.status, 'built', JSON.stringify(result));
  assert.strictEqual(mergeInProgressAfterRound, true, 'the merge is in progress again after the round');
  const log = originLog(t.originPath);
  assert.doesNotMatch(log, /agent self-commit/);
  assert.match(log, /^runner merge/);
  const parents = git(['rev-list', '--parents', '-n', '1', BRANCH], t.originPath).trim().split(' ').length - 1;
  assert.strictEqual(parents, 2);
  assert.strictEqual(git(['show', `${BRANCH}:README.md`], t.originPath), 'resolved');
});

test('reportFailure reports for a run that runStage did not create', async () => {
  const trello = fakeTrello();
  const state = new RunnerState({ logDir: makeTempDir() });
  const card = { id: 'card-7', idShort: 7, name: 'x', labels: [] };
  const run = { def: { name: 'release', ctx: { card, trello, state, dryRun: false }, nextOnFailure: 'n' }, worktrees: [], roundsUsed: 0 };
  const result = await reportFailure(run, new StageFailure({ failureClass: 'environment', cause: 'preflight deploy: registry failed', output: 'denied' }));
  assert.deepStrictEqual(result, { status: 'blocked', failureClass: 'environment', error: 'preflight deploy: registry failed' });
  assert.deepStrictEqual(trello.calls.filter((c) => c[0] === 'addLabelToCard').map((c) => c[2]), ['ai-blocked:env']);
  const posted = trello.calls.filter((c) => c[0] === 'addComment').map((c) => c[2]);
  assert.strictEqual(posted.length, 1);
  assert.match(posted[0], /^\*\*AI Agent — Release failed \(#7\): environment\*\*/);
  assert.match(posted[0], /Cause: preflight deploy: registry failed/);
  assert.doesNotMatch(posted[0], /Worktree kept|Tried:/);
  assert.strictEqual(state.getBlocked(card.id).stage, 'release');
});

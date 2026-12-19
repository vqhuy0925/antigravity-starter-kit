'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir, makeGitFixture, fakeTrello, fakeAgent, git } = require('./fakes');
const { loadConfig } = require('../../tools/sdlc-runner/lib/config');
const { GitHubClient } = require('../../tools/sdlc-runner/lib/github');
const { RunnerState } = require('../../tools/sdlc-runner/lib/claims');
const { readCardEvents } = require('../../tools/sdlc-runner/lib/events');
const { pollOnce, createDeps } = require('../../tools/sdlc-runner/cli');

const card = (id, idShort, labelNames = []) => ({ id, idShort, name: `Card ${idShort}`, labels: labelNames.map((name) => ({ name })) });

/**
 * A board (`cards`: list name -> cards) over real git fixtures, one per repository key. `project`: more
 * project keys; `repoKeys`: several repositories instead of one. Every command run is recorded in
 * `t.commands`; a command in `t.red` fails, and a `t.startFails` one cannot start.
 */
function makePoll({ cards = {}, project = {}, repoKeys = null, stateOpts = {} } = {}) {
  const t = {};
  const root = makeTempDir();
  const fixtures = {};
  let projectConfig;
  if (repoKeys) {
    const repos = {};
    for (const key of repoKeys) {
      fixtures[key] = makeGitFixture();
      repos[key] = { repoPath: fixtures[key].repoPath, checkCommand: 'chk' };
    }
    projectConfig = { repos, baseBranch: 'main', docsDir: 'docs/stories', ...project };
  } else {
    fixtures.default = makeGitFixture();
    projectConfig = { repoPath: fixtures.default.repoPath, baseBranch: 'main', docsDir: 'docs/stories', checkCommand: 'chk', ...project };
  }
  const configPath = path.join(root, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    worktreeRoot: path.join(root, 'worktrees'),
    logDir: path.join(root, 'logs'),
    branchPrefix: 'sdlc/',
    harnessVersion: 'test',
    runBy: 'tester',
    learnEnabled: false,
    maxIssuesPerRun: 5,
    projects: { 'acme-app': projectConfig },
  }));
  const config = loadConfig(configPath);
  // The board, as Trello keeps it: every fetch returns fresh copies; label calls change the board.
  const trello = fakeTrello();
  const findCard = (id) => Object.values(cards).flat().find((c) => c.id === id);
  for (const method of ['addLabelToCard', 'removeLabelFromCard']) {
    const recorded = trello[method];
    trello[method] = async (id, name, ...rest) => {
      const res = await recorded(id, name, ...rest);
      const c = findCard(id);
      if (c && method === 'addLabelToCard' && !c.labels.some((l) => l.name === name)) c.labels.push({ name });
      if (c && method === 'removeLabelFromCard') c.labels = c.labels.filter((l) => l.name !== name);
      return res;
    };
  }
  trello.getCardsInList = async (name) => {
    trello.calls.push(['getCardsInList', name]);
    if (t.beforeFetch) t.beforeFetch(name, trello.calls.filter((c) => c[0] === 'getCardsInList' && c[1] === name).length);
    return JSON.parse(JSON.stringify(cards[name] || []));
  };
  Object.assign(t, { root, fixtures, config, trello, cards, red: new Set(), startFails: new Set(), commands: [] });
  t.runCmd = async (command, cwd, timeoutMs, env, logPath) => {
    const m = /^base-(.+)-[0-9a-f]{7}$/.exec(path.basename(cwd));
    t.commands.push({ command, cwd, base: m ? m[1] : null });
    if (t.startFails.has(command)) return { ok: false, startFailed: true, exitCode: 127, stdout: '', stderr: 'not found', logPath };
    const red = t.red.has(command) || (m && t.red.has(`${command}@${m[1]}`));
    return { ok: !red, exitCode: red ? 1 : 0, stdout: red ? `FAIL ${command}` : 'ok', stderr: '', logPath };
  };
  t.state = new RunnerState({ logDir: config.logDir, isAlive: () => true, ...stateOpts });
  t.agent = fakeAgent([]);
  t.poll = (opts = {}) => pollOnce({
    config, trello, gh: new GitHubClient(), gemini: t.agent, telegram: null, dryRun: false, state: t.state, runCmd: t.runCmd, ...opts,
  });
  return t;
}

const calls = (t, method, cardId) => t.trello.calls.filter((c) => c[0] === method && (cardId === undefined || c[1] === cardId));
const prePass = (summary) => summary.filter((s) => s.stage === 'pre-pass');
const WRITES = ['addLabelToCard', 'removeLabelFromCard', 'addComment', 'moveCardToList', 'createCard', 'claimCard', 'releaseClaim'];

function pushToMain(fixture, file) {
  fs.writeFileSync(path.join(fixture.repoPath, file), `${file}\n`);
  git(['add', '-A'], fixture.repoPath);
  git(['commit', '-m', `add ${file}`], fixture.repoPath);
  git(['push', 'origin', 'main'], fixture.repoPath);
  return git(['rev-parse', 'main'], fixture.originPath).trim();
}

test('poll: a stale working label is released at the start', async () => {
  const c1 = card('c1', 1, ['ai-working:build']);
  const t = makePoll({ cards: { Staging: [c1] } });
  const summary = await t.poll();
  assert.deepStrictEqual(calls(t, 'removeLabelFromCard'), [['removeLabelFromCard', 'c1', 'ai-working:build']]);
  assert.deepStrictEqual(prePass(summary), [{ stage: 'pre-pass', action: 'claim-released', card: 1, claim: 'build' }]);
  const events = readCardEvents(t.config.logDir, 1);
  assert.ok(events.some((e) => e.stage === 'pre-pass' && e.name === 'claim-released' && e.result === 'build'));
});

test('poll: env-blocked card is unblocked when preflight is green and skipped while red', async () => {
  const c1 = card('c1', 1, ['ai-blocked:env']);
  const t = makePoll({ cards: { Idea: [c1] }, project: { preflight: [{ name: 'docker', command: 'docker info' }] } });
  t.state.setBlocked('c1', { label: 'ai-blocked:env', stage: 'define', detail: 'preflight default: docker failed' });
  t.red.add('docker info');

  const red = await t.poll();
  assert.deepStrictEqual(calls(t, 'claimCard'), []);
  assert.deepStrictEqual(calls(t, 'addComment'), []);
  assert.deepStrictEqual(calls(t, 'removeLabelFromCard'), []);
  assert.strictEqual(t.agent.calls.length, 0);
  assert.ok(t.state.getBlocked('c1'));
  assert.deepStrictEqual(prePass(red), []);

  t.red.delete('docker info');
  const green = await t.poll();
  assert.deepStrictEqual(calls(t, 'removeLabelFromCard', 'c1'), [['removeLabelFromCard', 'c1', 'ai-blocked:env']]);
  assert.strictEqual(t.state.getBlocked('c1'), null);
  assert.deepStrictEqual(prePass(green), [{ stage: 'pre-pass', action: 'unblocked', card: 1, label: 'ai-blocked:env' }]);
  // The stage goes on in the same poll.
  assert.ok(calls(t, 'claimCard').some((c) => c[1].id === 'c1' && c[2] === 'define'));
});

test('poll: base-red card is unblocked when the base commit changed and is green', async () => {
  const c1 = card('c1', 1, ['ai-blocked:base-red']);
  const defect = card('d1', 2, ['defect', 'base-red', 'project:acme-app', 'ai-diagnosed']);
  const t = makePoll({ cards: { Staging: [c1], Operate: [defect] } });
  t.state.setBlocked('c1', { label: 'ai-blocked:base-red', stage: 'build', detail: 'check red on main', repos: ['default'] });
  t.red.add('chk@default');

  await t.poll();
  assert.strictEqual(t.commands.filter((c) => c.base === 'default' && c.command === 'chk').length, 1);
  assert.ok(t.state.getBlocked('c1'));

  // The same base commit: the cached red result, the command is not run again.
  await t.poll();
  assert.strictEqual(t.commands.filter((c) => c.base === 'default' && c.command === 'chk').length, 1);
  assert.deepStrictEqual(calls(t, 'removeLabelFromCard'), []);

  const sha = pushToMain(t.fixtures.default, 'fix.txt');
  t.red.delete('chk@default');
  const summary = await t.poll();
  assert.deepStrictEqual(calls(t, 'removeLabelFromCard', 'c1'), [['removeLabelFromCard', 'c1', 'ai-blocked:base-red']]);
  assert.strictEqual(t.state.getBlocked('c1'), null);
  assert.deepStrictEqual(prePass(summary), [{ stage: 'pre-pass', action: 'unblocked', card: 1, label: 'ai-blocked:base-red' }]);
  // The open defect card hears that the base is green again; it is not closed or moved.
  const defectComments = calls(t, 'addComment', 'd1');
  assert.strictEqual(defectComments.length, 1);
  assert.ok(defectComments[0][2].includes(sha.slice(0, 7)));
  assert.deepStrictEqual(calls(t, 'moveCardToList', 'd1'), []);
  assert.deepStrictEqual(calls(t, 'removeLabelFromCard', 'd1'), []);
});

test('poll: a pending report is posted and the stage is not run again', async () => {
  const c1 = card('c1', 1);
  const t = makePoll({ cards: { Specified: [c1] } });
  t.state.addPendingReport('c1', { labels: ['ai-build-failed'], comment: 'X' });
  const summary = await t.poll();
  const added = calls(t, 'addLabelToCard', 'c1');
  assert.strictEqual(added.length, 1);
  assert.deepStrictEqual(added[0].slice(0, 3), ['addLabelToCard', 'c1', 'ai-build-failed']);
  assert.deepStrictEqual(calls(t, 'addComment', 'c1'), [['addComment', 'c1', 'X']]);
  assert.deepStrictEqual(calls(t, 'claimCard'), []);
  assert.strictEqual(t.agent.calls.length, 0);
  assert.deepStrictEqual(t.state.getPendingReports(), []);
  assert.deepStrictEqual(prePass(summary), [{ stage: 'pre-pass', action: 'report-posted', card: 1 }]);
});

test('poll: a pending report Trello still refuses stays pending and the card is skipped', async () => {
  const c1 = card('c1', 1);
  const t = makePoll({ cards: { Specified: [c1] } });
  t.state.addPendingReport('c1', { labels: ['ai-build-failed'], comment: 'X' });
  t.trello.failNext('addComment', new Error('Trello down'));
  const summary = await t.poll();
  assert.deepStrictEqual(t.state.getPendingReports(), [{ cardId: 'c1', labels: ['ai-build-failed'], comment: 'X' }]);
  assert.deepStrictEqual(calls(t, 'claimCard'), []);
  const entry = prePass(summary)[0];
  assert.strictEqual(entry.action, 'error');
  assert.strictEqual(entry.card, 1);
  assert.match(entry.error, /Trello down/);
});

test('poll: blocked cards are not picked up by any stage', async () => {
  const c1 = card('c1', 1, ['ai-blocked:env']);
  const c2 = card('c2', 2, ['ai-blocked:base-red']);
  const t = makePoll({ cards: { Idea: [c1, c2] }, project: { preflight: [{ name: 'docker', command: 'docker info' }] } });
  t.state.setBlocked('c1', { label: 'ai-blocked:env', stage: 'define', detail: 'docker' });
  t.state.setBlocked('c2', { label: 'ai-blocked:base-red', stage: 'build', detail: 'red', repos: ['default'] });
  t.red.add('docker info');
  t.red.add('chk@default');
  await t.poll();
  assert.deepStrictEqual(calls(t, 'claimCard'), []);
  assert.strictEqual(t.agent.calls.length, 0);
});

test('poll: an env-blocked card without a record needs both preflight sets green', async () => {
  const c1 = card('c1', 1, ['ai-blocked:env']);
  const t = makePoll({
    cards: { Staging: [c1] },
    project: { preflight: [{ name: 'docker', command: 'docker info' }], deployPreflight: [{ name: 'ssh', command: 'ssh staging' }] },
  });
  t.red.add('ssh staging');
  await t.poll();
  assert.deepStrictEqual(calls(t, 'removeLabelFromCard'), []);
  assert.ok(t.commands.some((c) => c.command === 'docker info'));

  t.red.delete('ssh staging');
  const summary = await t.poll();
  assert.deepStrictEqual(calls(t, 'removeLabelFromCard', 'c1'), [['removeLabelFromCard', 'c1', 'ai-blocked:env']]);
  assert.strictEqual(prePass(summary)[0].action, 'unblocked');
});

test('poll: the release and deploy stages are checked with deployPreflight, the others with preflight', async () => {
  const c1 = card('c1', 1, ['ai-blocked:env']);
  const c2 = card('c2', 2, ['ai-blocked:env']);
  const c3 = card('c3', 3, ['ai-blocked:env']);
  const t = makePoll({
    cards: { Staging: [c1, c2, c3] },
    project: { preflight: [{ name: 'docker', command: 'docker info' }], deployPreflight: [{ name: 'ssh', command: 'ssh staging' }] },
  });
  t.state.setBlocked('c1', { label: 'ai-blocked:env', stage: 'release', detail: 'ssh' });
  t.state.setBlocked('c2', { label: 'ai-blocked:env', stage: 'deploy', detail: 'ssh' });
  t.state.setBlocked('c3', { label: 'ai-blocked:env', stage: 'build', detail: 'docker' });
  t.red.add('docker info');
  const summary = await t.poll();
  assert.deepStrictEqual(prePass(summary).map((s) => [s.action, s.card]), [['unblocked', 1], ['unblocked', 2]]);
  assert.ok(t.state.getBlocked('c3'));
});

// ---- a cause preflight does not measure (final review F2) ---------------------------------------

const MINUTE = 60 * 1000;
const blockedLabels = (t, id) => calls(t, 'addLabelToCard', id).filter((c) => c[2] === 'ai-blocked:env').length;

test('poll: a card that blocks again for the same cause gets its label back without a comment and waits longer each time', async () => {
  let clock = 1000 * MINUTE;
  const c1 = card('c1', 1);
  const t = makePoll({ cards: { Specified: [c1] }, project: { setupCommand: 'setup' }, stateOpts: { now: () => clock } });
  t.red.add('setup');

  await t.poll();
  assert.strictEqual(calls(t, 'addComment', 'c1').length, 1);
  assert.strictEqual(blockedLabels(t, 'c1'), 1);
  assert.strictEqual(t.state.getBlocked('c1').repeats, 0);

  // Preflight is green, so the pre-pass unblocks; setup is red again for the same reason.
  await t.poll();
  assert.strictEqual(calls(t, 'removeLabelFromCard', 'c1').length, 1);
  assert.strictEqual(calls(t, 'claimCard').length, 2);
  assert.strictEqual(blockedLabels(t, 'c1'), 2, 'the label is back');
  assert.strictEqual(calls(t, 'addComment', 'c1').length, 1, 'no second comment for the same cause');
  assert.strictEqual(t.state.getBlocked('c1').repeats, 1);

  // A repeat waits pollInterval x 2^repeats (15 x 2 = 30 minutes) before the next try.
  clock += 29 * MINUTE;
  await t.poll();
  assert.strictEqual(calls(t, 'removeLabelFromCard', 'c1').length, 1, 'not unblocked during the back-off');
  assert.strictEqual(calls(t, 'claimCard').length, 2);

  clock += 1 * MINUTE;
  await t.poll();
  assert.strictEqual(calls(t, 'removeLabelFromCard', 'c1').length, 2);
  assert.strictEqual(calls(t, 'addComment', 'c1').length, 1);
  assert.strictEqual(t.state.getBlocked('c1').repeats, 2);

  // A changed cause is reported again and starts the count anew.
  clock += 60 * MINUTE;
  t.red.delete('setup');
  t.startFails.add('setup');
  await t.poll();
  assert.strictEqual(calls(t, 'removeLabelFromCard', 'c1').length, 3);
  const posted = calls(t, 'addComment', 'c1');
  assert.strictEqual(posted.length, 2);
  assert.match(posted[1][2], /could not start/);
  assert.strictEqual(t.state.getBlocked('c1').repeats, 0);
});

test('poll: the back-off never waits longer than six hours', async () => {
  let clock = 1000 * MINUTE;
  const c1 = card('c1', 1, ['ai-blocked:env']);
  const t = makePoll({ cards: { Idea: [c1] }, stateOpts: { now: () => clock } });
  t.state.setBlocked('c1', { label: 'ai-blocked:env', stage: 'define', detail: 'x', key: 'environment: x', at: clock, repeats: 10 });
  clock += 6 * 60 * MINUTE - 1;
  await t.poll();
  assert.deepStrictEqual(calls(t, 'removeLabelFromCard', 'c1'), []);
  clock += 1;
  await t.poll();
  assert.deepStrictEqual(calls(t, 'removeLabelFromCard', 'c1'), [['removeLabelFromCard', 'c1', 'ai-blocked:env']]);
});

test('poll: a person removing the blocked label by hand resets what the runner remembers', async () => {
  let clock = 1000 * MINUTE;
  const c1 = card('c1', 1);
  const t = makePoll({ cards: { Specified: [c1] }, project: { setupCommand: 'setup' }, stateOpts: { now: () => clock } });
  t.red.add('setup');
  await t.poll();
  await t.poll();
  assert.strictEqual(t.state.getBlocked('c1').repeats, 1);
  assert.strictEqual(calls(t, 'addComment', 'c1').length, 1);

  // The person takes the label off during the back-off: the card runs at once and is reported anew.
  t.cards.Specified[0].labels = [];
  await t.poll();
  assert.strictEqual(calls(t, 'claimCard').length, 3);
  assert.strictEqual(calls(t, 'addComment', 'c1').length, 2);
  assert.strictEqual(t.state.getBlocked('c1').repeats, 0);
});

test('poll: a blocked result does not count toward maxIssuesPerRun', async () => {
  const c1 = card('c1', 1);
  const c2 = card('c2', 2);
  const t = makePoll({ cards: { Specified: [c1, c2] }, project: { setupCommand: 'setup' } });
  t.config.maxIssuesPerRun = 1;
  t.red.add('setup');
  const summary = await t.poll();
  assert.deepStrictEqual(calls(t, 'claimCard').map((c) => c[1].id), ['c1', 'c2']);
  assert.deepStrictEqual(summary.filter((s) => s.stage === 'build').map((s) => s.status), ['blocked', 'blocked']);
});

test('poll: an env-blocked card stays blocked while the agent CLI cannot start', async () => {
  const c1 = card('c1', 1, ['ai-blocked:env']);
  const t = makePoll({ cards: { Idea: [c1] } });
  t.state.setBlocked('c1', { label: 'ai-blocked:env', stage: 'build', detail: 'agent CLI (agy) could not start for build' });
  t.startFails.add('agy --version');
  await t.poll();
  assert.deepStrictEqual(calls(t, 'removeLabelFromCard'), []);
  assert.deepStrictEqual(calls(t, 'claimCard'), []);
  assert.ok(t.commands.some((c) => c.command === 'git --version'));
  assert.ok(t.commands.some((c) => c.command === 'gh --version'));

  t.startFails.delete('agy --version');
  await t.poll();
  assert.deepStrictEqual(calls(t, 'removeLabelFromCard', 'c1'), [['removeLabelFromCard', 'c1', 'ai-blocked:env']]);
});

test('poll: a base-red card without a record is checked in every repository of its project', async () => {
  const c1 = card('c1', 1, ['ai-blocked:base-red']);
  const t = makePoll({ cards: { Staging: [c1] }, repoKeys: ['api', 'ui'] });
  t.red.add('chk@ui');
  await t.poll();
  assert.deepStrictEqual(t.commands.filter((c) => c.command === 'chk').map((c) => c.base).sort(), ['api', 'ui']);
  assert.deepStrictEqual(calls(t, 'removeLabelFromCard'), []);

  pushToMain(t.fixtures.ui, 'fix.txt');
  t.red.delete('chk@ui');
  const summary = await t.poll();
  assert.deepStrictEqual(calls(t, 'removeLabelFromCard', 'c1'), [['removeLabelFromCard', 'c1', 'ai-blocked:base-red']]);
  assert.strictEqual(prePass(summary)[0].action, 'unblocked');
});

test('poll: a card whose project is unknown or whose base cannot be measured stays blocked; the others go on', async () => {
  const c1 = card('c1', 1, ['ai-blocked:env', 'project:ghost']);
  const c2 = card('c2', 2, ['ai-blocked:base-red']);
  const c3 = card('c3', 3, ['ai-blocked:env']);
  const t = makePoll({ cards: { Staging: [c1, c2, c3] }, project: { setupCommand: 'setup' } });
  t.state.setBlocked('c2', { label: 'ai-blocked:base-red', stage: 'verify', detail: 'red', repos: ['default'] });
  t.state.setBlocked('c3', { label: 'ai-blocked:env', stage: 'build', detail: 'docker' });
  t.startFails.add('setup');
  const summary = await t.poll();
  const entries = prePass(summary);
  assert.deepStrictEqual(entries.map((s) => [s.action, s.card]), [['error', 1], ['error', 2], ['unblocked', 3]]);
  assert.match(entries[0].error, /ghost/);
  assert.match(entries[1].error, /setup/);
  assert.deepStrictEqual(calls(t, 'removeLabelFromCard').map((c) => c[1]), ['c3']);
  assert.ok(t.state.getBlocked('c2'));
});

test('poll: dryRun reports what the pre-pass would do and writes nothing', async () => {
  const c1 = card('c1', 1);
  const c2 = card('c2', 2, ['ai-working:build']);
  const c3 = card('c3', 3, ['ai-blocked:env']);
  const t = makePoll({ cards: { Specified: [c1], Staging: [c2, c3] } });
  t.state.addPendingReport('c1', { labels: ['ai-build-failed'], comment: 'X' });
  t.state.setBlocked('c3', { label: 'ai-blocked:env', stage: 'build', detail: 'docker' });
  const stateFile = path.join(t.config.logDir, 'runner-state.json');
  const before = fs.readFileSync(stateFile, 'utf8');
  const summary = await t.poll({ dryRun: true });
  assert.deepStrictEqual(prePass(summary).map((s) => [s.action, s.card, s.dryRun]), [
    ['report-posted', 1, true], ['claim-released', 2, true], ['unblocked', 3, true],
  ]);
  assert.deepStrictEqual(t.trello.calls.filter((c) => WRITES.includes(c[0])), []);
  assert.strictEqual(fs.readFileSync(stateFile, 'utf8'), before);
  assert.deepStrictEqual(readCardEvents(t.config.logDir, 2), []);
});

test('poll: every stage gets the runner state of the poll', async () => {
  const c1 = card('c1', 1);
  const t = makePoll({ cards: { Idea: [c1] } });
  const seen = [];
  class SpyState extends RunnerState {
    recordClaim(cardId, stage) {
      seen.push([cardId, stage]);
      return super.recordClaim(cardId, stage);
    }
  }
  t.state = new SpyState({ logDir: t.config.logDir, isAlive: () => true });
  const summary = await t.poll();
  assert.deepStrictEqual(seen, [['c1', 'define']]);
  assert.strictEqual(summary.find((s) => s.stage === 'define').status, 'defined');
});

test('createDeps gives the stages one runner state under logDir', () => {
  const logDir = makeTempDir();
  const deps = createDeps({ logDir, trello: { apiKeyEnv: 'X_KEY', tokenEnv: 'X_TOKEN', boardId: 'b' }, telegram: {} });
  assert.ok(deps.state instanceof RunnerState);
  assert.strictEqual(deps.state.file, path.join(logDir, 'runner-state.json'));
});

test('poll: the queue works from the cards as they are after the pre-pass', async () => {
  const c1 = card('c1', 1, []);
  const t = makePoll({ cards: { Verified: [c1] }, project: { deployCommand: 'deploy' } });
  // The release is prepared while the pre-pass runs: the second fetch sees the label. Without a
  // judgement of the way back the release is asked, and waits.
  t.beforeFetch = (name, n) => {
    if (name === 'Verified' && n === 2) t.cards.Verified[0].labels = [{ name: 'release-ready' }];
  };
  const summary = await t.poll();
  assert.deepStrictEqual(calls(t, 'claimCard'), []);
  assert.strictEqual(summary.find((s) => s.stage === 'deploy').status, 'waiting');
});

test('poll: a label a Telegram reply adds in step 0 is acted on in the same poll', async () => {
  const d1 = card('d1', 1, ['defect', 'ai-diagnosed']);
  const t = makePoll({ cards: { Operate: [d1] } });
  const telegram = {
    isConfigured: () => true,
    syncReplies: async () => {
      t.cards.Operate[0].labels.push({ name: 'decision:dismiss' });
      return [];
    },
  };
  const summary = await t.poll({ telegram });
  assert.strictEqual(summary.find((s) => s.stage === 'operate').status, 'decision-recorded');
});

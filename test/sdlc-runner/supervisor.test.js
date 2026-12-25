'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { makeTempDir, makeGitFixture, fakeTrello, git } = require('./fakes');
const { GitHubClient } = require('../../tools/sdlc-runner/lib/github');
const { RunnerState } = require('../../tools/sdlc-runner/lib/claims');
const { HarnessIncidentStore } = require('../../tools/sdlc-runner/lib/harness-incidents');
const { checkAndAdvance, cleanupOrphanLoops } = require('../../tools/sdlc-runner/supervisor');
const { acquireLoopLock, releaseLoopLock } = require('../../tools/sdlc-runner/cli');

function makeSupervisorFixture() {
  const fixture = makeGitFixture({ files: { 'README.md': 'v1\n' } });
  const logDir = makeTempDir();
  const state = new RunnerState({ logDir });
  const incidentStore = new HarnessIncidentStore({ logDir });
  const trello = fakeTrello();
  const gh = new GitHubClient();
  const tgMessages = [];
  const telegram = { isConfigured: () => true, sendMessage: async (m) => tgMessages.push(m) };

  const prevSha = git(['rev-parse', 'HEAD'], fixture.repoPath).trim();
  return { fixture, logDir, state, incidentStore, trello, gh, telegram, tgMessages, prevSha };
}

function pushNewMainCommit(originPath, msg) {
  const tmpClone = makeTempDir();
  git(['clone', originPath, tmpClone], tmpClone);
  git(['checkout', 'main'], tmpClone);
  fs.writeFileSync(path.join(tmpClone, 'README.md'), `updated: ${Date.now()}\n`);
  git(['add', '-A'], tmpClone);
  git(['commit', '-m', msg], tmpClone);
  git(['push', 'origin', 'main'], tmpClone);
  return git(['rev-parse', 'HEAD'], tmpClone).trim();
}

test('TC30: supervisor leaves loop running when origin/main has not advanced', async () => {
  const { fixture, gh, telegram, incidentStore, trello, state } = makeSupervisorFixture();
  let stopped = 0;
  let started = 0;
  let polled = 0;

  const res = await checkAndAdvance({
    harnessRepo: fixture.repoPath,
    configPath: 'cfg.json',
    gh,
    telegram,
    incidentStore,
    trello,
    state,
    stopLoop: async () => { stopped++; },
    startLoop: async () => { started++; },
    triggerPoll: async () => { polled++; },
  });

  assert.strictEqual(res.status, 'unchanged');
  assert.strictEqual(stopped, 0);
  assert.strictEqual(started, 0);
  assert.strictEqual(polled, 0);
});

test('TC31-TC32: supervisor stops loop, fast-forwards main, passes canary, clears linked card holds, and triggers poll', async () => {
  const { fixture, gh, telegram, tgMessages, incidentStore, trello, state, prevSha } = makeSupervisorFixture();
  const { incident } = incidentStore.recordFailure({ cardId: 'card-101', stage: 'verify', error: 'e1', failingFile: 'tools/sdlc-runner/stages/verify.js' });
  incidentStore.recordFailure({ cardId: 'card-109', stage: 'verify', error: 'e1', failingFile: 'tools/sdlc-runner/stages/verify.js' });
  incidentStore.markPrOpen(incident.rootCauseId, { branchName: 'harness/fix-1' });
  state.setBlocked('card-101', { label: 'ai-verify-failed', stage: 'verify', detail: 'e1' });
  state.setBlocked('card-109', { label: 'ai-verify-failed', stage: 'verify', detail: 'e1' });

  const newSha = pushNewMainCommit(fixture.originPath, `fix(harness): verify\n\nHarness-Root-Cause: ${incident.rootCauseId}`);

  const events = [];
  const res = await checkAndAdvance({
    harnessRepo: fixture.repoPath,
    configPath: 'cfg.json',
    gh,
    telegram,
    incidentStore,
    trello,
    state,
    runCmd: async (cmd) => { events.push(`cmd:${cmd}`); return { ok: true, exitCode: 0 }; },
    stopLoop: async () => { events.push(`stop:${git(['rev-parse', 'HEAD'], fixture.repoPath).trim()}`); },
    startLoop: async () => { events.push(`start:${git(['rev-parse', 'HEAD'], fixture.repoPath).trim()}`); },
    triggerPoll: async () => { events.push('poll'); },
  });

  assert.strictEqual(res.status, 'updated');
  assert.strictEqual(res.newSha, newSha);
  assert.deepStrictEqual(res.clearedCards.sort(), ['card-101', 'card-109']);
  assert.strictEqual(events[0], `stop:${prevSha}`);
  assert.ok(events.includes(`start:${newSha}`));
  assert.strictEqual(events[events.length - 1], 'poll');
  assert.strictEqual(state.getBlocked('card-101'), null);
  assert.strictEqual(state.getBlocked('card-109'), null);
  assert.ok(trello.calls.some((c) => c[0] === 'removeLabelFromCard' && c[1] === 'card-101' && c[2] === 'ai-verify-failed'));
  assert.ok(trello.calls.some((c) => c[0] === 'removeLabelFromCard' && c[1] === 'card-109' && c[2] === 'ai-verify-failed'));
  assert.strictEqual(incidentStore.get(incident.rootCauseId).status, 'resolved');
  assert.strictEqual(tgMessages.length, 0);
});

test('TC33-TC34: canary fail (npm test or doctor) rolls back to prevSha, restarts loop, and alerts Telegram', async () => {
  for (const failOn of ['npm test', 'node tools/sdlc-runner/cli.js doctor --config cfg.json']) {
    const { fixture, gh, telegram, tgMessages, incidentStore, trello, state, prevSha } = makeSupervisorFixture();
    const { incident } = incidentStore.recordFailure({ cardId: 'card-101', stage: 'verify', error: 'e1' });
    state.setBlocked('card-101', { label: 'ai-verify-failed', stage: 'verify', detail: 'e1' });
    pushNewMainCommit(fixture.originPath, `fix(harness): bad\n\nHarness-Root-Cause: ${incident.rootCauseId}`);

    let started = 0;
    let polled = 0;
    const res = await checkAndAdvance({
      harnessRepo: fixture.repoPath,
      configPath: 'cfg.json',
      gh,
      telegram,
      incidentStore,
      trello,
      state,
      runCmd: async (cmd) => ({ ok: cmd !== failOn, exitCode: cmd === failOn ? 1 : 0 }),
      stopLoop: async () => {},
      startLoop: async () => { started++; },
      triggerPoll: async () => { polled++; },
    });

    assert.strictEqual(res.status, 'rolled-back');
    assert.strictEqual(git(['rev-parse', 'HEAD'], fixture.repoPath).trim(), prevSha);
    assert.strictEqual(started, 1);
    assert.strictEqual(polled, 0);
    assert.strictEqual(tgMessages.length, 1);
    assert.ok(state.getBlocked('card-101'), 'hold must NOT be cleared on rollback');
  }
});

test('single-instance loop lock prevents duplicate loops and supervisor cleans orphan loops', () => {
  const logDir = makeTempDir();
  acquireLoopLock({ logDir, pid: 2222, isAlive: () => true });

  // Second loop without forceReplace is rejected
  assert.throws(
    () => acquireLoopLock({ logDir, pid: 3333, isAlive: (p) => p === 2222 }),
    /already running \(pid 2222\)/,
  );

  // Supervisor cleans orphan PIDs without touching activePid or self
  const killed = [];
  const res = cleanupOrphanLoops({
    logDir,
    activePid: 4444,
    isAlive: (p) => p === 2222 || p === 4444,
    findLoopPids: () => [2222, 4444, process.pid],
    killFn: (p) => killed.push(p),
  });
  assert.deepStrictEqual(res, [2222]);
  assert.deepStrictEqual(killed, [2222]);

  // Force replace succeeds and releaseLoopLock cleans up own lock
  acquireLoopLock({ logDir, pid: 5555, isAlive: () => true, forceReplace: true, killFn: (p) => killed.push(p) });
  releaseLoopLock({ logDir, pid: 5555 });
  assert.strictEqual(fs.existsSync(path.join(logDir, 'loop.pid')), false);
});

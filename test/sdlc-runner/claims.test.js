'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { RunnerState, releaseStaleClaims } = require('../../tools/sdlc-runner/lib/claims');
const { makeTempDir, fakeTrello } = require('./fakes');

const MIN = 60 * 1000;

test('a claim with a dead pid is stale', () => {
  const s = new RunnerState({ logDir: makeTempDir(), pid: 111, isAlive: (pid) => pid !== 111 });
  s.recordClaim('c1', 'build');
  assert.strictEqual(s.isClaimStale('c1', 'build', 60), true);
});

test('a claim older than lockMinutes is stale; a fresh one from a live pid is not', () => {
  let t = 1000000;
  const s = new RunnerState({ logDir: makeTempDir(), now: () => t, isAlive: () => true });
  s.recordClaim('c1', 'build');
  t += 5 * MIN;
  assert.strictEqual(s.isClaimStale('c1', 'build', 60), false);
  t += 56 * MIN; // 61 minutes after the claim
  assert.strictEqual(s.isClaimStale('c1', 'build', 60), true);
});

test('a working label with no record is stale', () => {
  const s = new RunnerState({ logDir: makeTempDir(), isAlive: () => true });
  assert.strictEqual(s.isClaimStale('unknown', 'build', 60), true);
});

test('clearClaim removes the record', () => {
  const s = new RunnerState({ logDir: makeTempDir(), isAlive: () => true });
  s.recordClaim('c1', 'build');
  s.clearClaim('c1', 'build');
  assert.strictEqual(s.isClaimStale('c1', 'build', 60), true);
});

test('releaseStaleClaims removes only stale working labels', async () => {
  const state = new RunnerState({ logDir: makeTempDir(), pid: 1, isAlive: () => true });
  state.recordClaim('c2', 'verify');
  const cards = [
    { id: 'c1', idShort: 1, labels: [{ name: 'ai-working:build' }] },
    { id: 'c2', idShort: 2, labels: [{ name: 'ai-working:verify' }] },
    { id: 'c3', idShort: 3, labels: [{ name: 'ai-built' }] },
  ];
  state.recordClaim('c1', 'build');
  state.clearClaim('c1', 'build'); // c1 has a label but no record
  const trello = fakeTrello();
  const released = await releaseStaleClaims({ trello, cards, state, lockMinutes: 60, dryRun: false });
  assert.deepStrictEqual(released, [{ card: cards[0], stage: 'build' }]);
  assert.deepStrictEqual(trello.calls, [['removeLabelFromCard', 'c1', 'ai-working:build']]);
});

test('releaseStaleClaims with dryRun removes nothing and still reports', async () => {
  const state = new RunnerState({ logDir: makeTempDir(), isAlive: () => true });
  const cards = [{ id: 'c1', idShort: 1, labels: [{ name: 'ai-working:build' }] }];
  const trello = fakeTrello();
  const released = await releaseStaleClaims({ trello, cards, state, lockMinutes: 60, dryRun: true });
  assert.strictEqual(released.length, 1);
  assert.deepStrictEqual(trello.calls, []);
});

test('state survives a new instance', () => {
  const logDir = makeTempDir();
  const a = new RunnerState({ logDir });
  a.setBlocked('c1', { label: 'ai-blocked:env', stage: 'build', detail: 'no node', repos: ['acme-app'] });
  a.addPendingReport('c2', { labels: ['ai-build-failed'], comment: 'boom' });
  const b = new RunnerState({ logDir });
  assert.deepStrictEqual(b.getBlocked('c1'), { label: 'ai-blocked:env', stage: 'build', detail: 'no node', repos: ['acme-app'] });
  assert.deepStrictEqual(b.getPendingReports(), [{ cardId: 'c2', labels: ['ai-build-failed'], comment: 'boom' }]);
  b.clearBlocked('c1');
  b.clearPendingReport('c2');
  const c = new RunnerState({ logDir });
  assert.strictEqual(c.getBlocked('c1'), null);
  assert.deepStrictEqual(c.getPendingReports(), []);
});

test('setBlocked defaults repos to an empty list', () => {
  const s = new RunnerState({ logDir: makeTempDir() });
  s.setBlocked('c1', { label: 'ai-blocked:env', stage: 'build', detail: 'd' });
  assert.deepStrictEqual(s.getBlocked('c1').repos, []);
});

test('an unparsable or missing state file reads as empty state', () => {
  const logDir = makeTempDir();
  assert.strictEqual(new RunnerState({ logDir }).getBlocked('c1'), null);
  fs.writeFileSync(path.join(logDir, 'runner-state.json'), '{not json');
  const s = new RunnerState({ logDir });
  assert.strictEqual(s.getBlocked('c1'), null);
  assert.deepStrictEqual(s.getPendingReports(), []);
  s.addPendingReport('c1', { labels: [], comment: 'x' });
  assert.strictEqual(new RunnerState({ logDir }).getPendingReports().length, 1);
});

test('a second pending report for a card keeps the newest comment and every label', () => {
  const s = new RunnerState({ logDir: makeTempDir() });
  s.addPendingReport('c1', { labels: ['ai-blocked:env'], comment: 'first' });
  s.addPendingReport('c1', { labels: ['ai-build-failed', 'ai-blocked:env'], comment: 'second' });
  assert.deepStrictEqual(s.getPendingReports(), [{ cardId: 'c1', labels: ['ai-blocked:env', 'ai-build-failed'], comment: 'second' }]);
});

test('a write leaves no temp file behind', () => {
  const logDir = makeTempDir();
  new RunnerState({ logDir }).recordClaim('c1', 'build');
  assert.deepStrictEqual(fs.readdirSync(logDir), ['runner-state.json']);
});

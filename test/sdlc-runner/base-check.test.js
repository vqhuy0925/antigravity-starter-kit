'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir, makeGitFixture, git } = require('./fakes');
const { GitHubClient } = require('../../tools/sdlc-runner/lib/github');
const { StageFailure } = require('../../tools/sdlc-runner/lib/failure');
const { baseSha, getBaseResult } = require('../../tools/sdlc-runner/lib/base-check');

function setup(repoOverrides = {}) {
  const { originPath, repoPath } = makeGitFixture();
  const root = makeTempDir();
  const config = { logDir: path.join(root, 'logs'), worktreeRoot: path.join(root, 'worktrees'), checkTimeoutMinutes: 20 };
  const repo = { key: 'acme-app', repoPath, baseBranch: 'main', setupCommand: null, ...repoOverrides };
  const calls = [];
  const behavior = { run: () => ({ ok: false, exitCode: 1, stdout: '149 tests failed', stderr: '' }) };
  const runCmd = async (command, cwd, timeoutMs, extraEnv, logPath) => {
    calls.push({ command, cwd, timeoutMs, logPath, existedThen: fs.existsSync(cwd) });
    return behavior.run(command);
  };
  return { gh: new GitHubClient(), originPath, repoPath, config, repo, calls, behavior, runCmd };
}

function cacheFiles(config) {
  const dir = path.join(config.logDir, 'base-checks');
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

test('getBaseResult runs once per base commit and command', async () => {
  const s = setup();
  const sha = git(['rev-parse', 'origin/main'], s.repoPath).trim();
  const args = { gh: s.gh, repo: s.repo, command: 'npm test', config: s.config, runCmd: s.runCmd };
  const first = await getBaseResult(args);
  assert.strictEqual(first.ok, false);
  assert.strictEqual(first.cached, false);
  assert.strictEqual(first.sha, sha);
  assert.match(first.output, /149 tests failed/);
  assert.ok(path.basename(first.logPath).startsWith(`base-acme-app-${sha.slice(0, 7)}`));
  assert.ok(first.logPath.startsWith(path.join(s.config.logDir, 'runs')));
  assert.strictEqual(s.calls.length, 1);
  assert.ok(s.calls[0].cwd.startsWith(s.config.worktreeRoot), 'ran in the base worktree');
  assert.notStrictEqual(path.resolve(s.calls[0].cwd), path.resolve(s.repoPath));
  assert.ok(s.calls[0].existedThen);
  assert.strictEqual(s.calls[0].timeoutMs, 20 * 60 * 1000);

  const second = await getBaseResult(args);
  assert.strictEqual(second.cached, true);
  assert.strictEqual(second.ok, false);
  assert.strictEqual(second.sha, sha);
  assert.match(second.output, /149 tests failed/);
  assert.strictEqual(s.calls.length, 1);

  await getBaseResult({ ...args, command: 'npm run lint' });
  assert.strictEqual(s.calls.length, 2);
});

test('getBaseResult runs again after the base branch moves', async () => {
  const s = setup();
  const args = { gh: s.gh, repo: s.repo, command: 'npm test', config: s.config, runCmd: s.runCmd };
  const first = await getBaseResult(args);
  fs.writeFileSync(path.join(s.repoPath, 'more.txt'), 'y\n');
  git(['add', 'more.txt'], s.repoPath);
  git(['commit', '-m', 'second'], s.repoPath);
  git(['push', 'origin', 'main'], s.repoPath);
  const second = await getBaseResult(args);
  assert.notStrictEqual(second.sha, first.sha);
  assert.strictEqual(second.cached, false);
  assert.strictEqual(s.calls.length, 2);
});

test('baseSha fetches and returns the origin base commit', () => {
  const s = setup();
  assert.strictEqual(baseSha(s.gh, s.repo), git(['rev-parse', 'origin/main'], s.repoPath).trim());
});

test('getBaseResult runs setupCommand first and treats its failure as environment', async () => {
  const s = setup({ setupCommand: 'setup' });
  s.behavior.run = (command) => (command === 'setup'
    ? { ok: false, exitCode: 1, stdout: '', stderr: 'npm ci failed' }
    : { ok: true, exitCode: 0, stdout: '', stderr: '' });
  await assert.rejects(
    getBaseResult({ gh: s.gh, repo: s.repo, command: 'npm test', config: s.config, runCmd: s.runCmd }),
    (err) => err instanceof StageFailure && err.failureClass === 'environment' && /npm ci failed/.test(err.output),
  );
  assert.deepStrictEqual(s.calls.map((c) => c.command), ['setup']);
  assert.deepStrictEqual(cacheFiles(s.config), []);
});

test('setupCommand runs before the command, in the same worktree', async () => {
  const s = setup({ setupCommand: 'setup' });
  s.behavior.run = () => ({ ok: true, exitCode: 0, stdout: 'fine', stderr: '' });
  const res = await getBaseResult({ gh: s.gh, repo: s.repo, command: 'npm test', config: s.config, runCmd: s.runCmd });
  assert.strictEqual(res.ok, true);
  assert.deepStrictEqual(s.calls.map((c) => c.command), ['setup', 'npm test']);
  assert.strictEqual(s.calls[0].cwd, s.calls[1].cwd);
});

test('a command that cannot start is environment and is not cached', async () => {
  const s = setup();
  s.behavior.run = () => ({ ok: false, exitCode: 127, startFailed: true, stdout: '', stderr: 'npm: not found' });
  await assert.rejects(
    getBaseResult({ gh: s.gh, repo: s.repo, command: 'npm test', config: s.config, runCmd: s.runCmd }),
    (err) => err instanceof StageFailure && err.failureClass === 'environment',
  );
  assert.deepStrictEqual(cacheFiles(s.config), []);
});

test('output falls back to stderr when stdout is empty', async () => {
  const s = setup();
  s.behavior.run = () => ({ ok: false, exitCode: 1, stdout: '', stderr: 'boom on stderr' });
  const res = await getBaseResult({ gh: s.gh, repo: s.repo, command: 'npm test', config: s.config, runCmd: s.runCmd });
  assert.match(res.output, /boom on stderr/);
});

test('the base worktree is removed afterwards, also when the command throws', async () => {
  const s = setup();
  const args = { gh: s.gh, repo: s.repo, command: 'npm test', config: s.config };
  await getBaseResult({ ...args, runCmd: s.runCmd });
  const left = () => (fs.existsSync(s.config.worktreeRoot)
    ? fs.readdirSync(s.config.worktreeRoot).filter((n) => n.startsWith('base-'))
    : []);
  assert.deepStrictEqual(left(), []);
  await assert.rejects(
    getBaseResult({ ...args, command: 'other', runCmd: async () => { throw new Error('spawn blew up'); } }),
    /spawn blew up/,
  );
  assert.deepStrictEqual(left(), []);
  assert.ok(!git(['worktree', 'list'], s.repoPath).includes('base-acme-app'));
});

test('a worktree left by a crashed run is replaced', async () => {
  const s = setup();
  const sha = baseSha(s.gh, s.repo);
  const stale = path.join(s.config.worktreeRoot, `base-acme-app-${sha.slice(0, 7)}`);
  s.gh.createDetachedWorktree({ repoPath: s.repoPath, worktreePath: stale, ref: 'origin/main' });
  assert.ok(fs.existsSync(stale));
  const res = await getBaseResult({ gh: s.gh, repo: s.repo, command: 'npm test', config: s.config, runCmd: s.runCmd });
  assert.strictEqual(res.cached, false);
  assert.ok(!fs.existsSync(stale));
});

for (const [name, result] of [
  ['timed out', { ok: false, exitCode: 1, timedOut: true, stdout: 'partial', stderr: '' }],
  ['killed by a signal', { ok: false, exitCode: 1, signal: 'SIGKILL', stdout: 'partial', stderr: '' }],
]) {
  test(`a command that ${name} is environment and is not cached`, async () => {
    const s = setup();
    s.behavior.run = () => result;
    await assert.rejects(
      getBaseResult({ gh: s.gh, repo: s.repo, command: 'npm test', config: s.config, runCmd: s.runCmd }),
      (err) => err instanceof StageFailure && err.failureClass === 'environment'
        && /npm test/.test(err.cause) && err.logPath && /partial/.test(err.output),
    );
    assert.deepStrictEqual(cacheFiles(s.config), []);
  });
}

test('the timeout cause names the minutes', async () => {
  const s = setup();
  s.behavior.run = () => ({ ok: false, exitCode: 1, timedOut: true, stdout: '', stderr: '' });
  await assert.rejects(
    getBaseResult({ gh: s.gh, repo: s.repo, command: 'npm test', config: s.config, runCmd: s.runCmd }),
    (err) => /20 minutes/.test(err.cause),
  );
});

test('a failing worktree removal does not replace a green result, which stays cached', async () => {
  const s = setup();
  s.gh.removeWorktree = () => { throw new Error('file lock'); };
  s.behavior.run = () => ({ ok: true, exitCode: 0, stdout: 'ok', stderr: '' });
  const res = await getBaseResult({ gh: s.gh, repo: s.repo, command: 'npm test', config: s.config, runCmd: s.runCmd });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(cacheFiles(s.config).length, 1);
});

test('a failing worktree removal does not replace the primary StageFailure', async () => {
  const s = setup();
  s.gh.removeWorktree = () => { throw new Error('file lock'); };
  s.behavior.run = () => ({ ok: false, exitCode: 127, startFailed: true, stdout: '', stderr: 'not found' });
  await assert.rejects(
    getBaseResult({ gh: s.gh, repo: s.repo, command: 'npm test', config: s.config, runCmd: s.runCmd }),
    (err) => err instanceof StageFailure && err.failureClass === 'environment',
  );
});

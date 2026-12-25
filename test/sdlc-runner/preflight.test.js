'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { checkRequires, runPreflight } = require('../../tools/sdlc-runner/lib/preflight');
const { runDoctor } = require('../../tools/sdlc-runner/cli');

function fakeRunner(results = {}) {
  const calls = [];
  const runCmd = async (command, cwd) => {
    calls.push({ command, cwd });
    return results[command] || { ok: true, exitCode: 0, stdout: '', stderr: '' };
  };
  return { runCmd, calls };
}

test('checkRequires compares node versions numerically', () => {
  assert.deepStrictEqual(checkRequires({ node: '>=22.22.0' }, { nodeVersion: '22.22.0' }), []);
  assert.deepStrictEqual(checkRequires({ node: '>=22.22.0' }, { nodeVersion: '24.1.0' }), []);
  const f = checkRequires({ node: '>=22.22.0' }, { nodeVersion: '22.17.1' });
  assert.strictEqual(f.length, 1);
  assert.match(f[0].detail, /22\.17\.1/);
  assert.match(f[0].detail, /22\.22\.0/);
  assert.match(checkRequires({ node: '^22' }, { nodeVersion: '22.0.0' })[0].detail, /unsupported range/);
});

test('runPreflight runs repo entries in their repo and reports the red one', async () => {
  const proj = {
    repoPath: '/unused',
    repos: {
      a: { repoPath: '/r/a', preflight: [{ name: 'x', command: 'cmd-ok' }] },
      b: { repoPath: '/r/b', preflight: [{ name: 'y', command: 'cmd-bad' }] },
    },
  };
  const { runCmd, calls } = fakeRunner({ 'cmd-bad': { ok: false, exitCode: 1, stdout: 'nope', stderr: '' } });
  const res = await runPreflight({ config: { requires: {} }, proj, set: 'repo', runCmd });
  assert.strictEqual(res.ok, false);
  assert.deepStrictEqual(res.failures, [{ name: 'b: y', detail: 'nope' }]);
  assert.deepStrictEqual(calls.map((c) => [c.command, c.cwd]), [['cmd-ok', '/r/a'], ['cmd-bad', '/r/b']]);
});

test('runPreflight deploy set uses deployPreflight and the deployRepo clone', async () => {
  const proj = {
    deployRepo: 'b',
    deployPreflight: [{ name: 'docker', command: 'docker info' }],
    repos: {
      a: { repoPath: '/r/a', preflight: [{ name: 'x', command: 'cmd-ok' }] },
      b: { repoPath: '/r/b', preflight: [] },
    },
  };
  const { runCmd, calls } = fakeRunner({ 'docker info': { ok: false, exitCode: 1, stdout: '', stderr: 'daemon down' } });
  const res = await runPreflight({ config: { requires: {} }, proj, set: 'deploy', runCmd });
  assert.deepStrictEqual(calls, [{ command: 'docker info', cwd: '/r/b' }]);
  assert.deepStrictEqual(res.failures, [{ name: 'deploy: docker', detail: 'daemon down' }]);
});

test('runPreflight deploy set uses repoPath for a single repository and includes requires', async () => {
  const proj = { repoPath: '/single', deployRepo: null, repos: null, deployPreflight: [{ name: 'd', command: 'cmd-d' }] };
  const { runCmd, calls } = fakeRunner();
  const res = await runPreflight({ config: { requires: { node: '>=999.0.0' } }, proj, set: 'deploy', runCmd });
  assert.deepStrictEqual(calls, [{ command: 'cmd-d', cwd: '/single' }]);
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.failures[0].name, 'requires.node');
});

test('runPreflight with tools checks that git, gh and the configured agent CLI can start', async () => {
  const proj = { repoPath: '/single', preflight: [{ name: 'x', command: 'cmd-ok' }] };
  const config = { requires: {}, gitBin: 'git', ghBin: 'C:\\Program Files\\gh\\gh.exe', cli: 'gemini', cliBin: 'gemini' };
  const { runCmd, calls } = fakeRunner({ 'gemini --version': { ok: false, startFailed: true, exitCode: 127, stdout: '', stderr: 'gemini: not found' } });
  const res = await runPreflight({ config, proj, set: 'repo', runCmd, tools: true });
  assert.deepStrictEqual(calls.map((c) => c.command), ['git --version', '"C:\\Program Files\\gh\\gh.exe" --version', 'gemini --version', 'cmd-ok']);
  assert.deepStrictEqual(res.failures, [{ name: 'gemini', detail: 'gemini: not found' }]);

  const plain = fakeRunner();
  await runPreflight({ config, proj, set: 'repo', runCmd: plain.runCmd });
  assert.deepStrictEqual(plain.calls.map((c) => c.command), ['cmd-ok'], 'without tools: only the entries');
});

test('runDoctor returns false when a requires entry is not met', async () => {
  const config = {
    cli: 'agy', agyBin: 'node', gitBin: 'node', ghBin: 'node',
    trello: { apiKeyEnv: 'PATH', tokenEnv: 'PATH', boardId: 'b1' },
    telegram: { enabled: false },
    requires: { node: '>=999.0.0' },
    projects: {},
  };
  const original = console.log;
  const lines = [];
  console.log = (...a) => lines.push(a.join(' '));
  let ok;
  try {
    ok = await runDoctor(config, { runCmd: async () => ({ ok: true, exitCode: 0, stdout: '', stderr: '' }) });
  } finally {
    console.log = original;
  }
  assert.strictEqual(ok, false);
  assert.ok(lines.some((l) => l.startsWith('❌') && l.includes('requires.node')));
});

test('runPreflight falls back to runShellCommand when runCmd is null', async () => {
  const proj = {
    repos: {
      app: { repoPath: process.cwd(), preflight: [{ name: 'node', command: 'node -v' }] },
    },
  };
  const res = await runPreflight({ config: {}, proj, set: 'repo', runCmd: null, tools: false });
  assert.strictEqual(res.ok, true);
});

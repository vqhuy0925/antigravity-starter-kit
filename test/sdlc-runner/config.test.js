'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { loadConfig, getRepairRounds } = require('../../tools/sdlc-runner/lib/config');
const { getProjectRepos } = require('../../tools/sdlc-runner/stages/common');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-runner-config-test-'));
}

function load(raw) {
  const dir = makeTempDir();
  const cfgPath = path.join(dir, 'sdlc.json');
  fs.writeFileSync(cfgPath, JSON.stringify(raw));
  return loadConfig(cfgPath);
}

test('defaults for the new keys on a minimal config', () => {
  const cfg = load({ projects: { 'acme-app': { repoPath: './acme-app' } } });
  assert.deepStrictEqual(cfg.requires, {});
  assert.deepStrictEqual(cfg.maxRepairRounds, { default: 2 });
  assert.strictEqual(cfg.checkTimeoutMinutes, 20);
  assert.strictEqual(cfg.e2eTimeoutMinutes, 15);
  assert.strictEqual(cfg.deployTimeoutMinutes, 30);
  const proj = cfg.projects['acme-app'];
  assert.strictEqual(proj.healthTimeoutSeconds, 180);
  assert.deepStrictEqual(proj.deployPreflight, []);
  assert.strictEqual(proj.deployRepo, null);
  assert.strictEqual(proj.setupCommand, null);
  assert.deepStrictEqual(proj.preflight, []);
  assert.deepStrictEqual(proj.generatedPaths, []);
  assert.deepStrictEqual(proj.protectedPaths, []);
  assert.strictEqual(proj.checkTimeoutMinutes, 20);
  assert.strictEqual(proj.e2eTimeoutMinutes, 15);
  assert.strictEqual(getRepairRounds(cfg, 'build'), 2);
});

test('top-level overrides and a numeric maxRepairRounds', () => {
  const cfg = load({
    requires: { node: '>=18' },
    maxRepairRounds: 3,
    checkTimeoutMinutes: 5,
    e2eTimeoutMinutes: 6,
    deployTimeoutMinutes: 7,
    projects: { 'acme-app': { repoPath: './acme-app' } },
  });
  assert.deepStrictEqual(cfg.requires, { node: '>=18' });
  assert.deepStrictEqual(cfg.maxRepairRounds, { default: 3 });
  assert.strictEqual(cfg.checkTimeoutMinutes, 5);
  assert.strictEqual(cfg.e2eTimeoutMinutes, 6);
  assert.strictEqual(cfg.deployTimeoutMinutes, 7);
  assert.strictEqual(cfg.projects['acme-app'].checkTimeoutMinutes, 5);
});

test('healthTimeoutSeconds 0 is kept; missing or null is 180', () => {
  const cfg = load({
    projects: {
      zero: { repoPath: './zero', healthTimeoutSeconds: 0 },
      missing: { repoPath: './missing' },
      empty: { repoPath: './empty', healthTimeoutSeconds: null },
    },
  });
  assert.strictEqual(cfg.projects.zero.healthTimeoutSeconds, 0);
  assert.strictEqual(cfg.projects.missing.healthTimeoutSeconds, 180);
  assert.strictEqual(cfg.projects.empty.healthTimeoutSeconds, 180);
});

test('getRepairRounds uses the stage value, else default', () => {
  const cfg = load({
    maxRepairRounds: { default: 2, verify: 1 },
    projects: { 'acme-app': { repoPath: './acme-app' } },
  });
  assert.strictEqual(getRepairRounds(cfg, 'verify'), 1);
  assert.strictEqual(getRepairRounds(cfg, 'build'), 2);
});

test('single-repository project reads per-repository keys from the project', () => {
  const cfg = load({
    checkTimeoutMinutes: 10,
    projects: {
      'acme-app': {
        repoPath: './acme-app',
        setupCommand: 'npm ci',
        preflight: [{ command: 'node --version' }],
        generatedPaths: ['dist/*'],
        protectedPaths: ['.github/*'],
        e2eTimeoutMinutes: 9,
        healthTimeoutSeconds: 60,
        deployPreflight: ['docker info'],
      },
    },
  });
  const proj = cfg.projects['acme-app'];
  assert.strictEqual(proj.healthTimeoutSeconds, 60);
  assert.deepStrictEqual(proj.deployPreflight, ['docker info']);
  const repos = getProjectRepos(proj);
  assert.strictEqual(repos.length, 1);
  assert.strictEqual(repos[0].key, 'default');
  assert.strictEqual(repos[0].setupCommand, 'npm ci');
  assert.deepStrictEqual(repos[0].preflight, [{ command: 'node --version' }]);
  assert.deepStrictEqual(repos[0].generatedPaths, ['dist/*']);
  assert.deepStrictEqual(repos[0].protectedPaths, ['.github/*']);
  assert.strictEqual(repos[0].checkTimeoutMinutes, 10);
  assert.strictEqual(repos[0].e2eTimeoutMinutes, 9);
});

test('multi-repository project: per-repository keys, overrides and fallbacks', () => {
  const cfg = load({
    checkTimeoutMinutes: 10,
    e2eTimeoutMinutes: 11,
    projects: {
      'acme-app': {
        e2eTimeoutMinutes: 12,
        repos: {
          'acme-backend': {
            repoPath: './acme-backend',
            setupCommand: 'make setup',
            generatedPaths: ['build/*'],
            checkTimeoutMinutes: 40,
          },
          'acme-ui': { repoPath: './acme-ui', preflight: ['node --version'], protectedPaths: ['lock.json'] },
        },
      },
    },
  });
  const repos = getProjectRepos(cfg.projects['acme-app']);
  const byKey = Object.fromEntries(repos.map((r) => [r.key, r]));
  assert.strictEqual(byKey['acme-backend'].setupCommand, 'make setup');
  assert.deepStrictEqual(byKey['acme-backend'].generatedPaths, ['build/*']);
  assert.strictEqual(byKey['acme-backend'].checkTimeoutMinutes, 40);
  assert.strictEqual(byKey['acme-backend'].e2eTimeoutMinutes, 12);
  assert.deepStrictEqual(byKey['acme-backend'].preflight, []);
  assert.strictEqual(byKey['acme-ui'].setupCommand, null);
  assert.deepStrictEqual(byKey['acme-ui'].preflight, ['node --version']);
  assert.deepStrictEqual(byKey['acme-ui'].protectedPaths, ['lock.json']);
  assert.strictEqual(byKey['acme-ui'].checkTimeoutMinutes, 10);
});

test('several repositories and a deployCommand need a known deployRepo', () => {
  const repos = { 'acme-backend': { repoPath: './b' }, 'acme-ui': { repoPath: './u' } };
  const expected = /Project 'acme-app' has several repositories and a deployCommand: set deployRepo to one of acme-backend, acme-ui/;
  assert.throws(() => load({ projects: { 'acme-app': { repos, deployCommand: 'deploy.sh' } } }), expected);
  assert.throws(() => load({ projects: { 'acme-app': { repos, deployCommand: 'deploy.sh', deployRepo: 'nope' } } }), expected);
  const cfg = load({ projects: { 'acme-app': { repos, deployCommand: 'deploy.sh', deployRepo: 'acme-ui' } } });
  assert.strictEqual(cfg.projects['acme-app'].deployRepo, 'acme-ui');
});

test('a config from before this change still loads', () => {
  const cfg = load({
    requireProjectLabel: true,
    trello: { boardId: 'b1', lists: { backlog: 'Blacklog', idea: 'To Do' } },
    projects: { 'acme-backend': { repoPath: './acme-backend', baseBranch: 'main' } },
  });
  assert.strictEqual(cfg.cli, 'agy');
  assert.strictEqual(cfg.projects['acme-backend'].baseBranch, 'main');
});

test('the example config loads', () => {
  const cfg = loadConfig(path.join(__dirname, '../../tools/sdlc-runner/templates/config.example.json'));
  assert.strictEqual(cfg.projects['acme-app'].deployCommand, null);
});

test('the example config loads and uses the new keys', () => {
  const dir = makeTempDir();
  const copy = path.join(dir, 'sdlc-level4.config.json');
  fs.copyFileSync(path.join(__dirname, '../../tools/sdlc-runner/templates/config.example.json'), copy);
  const cfg = loadConfig(copy);
  assert.match(cfg.requires.node, /^>=/);
  assert.strictEqual(cfg.projects['acme-app'].deployRepo, null);
  const ui = cfg.projects['acme-app'].repos['acme-ui'];
  assert.ok(ui.setupCommand);
  assert.ok(!ui.checkCommand.includes('node_modules'));
  const backend = cfg.projects['acme-app'].repos['acme-backend'];
  assert.ok(backend.protectedPaths.length > 0);
  assert.ok(backend.generatedPaths.length > 0);
});

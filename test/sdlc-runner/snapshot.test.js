'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { GitHubClient } = require('../../tools/sdlc-runner/lib/github');
const { takeSnapshot, changedSince, restoreChanges, commitPaths } = require('../../tools/sdlc-runner/lib/snapshot');
const { verifyProjectRails } = require('../../tools/sdlc-runner/stages/common');
const { isTestFile } = require('../../tools/sdlc-runner/lib/rails');
const { makeGitFixture, git } = require('./fakes');

function setup() {
  const { repoPath } = makeGitFixture();
  const wt = { key: 'default', wtPath: repoPath, relDir: '', isDocsRepo: true, baseBranch: 'main' };
  const gh = new GitHubClient();
  const write = (rel, content) => {
    const full = path.join(repoPath, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  };
  return { repoPath, wt, gh, write };
}

const commitOpts = { message: 'AI change', model: 'm', harnessVersion: '1.0', runBy: 'tester', cli: 'agy' };

test('changedSince ignores files that were already dirty', () => {
  const { wt, gh, write } = setup();
  write('yarn.lock', 'lock\n');
  const snap = takeSnapshot(gh, [wt]);
  write('src/a.js', 'a\n');
  assert.deepStrictEqual(changedSince(gh, [wt], snap), { default: ['src/a.js'] });
});

test('changedSince reports a pre-dirty file the agent then changed again', () => {
  const { wt, gh, write } = setup();
  write('gen.json', 'A\n');
  const snap = takeSnapshot(gh, [wt]);
  write('gen.json', 'B\n');
  assert.deepStrictEqual(changedSince(gh, [wt], snap), { default: ['gen.json'] });
});

test('changedSince ignores .define/ and reports pre-dirty files the agent cleaned up', () => {
  const { wt, gh, write } = setup();
  write('README.md', 'dirty\n');
  write('.define/note.txt', 'n\n');
  const snap = takeSnapshot(gh, [wt]);
  assert.ok(![...snap.keys()].some((k) => k.includes('.define')));
  write('README.md', 'x\n');
  write('.define/other.txt', 'o\n');
  assert.deepStrictEqual(changedSince(gh, [wt], snap), { default: ['README.md'] });
});

test('paths with spaces and Vietnamese letters round-trip', () => {
  const { wt, gh, write, repoPath } = setup();
  const rel = 'docs/stories/173-báo cáo/intent.md';
  const snap = takeSnapshot(gh, [wt]);
  write(rel, 'x\n');
  const changed = changedSince(gh, [wt], snap);
  assert.deepStrictEqual(changed, { default: [rel] });
  const sha = commitPaths({ gh, wt, paths: changed.default, ...commitOpts });
  assert.ok(sha);
  const shown = git(['show', '--name-only', '--format=', '-z', 'HEAD'], repoPath);
  assert.ok(shown.split('\0').includes(rel));
});

test('restoreChanges puts a tracked file back and deletes an untracked one', () => {
  const { wt, gh, write } = setup();
  write('README.md', 'changed\n');
  write('new.txt', 'n\n');
  const restored = restoreChanges(gh, wt, ['README.md', 'new.txt']);
  assert.deepStrictEqual(restored.sort(), ['README.md', 'new.txt']);
  assert.deepStrictEqual(gh.getChangedFiles(wt.wtPath), []);
});

test('restoreChanges refuses an untracked path outside the worktree', () => {
  const { wt, gh } = setup();
  const outside = path.join(path.dirname(wt.wtPath), 'outside.txt');
  fs.writeFileSync(outside, 'keep\n');
  const restored = restoreChanges(gh, wt, ['../outside.txt']);
  assert.deepStrictEqual(restored, []);
  assert.ok(fs.existsSync(outside));
});

test('commitPaths commits only the named paths and keeps the trailers', () => {
  const { wt, gh, write, repoPath } = setup();
  write('a.txt', 'a\n');
  write('b.txt', 'b\n');
  const sha = commitPaths({ gh, wt, paths: ['a.txt'], ...commitOpts });
  assert.match(sha, /^[0-9a-f]{7,}$/);
  const files = git(['show', '--name-only', '--format=', 'HEAD'], repoPath).trim().split(/\r?\n/);
  assert.deepStrictEqual(files, ['a.txt']);
  assert.match(git(['status', '--porcelain'], repoPath), /\?\? b\.txt/);
  const msg = git(['log', '-1', '--format=%B'], repoPath);
  for (const t of ['AI-Tool:', 'AI-Model:', 'Harness-Version:', 'Run-By:']) assert.ok(msg.includes(t), t);
});

test('commitPaths returns null when nothing was staged', () => {
  const { wt, gh } = setup();
  assert.strictEqual(commitPaths({ gh, wt, paths: ['README.md'], ...commitOpts }), null);
});

test('commitPaths records a deletion', () => {
  const { wt, gh, repoPath } = setup();
  fs.rmSync(path.join(repoPath, 'README.md'));
  assert.ok(commitPaths({ gh, wt, paths: ['README.md'], ...commitOpts }));
  assert.strictEqual(git(['ls-tree', '--name-only', 'HEAD'], repoPath).includes('README.md'), false);
});

test('verifyProjectRails judges the files it is given', () => {
  const { wt, gh, write } = setup();
  write('dirty.txt', 'd\n');
  const proj = { docsDir: 'docs/stories' };
  const bad = verifyProjectRails({ gh, proj, worktrees: [wt], stage: 'define', storySlug: '1-x', changedByRepo: { default: ['src/x.js'] } });
  assert.strictEqual(bad.ok, false);
  const ok = verifyProjectRails({ gh, proj, worktrees: [wt], stage: 'define', storySlug: '1-x', changedByRepo: { default: [] } });
  assert.strictEqual(ok.ok, true);
});

test('isTestFile matches the test patterns of the build-plan stage', () => {
  assert.strictEqual(isTestFile('src/a.test.js'), true);
  assert.strictEqual(isTestFile('app/src/test/java/X.java'), true);
  assert.strictEqual(isTestFile('e2e/a.ts'), true);
  assert.strictEqual(isTestFile('src/a.js'), false);
});

test('commitPaths skips a path that is neither tracked nor on disk', () => {
  const { wt, gh, write, repoPath } = setup();
  write('a.txt', 'a\n');
  const sha = commitPaths({ gh, wt, paths: ['gone.txt', 'a.txt'], ...commitOpts });
  assert.match(sha, /^[0-9a-f]{7,}$/);
  const files = git(['show', '--name-only', '--format=', 'HEAD'], repoPath).trim().split(/\r?\n/);
  assert.deepStrictEqual(files, ['a.txt']);
});

test('commitPaths with only a missing path returns null and makes no commit', () => {
  const { wt, gh, repoPath } = setup();
  const before = git(['rev-parse', 'HEAD'], repoPath);
  assert.strictEqual(commitPaths({ gh, wt, paths: ['gone.txt'], ...commitOpts }), null);
  assert.strictEqual(git(['rev-parse', 'HEAD'], repoPath), before);
});

test('an untracked file deleted after the snapshot does not break commitPaths', () => {
  const { wt, gh, write, repoPath } = setup();
  write('tmp.txt', 't\n');
  const snap = takeSnapshot(gh, [wt]);
  fs.rmSync(path.join(repoPath, 'tmp.txt'));
  write('new.txt', 'n\n');
  const changed = changedSince(gh, [wt], snap);
  assert.ok(changed.default.includes('tmp.txt'));
  assert.ok(commitPaths({ gh, wt, paths: changed.default, ...commitOpts }));
  const files = git(['show', '--name-only', '--format=', 'HEAD'], repoPath).trim().split(/\r?\n/);
  assert.deepStrictEqual(files, ['new.txt']);
});

function worktreeFixture() {
  const { originPath, repoPath } = makeGitFixture();
  const gh = new GitHubClient();
  const wtPath = path.join(path.dirname(repoPath), 'wt', 'story');
  const make = () => gh.createWorktree({ repoPath, worktreePath: wtPath, branchName: 'sdlc/1-x', baseBranch: 'main', fromOrigin: true });
  return { originPath, repoPath, gh, wtPath, make };
}

test('createWorktree keeps local commits that were never pushed', () => {
  const { repoPath, wtPath, make } = worktreeFixture();
  make();
  fs.writeFileSync(path.join(wtPath, 'checkpoint.txt'), 'c\n');
  git(['add', 'checkpoint.txt'], wtPath);
  git(['commit', '-m', 'checkpoint: step 1'], wtPath);
  git(['worktree', 'remove', '--force', wtPath], repoPath);
  make();
  assert.ok(fs.existsSync(path.join(wtPath, 'checkpoint.txt')));
  assert.strictEqual(git(['log', '-1', '--format=%s'], wtPath).trim(), 'checkpoint: step 1');
});

test('createWorktree still follows the remote when the local branch is behind', () => {
  const { originPath, repoPath, wtPath, make } = worktreeFixture();
  make();
  git(['push', '-u', 'origin', 'sdlc/1-x'], wtPath);
  git(['worktree', 'remove', '--force', wtPath], repoPath);
  const other = path.join(path.dirname(repoPath), 'other');
  git(['clone', originPath, other], path.dirname(repoPath));
  git(['checkout', 'sdlc/1-x'], other);
  fs.writeFileSync(path.join(other, 'remote.txt'), 'r\n');
  git(['add', 'remote.txt'], other);
  git(['commit', '-m', 'remote work'], other);
  git(['push', 'origin', 'sdlc/1-x'], other);
  make();
  assert.strictEqual(git(['rev-parse', 'HEAD'], wtPath).trim(), git(['rev-parse', 'origin/sdlc/1-x'], repoPath).trim());
  assert.ok(fs.existsSync(path.join(wtPath, 'remote.txt')));
});

test('createWorktree does not reset a local branch that has diverged from the remote', () => {
  const { originPath, repoPath, wtPath, make } = worktreeFixture();
  make();
  git(['push', '-u', 'origin', 'sdlc/1-x'], wtPath);
  fs.writeFileSync(path.join(wtPath, 'local.txt'), 'l\n');
  git(['add', 'local.txt'], wtPath);
  git(['commit', '-m', 'local checkpoint'], wtPath);
  git(['worktree', 'remove', '--force', wtPath], repoPath);
  const other = path.join(path.dirname(repoPath), 'other');
  git(['clone', originPath, other], path.dirname(repoPath));
  git(['checkout', 'sdlc/1-x'], other);
  fs.writeFileSync(path.join(other, 'remote.txt'), 'r\n');
  git(['add', 'remote.txt'], other);
  git(['commit', '-m', 'remote work'], other);
  git(['push', 'origin', 'sdlc/1-x'], other);
  make();
  assert.strictEqual(git(['log', '-1', '--format=%s'], wtPath).trim(), 'local checkpoint');
  assert.ok(fs.existsSync(path.join(wtPath, 'local.txt')));
});

test('createWorktree works after the worktree directory was deleted by hand', () => {
  const { wtPath, make } = worktreeFixture();
  make();
  fs.rmSync(wtPath, { recursive: true, force: true });
  make();
  assert.ok(fs.existsSync(path.join(wtPath, 'README.md')));
});

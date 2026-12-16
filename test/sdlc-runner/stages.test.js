'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir, makeGitFixture, fakeTrello, fakeAgent, git } = require('./fakes');
const { loadConfig } = require('../../tools/sdlc-runner/lib/config');
const { GitHubClient } = require('../../tools/sdlc-runner/lib/github');
const { RunnerState } = require('../../tools/sdlc-runner/lib/claims');
const { AI_COMMENT_PREFIX, NO_OPEN_QUESTIONS_MARKER } = require('../../tools/sdlc-runner/lib/trello');
const { getStoryBranch, getStoryFolderName } = require('../../tools/sdlc-runner/stages/common');
const { runDefineStage } = require('../../tools/sdlc-runner/stages/define');
const { runDesignStage } = require('../../tools/sdlc-runner/stages/design');

function write(dir, rel, content) {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

/** An agent script entry that writes files (null deletes) and exits 0. */
function writes(files) {
  return async ({ worktreePath }) => {
    for (const [rel, content] of Object.entries(files)) {
      if (content === null) fs.rmSync(path.join(worktreePath, rel), { force: true });
      else write(worktreePath, rel, content);
    }
    return { exitCode: 0, timedOut: false };
  };
}

/** A story on a real git fixture, with the engine's collaborators faked. */
function makeStory({ agent = [], dryRun = false, withState = true } = {}) {
  const fixture = makeGitFixture();
  const root = makeTempDir();
  const configPath = path.join(root, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    worktreeRoot: path.join(root, 'worktrees'),
    logDir: path.join(root, 'logs'),
    branchPrefix: 'sdlc/',
    harnessVersion: 'test',
    runBy: 'tester',
    projects: { 'acme-app': { repoPath: fixture.repoPath, baseBranch: 'main', docsDir: 'docs/stories' } },
  }));
  const config = loadConfig(configPath);
  const trello = fakeTrello();
  const gemini = fakeAgent(agent);
  const card = { id: 'card-7', idShort: 7, name: 'Add login', labels: [] };
  const slug = getStoryFolderName(card);
  const branchName = getStoryBranch(config, card);
  const args = { card, config, trello, gh: new GitHubClient(), gemini, telegram: null, dryRun };
  if (withState) args.state = new RunnerState({ logDir: config.logDir });
  return { ...fixture, config, trello, agent: gemini, card, slug, branchName, args, root };
}

const labels = (t) => t.trello.calls.filter((c) => c[0] === 'addLabelToCard').map((c) => c[2]);
const comments = (t) => t.trello.calls.filter((c) => c[0] === 'addComment').map((c) => c[2]);

const defineFiles = (t, extra = {}) => ({
  [`docs/stories/${t.slug}/intent.md`]: '# Intent\n',
  [`docs/stories/${t.slug}/questions.md`]: '### Q-1 Which provider? open:\n',
  '.define/comment.md': '**AI Agent - Define**\n\nTwo questions.',
  ...extra,
});

test('define: a file outside the story folder is repaired, not failed', async () => {
  const t = makeStory();
  const agent = fakeAgent([writes(defineFiles(t, { 'src/stray.js': 'x\n' })), writes({ 'src/stray.js': null })]);
  t.args.gemini = agent;

  const result = await runDefineStage(t.args);
  assert.strictEqual(result.status, 'defined');
  assert.strictEqual(result.branchName, t.branchName);
  assert.strictEqual(agent.calls.length, 2);
  assert.strictEqual(agent.calls[1].stage, 'repair');
  assert.ok(labels(t).includes('ai-defined'));
  assert.ok(!labels(t).includes('ai-define-failed'));
  const tree = git(['ls-tree', '-r', '--name-only', t.branchName], t.originPath);
  assert.ok(tree.includes(`docs/stories/${t.slug}/intent.md`));
  assert.ok(!tree.includes('src/stray.js'));
});

test('define: success posts the comment and moves the card as before', async () => {
  const t = makeStory();
  t.args.gemini = fakeAgent([writes(defineFiles(t))]);
  const result = await runDefineStage(t.args);
  assert.deepStrictEqual(result, { status: 'defined', branchName: t.branchName, hasOpenQuestions: true });
  assert.deepStrictEqual(comments(t), ['**AI Agent - Define**\n\nTwo questions.']);
  assert.ok(labels(t).includes('ai-defined'));
  assert.ok(labels(t).includes('project:acme-app'));
  const move = t.trello.calls.find((c) => c[0] === 'moveCardToList');
  assert.ok(move);
  assert.strictEqual(move[2], t.config.trello.lists.defined);
  assert.ok(git(['ls-tree', '-r', '--name-only', t.branchName], t.originPath).includes(`docs/stories/${t.slug}/intent.md`));
  assert.ok(t.trello.calls.some((c) => c[0] === 'releaseClaim'));
});

test('define: without open questions the comment ends with the marker', async () => {
  const t = makeStory();
  t.args.gemini = fakeAgent([writes(defineFiles(t, { [`docs/stories/${t.slug}/questions.md`]: 'none\n' }))]);
  const result = await runDefineStage(t.args);
  assert.strictEqual(result.hasOpenQuestions, false);
  assert.ok(comments(t)[0].endsWith(NO_OPEN_QUESTIONS_MARKER));
});

test('define: a run without a state argument still works', async () => {
  const t = makeStory({ withState: false });
  t.args.gemini = fakeAgent([writes(defineFiles(t))]);
  const result = await runDefineStage(t.args);
  assert.strictEqual(result.status, 'defined');
});

test('define: a failing agent reports the engine failure with ai-define-failed', async () => {
  const t = makeStory();
  t.args.gemini = fakeAgent([async () => ({ exitCode: 1, timedOut: false }), async () => ({ exitCode: 1, timedOut: false })]);
  const result = await runDefineStage(t.args);
  assert.strictEqual(result.status, 'failed');
  assert.strictEqual(result.failureClass, 'agent');
  assert.ok(labels(t).includes('ai-define-failed'));
  assert.ok(!labels(t).includes('ai-defined'));
});

test('design: waits while the newest comment is an AI question', async () => {
  const t = makeStory();
  t.trello.comments = [{ text: `${AI_COMMENT_PREFIX} Define\n\nWhich provider?` }];
  const result = await runDesignStage(t.args);
  assert.strictEqual(result.status, 'waiting');
  assert.strictEqual(t.agent.calls.length, 0);
  assert.ok(!t.trello.calls.some((c) => c[0] === 'claimCard'));
});

function seedStoryBranch(t) {
  git(['push', 'origin', `main:refs/heads/${t.branchName}`], t.repoPath);
}

test('design: outcome specified labels the card and commits the spec', async () => {
  const t = makeStory();
  seedStoryBranch(t);
  t.trello.comments = [{ text: 'Use Google.' }];
  t.args.gemini = fakeAgent([writes({
    [`docs/stories/${t.slug}/spec.md`]: '# Spec\n',
    '.define/result.json': '{"outcome":"specified"}',
    '.define/comment.md': '**AI Agent - Design**\n\nSpec done.',
  })]);
  const result = await runDesignStage(t.args);
  assert.deepStrictEqual(result, { status: 'specified', branchName: t.branchName });
  assert.ok(labels(t).includes('ai-specified'));
  assert.deepStrictEqual(comments(t), ['**AI Agent - Design**\n\nSpec done.']);
  assert.ok(git(['ls-tree', '-r', '--name-only', t.branchName], t.originPath).includes(`docs/stories/${t.slug}/spec.md`));
});

test('design: outcome waiting does not add ai-specified', async () => {
  const t = makeStory();
  seedStoryBranch(t);
  t.trello.comments = [{ text: 'Use Google.' }];
  t.args.gemini = fakeAgent([writes({
    [`docs/stories/${t.slug}/questions.md`]: '### Q-2 More? open:\n',
    '.define/result.json': '{"outcome":"waiting"}',
  })]);
  const result = await runDesignStage(t.args);
  assert.strictEqual(result.status, 'waiting');
  assert.strictEqual(result.branchName, t.branchName);
  assert.ok(!labels(t).includes('ai-specified'));
});

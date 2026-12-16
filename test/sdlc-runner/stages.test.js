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
const { runBuildStage, allTasksChecked, reposNamedByPlan } = require('../../tools/sdlc-runner/stages/build');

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

// ---- Build ----------------------------------------------------------------------------------

function read(dir, rel) {
  const full = path.join(dir, rel);
  return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : null;
}

/**
 * A Build story on real git: one repository (key `default`) or several (`repoKeys`), checkCommand `chk`.
 * `baseRed`: repository keys whose base branch fails `chk`. `storyRed(cwd)`: true when `chk` in the
 * story worktree is red. Every command run is recorded in `t.commands` as { command, cwd, base }.
 */
function makeBuildStory({ repoKeys = null, baseRed = [], storyRed = () => false, cardLabels = [] } = {}) {
  const root = makeTempDir();
  const fixtures = {};
  let projectConfig;
  if (repoKeys) {
    const repos = {};
    for (const key of repoKeys) {
      fixtures[key] = makeGitFixture();
      repos[key] = { repoPath: fixtures[key].repoPath, checkCommand: 'chk' };
    }
    projectConfig = { repos, baseBranch: 'main', docsDir: 'docs/stories' };
  } else {
    fixtures.default = makeGitFixture();
    projectConfig = { repoPath: fixtures.default.repoPath, baseBranch: 'main', docsDir: 'docs/stories', checkCommand: 'chk' };
  }
  const configPath = path.join(root, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    worktreeRoot: path.join(root, 'worktrees'),
    logDir: path.join(root, 'logs'),
    branchPrefix: 'sdlc/',
    harnessVersion: 'test',
    runBy: 'tester',
    projects: { 'acme-app': projectConfig },
  }));
  const config = loadConfig(configPath);
  const trello = fakeTrello();
  const card = { id: 'card-7', idShort: 7, name: 'Add login', labels: cardLabels.map((name) => ({ name })) };
  const slug = getStoryFolderName(card);
  const branchName = getStoryBranch(config, card);
  const commands = [];
  const runCmd = async (command, cwd, timeoutMs, env, logPath) => {
    const m = /^base-(.+)-[0-9a-f]{7}$/.exec(path.basename(cwd));
    commands.push({ command, cwd, base: m ? m[1] : null });
    const red = command === 'chk' && (m ? baseRed.includes(m[1]) : storyRed(cwd));
    return { ok: !red, exitCode: red ? 1 : 0, stdout: red ? `FAIL in ${m ? 'base' : 'story'}` : 'all green', stderr: '', logPath };
  };
  const state = new RunnerState({ logDir: config.logDir });
  const args = { card, config, trello, gh: new GitHubClient(), gemini: fakeAgent([]), telegram: null, dryRun: false, state, runCmd };
  const docs = repoKeys ? `${repoKeys[0]}/docs/stories/${slug}` : `docs/stories/${slug}`;
  return { root, fixtures, config, trello, card, slug, branchName, commands, state, args, docs };
}

const PLAN_OK = '# Plan\n\n## Files\n- `src/x.js`\n\n## Escalations\nNone.\n';
const stagesOf = (agent) => agent.calls.map((c) => c.stage);
const createCalls = (t) => t.trello.calls.filter((c) => c[0] === 'createCard');

function planStep(t, plan = PLAN_OK, tasks = '- [ ] write x\n') {
  return writes({ [`${t.docs}/plan.md`]: plan, [`${t.docs}/tasks.md`]: tasks });
}

/** Push a story branch with `files` to origin, as an earlier attempt would have left it. */
function seedBuildBranch(t, files, key = 'default') {
  const repo = t.fixtures[key].repoPath;
  git(['checkout', '-b', t.branchName], repo);
  for (const [rel, content] of Object.entries(files)) write(repo, rel, content);
  git(['add', '-A'], repo);
  git(['commit', '-m', 'first attempt'], repo);
  git(['push', 'origin', t.branchName], repo);
  git(['checkout', 'main'], repo);
}

test('build: red base after the plan step blocks before the build agent', async () => {
  const t = makeBuildStory({ baseRed: ['default'] });
  const agent = fakeAgent([planStep(t), writes({ 'src/x.js': 'x\n' })]);
  t.args.gemini = agent;
  const result = await runBuildStage(t.args);
  assert.strictEqual(result.status, 'blocked');
  assert.strictEqual(result.failureClass, 'base-red');
  assert.deepStrictEqual(stagesOf(agent), ['build-plan']);
  const created = createCalls(t);
  assert.strictEqual(created.length, 1);
  assert.deepStrictEqual(created[0][1].labels, ['defect', 'base-red', 'project:acme-app']);
  assert.strictEqual(created[0][1].listName, t.config.trello.lists.backlog);
  const sha7 = git(['rev-parse', 'main'], t.fixtures.default.originPath).trim().slice(0, 7);
  assert.strictEqual(created[0][1].name, `Base branch red: acme-app/default at ${sha7}`);
  assert.match(created[0][1].desc, /FAIL in base/);
  assert.ok(labels(t).includes('ai-blocked:base-red'));
  const blocked = t.state.getBlocked(t.card.id);
  assert.strictEqual(blocked.label, 'ai-blocked:base-red');
  assert.strictEqual(blocked.stage, 'build');
  assert.deepStrictEqual(blocked.repos, ['default']);
  assert.ok(git(['ls-tree', '-r', '--name-only', t.branchName], t.fixtures.default.originPath).includes(`${t.docs}/plan.md`), 'plan kept on origin');
});

test('build: no second defect card while one is open', async () => {
  const t = makeBuildStory({ baseRed: ['default'] });
  t.args.gemini = fakeAgent([planStep(t)]);
  const lists = [];
  t.trello.getCardsInList = async (list) => {
    lists.push(list);
    return [{ id: 'd1', name: 'Base branch red: acme-app/default at 1234567', labels: [{ name: 'defect' }, { name: 'base-red' }, { name: 'project:acme-app' }] }];
  };
  const result = await runBuildStage(t.args);
  assert.strictEqual(result.failureClass, 'base-red');
  assert.deepStrictEqual(lists, [t.config.trello.lists.backlog]);
  assert.strictEqual(createCalls(t).length, 0);
  assert.ok(labels(t).includes('ai-blocked:base-red'));
});

test('build: red base in a repository the plan does not name blocks nothing', async () => {
  const t = makeBuildStory({ repoKeys: ['a', 'b'], baseRed: ['b'] });
  const agent = fakeAgent([
    planStep(t, '# Plan\n\n## Files\n- `a/src/x.js`\n\n## Escalations\nNone.\n'),
    writes({ 'a/src/x.js': 'x\n' }),
  ]);
  t.args.gemini = agent;
  const result = await runBuildStage(t.args);
  assert.strictEqual(result.status, 'built');
  assert.deepStrictEqual(stagesOf(agent), ['build-plan', 'build']);
  assert.deepStrictEqual(t.commands.filter((c) => c.base).map((c) => c.base), ['a']);
  assert.strictEqual(createCalls(t).length, 0);
  assert.ok(git(['ls-tree', '-r', '--name-only', t.branchName], t.fixtures.a.originPath).includes('src/x.js'));
});

test('build: a card labelled base-red skips the base lookup', async () => {
  const t = makeBuildStory({ baseRed: ['default'], cardLabels: ['base-red'] });
  const agent = fakeAgent([planStep(t), writes({ 'src/x.js': 'x\n' })]);
  t.args.gemini = agent;
  const result = await runBuildStage(t.args);
  assert.strictEqual(result.status, 'built');
  assert.deepStrictEqual(stagesOf(agent), ['build-plan', 'build']);
  assert.deepStrictEqual(t.commands.filter((c) => c.base), []);
  assert.strictEqual(createCalls(t).length, 0);
});

test('build: check red then repaired keeps the first build', async () => {
  const t = makeBuildStory({ storyRed: (cwd) => read(cwd, 'src/x.js') !== 'good' });
  const agent = fakeAgent([planStep(t), writes({ 'src/x.js': 'bad', 'src/y.js': 'y' }), writes({ 'src/x.js': 'good' })]);
  t.args.gemini = agent;
  const result = await runBuildStage(t.args);
  assert.deepStrictEqual(result, { status: 'built', branchName: t.branchName });
  assert.deepStrictEqual(stagesOf(agent), ['build-plan', 'build', 'repair']);
  assert.strictEqual(agent.calls[2].timeoutMinutes, t.config.buildTimeoutMinutes, 'a Build repair gets the Build limit');
  const origin = t.fixtures.default.originPath;
  assert.strictEqual(git(['show', `${t.branchName}:src/y.js`], origin), 'y', 'the first build is kept');
  assert.strictEqual(git(['show', `${t.branchName}:src/x.js`], origin), 'good');
  const log = git(['log', '--format=%s', t.branchName], origin);
  assert.match(log, /docs\(acme-app\): plan and failing tests for #7/);
  assert.match(log, /feat\(acme-app\): implement #7 7-add-login/);
  assert.match(log, /build repair 1 for #7/);
  assert.ok(labels(t).includes('ai-built'));
  assert.ok(!labels(t).includes('ai-build-failed'));
  const done = comments(t).find((c) => c.startsWith('**AI Agent — Build Done (#7)**'));
  assert.ok(done, comments(t).join('\n---\n'));
  assert.match(done, /Checks passed: `\[default\] chk`/);
  const upload = t.trello.calls.find((c) => c[0] === 'uploadAttachment');
  assert.strictEqual(upload[2], 'evidence-tests-7.txt');
  assert.match(upload[3], /=== \[default\] chk \(exit 0\) ===/);
  const move = t.trello.calls.find((c) => c[0] === 'moveCardToList');
  assert.strictEqual(move[2], t.config.trello.lists.built);
});

test('build: second attempt with all tasks checked skips the build agent', async () => {
  const t = makeBuildStory({ storyRed: (cwd) => read(cwd, 'src/x.js') !== 'good' });
  seedBuildBranch(t, { [`${t.docs}/plan.md`]: PLAN_OK, [`${t.docs}/tasks.md`]: '- [x] write x\n- [x] test x\n', 'src/x.js': 'bad' });
  const agent = fakeAgent([writes({ 'src/x.js': 'good' })]);
  t.args.gemini = agent;
  const result = await runBuildStage(t.args);
  assert.deepStrictEqual(stagesOf(agent), ['repair']);
  assert.strictEqual(result.status, 'built');
  assert.strictEqual(git(['show', `${t.branchName}:src/x.js`], t.fixtures.default.originPath), 'good');
});

test('build: second attempt with open tasks runs the build agent again from the checkpoints', async () => {
  const t = makeBuildStory();
  seedBuildBranch(t, { [`${t.docs}/plan.md`]: PLAN_OK, [`${t.docs}/tasks.md`]: '- [x] write x\n- [ ] test x\n', 'src/x.js': 'first' });
  let seen = null;
  const agent = fakeAgent([async (a) => {
    seen = read(a.worktreePath, 'src/x.js');
    return writes({ 'test/x.test.js': 't\n' })(a);
  }]);
  t.args.gemini = agent;
  const result = await runBuildStage(t.args);
  assert.strictEqual(result.status, 'built');
  assert.deepStrictEqual(stagesOf(agent), ['build']);
  assert.strictEqual(seen, 'first');
});

test('build: escalated plan waits for plan:approved', async () => {
  const t = makeBuildStory();
  const agent = fakeAgent([planStep(t, '# Plan\n\n## Files\n- `src/x.js`\n\n## Escalations\n- new dependency\n')]);
  t.args.gemini = agent;
  const result = await runBuildStage(t.args);
  assert.strictEqual(result.status, 'planned');
  assert.strictEqual(result.escalated, true);
  assert.deepStrictEqual(result.reasons, ['plan.md escalations: - new dependency']);
  assert.ok(labels(t).includes('ai-planned'));
  assert.ok(!labels(t).includes('ai-built'));
  assert.deepStrictEqual(stagesOf(agent), ['build-plan']);
  assert.ok(comments(t).some((c) => c.startsWith('**AI Agent — Plan Escalated (#7)**')));
  assert.ok(git(['ls-tree', '-r', '--name-only', t.branchName], t.fixtures.default.originPath).includes(`${t.docs}/plan.md`));
  assert.deepStrictEqual(t.commands.filter((c) => c.base), [], 'no base lookup before approval');
});

test('build: an approved escalated plan is not asked for again on the next attempt', async () => {
  const t = makeBuildStory({ cardLabels: ['plan:approved', 'ai-planned'] });
  seedBuildBranch(t, {
    [`${t.docs}/plan.md`]: '# Plan\n\n## Files\n- `src/x.js`\n\n## Escalations\n- new dependency\n',
    [`${t.docs}/tasks.md`]: '- [ ] write x\n',
  });
  const agent = fakeAgent([writes({ 'src/x.js': 'x\n' })]);
  t.args.gemini = agent;
  const result = await runBuildStage(t.args);
  assert.strictEqual(result.status, 'built');
  assert.deepStrictEqual(stagesOf(agent), ['build']);
  assert.ok(!comments(t).some((c) => c.includes('Plan Escalated')));
});

test('build: a base found red by the check gate opens the defect card too', async () => {
  // The plan names no file, so the early lookup has nothing to check; the gate finds the base red.
  const t = makeBuildStory({ baseRed: ['default'], storyRed: () => true });
  const agent = fakeAgent([planStep(t, '# Plan\n\n## Escalations\nNone.\n'), writes({ 'src/x.js': 'x\n' })]);
  t.args.gemini = agent;
  const result = await runBuildStage(t.args);
  assert.strictEqual(result.failureClass, 'base-red');
  assert.deepStrictEqual(stagesOf(agent), ['build-plan', 'build']);
  const created = createCalls(t);
  assert.strictEqual(created.length, 1);
  assert.deepStrictEqual(created[0][1].labels, ['defect', 'base-red', 'project:acme-app']);
  assert.deepStrictEqual(t.state.getBlocked(t.card.id).repos, ['default']);
});

test('build: a run without a state argument still works', async () => {
  const t = makeBuildStory();
  delete t.args.state;
  t.args.gemini = fakeAgent([planStep(t), writes({ 'src/x.js': 'x\n' })]);
  const result = await runBuildStage(t.args);
  assert.strictEqual(result.status, 'built');
});

test('allTasksChecked', () => {
  assert.strictEqual(allTasksChecked('- [x] a\n- [x] b'), true);
  assert.strictEqual(allTasksChecked('- [x] a\n- [ ] b'), false);
  assert.strictEqual(allTasksChecked('no tasks'), false);
});

test('reposNamedByPlan', () => {
  const one = [{ key: 'default' }];
  assert.deepStrictEqual(reposNamedByPlan(['src/x.js'], one), one);
  assert.deepStrictEqual(reposNamedByPlan([], one), []);
  const many = [{ key: 'a' }, { key: 'b' }, { key: 'c' }];
  assert.deepStrictEqual(reposNamedByPlan(['c/src/x.js', 'a/y.js', 'a/z.js', 'other/w.js'], many).map((r) => r.key), ['a', 'c']);
});

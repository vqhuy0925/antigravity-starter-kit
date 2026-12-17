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
 * story worktree is red. Every command run is recorded in `t.commands` as { command, cwd, base, env }.
 * `files`: the fixture's files; `repo`: more project keys (one repository only).
 */
function makeBuildStory({ repoKeys = null, baseRed = [], storyRed = () => false, cardLabels = [], files = undefined, repo = {} } = {}) {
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
    fixtures.default = makeGitFixture(files ? { files } : {});
    projectConfig = { repoPath: fixtures.default.repoPath, baseBranch: 'main', docsDir: 'docs/stories', checkCommand: 'chk', ...repo };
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
    commands.push({ command, cwd, base: m ? m[1] : null, env });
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

test('build: a check command that times out is environment, with no base measurement and no repair', async () => {
  const t = makeBuildStory();
  const inner = t.args.runCmd;
  t.args.runCmd = async (command, cwd, ...rest) => {
    const res = await inner(command, cwd, ...rest);
    const base = /^base-.+-[0-9a-f]{7}$/.test(path.basename(cwd));
    if (command === 'chk' && !base) return { ...res, ok: false, timedOut: true, exitCode: null, stdout: 'still running' };
    return res;
  };
  const agent = fakeAgent([planStep(t), writes({ 'src/x.js': 'x\n' })]);
  t.args.gemini = agent;
  const result = await runBuildStage(t.args);
  assert.strictEqual(result.status, 'blocked', JSON.stringify(result));
  assert.strictEqual(result.failureClass, 'environment');
  assert.match(result.error, /timed out/);
  assert.deepStrictEqual(stagesOf(agent), ['build-plan', 'build']);
  assert.strictEqual(t.commands.filter((c) => c.command === 'chk' && c.base).length, 1, 'only the base result before the build agent');
  assert.ok(labels(t).includes('ai-blocked:env'));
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

test('build: the check gate gets the gate environment; protected files the build changed are listed', async () => {
  const t = makeBuildStory({ files: { 'README.md': 'x\n', 'build.config.js': 'strict\n' }, repo: { protectedPaths: ['build.config.js'] } });
  t.args.gemini = fakeAgent([planStep(t), writes({ 'src/x.js': 'x\n', 'build.config.js': 'with plugin\n' })]);
  const result = await runBuildStage(t.args);
  assert.strictEqual(result.status, 'built');
  const check = t.commands.find((c) => c.command === 'chk' && !c.base);
  const evidenceDir = path.join(t.config.worktreeRoot, '7-build', '.define', 'evidence');
  assert.deepStrictEqual(check.env, { CI: '1', SDLC_CARD: '7', SDLC_STORY_SLUG: t.slug, SDLC_EVIDENCE_DIR: evidenceDir });
  const done = comments(t).find((c) => c.startsWith('**AI Agent — Build Done (#7)**'));
  assert.match(done, /\nProtected files changed: build\.config\.js/);
});

test('build: no protected line when no protected file changed', async () => {
  const t = makeBuildStory();
  t.args.gemini = fakeAgent([planStep(t), writes({ 'src/x.js': 'x\n' })]);
  await runBuildStage(t.args);
  const done = comments(t).find((c) => c.startsWith('**AI Agent — Build Done (#7)**'));
  assert.doesNotMatch(done, /Protected files changed/);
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

// ---- Verify ---------------------------------------------------------------------------------

const { defaultExec } = require('../../tools/sdlc-runner/lib/github');
const { runVerifyStage } = require('../../tools/sdlc-runner/stages/verify');

/**
 * A built story on real git, ready for Verify: the story branch on origin with `storyFiles` committed,
 * then `baseFiles` committed on origin/main after it. checkCommand `chk`: red in the story worktree when
 * `storyRed(n)` (n counts the story's check runs from 1), red on the base when `baseRed`.
 * `gh` answers `gh` calls by args (default: no open PR, `pr create` prints a URL); calls go to `t.ghCalls`.
 */
function makeVerifyStory({
  files = { 'README.md': 'x\n' }, repo = {}, storyFiles = { 'src/a.js': 'story' }, baseFiles = null,
  storyRed = () => false, baseRed = false, gh = null, cardLabels = [],
} = {}) {
  const root = makeTempDir();
  const fixture = makeGitFixture({ files });
  const configPath = path.join(root, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    worktreeRoot: path.join(root, 'worktrees'),
    logDir: path.join(root, 'logs'),
    branchPrefix: 'sdlc/',
    harnessVersion: 'test',
    runBy: 'tester',
    projects: { 'acme-app': { repoPath: fixture.repoPath, baseBranch: 'main', docsDir: 'docs/stories', checkCommand: 'chk', ...repo } },
  }));
  const config = loadConfig(configPath);
  const card = { id: 'card-7', idShort: 7, name: 'Add login', labels: cardLabels.map((name) => ({ name })) };
  const branchName = getStoryBranch(config, card);
  const r = fixture.repoPath;
  git(['checkout', '-b', branchName], r);
  for (const [rel, content] of Object.entries(storyFiles)) {
    if (content === null) fs.rmSync(path.join(r, rel), { force: true });
    else write(r, rel, content);
  }
  git(['add', '-A'], r);
  git(['commit', '-m', 'build'], r);
  git(['push', 'origin', branchName], r);
  git(['checkout', 'main'], r);
  if (baseFiles) {
    for (const [rel, content] of Object.entries(baseFiles)) write(r, rel, content);
    git(['add', '-A'], r);
    git(['commit', '-m', 'base moved on'], r);
    git(['push', 'origin', 'main'], r);
  }

  const commands = [];
  let storyChecks = 0;
  const runCmd = async (command, cwd, timeoutMs, env, logPath) => {
    const base = /^base-.+-[0-9a-f]{7}$/.test(path.basename(cwd));
    commands.push({ command, cwd, base, env, timeoutMs });
    let red = false;
    if (command === 'chk') red = base ? baseRed : storyRed(++storyChecks);
    return { ok: !red, exitCode: red ? 1 : 0, stdout: red ? `FAIL in ${base ? 'base' : 'story'}` : 'all green', stderr: '', logPath };
  };
  const ghCalls = [];
  const answer = gh || (() => null);
  const execFn = (bin, args, opts) => {
    if (bin !== 'gh') return defaultExec(bin, args, opts);
    ghCalls.push(args);
    const given = answer(args);
    if (given) return given;
    if (args[0] === 'pr' && args[1] === 'list') return { status: 0, stdout: '[]', stderr: '' };
    if (args[0] === 'pr' && args[1] === 'create') return { status: 0, stdout: 'https://github.example/acme/acme-app/pull/1', stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
  const trello = fakeTrello();
  const state = new RunnerState({ logDir: config.logDir });
  const args = { card, config, trello, gh: new GitHubClient({ execFn }), gemini: fakeAgent([]), telegram: null, dryRun: false, state, runCmd };
  const worktreePath = path.join(config.worktreeRoot, '7-verify');
  return { root, ...fixture, config, trello, card, branchName, commands, ghCalls, state, args, worktreePath };
}

const NO_FINDINGS = { '.define/review.json': '{"serious":[]}' };
const ONE_FINDING = { '.define/review.json': '{"serious":[{"title":"null check missing"}]}' };
const parentsOfTip = (t) => git(['rev-list', '--parents', '-n', '1', t.branchName], t.originPath).trim().split(' ').length - 1;
const mergeInProgress = (t) => fs.existsSync(path.join(t.repoPath, '.git', 'worktrees', '7-verify', 'MERGE_HEAD'));

test('verify: files changed during review are restored, not failed', async () => {
  const t = makeVerifyStory({
    files: { 'README.md': 'x\n', 'package-lock.json': '{}' },
    repo: { generatedPaths: ['package-lock.json'] },
  });
  t.args.gemini = fakeAgent([writes({ 'package-lock.json': '{"v":2}', 'src/a.js': 'rewritten by review', ...NO_FINDINGS })]);
  const result = await runVerifyStage(t.args);
  assert.strictEqual(result.status, 'verified');
  assert.ok(!labels(t).includes('ai-verify-failed'));
  const ready = comments(t).find((c) => c.startsWith('**AI Agent — Ready to Test (#7)**'));
  assert.ok(ready, comments(t).join('\n---\n'));
  assert.match(ready, /Restored after review: src\/a\.js/);
  assert.doesNotMatch(ready, /package-lock/);
  assert.strictEqual(git(['show', `${t.branchName}:src/a.js`], t.originPath), 'story');
});

test('verify: conflict outside protected paths is resolved by a repair round', async () => {
  const t = makeVerifyStory({
    files: { 'README.md': 'x\n', 'build.config.js': 'v1', 'src/a.js': 'a0' },
    repo: { protectedPaths: ['build.config.js'] },
    storyFiles: { 'src/a.js': 'story' },
    baseFiles: { 'build.config.js': 'v2', 'src/a.js': 'main' },
  });
  let failureSeen = null;
  const agent = fakeAgent([async (a) => {
    failureSeen = read(a.worktreePath, '.define/failure.md');
    return writes({ 'src/a.js': 'resolved' })(a);
  }]);
  t.args.gemini = agent;
  const result = await runVerifyStage(t.args);
  assert.strictEqual(result.status, 'verified', JSON.stringify(result));
  assert.deepStrictEqual(stagesOf(agent), ['repair', 'review']);
  assert.match(failureSeen, /src\/a\.js/);
  assert.strictEqual(parentsOfTip(t), 2, 'HEAD is a merge commit');
  assert.strictEqual(git(['show', `${t.branchName}:src/a.js`], t.originPath), 'resolved');
  assert.strictEqual(git(['show', `${t.branchName}:build.config.js`], t.originPath), 'v2', 'what came from the base is merged in');
  assert.ok(!labels(t).includes('ai-verify-failed'));
  assert.ok(labels(t).includes('ai-verified'));
  // The same identity and trailers as the engine's checkpoints.
  const commit = git(['log', '-1', '--format=%B', t.branchName], t.originPath);
  assert.match(commit, /^merge\(acme-app\): main into sdlc\/7-add-login for #7/);
  assert.match(commit, /\nAI-Tool: .+\nAI-Model: .+\nHarness-Version: test\nRun-By: tester/);
});

test('verify: a repair round that leaves conflict markers is not merged; the next round finishes it', async () => {
  const t = makeVerifyStory({
    files: { 'README.md': 'x\n', 'src/a.js': 'a0' },
    storyFiles: { 'src/a.js': 'story' },
    baseFiles: { 'src/a.js': 'main' },
  });
  let secondFailure = null;
  const agent = fakeAgent([
    writes({ 'src/b.js': 'unrelated' }),
    async (a) => {
      secondFailure = read(a.worktreePath, '.define/failure.md');
      return writes({ 'src/a.js': 'resolved' })(a);
    },
  ]);
  t.args.gemini = agent;
  const result = await runVerifyStage(t.args);
  assert.strictEqual(result.status, 'verified', JSON.stringify(result));
  assert.deepStrictEqual(stagesOf(agent), ['repair', 'repair', 'review']);
  assert.match(secondFailure, /conflict markers left in src\/a\.js/);
  assert.strictEqual(parentsOfTip(t), 2);
  assert.strictEqual(git(['show', `${t.branchName}:src/b.js`], t.originPath), 'unrelated', 'the first round is part of the merge');
});

test('verify: conflict in a protected path is needs-human without an agent run', async () => {
  const t = makeVerifyStory({
    files: { 'README.md': 'x\n', 'build.config.js': 'v1' },
    repo: { protectedPaths: ['build.config.js'] },
    storyFiles: { 'build.config.js': 'story' },
    baseFiles: { 'build.config.js': 'main' },
  });
  const inProgress = [];
  const addLabel = t.trello.addLabelToCard;
  t.trello.addLabelToCard = async (...a) => {
    inProgress.push(mergeInProgress(t));
    return addLabel(...a);
  };
  const result = await runVerifyStage(t.args);
  assert.strictEqual(result.failureClass, 'needs-human');
  assert.strictEqual(t.args.gemini.calls.length, 0);
  assert.deepStrictEqual(inProgress, [false], 'no merge in progress in the kept state');
  assert.strictEqual(parentsOfTip(t), 1, 'nothing of the merge was pushed');
  assert.match(comments(t)[0], /conflict with main in protected path build\.config\.js/);
});

test('verify: check red after merge and base red -> base-red', async () => {
  const t = makeVerifyStory({ storyRed: () => true, baseRed: true });
  const result = await runVerifyStage(t.args);
  assert.strictEqual(result.failureClass, 'base-red');
  assert.strictEqual(t.args.gemini.calls.length, 0);
  assert.ok(labels(t).includes('ai-blocked:base-red'));
});

test('verify: a red base opens one defect card and records the blocked state for verify', async () => {
  const t = makeVerifyStory({ storyRed: () => true, baseRed: true });
  const result = await runVerifyStage(t.args);
  assert.strictEqual(result.failureClass, 'base-red');
  const created = createCalls(t);
  assert.strictEqual(created.length, 1);
  assert.deepStrictEqual(created[0][1].labels, ['defect', 'base-red', 'project:acme-app']);
  assert.strictEqual(created[0][1].listName, t.config.trello.lists.backlog);
  assert.match(created[0][1].desc, /FAIL in base/);
  const blocked = t.state.getBlocked(t.card.id);
  assert.strictEqual(blocked.stage, 'verify');
  assert.strictEqual(blocked.label, 'ai-blocked:base-red');
});

test('verify: no second defect card while one is open in the backlog', async () => {
  const t = makeVerifyStory({ storyRed: () => true, baseRed: true });
  t.trello.getCardsInList = async () => [
    { id: 'd1', name: 'Base branch red', labels: [{ name: 'defect' }, { name: 'base-red' }, { name: 'project:acme-app' }] },
  ];
  const result = await runVerifyStage(t.args);
  assert.strictEqual(result.failureClass, 'base-red');
  assert.strictEqual(createCalls(t).length, 0);
});

test('verify: a fix that clears review.json does not skip the gates after it', async () => {
  const t = makeVerifyStory({ storyRed: (n) => n >= 2 });
  const agent = fakeAgent([
    writes(ONE_FINDING),
    writes({ 'src/a.js': 'fixed', '.define/review.json': '{"serious":[]}' }),
    writes({ 'src/a.js': 'repaired' }),
  ]);
  t.args.gemini = agent;
  const result = await runVerifyStage(t.args);
  assert.deepStrictEqual(stagesOf(agent), ['review', 'fix', 'repair']);
  assert.strictEqual(result.failureClass, 'story-red');
  assert.strictEqual(t.commands.filter((c) => c.command === 'chk' && !c.base).length, 3, 'check ran after the fix and after its repair');
  assert.ok(!labels(t).includes('ai-verified'));
});

test('verify: a dry run leaves the local story branch where it was', async () => {
  const t = makeVerifyStory({ baseFiles: { 'other.js': 'base' } });
  t.args.dryRun = true;
  t.args.gemini = fakeAgent([writes(NO_FINDINGS)]);
  const before = git(['rev-parse', t.branchName], t.repoPath).trim();
  const result = await runVerifyStage(t.args);
  assert.strictEqual(result.status, 'dry-run', JSON.stringify(result));
  assert.strictEqual(git(['rev-parse', t.branchName], t.repoPath).trim(), before);
  assert.deepStrictEqual(t.trello.calls.map((c) => c[0]), ['claimCard', 'releaseClaim']);

  // A repair round re-runs the merge gate on the uncommitted merge of the first pass.
  const red = makeVerifyStory({ baseFiles: { 'other.js': 'base' }, storyRed: (n) => n === 1 });
  red.args.dryRun = true;
  red.args.gemini = fakeAgent([writes({}), writes(NO_FINDINGS)]);
  const before2 = git(['rev-parse', red.branchName], red.repoPath).trim();
  const result2 = await runVerifyStage(red.args);
  assert.strictEqual(result2.status, 'dry-run', JSON.stringify(result2));
  assert.deepStrictEqual(stagesOf(red.args.gemini), ['repair', 'review']);
  assert.strictEqual(git(['rev-parse', red.branchName], red.repoPath).trim(), before2);
});

test('verify: a conflict in a dry run is reported red without a repair', async () => {
  const t = makeVerifyStory({
    files: { 'README.md': 'x\n', 'src/a.js': 'a0' },
    storyFiles: { 'src/a.js': 'story' },
    baseFiles: { 'src/a.js': 'main' },
  });
  t.args.dryRun = true;
  const before = git(['rev-parse', t.branchName], t.repoPath).trim();
  const result = await runVerifyStage(t.args);
  assert.strictEqual(result.status, 'failed');
  assert.match(result.error, /merge conflict with main in src\/a\.js/);
  assert.strictEqual(t.args.gemini.calls.length, 0);
  assert.strictEqual(git(['rev-parse', t.branchName], t.repoPath).trim(), before);
});

test('verify: the PR body lists protected files and deleted tests the story changed, not the base', async () => {
  const t = makeVerifyStory({
    files: { 'README.md': 'x\n', 'build.config.js': 'v1', 'other.config.js': 'v1', 'test/a.test.js': 't' },
    repo: { protectedPaths: ['*.config.js'] },
    storyFiles: { 'src/a.js': 'story', 'build.config.js': 'story', 'test/a.test.js': null },
    baseFiles: { 'other.config.js': 'v2' },
  });
  t.args.gemini = fakeAgent([writes({ ...NO_FINDINGS, '.define/mr.md': 'Summary' })]);
  let body = null;
  const inner = t.args.gh.execFn;
  t.args.gh.execFn = (bin, args, opts) => {
    if (bin === 'gh' && args[0] === 'pr' && args[1] === 'create') body = fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8');
    return inner(bin, args, opts);
  };
  const result = await runVerifyStage(t.args);
  assert.strictEqual(result.status, 'verified', JSON.stringify(result));
  assert.match(body, /^Summary/);
  assert.match(body, /\nProtected files changed: build\.config\.js(\n|$)/);
  assert.match(body, /\nTest files deleted: test\/a\.test\.js(\n|$)/);
  assert.doesNotMatch(body, /other\.config\.js/);
});

test('verify: no protected line in the PR body when the story changed none', async () => {
  const t = makeVerifyStory({ repo: { protectedPaths: ['*.config.js'] }, files: { 'README.md': 'x\n', 'b.config.js': 'v1' }, baseFiles: { 'b.config.js': 'v2' } });
  t.args.gemini = fakeAgent([writes({ ...NO_FINDINGS, '.define/mr.md': 'Summary' })]);
  let body = null;
  const inner = t.args.gh.execFn;
  t.args.gh.execFn = (bin, args, opts) => {
    if (bin === 'gh' && args[0] === 'pr' && args[1] === 'create') body = fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8');
    return inner(bin, args, opts);
  };
  await runVerifyStage(t.args);
  assert.strictEqual(body, 'Summary');
});

test('verify: findings are fixed even when the gates used both rounds', async () => {
  const t = makeVerifyStory({ storyRed: (n) => n <= 2 });
  const agent = fakeAgent([writes({}), writes({}), writes(ONE_FINDING), writes({ 'src/a.js': 'fixed' })]);
  t.args.gemini = agent;
  const result = await runVerifyStage(t.args);
  assert.deepStrictEqual(stagesOf(agent), ['repair', 'repair', 'review', 'fix']);
  assert.strictEqual(result.status, 'verified', JSON.stringify(result));
  assert.strictEqual(git(['show', `${t.branchName}:src/a.js`], t.originPath), 'fixed');
  assert.match(git(['log', '--format=%s', t.branchName], t.originPath), /fix\(acme-app\): address review findings for #7/);
  assert.strictEqual(t.commands.filter((c) => c.command === 'chk' && !c.base).length, 4, 'three before the review, one after the fix');
});

test('verify: gates run again after the fix with one round of their own', async () => {
  const once = makeVerifyStory({ storyRed: (n) => n === 2 });
  const agent = fakeAgent([writes(ONE_FINDING), writes({ 'src/a.js': 'fixed' }), writes({ 'src/a.js': 'repaired' })]);
  once.args.gemini = agent;
  const ok = await runVerifyStage(once.args);
  assert.deepStrictEqual(stagesOf(agent), ['review', 'fix', 'repair']);
  assert.strictEqual(ok.status, 'verified', JSON.stringify(ok));

  const twice = makeVerifyStory({ storyRed: (n) => n >= 2 });
  const agent2 = fakeAgent([writes(ONE_FINDING), writes({ 'src/a.js': 'fixed' }), writes({ 'src/a.js': 'repaired' })]);
  twice.args.gemini = agent2;
  const red = await runVerifyStage(twice.args);
  assert.deepStrictEqual(stagesOf(agent2), ['review', 'fix', 'repair']);
  assert.strictEqual(red.failureClass, 'story-red');
  assert.ok(labels(twice).includes('ai-verify-failed'));
});

test('verify: a failing gh pr create keeps the work and shows the cause', async () => {
  const t = makeVerifyStory({
    gh: (args) => (args[0] === 'pr' && args[1] === 'create'
      ? { status: 1, stdout: '', stderr: 'GraphQL: No commits between main and sdlc/7-x' }
      : null),
  });
  t.args.gemini = fakeAgent([writes({ ...NO_FINDINGS, '.define/mr.md': 'PR BODY MARKER' })]);
  const result = await runVerifyStage(t.args);
  assert.strictEqual(result.failureClass, 'harness');
  assert.strictEqual(t.ghCalls.filter((a) => a[0] === 'pr' && a[1] === 'create').length, 2, 'tried twice');
  const posted = comments(t);
  assert.strictEqual(posted.length, 1);
  assert.match(posted[0], /No commits between/);
  assert.doesNotMatch(posted[0], /PR BODY MARKER/);
  assert.ok(git(['branch', '--list', t.branchName], t.originPath).trim(), 'origin has the branch');
  assert.ok(!labels(t).includes('ai-verified'));
});

test('verify: a green story opens the PR with the body from mr.md and moves the card', async () => {
  const t = makeVerifyStory();
  t.args.gemini = fakeAgent([writes({ ...NO_FINDINGS, '.define/mr.md': 'Summary of the change' })]);
  let body = null;
  const inner = t.args.gh.execFn;
  t.args.gh.execFn = (bin, args, opts) => {
    if (bin === 'gh' && args[0] === 'pr' && args[1] === 'create') body = fs.readFileSync(args[args.indexOf('--body-file') + 1], 'utf8');
    return inner(bin, args, opts);
  };
  const result = await runVerifyStage(t.args);
  assert.deepStrictEqual(result, { status: 'verified', route: 'route:human', branchName: t.branchName });
  assert.strictEqual(body, 'Summary of the change');
  assert.ok(labels(t).includes('ai-verified'));
  assert.ok(labels(t).includes('route:human'));
  const move = t.trello.calls.find((c) => c[0] === 'moveCardToList');
  assert.strictEqual(move[2], t.config.trello.lists.verified);
  const ready = comments(t).find((c) => c.startsWith('**AI Agent — Ready to Test (#7)**'));
  assert.match(ready, /PR\(s\): https:\/\/github\.example\/acme\/acme-app\/pull\/1/);
  assert.doesNotMatch(ready, /Restored after review/);
  const uploads = t.trello.calls.filter((c) => c[0] === 'uploadAttachment').map((c) => c[2]);
  assert.ok(uploads.includes('evidence-verify-7.md'));
});

test('verify: e2e-all runs with the gate environment before the review', async () => {
  const t = makeVerifyStory({ repo: { e2eCommand: 'e2e' } });
  const order = [];
  t.args.gemini = fakeAgent([async (a) => {
    order.push('review');
    return writes(NO_FINDINGS)(a);
  }]);
  const inner = t.args.runCmd;
  t.args.runCmd = async (command, ...rest) => {
    order.push(command);
    return inner(command, ...rest);
  };
  const result = await runVerifyStage(t.args);
  assert.strictEqual(result.status, 'verified');
  // The stage preflight first checks that git, gh and the agent CLI start (final review F2).
  assert.deepStrictEqual(order, ['git --version', 'gh --version', 'agy --version', 'chk', 'e2e', 'review']);
  const e2e = t.commands.find((c) => c.command === 'e2e');
  const evidenceDir = path.join(t.worktreePath, '.define', 'evidence');
  assert.deepStrictEqual(e2e.env, { CI: '1', SDLC_CARD: '7', SDLC_STORY_SLUG: '7-add-login', SDLC_EVIDENCE_DIR: evidenceDir });
  assert.strictEqual(e2e.timeoutMs, 15 * 60 * 1000);
});

test('verify: with autoMerge each specialist votes read-only on the final tree', async () => {
  const t = makeVerifyStory({ repo: { autoMerge: true }, cardLabels: ['decision:fix'] });
  const vote = (aspect) => writes({ '.define/route.json': JSON.stringify({ aspect, verdict: 'merge' }), 'src/a.js': `changed by ${aspect}` });
  const agent = fakeAgent([writes(NO_FINDINGS), vote('spec'), vote('security'), vote('scope'), vote('ux')]);
  t.args.gemini = agent;
  const result = await runVerifyStage(t.args);
  assert.strictEqual(result.route, 'route:agent', JSON.stringify(result));
  assert.deepStrictEqual(stagesOf(agent), ['review', 'route', 'route', 'route', 'route']);
  assert.strictEqual(git(['show', `${t.branchName}:src/a.js`], t.originPath), 'story');
  const create = t.ghCalls.find((a) => a[0] === 'pr' && a[1] === 'create');
  assert.strictEqual(create[create.indexOf('--label') + 1], 'route:agent');
});

// ---- Deploy ---------------------------------------------------------------------------------

const { runDeployStage, probeHealthChecks } = require('../../tools/sdlc-runner/stages/deploy');

test('probeHealthChecks waits for the app to come up', async () => {
  let n = 0;
  const fetchImpl = async () => ({ ok: ++n >= 3, status: 503 });
  const slept = [];
  const failures = await probeHealthChecks([{ url: 'http://x/health' }], fetchImpl, { timeoutSeconds: 180, intervalSeconds: 10, sleep: async (ms) => slept.push(ms) });
  assert.deepStrictEqual(failures, []);
  assert.deepStrictEqual(slept, [10000, 10000]);
});

test('probeHealthChecks gives up after the timeout', async () => {
  const slept = [];
  const failures = await probeHealthChecks([{ url: 'http://x/health' }], async () => ({ ok: false, status: 503 }), {
    timeoutSeconds: 30, intervalSeconds: 10, sleep: async (ms) => slept.push(ms),
  });
  assert.deepStrictEqual(failures, ['http://x/health returned 503']);
  assert.deepStrictEqual(slept, [10000, 10000, 10000]);
});

test('probeHealthChecks counts a probe that throws as red and tries again', async () => {
  let n = 0;
  const fetchImpl = async () => {
    if (++n === 1) throw new Error('fetch failed');
    return { ok: true, status: 200 };
  };
  const slept = [];
  const failures = await probeHealthChecks(['http://x/health'], fetchImpl, { timeoutSeconds: 180, intervalSeconds: 10, sleep: async (ms) => slept.push(ms) });
  assert.deepStrictEqual(failures, []);
  assert.deepStrictEqual(slept, [10000]);
});

test('probeHealthChecks gives each request a time limit: a URL that never answers is red', async () => {
  const seen = [];
  const hanging = (url, opts) => {
    seen.push(opts && opts.signal);
    return new Promise(() => {});
  };
  const started = Date.now();
  // The limit is 10 seconds, or the remaining healthTimeoutSeconds when that is smaller.
  const failures = await probeHealthChecks(['http://x/health'], hanging, { timeoutSeconds: 1, intervalSeconds: 10, sleep: async () => {} });
  assert.strictEqual(failures.length, 1);
  assert.match(failures[0], /^http:\/\/x\/health error: no answer within 1s/);
  assert.ok(Date.now() - started < 5000, 'the poll loop is not stalled');
  assert.ok(seen[0] && typeof seen[0].aborted === 'boolean', 'the request gets an abort signal');
});

test('probeHealthChecks with timeoutSeconds 0 probes once', async () => {
  const slept = [];
  const failures = await probeHealthChecks(['http://x/health'], async () => {
    throw new Error('fetch failed');
  }, { sleep: async (ms) => slept.push(ms) });
  assert.deepStrictEqual(failures, ['http://x/health error: fetch failed']);
  assert.deepStrictEqual(slept, []);
});

/**
 * A card on real git fixtures, one per key of `repoKeys`, ready for Deploy. `deployCommand`
 * 'deploy.sh {changedRepos}', `rollbackCommand` 'rollback.sh', one health check. Every command run
 * goes to `t.commands` as { command, cwd, env, timeoutMs }; `red` names the commands that fail.
 * `prStates[key]` is the state `gh pr list` reports for that repository (none: no pull request).
 */
function makeDeployStory({
  repoKeys = ['a'], project = {}, prStates = {}, cardLabels = ['release-ready', 'release:approved'],
  red = [], health = async () => ({ ok: true, status: 200 }), dryRun = false,
} = {}) {
  const root = makeTempDir();
  const fixtures = {};
  const repos = {};
  for (const key of repoKeys) {
    fixtures[key] = makeGitFixture();
    repos[key] = { repoPath: fixtures[key].repoPath };
  }
  const configPath = path.join(root, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    worktreeRoot: path.join(root, 'worktrees'),
    logDir: path.join(root, 'logs'),
    releaseRoot: path.join(root, 'releases'),
    branchPrefix: 'sdlc/',
    harnessVersion: 'test',
    runBy: 'tester',
    projects: {
      'acme-app': {
        repos,
        deployRepo: repoKeys[0],
        baseBranch: 'main',
        docsDir: 'docs/stories',
        deployCommand: 'deploy.sh {changedRepos}',
        rollbackCommand: 'rollback.sh',
        healthChecks: [{ url: 'http://staging.invalid/health' }],
        ...project,
      },
    },
  }));
  const config = loadConfig(configPath);
  const card = { id: 'card-7', idShort: 7, name: 'Add login', labels: cardLabels.map((name) => ({ name })) };
  const branchName = getStoryBranch(config, card);
  const commands = [];
  const runCmd = async (command, cwd, timeoutMs, env, logPath) => {
    commands.push({ command, cwd, env, timeoutMs });
    const failed = red.some((r) => command.startsWith(r));
    return { ok: !failed, exitCode: failed ? 1 : 0, stdout: failed ? `${command} said no` : 'done', stderr: '', logPath };
  };
  const ghCalls = [];
  const execFn = (bin, args, opts) => {
    if (bin !== 'gh') return defaultExec(bin, args, opts);
    ghCalls.push({ args, cwd: opts.cwd });
    const key = repoKeys.find((k) => path.resolve(fixtures[k].repoPath) === path.resolve(opts.cwd));
    const state = prStates[key];
    return { status: 0, stdout: state ? JSON.stringify([{ state, number: 1, url: `https://github.example/${key}/pull/1` }]) : '[]', stderr: '' };
  };
  const trello = fakeTrello();
  const state = new RunnerState({ logDir: config.logDir });
  const slept = [];
  const args = {
    card, config, trello, gh: new GitHubClient({ execFn }), gemini: fakeAgent([]), telegram: null, dryRun, state, runCmd,
    fetchImpl: health, sleep: async (ms) => slept.push(ms),
  };
  return { root, fixtures, config, trello, card, branchName, commands, ghCalls, state, args, slept };
}

const deploys = (t) => t.commands.filter((c) => c.command.startsWith('deploy.sh'));

test('release: red deployPreflight blocks and does not deploy', async () => {
  const t = makeDeployStory({ project: { deployPreflight: [{ name: 'registry', command: 'docker login --check' }] }, red: ['docker login'] });
  const result = await runDeployStage(t.args);
  assert.strictEqual(result.status, 'blocked');
  assert.strictEqual(result.failureClass, 'environment');
  assert.ok(labels(t).includes('ai-blocked:env'));
  assert.deepStrictEqual(deploys(t), []);
  assert.match(comments(t)[0], /deploy: registry/);
  assert.strictEqual(t.state.getBlocked(t.card.id).label, 'ai-blocked:env');
  assert.ok(t.trello.calls.some((c) => c[0] === 'releaseClaim' && c[2] === 'release'));
});

test('release: waits while a pull request is open', async () => {
  const t = makeDeployStory({ repoKeys: ['a', 'b'], prStates: { a: 'MERGED', b: 'OPEN' } });
  const result = await runDeployStage(t.args);
  assert.deepStrictEqual(result, { status: 'waiting', reason: 'pull requests not merged: b' });
  assert.deepStrictEqual(labels(t), []);
  assert.deepStrictEqual(deploys(t), []);
  assert.ok(t.trello.calls.some((c) => c[0] === 'releaseClaim' && c[2] === 'release'));
});

test('release: deploys in deployRepo with the changed repositories', async () => {
  const t = makeDeployStory({ repoKeys: ['a', 'b', 'c'], prStates: { a: 'MERGED', b: 'MERGED' } });
  const result = await runDeployStage(t.args);
  assert.strictEqual(result.status, 'released', JSON.stringify(result));
  const runs = deploys(t);
  assert.strictEqual(runs.length, 1);
  assert.strictEqual(runs[0].command, 'deploy.sh a,b');
  assert.strictEqual(runs[0].cwd, t.config.projects['acme-app'].repos.a.repoPath);
  assert.strictEqual(runs[0].env.SDLC_CHANGED_REPOS, 'a,b');
  assert.strictEqual(runs[0].timeoutMs, 30 * 60 * 1000);
  assert.ok(labels(t).includes('released'));
  assert.ok(!labels(t).includes('ai-release-failed'));
  assert.strictEqual(t.trello.calls.find((c) => c[0] === 'moveCardToList')[2], t.config.trello.lists.staging);
});

test('release: a closed pull request is not a changed repository', async () => {
  const t = makeDeployStory({ repoKeys: ['a', 'b'], prStates: { a: 'CLOSED', b: 'MERGED' } });
  const result = await runDeployStage(t.args);
  assert.strictEqual(result.status, 'released', JSON.stringify(result));
  assert.strictEqual(deploys(t)[0].command, 'deploy.sh b');
  assert.strictEqual(deploys(t)[0].env.SDLC_CHANGED_REPOS, 'b');
});

test('release: without any pull request the placeholder is empty and the deploy runs', async () => {
  const t = makeDeployStory();
  const result = await runDeployStage(t.args);
  assert.strictEqual(result.status, 'released', JSON.stringify(result));
  assert.strictEqual(deploys(t)[0].command, 'deploy.sh ');
  assert.strictEqual(deploys(t)[0].env.SDLC_CHANGED_REPOS, '');
});

test('release: clones are fast-forwarded to the base before deploying', async () => {
  const t = makeDeployStory({ prStates: { a: 'MERGED' } });
  const other = path.join(t.root, 'other');
  git(['clone', t.fixtures.a.originPath, other], t.root);
  write(other, 'merged.txt', 'the story\n');
  git(['add', 'merged.txt'], other);
  git(['commit', '-m', 'merge story'], other);
  git(['push', 'origin', 'main'], other);
  git(['checkout', '-b', 'elsewhere'], t.fixtures.a.repoPath);
  let headAtDeploy = null;
  const inner = t.args.runCmd;
  t.args.runCmd = async (command, cwd, ...rest) => {
    if (command.startsWith('deploy.sh')) headAtDeploy = git(['rev-parse', 'HEAD'], cwd).trim();
    return inner(command, cwd, ...rest);
  };
  const result = await runDeployStage(t.args);
  assert.strictEqual(result.status, 'released', JSON.stringify(result));
  const originMain = git(['rev-parse', 'main'], t.fixtures.a.originPath).trim();
  assert.strictEqual(headAtDeploy, originMain);
  assert.strictEqual(git(['rev-parse', 'HEAD'], t.fixtures.a.repoPath).trim(), originMain);
  assert.strictEqual(git(['branch', '--show-current'], t.fixtures.a.repoPath).trim(), 'main');
});

test('release: a clone with local changes is class environment and nothing is deployed or discarded', async () => {
  const t = makeDeployStory({ repoKeys: ['a', 'b'] });
  write(t.fixtures.b.repoPath, 'README.md', 'edited by hand\n');
  const result = await runDeployStage(t.args);
  assert.strictEqual(result.failureClass, 'environment');
  assert.match(result.error, /\bb\b/);
  assert.ok(labels(t).includes('ai-blocked:env'));
  assert.deepStrictEqual(deploys(t), []);
  assert.strictEqual(fs.readFileSync(path.join(t.fixtures.b.repoPath, 'README.md'), 'utf8'), 'edited by hand\n');
});

test('release: health red twice then green inside the timeout is released', async () => {
  let n = 0;
  const t = makeDeployStory({ health: async () => ({ ok: ++n >= 3, status: 503 }) });
  const result = await runDeployStage(t.args);
  assert.strictEqual(result.status, 'released', JSON.stringify(result));
  assert.deepStrictEqual(t.slept, [10000, 10000]);
  assert.ok(!t.commands.some((c) => c.command === 'rollback.sh'));
});

test('release: a red health check after the timeout rolls back in deployRepo', async () => {
  const t = makeDeployStory({
    repoKeys: ['a', 'b'],
    project: { deployRepo: 'b', healthTimeoutSeconds: 20 },
    health: async () => {
      throw new Error('fetch failed');
    },
  });
  const result = await runDeployStage(t.args);
  assert.strictEqual(result.status, 'rolled-back');
  assert.deepStrictEqual(t.slept, [10000, 10000]);
  const rollback = t.commands.find((c) => c.command === 'rollback.sh');
  assert.ok(rollback);
  assert.strictEqual(rollback.cwd, t.config.projects['acme-app'].repos.b.repoPath);
  assert.ok(labels(t).includes('release-failed'));
  assert.ok(labels(t).includes('ai-release-failed'));
  const created = t.trello.calls.filter((c) => c[0] === 'createCard');
  assert.strictEqual(created.length, 1);
  assert.match(created[0][1].name, /Incident: Staging release #7 failed health checks/);
  assert.deepStrictEqual(created[0][1].labels, ['incident', 'project:acme-app']);
});

test('release: a failed deploy command rolls back too', async () => {
  const t = makeDeployStory({ red: ['deploy.sh'] });
  const result = await runDeployStage(t.args);
  assert.strictEqual(result.status, 'rolled-back');
  assert.ok(t.commands.some((c) => c.command === 'rollback.sh'));
  assert.deepStrictEqual(t.slept, [], 'no health check after a failed deploy');
  assert.strictEqual(t.trello.calls.filter((c) => c[0] === 'createCard').length, 1);
});

test('release: a clone whose base is ahead of origin is class environment and nothing is deployed', async () => {
  const t = makeDeployStory({ repoKeys: ['a', 'b'] });
  const r = t.fixtures.b.repoPath;
  write(r, 'local.txt', 'never pushed\n');
  git(['add', 'local.txt'], r);
  git(['commit', '-m', 'local only'], r);
  const head = git(['rev-parse', 'HEAD'], r);
  const result = await runDeployStage(t.args);
  assert.strictEqual(result.failureClass, 'environment', JSON.stringify(result));
  assert.match(result.error, /the clone of b has commits not on origin\/main/);
  assert.ok(labels(t).includes('ai-blocked:env'));
  assert.deepStrictEqual(deploys(t), []);
  assert.strictEqual(git(['rev-parse', 'HEAD'], r), head, 'the local commit is kept');
});

test('release: healthTimeoutSeconds 0 probes once and rolls back', async () => {
  let probes = 0;
  const t = makeDeployStory({
    project: { healthTimeoutSeconds: 0 },
    health: async () => ({ ok: ++probes > 1, status: 503 }),
  });
  const result = await runDeployStage(t.args);
  assert.strictEqual(result.status, 'rolled-back', JSON.stringify(result));
  assert.strictEqual(probes, 1);
  assert.deepStrictEqual(t.slept, []);
  assert.ok(t.commands.some((c) => c.command === 'rollback.sh'));
});

const releaseFailedComments = (t) => comments(t).filter((c) => c.startsWith('**AI Agent — Release failed'));

test('release: a Trello error after a green deploy is not a failed release', async () => {
  const t = makeDeployStory();
  t.trello.failNext('addLabelToCard', new Error('Trello 500'));
  const result = await runDeployStage(t.args);
  assert.strictEqual(result.status, 'released', JSON.stringify(result));
  assert.match(result.cardUpdateFailed, /Trello 500/);
  assert.strictEqual(deploys(t).length, 1);
  assert.ok(!labels(t).includes('ai-release-failed'));
  assert.deepStrictEqual(releaseFailedComments(t), []);
  const posted = comments(t);
  assert.strictEqual(posted.length, 1);
  assert.match(posted[0], /The release went out and all health checks passed/);
  assert.match(posted[0], /label `released`/);
  assert.match(posted[0], new RegExp(`list \`${t.config.trello.lists.staging}\``));
  assert.doesNotMatch(posted[0], /run the release again/i);
});

test('release: with Trello unreachable after a green deploy the report is kept as pending', async () => {
  const t = makeDeployStory();
  t.trello.failNext('addLabelToCard', new Error('ECONNRESET'));
  t.trello.failNext('addComment', new Error('ECONNRESET'));
  const result = await runDeployStage(t.args);
  assert.strictEqual(result.status, 'released', JSON.stringify(result));
  assert.strictEqual(deploys(t).length, 1);
  const pending = t.state.getPendingReports().find((r) => r.cardId === t.card.id);
  assert.ok(pending, JSON.stringify(t.state.getPendingReports()));
  assert.deepStrictEqual(pending.labels, ['released']);
  assert.match(pending.comment, /The release went out and all health checks passed/);
});

test('release: a Trello error after the rollback ran says so and invites nothing again', async () => {
  const t = makeDeployStory({ project: { healthTimeoutSeconds: 0 }, health: async () => ({ ok: false, status: 503 }) });
  t.trello.failNext('createCard', new Error('Trello 500'));
  const result = await runDeployStage(t.args);
  assert.strictEqual(result.status, 'rolled-back', JSON.stringify(result));
  assert.match(result.cardUpdateFailed, /Trello 500/);
  assert.strictEqual(deploys(t).length, 1);
  assert.strictEqual(t.commands.filter((c) => c.command === 'rollback.sh').length, 1);
  assert.deepStrictEqual(releaseFailedComments(t), []);
  const posted = comments(t);
  assert.strictEqual(posted.length, 1);
  assert.match(posted[0], /The rollback already ran/);
  assert.doesNotMatch(posted[0], /run the release again|remove the .* label/i);
});

const APPROVED = ['release-ready', 'release:approved'];
const setCardLabels = (t, names) => {
  t.card.labels = names.map((name) => ({ name }));
};

test('release: a card whose released label failed is not deployed again', async () => {
  const t = makeDeployStory();
  t.trello.failNext('addLabelToCard', new Error('Trello 500'));
  const first = await runDeployStage(t.args);
  assert.strictEqual(first.status, 'released', JSON.stringify(first));
  assert.strictEqual(comments(t).length, 1, 'the comment posted');
  const pending = t.state.getPendingReports().find((r) => r.cardId === t.card.id);
  assert.ok(pending, 'a pending report keeps the label');
  assert.deepStrictEqual(pending.labels, ['released']);
  assert.ok(!pending.comment, 'the posted comment is not posted twice');

  const second = await runDeployStage(t.args);
  assert.deepStrictEqual(second, { status: 'released', alreadyReleased: true });
  assert.strictEqual(deploys(t).length, 1);
  assert.strictEqual(labels(t).filter((l) => l === 'released').length, 2, 'the second call adds the label');
  assert.strictEqual(t.trello.calls.filter((c) => c[0] === 'moveCardToList').length, 1);
  assert.strictEqual(comments(t).length, 1);
  assert.ok(!t.commands.some((c) => c.command !== 'deploy.sh '), 'no preflight or rollback on the second call');
});

test('release: a card that carries the released label is not deployed', async () => {
  const t = makeDeployStory({ cardLabels: [...APPROVED, 'released'] });
  const result = await runDeployStage(t.args);
  assert.notStrictEqual(result.status, 'failed');
  assert.deepStrictEqual(t.commands, []);
  assert.ok(!t.trello.calls.some((c) => c[0] === 'claimCard'));
});

test('release: after a rollback whose labels failed, a second call deploys and rolls back nothing', async () => {
  const t = makeDeployStory({ project: { healthTimeoutSeconds: 0 }, health: async () => ({ ok: false, status: 503 }) });
  t.trello.failNext('addLabelToCard', new Error('Trello 500'));
  const first = await runDeployStage(t.args);
  assert.strictEqual(first.status, 'rolled-back', JSON.stringify(first));
  const second = await runDeployStage(t.args);
  assert.deepStrictEqual(second, { status: 'rolled-back', alreadyRolledBack: true });
  assert.strictEqual(deploys(t).length, 1);
  assert.strictEqual(t.commands.filter((c) => c.command === 'rollback.sh').length, 1);
  const added = labels(t);
  assert.strictEqual(added.filter((l) => l === 'ai-release-failed').length, 1, 'set on the second call');
  assert.strictEqual(added.filter((l) => l === 'release-failed').length, 2, 'failed once, set on the second call');
});

test('release: after a rollback, removing the failure label releases again on purpose', async () => {
  let probes = 0;
  const t = makeDeployStory({ project: { healthTimeoutSeconds: 0 }, health: async () => ({ ok: ++probes > 1, status: 503 }) });
  const first = await runDeployStage(t.args);
  assert.strictEqual(first.status, 'rolled-back', JSON.stringify(first));

  setCardLabels(t, [...APPROVED, 'release-failed', 'ai-release-failed']);
  const blocked = await runDeployStage(t.args);
  assert.strictEqual(blocked.status, 'skipped');
  assert.strictEqual(deploys(t).length, 1);

  setCardLabels(t, APPROVED);
  const again = await runDeployStage(t.args);
  assert.strictEqual(again.status, 'released', JSON.stringify(again));
  assert.strictEqual(deploys(t).length, 2);
});

test('release: a rollback that fails is recorded and announced as a failed rollback, and runs no second time', async () => {
  const t = makeDeployStory({ project: { healthTimeoutSeconds: 0 }, health: async () => ({ ok: false, status: 503 }), red: ['rollback.sh'] });
  const telegram = { notices: [], isConfigured: () => true, notifyHumanGate: async (n) => { telegram.notices.push(n); } };
  t.args.telegram = telegram;
  const first = await runDeployStage(t.args);
  assert.strictEqual(first.status, 'rollback-failed', JSON.stringify(first));
  const record = JSON.parse(fs.readFileSync(path.join(t.config.releaseRoot, 'acme-app', 'cards', `${t.card.id}.json`), 'utf8'));
  assert.strictEqual(record.outcome, 'rollback-failed');
  assert.strictEqual(telegram.notices.length, 1);
  assert.match(telegram.notices[0].title, /Rollback Failed/);
  assert.doesNotMatch(telegram.notices[0].title, /Rolled Back/);
  assert.match(comments(t)[0], /Auto-rollback failed/);

  setCardLabels(t, [...APPROVED, 'release-failed', 'ai-release-failed']);
  const second = await runDeployStage(t.args);
  assert.strictEqual(second.status, 'skipped');
  assert.strictEqual(deploys(t).length, 1);
  assert.strictEqual(t.commands.filter((c) => c.command === 'rollback.sh').length, 1);
});

// ---- a release record left at `deployed` (final review F3) ---------------------------------------

const releaseRecordPath = (t) => path.join(t.config.releaseRoot, 'acme-app', 'cards', `${t.card.id}.json`);
const readReleaseRecord = (t) => JSON.parse(fs.readFileSync(releaseRecordPath(t), 'utf8'));

/** The runner stopped after a green deployCommand, before the health result was written. */
function leaveDeployedRecord(t) {
  fs.mkdirSync(path.dirname(releaseRecordPath(t)), { recursive: true });
  fs.writeFileSync(releaseRecordPath(t), JSON.stringify({ cardId: t.card.id, idShort: 7, outcome: 'deployed', at: '2026-12-16T10:00:00.000Z' }));
}

function fakeTelegram() {
  const notices = [];
  return {
    notices,
    isConfigured: () => true,
    notifyHumanGate: async (n) => { notices.push(n); },
    sendMessage: async (text) => { notices.push({ text }); },
  };
}

test('release: a deployed record with no health result is reported once and deploys nothing', async () => {
  const t = makeDeployStory();
  leaveDeployedRecord(t);
  t.args.telegram = fakeTelegram();
  const first = await runDeployStage(t.args);
  assert.strictEqual(first.status, 'skipped', JSON.stringify(first));
  assert.deepStrictEqual(t.commands, [], 'no deploy, no rollback, no preflight');
  assert.deepStrictEqual(labels(t), ['ai-release-failed']);
  assert.strictEqual(comments(t).length, 1);
  assert.match(comments(t)[0], /deployed, health result unknown: check staging/);
  assert.strictEqual(t.args.telegram.notices.length, 1);
  assert.match(t.args.telegram.notices[0].title, /health result unknown/i);
  assert.strictEqual(readReleaseRecord(t).failureLabelSeen, true);
  assert.strictEqual(readReleaseRecord(t).outcome, 'deployed');

  // The label is on the card now: nothing more is said or done.
  setCardLabels(t, [...APPROVED, 'ai-release-failed']);
  const second = await runDeployStage(t.args);
  assert.strictEqual(second.status, 'skipped');
  assert.strictEqual(comments(t).length, 1);
  assert.strictEqual(labels(t).length, 1);
  assert.strictEqual(t.args.telegram.notices.length, 1);
  assert.deepStrictEqual(t.commands, []);
});

test('release: a deployed record whose notice Trello refuses goes to the pending report', async () => {
  const t = makeDeployStory();
  leaveDeployedRecord(t);
  t.args.telegram = fakeTelegram();
  t.trello.failNext('addLabelToCard', new Error('Trello 500'));
  const result = await runDeployStage(t.args);
  assert.strictEqual(result.status, 'skipped', JSON.stringify(result));
  assert.match(result.cardUpdateFailed, /Trello 500/);
  const pending = t.state.getPendingReports().find((r) => r.cardId === t.card.id);
  assert.ok(pending, JSON.stringify(t.state.getPendingReports()));
  assert.deepStrictEqual(pending.labels, ['ai-release-failed']);
  assert.match(pending.comment, /deployed, health result unknown: check staging/);
  assert.strictEqual(t.args.telegram.notices.length, 1, 'Telegram does not depend on Trello');
  assert.notStrictEqual(readReleaseRecord(t).failureLabelSeen, true, 'the label has not reached the card yet');
  assert.deepStrictEqual(t.commands, []);
});

test('release: after a deployed record was reported, removing ai-release-failed releases again', async () => {
  const t = makeDeployStory();
  leaveDeployedRecord(t);
  await runDeployStage(t.args);
  assert.deepStrictEqual(deploys(t), []);

  setCardLabels(t, APPROVED);
  const again = await runDeployStage(t.args);
  assert.strictEqual(again.status, 'released', JSON.stringify(again));
  assert.strictEqual(deploys(t).length, 1);
});

test('release: dryRun on a deployed record says nothing and writes nothing', async () => {
  const t = makeDeployStory({ dryRun: true });
  leaveDeployedRecord(t);
  const result = await runDeployStage(t.args);
  assert.strictEqual(result.status, 'skipped');
  assert.deepStrictEqual(t.trello.calls, []);
  assert.strictEqual(readReleaseRecord(t).failureLabelSeen, undefined);
});

test('release: dryRun writes no release record', async () => {
  const t = makeDeployStory({ dryRun: true });
  await runDeployStage(t.args);
  assert.ok(!fs.existsSync(t.config.releaseRoot));
  t.args.dryRun = false;
  const real = await runDeployStage(t.args);
  assert.strictEqual(real.status, 'released', JSON.stringify(real));
  assert.strictEqual(deploys(t).length, 1);
});

test('release: dryRun deploys nothing and writes nothing', async () => {
  const t = makeDeployStory({ dryRun: true });
  const before = git(['rev-parse', 'HEAD'], t.fixtures.a.repoPath);
  const result = await runDeployStage(t.args);
  assert.strictEqual(result.status, 'dry-run');
  assert.deepStrictEqual(deploys(t), []);
  assert.deepStrictEqual(labels(t), []);
  assert.deepStrictEqual(comments(t), []);
  assert.strictEqual(git(['rev-parse', 'HEAD'], t.fixtures.a.repoPath), before);
});

/** Push the story branch with `storyFiles` in `key`, then move origin/main on with `baseFiles`. */
function seedDeployStory(t, key, storyFiles, baseFiles = null) {
  const r = t.fixtures[key].repoPath;
  git(['checkout', '-b', t.branchName], r);
  for (const [rel, content] of Object.entries(storyFiles)) write(r, rel, content);
  git(['add', '-A'], r);
  git(['commit', '-m', 'story'], r);
  git(['push', 'origin', t.branchName], r);
  git(['checkout', 'main'], r);
  if (baseFiles) {
    for (const [rel, content] of Object.entries(baseFiles)) write(r, rel, content);
    git(['add', '-A'], r);
    git(['commit', '-m', 'base moved on'], r);
    git(['push', 'origin', 'main'], r);
  }
}

test('prepare: runs on the story branch over every repository', async () => {
  const t = makeDeployStory({ repoKeys: ['a', 'b'], cardLabels: [] });
  seedDeployStory(t, 'a', { 'src/story.js': 'story' }, { 'src/base.js': 'base' });
  const storyTip = git(['rev-parse', t.branchName], t.fixtures.a.originPath);
  let seen = null;
  t.args.gemini = fakeAgent([async (a) => {
    seen = {
      story: read(a.worktreePath, 'a/src/story.js'),
      base: read(a.worktreePath, 'a/src/base.js'),
      b: read(a.worktreePath, 'b/README.md') !== null,
    };
    write(a.worktreePath, 'a/src/story.js', 'changed by the agent');
    return writes({ '.define/release-notes.md': 'Login for everyone.' })(a);
  }]);
  const result = await runDeployStage(t.args);
  assert.deepStrictEqual(result, { status: 'release-ready' });
  assert.deepStrictEqual(seen, { story: 'story', base: 'base', b: true });
  assert.deepStrictEqual(t.args.gemini.calls.map((c) => c.stage), ['deploy']);
  assert.ok(labels(t).includes('release-ready'));
  const ready = comments(t).find((c) => c.startsWith('**AI Agent — Staging Release Ready (#7)**'));
  assert.match(ready, /Login for everyone\./);
  assert.doesNotMatch(ready, /Not merged with the base/);
  assert.strictEqual(git(['rev-parse', t.branchName], t.fixtures.a.originPath), storyTip, 'nothing pushed');
  assert.ok(t.trello.calls.some((c) => c[0] === 'releaseClaim' && c[2] === 'deploy'));
  assert.deepStrictEqual(deploys(t), []);
});

test('prepare: a repository whose base conflicts is skipped, aborted and named', async () => {
  const t = makeDeployStory({ cardLabels: [] });
  seedDeployStory(t, 'a', { 'README.md': 'story\n' }, { 'README.md': 'base\n' });
  let seen = null;
  t.args.gemini = fakeAgent([async (a) => {
    seen = {
      readme: read(a.worktreePath, 'a/README.md').trim(),
      merging: fs.existsSync(path.join(t.fixtures.a.repoPath, '.git', 'worktrees', 'a', 'MERGE_HEAD')),
    };
    return writes({ '.define/release-notes.md': 'Notes.' })(a);
  }]);
  const result = await runDeployStage(t.args);
  assert.deepStrictEqual(result, { status: 'release-ready' });
  assert.deepStrictEqual(seen, { readme: 'story', merging: false });
  const ready = comments(t).find((c) => c.startsWith('**AI Agent — Staging Release Ready (#7)**'));
  assert.match(ready, /Not merged with the base for these notes \(conflict\): a/);
});

test('release: without release:approved nothing runs', async () => {
  const t = makeDeployStory({ cardLabels: ['release-ready'] });
  const result = await runDeployStage(t.args);
  assert.strictEqual(result.status, 'waiting');
  assert.deepStrictEqual(t.commands, []);
  assert.deepStrictEqual(t.trello.calls, []);
});

// ---- Operate and Learn ---------------------------------------------------------------------

const { runOperateStage } = require('../../tools/sdlc-runner/stages/operate');
const { runLearnStage } = require('../../tools/sdlc-runner/stages/learn');
const { appendCardEvent } = require('../../tools/sdlc-runner/lib/events');

test('operate: changes made during diagnosis are restored', async () => {
  const t = makeStory();
  t.card.labels = [{ name: 'defect' }];
  const agent = fakeAgent([writes({
    'README.md': 'changed\n',
    'scratch.txt': 'x\n',
    '.define/comment.md': '**AI Agent — Diagnosis (#7)**\n\nRoot cause: X.',
  })]);
  t.args.gemini = agent;
  const result = await runOperateStage(t.args);
  assert.deepStrictEqual(result, { status: 'diagnosed' });
  assert.ok(!labels(t).includes('ai-operate-failed'));
  assert.ok(labels(t).includes('ai-diagnosed'));
  const posted = comments(t);
  assert.strictEqual(posted.length, 1);
  assert.ok(posted[0].startsWith('**AI Agent — Diagnosis (#7)**\n\nRoot cause: X.'));
  assert.match(posted[0], /Restored after diagnosis: .*README\.md/);
  assert.match(posted[0], /scratch\.txt/);
  assert.strictEqual(agent.calls[0].stage, 'operate');
  assert.ok(!git(['ls-remote', '--heads', 'origin'], t.repoPath).includes('operate-7'), 'nothing pushed');
});

test('operate: a failing agent is reported by the engine with ai-operate-failed', async () => {
  const t = makeStory();
  t.card.labels = [{ name: 'incident' }];
  t.args.gemini = fakeAgent([async () => ({ exitCode: 1, timedOut: false }), async () => ({ exitCode: 1, timedOut: false })]);
  const result = await runOperateStage(t.args);
  assert.strictEqual(result.status, 'failed');
  assert.strictEqual(result.failureClass, 'agent');
  assert.ok(labels(t).includes('ai-operate-failed'));
  assert.ok(!labels(t).includes('ai-diagnosed'));
  assert.match(comments(t)[0], /^\*\*AI Agent — Operate failed \(#7\): agent\*\*/);
});

test('operate: a recorded decision is handled without an agent or a claim', async () => {
  const t = makeStory();
  t.card.labels = [{ name: 'defect' }, { name: 'decision:fix' }];
  const result = await runOperateStage(t.args);
  assert.deepStrictEqual(result, { status: 'routed-to-idea' });
  assert.deepStrictEqual(labels(t), ['ai-decision-recorded', 'idea']);
  assert.ok(!t.trello.calls.some((c) => c[0] === 'claimCard'));
  assert.strictEqual(t.agent.calls.length, 0);
});

/** A Learn run on a harness repository of its own; pull requests are recorded in `t.prs`. */
function makeLearn() {
  const t = makeStory();
  t.harness = makeGitFixture({ files: { 'GEMINI.md': '# Rules\n' } });
  t.prs = [];
  t.args.gh.ensurePullRequest = (args) => {
    t.prs.push(args);
    return { url: 'https://example.invalid/pr/1', state: 'OPEN' };
  };
  t.args.harnessRepo = t.harness.repoPath;
  return t;
}

test('learn: receives the card history', async () => {
  const t = makeLearn();
  appendCardEvent(t.config.logDir, 7, { stage: 'build', name: 'check', result: 'red' });
  appendCardEvent(t.config.logDir, 7, { stage: 'build', name: 'outcome', result: 'failed:story-red' });
  let history = null;
  t.args.gemini = fakeAgent([async ({ worktreePath }) => {
    history = JSON.parse(read(worktreePath, '.define/history.json'));
    return { exitCode: 0, timedOut: false };
  }]);
  const result = await runLearnStage(t.args);
  assert.deepStrictEqual(result, { status: 'learned', change: 'none' });
  assert.deepStrictEqual(history.slice(0, 2).map((e) => [e.stage, e.name, e.result]), [
    ['build', 'check', 'red'],
    ['build', 'outcome', 'failed:story-red'],
  ]);
  assert.ok(labels(t).includes('ai-learned'));
  assert.deepStrictEqual(t.prs, []);
});

test('learn: a proposed change is committed, pushed and opened as a harness pull request', async () => {
  const t = makeLearn();
  t.args.gemini = fakeAgent([writes({
    'rules/keep-tests.md': '# Keep tests\n',
    '.define/result.json': '{"change":"proposed","title":"Keep tests"}',
    '.define/mr.md': 'Why: tests were removed twice.',
    '.define/comment.md': '**AI Agent — Learn (#7)**\n\nProposed a rule.',
  })]);
  const result = await runLearnStage(t.args);
  assert.deepStrictEqual(result, { status: 'learned', change: 'proposed' });
  const tree = git(['ls-tree', '-r', '--name-only', 'harness/learn-7'], t.harness.originPath);
  assert.ok(tree.includes('rules/keep-tests.md'));
  assert.strictEqual(t.prs.length, 1);
  assert.strictEqual(t.prs[0].branchName, 'harness/learn-7');
  assert.strictEqual(t.prs[0].baseBranch, 'main');
  assert.strictEqual(t.prs[0].title, 'Keep tests');
  assert.strictEqual(t.prs[0].body, 'Why: tests were removed twice.');
  assert.deepStrictEqual(t.prs[0].labels, ['harness']);
  assert.deepStrictEqual(comments(t), ['**AI Agent — Learn (#7)**\n\nProposed a rule.']);
});

test('learn: a leftover local branch with nothing of its own starts from the current base', async () => {
  const t = makeLearn();
  const repo = t.harness.repoPath;
  git(['branch', 'harness/learn-7'], repo);
  write(repo, 'fresh.md', 'new on main\n');
  git(['add', '-A'], repo);
  git(['commit', '-m', 'main moved on'], repo);
  git(['push', 'origin', 'main'], repo);
  let seen = null;
  t.args.gemini = fakeAgent([async ({ worktreePath }) => {
    seen = fs.existsSync(path.join(worktreePath, 'fresh.md'));
    return { exitCode: 0, timedOut: false };
  }]);
  const result = await runLearnStage(t.args);
  assert.strictEqual(result.status, 'learned');
  assert.strictEqual(seen, true);
});

test('learn: a leftover local branch with unpushed work keeps it and merges the base in', async () => {
  const t = makeLearn();
  const repo = t.harness.repoPath;
  git(['checkout', '-b', 'harness/learn-7'], repo);
  write(repo, 'rules/old.md', 'unpushed lesson\n');
  git(['add', '-A'], repo);
  git(['commit', '-m', 'unpushed lesson'], repo);
  git(['checkout', 'main'], repo);
  write(repo, 'fresh.md', 'new on main\n');
  git(['add', '-A'], repo);
  git(['commit', '-m', 'main moved on'], repo);
  git(['push', 'origin', 'main'], repo);
  let seen = null;
  t.args.gemini = fakeAgent([async ({ worktreePath }) => {
    seen = ['rules/old.md', 'fresh.md'].map((f) => fs.existsSync(path.join(worktreePath, f)));
    return writes({ 'rules/new.md': 'lesson\n', '.define/result.json': '{"change":"proposed","title":"New"}' })({ worktreePath });
  }]);
  const result = await runLearnStage(t.args);
  assert.strictEqual(result.status, 'learned');
  assert.deepStrictEqual(seen, [true, true]);
  assert.match(git(['log', '--format=%s', 'harness/learn-7'], repo), /unpushed lesson/);
  const merge = git(['log', '--merges', '-1', '--format=%B', 'harness/learn-7'], repo);
  assert.match(merge, /^merge\(harness\): main into harness\/learn-7 for #7/);
  assert.match(merge, /Harness-Version: test/);
});

test('learn: a dry run leaves the local harness branch where it was', async () => {
  const t = makeLearn();
  const repo = t.harness.repoPath;
  git(['checkout', '-b', 'harness/learn-7'], repo);
  write(repo, 'rules/old.md', 'unpushed lesson\n');
  git(['add', '-A'], repo);
  git(['commit', '-m', 'unpushed lesson'], repo);
  git(['checkout', 'main'], repo);
  write(repo, 'fresh.md', 'new on main\n');
  git(['add', '-A'], repo);
  git(['commit', '-m', 'main moved on'], repo);
  git(['push', 'origin', 'main'], repo);
  const before = git(['rev-parse', 'harness/learn-7'], repo);
  let seen = null;
  t.args.dryRun = true;
  t.args.gemini = fakeAgent([async ({ worktreePath }) => {
    seen = fs.existsSync(path.join(worktreePath, 'fresh.md'));
    return { exitCode: 0, timedOut: false };
  }]);
  const result = await runLearnStage(t.args);
  assert.strictEqual(result.status, 'dry-run');
  assert.strictEqual(seen, true);
  assert.strictEqual(git(['rev-parse', 'harness/learn-7'], repo), before);
  assert.deepStrictEqual(t.trello.calls.filter((c) => !['getCardComments', 'claimCard', 'releaseClaim'].includes(c[0])), []);
});

test('learn: nothing is committed or pushed when the result is not proposed, files changed or not', async () => {
  const t = makeLearn();
  t.args.gemini = fakeAgent([writes({
    'rules/draft.md': 'not proposed\n',
    '.define/result.json': '{"change":"none"}',
  })]);
  const result = await runLearnStage(t.args);
  assert.deepStrictEqual(result, { status: 'learned', change: 'none' });
  assert.ok(!git(['ls-remote', '--heads', 'origin'], t.harness.repoPath).includes('harness/learn-7'), 'no branch pushed');
  const ahead = git(['rev-list', '--count', 'origin/main..harness/learn-7'], t.harness.repoPath).trim();
  assert.strictEqual(ahead, '0', 'nothing committed on the local branch');
  assert.deepStrictEqual(t.prs, []);
  assert.ok(labels(t).includes('ai-learned'));
});

test('learn: the harness branch starts from origin/main, not from a local main ahead of it', async () => {
  const t = makeLearn();
  const repo = t.harness.repoPath;
  write(repo, 'local-only.md', 'never pushed\n');
  git(['add', '-A'], repo);
  git(['commit', '-m', 'local only'], repo);
  let seen = null;
  t.args.gemini = fakeAgent([async ({ worktreePath }) => {
    seen = fs.existsSync(path.join(worktreePath, 'local-only.md'));
    return writes({ 'rules/new.md': 'lesson\n', '.define/result.json': '{"change":"proposed","title":"New"}' })({ worktreePath });
  }]);
  const result = await runLearnStage(t.args);
  assert.deepStrictEqual(result, { status: 'learned', change: 'proposed' });
  assert.strictEqual(seen, false);
  const tree = git(['ls-tree', '-r', '--name-only', 'harness/learn-7'], t.harness.originPath);
  assert.ok(tree.includes('rules/new.md'));
  assert.ok(!tree.includes('local-only.md'));
  assert.strictEqual(git(['log', '--format=%s', 'main..harness/learn-7'], t.harness.originPath).trim(), 'chore(harness): lesson from #7');
  assert.strictEqual(t.prs.length, 1);
});

test('learn: a failing run pushes nothing', async () => {
  const t = makeLearn();
  t.args.gemini = fakeAgent([
    async ({ worktreePath }) => {
      await writes({ 'rules/half.md': 'half a lesson\n' })({ worktreePath });
      return { exitCode: 1, timedOut: false };
    },
    async () => ({ exitCode: 1, timedOut: false }),
  ]);
  const result = await runLearnStage(t.args);
  assert.strictEqual(result.status, 'failed');
  assert.strictEqual(result.failureClass, 'agent');
  assert.ok(labels(t).includes('ai-learn-failed'));
  assert.ok(!git(['ls-remote', '--heads', 'origin'], t.harness.repoPath).includes('harness/learn-7'), 'no branch pushed');
  assert.deepStrictEqual(t.prs, []);
});

test('operate: a leftover local branch on an old base diagnoses the current base', async () => {
  const t = makeStory();
  t.card.labels = [{ name: 'defect' }];
  git(['branch', 'operate-7'], t.repoPath);
  write(t.repoPath, 'fresh.md', 'only on the current base\n');
  git(['add', '-A'], t.repoPath);
  git(['commit', '-m', 'base moved on'], t.repoPath);
  git(['push', 'origin', 'main'], t.repoPath);
  let seen = null;
  t.args.gemini = fakeAgent([async ({ worktreePath }) => {
    seen = fs.existsSync(path.join(worktreePath, 'fresh.md'));
    return { exitCode: 0, timedOut: false };
  }]);
  const result = await runOperateStage(t.args);
  assert.deepStrictEqual(result, { status: 'diagnosed' });
  assert.strictEqual(seen, true);
});

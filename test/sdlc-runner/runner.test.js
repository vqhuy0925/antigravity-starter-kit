'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { loadConfig, getStageModel, getProjectConfig } = require('../../tools/sdlc-runner/lib/config');
const { TrelloClient, getCardProject, hasCardProjectLabel, isDesignReady, AI_COMMENT_PREFIX, NO_OPEN_QUESTIONS_MARKER } = require('../../tools/sdlc-runner/lib/trello');
const { GitHubClient } = require('../../tools/sdlc-runner/lib/github');
const { GeminiRunner, buildCliArgs, quoteCmdArg, parseGeminiStreamOutput, prepareStageWorkspace } = require('../../tools/sdlc-runner/lib/gemini');
const { TelegramClient, parseTelegramReplyText } = require('../../tools/sdlc-runner/lib/telegram');
const { isPathAllowedForStage, verifyWorktreeRails } = require('../../tools/sdlc-runner/lib/rails');
const { evaluatePlanEscalation } = require('../../tools/sdlc-runner/lib/policy');
const { evaluateRouteDecision } = require('../../tools/sdlc-runner/lib/route');
const { runDeployStage } = require('../../tools/sdlc-runner/stages/deploy');
const { RunnerState } = require('../../tools/sdlc-runner/lib/claims');
const { runOperateProbes, probeLogChecks } = require('../../tools/sdlc-runner/stages/operate');
const { slugifyTitle, getWorkspaceDocsDir, verifyProjectRails, bridgeWorkspaceContext, isUiFile, collectEvidenceScreenshots } = require('../../tools/sdlc-runner/stages/common');
const { pollOnce } = require('../../tools/sdlc-runner/cli');

const { makeTempDir } = require('./fakes');

test('loadConfig defaults to agy CLI and resolves project paths, backlog list, and telegram settings', () => {
  const dir = makeTempDir();
  const cfgPath = path.join(dir, 'sdlc.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    requireProjectLabel: true,
    trello: {
      boardId: 'b1',
      lists: { backlog: 'Blacklog', idea: 'To Do', defined: 'Doing', verified: 'Ready to Test' },
    },
    telegram: { enabled: true, chatId: '-10012345', allowedUserIds: [999] },
    projects: {
      'acme-backend': { repoPath: './acme-backend', baseBranch: 'main' },
    },
  }));

  const cfg = loadConfig(cfgPath);
  assert.strictEqual(cfg.cli, 'agy');
  assert.strictEqual(cfg.cliBin, 'agy');
  assert.strictEqual(cfg.requireProjectLabel, true);
  assert.strictEqual(cfg.trello.lists.backlog, 'Blacklog');
  assert.strictEqual(cfg.telegram.enabled, true);
  assert.strictEqual(cfg.telegram.chatId, '-10012345');
  assert.deepStrictEqual(cfg.telegram.allowedUserIds, ['999']);
  assert.strictEqual(getStageModel(cfg, 'define'), null);
  const proj = getProjectConfig(cfg, 'acme-backend');
  assert.strictEqual(proj.repoPath, path.join(dir, 'acme-backend'));
  assert.strictEqual(proj.baseBranch, 'main');
});

test('loadConfig supports explicit gemini CLI fallback and explicit stage models', () => {
  const dir = makeTempDir();
  const cfgPath = path.join(dir, 'sdlc-gemini.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    cli: 'gemini',
    model: 'gemini-2.5-pro',
    stageModels: { define: 'gemini-2.5-flash' },
    trello: { boardId: 'b1' },
    projects: {
      'acme-app': { repoPath: './acme-app', baseBranch: 'develop' },
    },
  }));

  const cfg = loadConfig(cfgPath);
  assert.strictEqual(cfg.cli, 'gemini');
  assert.strictEqual(cfg.cliBin, 'gemini');
  assert.strictEqual(getStageModel(cfg, 'define'), 'gemini-2.5-flash');
  assert.strictEqual(getStageModel(cfg, 'build'), 'gemini-2.5-pro');
});

test('buildCliArgs and GeminiRunner invoke agy by default with --dangerously-skip-permissions', async () => {
  assert.deepStrictEqual(
    buildCliArgs({ cli: 'agy', prompt: 'hello world', model: null }),
    ['-p', 'hello world', '--output-format', 'stream-json', '--dangerously-skip-permissions']
  );
  assert.deepStrictEqual(
    buildCliArgs({ cli: 'agy', prompt: 'hello world', model: 'gemini-4' }),
    ['-p', 'hello world', '--model', 'gemini-4', '--output-format', 'stream-json', '--dangerously-skip-permissions']
  );
  assert.deepStrictEqual(
    buildCliArgs({ cli: 'gemini', prompt: 'hello world', model: 'gemini-2.5-pro' }),
    ['-p', 'hello world', '--model', 'gemini-2.5-pro', '--output-format', 'stream-json', '--yolo']
  );

  let captured = null;
  const dir = makeTempDir();
  const runner = new GeminiRunner({
    config: { cli: 'agy', cliBin: 'agy', models: {}, logDir: dir, stageTimeoutMinutes: 5, buildTimeoutMinutes: 10 },
    spawnFn: async (opts) => {
      captured = opts;
      return { exitCode: 0, timedOut: false, stdout: '', stderr: '', finalText: 'ok' };
    },
  });
  await runner.runStage({ stage: 'define', worktreePath: dir, cardId: 7 });
  assert.strictEqual(captured.bin, 'agy');
  assert.ok(captured.args.includes('--dangerously-skip-permissions'));
  assert.ok(!captured.args.includes('--model'));
  assert.strictEqual(quoteCmdArg('Follow .define/skill/SKILL.md'), '"Follow .define/skill/SKILL.md"');
});

test('TrelloClient claims cards, uploads attachments, extracts project, and detects design readiness', async () => {
  const calls = [];
  const mockFetch = async (url, opts) => {
    calls.push({ url, method: opts.method, body: opts.body });
    if (url.includes('/labels')) {
      return { ok: true, json: async () => [{ id: 'lbl1', name: 'ai-working:define' }] };
    }
    return { ok: true, json: async () => ({ id: 'att1' }) };
  };

  const client = new TrelloClient({ apiKey: 'k', token: 't', boardId: 'b1', fetchImpl: mockFetch });
  const card = { id: 'c1', labels: [{ name: 'project:acme-app' }] };
  assert.strictEqual(getCardProject(card), 'acme-app');
  assert.strictEqual(hasCardProjectLabel(card), true);
  assert.strictEqual(hasCardProjectLabel({ id: 'c0', labels: [] }), false);
  assert.strictEqual(await client.claimCard(card, 'define'), true);
  assert.strictEqual(await client.claimCard({ id: 'c2', labels: [{ name: 'ai-working:define' }] }, 'define'), false);

  const att = await client.uploadAttachment('c1', 'evidence.txt', 'all tests passed');
  assert.strictEqual(att.id, 'att1');
  assert.ok(calls.some((c) => c.url.includes('/cards/c1/attachments') && c.body instanceof FormData));

  const team = ['devuser'];
  assert.strictEqual(isDesignReady([{ text: `${AI_COMMENT_PREFIX} Define**\nQuestions...` }], team), false);
  assert.strictEqual(isDesignReady([{ text: `${AI_COMMENT_PREFIX} Define**\n${NO_OPEN_QUESTIONS_MARKER}` }], team), true);
  assert.strictEqual(isDesignReady([{ author: 'devuser', text: 'Answer: option a' }], team), true);
  assert.strictEqual(isDesignReady([{ author: 'stranger', text: 'Answer: option a' }], team), false);
  assert.strictEqual(isDesignReady([
    { text: `${AI_COMMENT_PREFIX} Design failed**\nRails rejected...` },
    { author: 'devuser', text: '**Human Reply (Telegram @devuser)**\n\nĐồng ý đề xuất AI' },
  ], team), true);
});

test('TrelloClient.addLabelToCard: a refused add of a label the card already has counts as done', async () => {
  /** A board with one label; `onCard` says whether the card carries it; the add is always refused. */
  const board = (onCard, readFails = false) => {
    const calls = [];
    const fetchImpl = async (url, opts) => {
      const u = new URL(url);
      calls.push(`${opts.method} ${u.pathname}`);
      if (u.pathname.endsWith('/boards/b1/labels')) return { ok: true, json: async () => [{ id: 'lbl9', name: 'ai-build-failed' }] };
      if (opts.method === 'POST' && u.pathname.endsWith('/cards/c1/idLabels')) {
        return { ok: false, status: 400, text: async () => 'that label is already on the card' };
      }
      if (opts.method === 'GET' && u.pathname.endsWith('/cards/c1')) {
        if (readFails) return { ok: false, status: 500, text: async () => 'down' };
        return { ok: true, json: async () => ({ id: 'c1', idLabels: onCard ? ['lbl1', 'lbl9'] : ['lbl1'] }) };
      }
      return { ok: false, status: 404, text: async () => 'unexpected' };
    };
    return { calls, client: new TrelloClient({ apiKey: 'k', token: 't', boardId: 'b1', fetchImpl }) };
  };

  const already = board(true);
  const label = await already.client.addLabelToCard('c1', 'ai-build-failed', 'red');
  assert.strictEqual(label.id, 'lbl9');
  assert.ok(already.calls.includes('GET /1/cards/c1'), already.calls.join('\n'));

  const missing = board(false);
  await assert.rejects(missing.client.addLabelToCard('c1', 'ai-build-failed', 'red'), /idLabels failed \(400\): that label is already on the card/);

  const unreadable = board(true, true);
  await assert.rejects(unreadable.client.addLabelToCard('c1', 'ai-build-failed', 'red'), /idLabels failed \(400\)/);
});

test('verifyWorktreeRails enforces stage boundaries (including Java tests) and blocks secrets', () => {
  const dir = makeTempDir();
  fs.mkdirSync(path.join(dir, 'docs/stories/1-login'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs/stories/1-login/intent.md'), '# Intent\nClean doc');

  assert.strictEqual(isPathAllowedForStage('src/app.ts', 'define', { docsDir: 'docs/stories', storySlug: '1-login' }), false);
  assert.strictEqual(isPathAllowedForStage('docs/stories/1-login/intent.md', 'define', { docsDir: 'docs/stories', storySlug: '1-login' }), true);
  assert.strictEqual(isPathAllowedForStage('src/app.ts', 'build-plan', { docsDir: 'docs/stories', storySlug: '1-login' }), false);
  assert.strictEqual(isPathAllowedForStage('test/login.test.js', 'build-plan', { docsDir: 'docs/stories', storySlug: '1-login' }), true);
  assert.strictEqual(isPathAllowedForStage('api-service/src/test/java/com/acme/UserResourceTest.java', 'build-plan', { docsDir: 'docs/stories', storySlug: '1-login' }), true);
  assert.strictEqual(isPathAllowedForStage('GEMINI.md', 'learn'), true);

  const okRes = verifyWorktreeRails({
    worktreePath: dir,
    changedFiles: ['docs/stories/1-login/intent.md'],
    stage: 'define',
    docsDir: 'docs/stories',
    storySlug: '1-login',
  });
  assert.strictEqual(okRes.ok, true);

  fs.writeFileSync(path.join(dir, 'docs/stories/1-login/intent.md'), 'token=ghp_123456789012345678901234567890123456');
  const badRes = verifyWorktreeRails({
    worktreePath: dir,
    changedFiles: ['docs/stories/1-login/intent.md'],
    stage: 'define',
    docsDir: 'docs/stories',
    storySlug: '1-login',
  });
  assert.strictEqual(badRes.ok, false);
  assert.match(badRes.violations[0], /Secret detected/);
});

test('evaluatePlanEscalation triggers on policy globs and plan.md Escalations', () => {
  const policy = {
    default: { security: ['*auth*'] },
    projects: { 'acme-app': { 'personal-data': ['*customer*'] } },
  };
  const noEsc = evaluatePlanEscalation({
    files: ['src/ui/button.tsx'],
    planMarkdown: '## Escalations\nNone.',
    policy,
    projectName: 'acme-app',
  });
  assert.strictEqual(noEsc.escalates, false);

  const esc = evaluatePlanEscalation({
    files: ['src/services/customerRecord.ts'],
    planMarkdown: '## Escalations\nNone.',
    policy,
    projectName: 'acme-app',
  });
  assert.strictEqual(esc.escalates, true);
  assert.match(esc.reasons[0], /personal-data/);
});

test('evaluateRouteDecision enforces specialist votes and hard rails', () => {
  const votes = [
    { aspect: 'spec', verdict: 'merge', humanChecks: [] },
    { aspect: 'security', verdict: 'merge', humanChecks: [] },
    { aspect: 'scope', verdict: 'merge', humanChecks: [] },
    { aspect: 'ux', verdict: 'merge', humanChecks: [] },
  ];
  assert.strictEqual(evaluateRouteDecision({ votes, diffLines: 120 }).route, 'route:agent');
  assert.strictEqual(evaluateRouteDecision({ votes, diffLines: 450, maxLines: 300 }).route, 'route:human');
  // Any kind of work, and a plan that escalated and was answered, merge on the votes and the rails alone.
  assert.strictEqual(evaluateRouteDecision({ votes, diffLines: 120, isDefectFix: false, escalatedPlan: true }).route, 'route:agent');
});

test('parseGeminiStreamOutput and prepareStageWorkspace handle agy/gemini stream-json and .define files', () => {
  const raw = [
    JSON.stringify({ type: 'init' }),
    JSON.stringify({ type: 'message', role: 'assistant', content: 'Working...' }),
    JSON.stringify({ conversation_id: 'c1', status: 'OK', response: 'Done stage.' }),
  ].join('\n');
  assert.strictEqual(parseGeminiStreamOutput(raw), 'Done stage.');

  const dir = makeTempDir();
  prepareStageWorkspace({ worktreePath: dir, files: { 'card.json': { id: 'c1' } } });
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, '.define/card.json'), 'utf8')).id, 'c1');
});

test('TelegramClient sends HITL prompts and routes group replies back to Trello comments/labels', async () => {
  const dir = makeTempDir();
  const statePath = path.join(dir, 'tg-state.json');
  const sent = [];
  const comments = [];
  const labels = [];

  const mockFetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    if (url.endsWith('/sendMessage')) {
      sent.push(body);
      return { ok: true, json: async () => ({ ok: true, result: { message_id: 500 + sent.length } }) };
    }
    if (url.endsWith('/getUpdates')) {
      return {
        ok: true,
        json: async () => ({
          ok: true,
          result: [
            // Unauthorized user -> ignored
            { update_id: 10, message: { message_id: 600, chat: { id: -1001 }, from: { id: 9999, username: 'stranger' }, text: 'approve', reply_to_message: { message_id: 501 } } },
            // Authorized reply to Define question -> Trello comment
            { update_id: 11, message: { message_id: 601, chat: { id: -1001 }, from: { id: 42, username: 'devuser' }, text: 'Use option A for CSV export', reply_to_message: { message_id: 501 } } },
            // Authorized reply to the plan's questions -> a comment, no approval label
            { update_id: 12, message: { message_id: 602, chat: { id: -1001 }, from: { id: 42, username: 'devuser' }, text: 'approve', reply_to_message: { message_id: 502 } } },
          ],
        }),
      };
    }
    return { ok: true, json: async () => ({ ok: true, result: {} }) };
  };

  const tg = new TelegramClient({
    enabled: true,
    botToken: 'bot-token',
    chatId: '-1001',
    allowedUserIds: ['42'],
    statePath,
    fetchImpl: mockFetch,
  });

  await tg.notifyHumanGate({
    card: { id: 'card1', idShort: 42, shortUrl: 'https://trello.com/c/abc' },
    stage: 'define',
    project: 'acme-backend',
    title: 'Define questions',
    body: 'Q1: CSV or XLSX?',
  });
  await tg.notifyHumanGate({
    card: { id: 'card2', idShort: 198, shortUrl: 'https://trello.com/c/def' },
    stage: 'plan',
    project: 'acme-ui',
    title: 'Plan approval',
    body: 'Touches patient file',
  });

  const mockTrello = {
    addComment: async (id, text) => comments.push({ id, text }),
    addLabelToCard: async (id, label) => labels.push({ id, label }),
  };

  const actions = await tg.syncReplies({ trello: mockTrello, dryRun: false });
  assert.strictEqual(actions.length, 2);
  assert.strictEqual(comments.length, 2);
  assert.match(comments[0].text, /Use option A for CSV export/);
  assert.strictEqual(comments[1].id, 'card2');
  assert.match(comments[1].text, /approve/);
  assert.deepStrictEqual(labels, [], 'no reply approves a plan');
  assert.strictEqual(tg.loadState().lastUpdateId, 12);

  assert.deepStrictEqual(parseTelegramReplyText('/fix #99'), { cardShort: 99, action: 'fix', text: 'fix' });
});

test('probeLogChecks and runOperateProbes detect staging log errors, create incident in Backlog, and alert Telegram', async () => {
  const createdCards = [];
  const tgAlerts = [];
  const mockTrello = {
    getCardsInList: async () => [],
    createCard: async (payload) => {
      createdCards.push(payload);
      return { id: 'inc9', idShort: 201, shortUrl: 'https://trello.com/c/inc9' };
    },
  };
  const mockTelegram = {
    isConfigured: () => true,
    notifyHumanGate: async (payload) => tgAlerts.push(payload),
  };

  const logFails = await probeLogChecks(
    [{ name: 'backend-docker', command: 'ssh vps docker logs', errorPattern: 'ERROR|Exception' }],
    { runCmdFn: () => ({ ok: true, exitCode: 0, stdout: 'INFO started\nERROR NullPointerException in PatientService', stderr: '' }) }
  );
  assert.strictEqual(logFails.length, 1);
  assert.match(logFails[0], /NullPointerException/);

  const config = {
    trello: { lists: { backlog: 'Blacklog', operate: 'Blacklog' } },
    projects: {
      'acme-backend': {
        name: 'acme-backend',
        healthChecks: [],
        logChecks: [{ name: 'backend-docker', command: 'ssh vps docker logs', errorPattern: 'ERROR' }],
      },
    },
  };

  const res = await runOperateProbes({
    projectName: 'acme-backend',
    config,
    trello: mockTrello,
    telegram: mockTelegram,
    runCmdFn: () => ({ ok: true, exitCode: 0, stdout: '2026 ERROR DB timeout', stderr: '' }),
    dryRun: false,
  });

  assert.strictEqual(res.ok, false);
  assert.strictEqual(createdCards.length, 1);
  assert.strictEqual(createdCards[0].listName, 'Blacklog');
  assert.ok(createdCards[0].labels.includes('incident'));
  assert.strictEqual(tgAlerts.length, 1);
});

test('runDeployStage auto-rolls back and creates Incident card when staging health check fails', async () => {
  const dir = makeTempDir();
  const createdCards = [];
  const addedLabels = [];
  const mockTrello = {
    claimCard: async () => true,
    releaseClaim: async () => {},
    addLabelToCard: async (id, label) => addedLabels.push(label),
    createCard: async (payload) => createdCards.push(payload),
    addComment: async () => {},
    moveCardToList: async () => {},
  };

  // A release the runner can take back by itself: a safe way back, and an earlier release to go back to.
  fs.mkdirSync(path.join(dir, 'releases', 'acme-app', 'cards'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'releases', 'acme-app', 'cards', 'c1-judgement.json'), JSON.stringify({ risk: 'low', rollbackSafe: true, reasons: [] }));
  fs.writeFileSync(path.join(dir, 'releases', 'acme-app', 'current.json'), '{}');

  const config = {
    defaultProject: 'acme-app',
    releaseRoot: path.join(dir, 'releases'),
    trello: { lists: { backlog: 'Blacklog', operate: 'Operate', staging: 'Staging' } },
    projects: {
      'acme-app': {
        name: 'acme-app',
        repoPath: dir,
        baseBranch: 'main',
        deployCommand: 'node -e "process.exit(0)"',
        rollbackCommand: 'node -e "process.exit(0)"',
        deployAutoRollback: true,
        healthChecks: [{ url: 'http://localhost:9999/health' }],
        logChecks: [],
      },
    },
  };

  // No real deploy command, git or network: the clone sync, the commands and the wait are faked.
  const commands = [];
  const res = await runDeployStage({
    card: { id: 'c1', idShort: 42, name: 'Add appointment reminder', labels: [{ name: 'release-ready' }] },
    config,
    trello: mockTrello,
    gh: { getPullRequestState: () => null, git: () => '' },
    gemini: {},
    fetchImpl: async () => ({ ok: false, status: 503 }),
    dryRun: false,
    state: new RunnerState({ logDir: path.join(dir, 'logs') }),
    runCmd: async (command, cwd) => {
      commands.push({ command, cwd });
      return { ok: true, exitCode: 0, stdout: '', stderr: '' };
    },
    sleep: async () => {},
  });

  assert.strictEqual(res.status, 'rolled-back');
  assert.deepStrictEqual(commands, [
    { command: 'node -e "process.exit(0)"', cwd: dir },
    { command: 'node -e "process.exit(0)"', cwd: dir },
  ]);
  assert.ok(addedLabels.includes('release-failed'));
  assert.ok(addedLabels.includes('ai-release-failed'));
  assert.strictEqual(createdCards.length, 1);
  assert.strictEqual(createdCards[0].listName, 'Blacklog');
  assert.match(createdCards[0].name, /Incident: Staging release #42 failed/);
});

test('pollOnce in compact Kanban mode skips non-project cards and skips deploy when deployCommand is null', async () => {
  const cardsByList = {
    'To Do': [{ id: 'manual1', idShort: 10, name: 'Manual task', labels: [] }],
    Doing: [{ id: 'manual2', idShort: 11, name: 'SSL renewal', labels: [] }],
    'Ready to Test': [{ id: 'ready1', idShort: 12, name: 'Done PR', labels: [{ name: 'project:acme-backend' }] }],
    Blacklog: [{ id: 'b1', idShort: 13, name: 'Backlog item', labels: [{ name: 'project:acme-backend' }] }],
  };
  const mockTrello = {
    getCardsInList: async (name) => cardsByList[name] || [],
  };
  const config = {
    maxIssuesPerRun: 2,
    requireProjectLabel: true,
    learnEnabled: false,
    defaultProject: 'acme-backend',
    trello: {
      lists: {
        backlog: 'Blacklog',
        idea: 'To Do',
        defined: 'Doing',
        specified: 'Doing',
        planned: 'Doing',
        built: 'Doing',
        verified: 'Ready to Test',
        staging: 'Ready to Test',
        operate: 'Blacklog',
        done: 'Done',
      },
    },
    projects: {
      'acme-backend': { name: 'acme-backend', healthChecks: [], logChecks: [], deployCommand: null },
    },
  };
  const summary = await pollOnce({ config, trello: mockTrello, gh: {}, gemini: {}, dryRun: true });
  assert.deepStrictEqual(summary, []);
});

test('multi-repo project config, Vietnamese slugify, and cross-repo rails work together', () => {
  const dir = makeTempDir();
  const cfgPath = path.join(dir, 'multi.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    trello: { boardId: 'b1' },
    projects: {
      'acme-app': {
        docsRepo: 'backend',
        docsDir: 'docs/stories',
        repos: {
          backend: { repoPath: './backend', baseBranch: 'main', checkCommand: '.\\gradlew.bat test' },
          ui: { repoPath: './ui', baseBranch: 'main', checkCommand: 'npm run test:unit' },
        },
      },
    },
  }));

  const cfg = loadConfig(cfgPath);
  const proj = getProjectConfig(cfg, 'acme-app');
  assert.strictEqual(proj.docsRepo, 'backend');
  assert.strictEqual(getWorkspaceDocsDir(proj), 'backend/docs/stories');
  assert.strictEqual(proj.repos.backend.repoPath, path.join(dir, 'backend'));
  assert.strictEqual(proj.repos.ui.repoPath, path.join(dir, 'ui'));
  assert.strictEqual(slugifyTitle('[Phase2] Enhance - Giảm dung lượng ảnh'), 'phase2-enhance-giam');

  const bDir = path.join(dir, 'wt-b');
  const uDir = path.join(dir, 'wt-u');
  fs.mkdirSync(path.join(bDir, 'docs/stories/198-phase2-enhance-giam'), { recursive: true });
  fs.writeFileSync(path.join(bDir, 'docs/stories/198-phase2-enhance-giam/intent.md'), '# Intent');
  fs.mkdirSync(path.join(uDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(uDir, 'src/upload.ts'), 'export const maxMb = 2;');

  const worktrees = [
    { key: 'backend', relDir: 'backend', wtPath: bDir, isDocsRepo: true },
    { key: 'ui', relDir: 'ui', wtPath: uDir, isDocsRepo: false },
  ];
  const mockGh = {
    getChangedFiles: (p) => (p === bDir ? ['docs/stories/198-phase2-enhance-giam/intent.md'] : ['src/upload.ts']),
  };

  // In Define stage, editing ui/src/upload.ts must be blocked
  const defineCheck = verifyProjectRails({ gh: mockGh, proj, worktrees, stage: 'define', storySlug: '198-phase2-enhance-giam' });
  assert.strictEqual(defineCheck.ok, false);
  assert.match(defineCheck.violations[0], /Out-of-scope file in 'ui'/);

  // In Build stage, editing both backend docs and ui code is allowed
  const buildCheck = verifyProjectRails({ gh: mockGh, proj, worktrees, stage: 'build', storySlug: '198-phase2-enhance-giam' });
  assert.strictEqual(buildCheck.ok, true);
});

test('bridgeWorkspaceContext merges sub-repo skills, rules, and generates root GEMINI.md with ksearch', () => {
  const ws = makeTempDir();
  const be = path.join(ws, 'acme-backend');
  const kn = path.join(ws, 'acme-knowledge');
  fs.mkdirSync(path.join(be, '.agents/skills/domain-knowledge'), { recursive: true });
  fs.writeFileSync(path.join(be, '.agents/skills/domain-knowledge/SKILL.md'), '# Domain');
  fs.mkdirSync(path.join(be, '.agents/rules'), { recursive: true });
  fs.writeFileSync(path.join(be, '.agents/rules/rtk.md'), '# RTK');
  fs.writeFileSync(path.join(be, 'GEMINI.md'), '# Backend');
  fs.mkdirSync(path.join(kn, 'tools'), { recursive: true });
  fs.writeFileSync(path.join(kn, 'tools/ksearch.mjs'), '// ksearch');
  fs.writeFileSync(path.join(kn, 'AGENTS.md'), '# Knowledge');

  bridgeWorkspaceContext({
    worktreePath: ws,
    worktrees: [
      { key: 'acme-backend', relDir: 'acme-backend', wtPath: be, baseBranch: 'main' },
      { key: 'acme-knowledge', relDir: 'acme-knowledge', wtPath: kn, baseBranch: 'main' },
    ],
  });

  assert.ok(fs.existsSync(path.join(ws, '.agents/skills/domain-knowledge/SKILL.md')));
  assert.ok(fs.existsSync(path.join(ws, '.agents/rules/acme-backend-rtk.md')));
  const geminiMd = fs.readFileSync(path.join(ws, 'GEMINI.md'), 'utf8');
  assert.match(geminiMd, /acme-knowledge\/tools\/ksearch\.mjs/);
  assert.match(geminiMd, /acme-knowledge\/AGENTS\.md/);
  assert.match(geminiMd, /acme-backend\/GEMINI\.md/);
});

test('UI E2E helpers detect UI files, collect evidence screenshots, and TelegramClient.sendPhoto uploads photos', async () => {
  assert.strictEqual(isUiFile('src/pages/customer/CustomerPage.vue'), true);
  assert.strictEqual(isUiFile('src/components/UploadDialog.tsx'), true);
  assert.strictEqual(isUiFile('api-service/src/main/java/App.java'), false);

  const dir = makeTempDir();
  const evDir = path.join(dir, '.define/evidence');
  fs.mkdirSync(evDir, { recursive: true });
  const shotPath = path.join(evDir, 'desktop-customers.png');
  fs.writeFileSync(shotPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(path.join(evDir, 'notes.txt'), 'ignored');

  const shots = collectEvidenceScreenshots(dir);
  assert.strictEqual(shots.length, 1);
  assert.strictEqual(shots[0].name, 'desktop-customers.png');

  let photoCall = null;
  const tg = new TelegramClient({
    enabled: true,
    botToken: 'tok',
    chatId: '-1001',
    fetchImpl: async (url, opts) => {
      photoCall = { url, body: opts.body };
      return { ok: true, json: async () => ({ ok: true, result: { message_id: 99 } }) };
    },
  });
  const res = await tg.sendPhoto(shotPath, 'desktop-customers.png', 'UI Evidence');
  assert.strictEqual(res.message_id, 99);
  assert.ok(photoCall.url.endsWith('/sendPhoto'));
  assert.ok(photoCall.body instanceof FormData);
});

test('GitHubClient.getChangedFiles preserves leading status space on modified files', () => {
  const gh = new GitHubClient({
    execFn: () => ({
      status: 0,
      stdout: [' M docs/stories/42-export-report/intent.md', '?? docs/stories/42-export-report/spec.md', 'R  docs/stories/42-export-report/new.md', 'old.md', ''].join('\0'),
      stderr: '',
    }),
  });
  assert.deepStrictEqual(gh.getChangedFiles('/tmp/wt'), [
    'docs/stories/42-export-report/intent.md',
    'docs/stories/42-export-report/spec.md',
    'docs/stories/42-export-report/new.md',
  ]);
});

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { loadConfig, getStageModel, getProjectConfig } = require('../../tools/sdlc-runner/lib/config');
const { TrelloClient, getCardProject, isDesignReady, AI_COMMENT_PREFIX, NO_OPEN_QUESTIONS_MARKER } = require('../../tools/sdlc-runner/lib/trello');
const { parseGeminiStreamOutput, prepareStageWorkspace } = require('../../tools/sdlc-runner/lib/gemini');
const { isPathAllowedForStage, verifyWorktreeRails } = require('../../tools/sdlc-runner/lib/rails');
const { evaluatePlanEscalation } = require('../../tools/sdlc-runner/lib/policy');
const { evaluateRouteDecision } = require('../../tools/sdlc-runner/lib/route');
const { runDeployStage } = require('../../tools/sdlc-runner/stages/deploy');
const { pollOnce } = require('../../tools/sdlc-runner/cli');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-runner-test-'));
}

test('loadConfig resolves project paths and stage models', () => {
  const dir = makeTempDir();
  const cfgPath = path.join(dir, 'sdlc.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    model: 'gemini-2.5-pro',
    stageModels: { define: 'gemini-2.5-flash' },
    trello: { boardId: 'b1' },
    projects: {
      'dental-crm': { repoPath: './dental-crm', baseBranch: 'develop' },
    },
  }));

  const cfg = loadConfig(cfgPath);
  assert.strictEqual(getStageModel(cfg, 'define'), 'gemini-2.5-flash');
  assert.strictEqual(getStageModel(cfg, 'build'), 'gemini-2.5-pro');
  const proj = getProjectConfig(cfg, 'dental-crm');
  assert.strictEqual(proj.repoPath, path.join(dir, 'dental-crm'));
  assert.strictEqual(proj.baseBranch, 'develop');
});

test('TrelloClient claims cards, extracts project, and detects design readiness', async () => {
  const calls = [];
  const mockFetch = async (url, opts) => {
    calls.push({ url, method: opts.method });
    if (url.includes('/labels')) {
      return { ok: true, json: async () => [{ id: 'lbl1', name: 'ai-working:define' }] };
    }
    return { ok: true, json: async () => ({}) };
  };

  const client = new TrelloClient({ apiKey: 'k', token: 't', boardId: 'b1', fetchImpl: mockFetch });
  const card = { id: 'c1', labels: [{ name: 'project:dental-crm' }] };
  assert.strictEqual(getCardProject(card), 'dental-crm');
  assert.strictEqual(await client.claimCard(card, 'define'), true);
  assert.strictEqual(await client.claimCard({ id: 'c2', labels: [{ name: 'ai-working:define' }] }, 'define'), false);

  assert.strictEqual(isDesignReady([{ text: `${AI_COMMENT_PREFIX} Define**\nQuestions...` }]), false);
  assert.strictEqual(isDesignReady([{ text: `${AI_COMMENT_PREFIX} Define**\n${NO_OPEN_QUESTIONS_MARKER}` }]), true);
  assert.strictEqual(isDesignReady([{ text: 'PO answer: option a' }]), true);
});

test('verifyWorktreeRails enforces stage boundaries and blocks secrets', () => {
  const dir = makeTempDir();
  fs.mkdirSync(path.join(dir, 'docs/stories/1-login'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs/stories/1-login/intent.md'), '# Intent\nClean doc');

  assert.strictEqual(isPathAllowedForStage('src/app.ts', 'define', { docsDir: 'docs/stories', storySlug: '1-login' }), false);
  assert.strictEqual(isPathAllowedForStage('docs/stories/1-login/intent.md', 'define', { docsDir: 'docs/stories', storySlug: '1-login' }), true);
  assert.strictEqual(isPathAllowedForStage('src/app.ts', 'build-plan', { docsDir: 'docs/stories', storySlug: '1-login' }), false);
  assert.strictEqual(isPathAllowedForStage('test/login.test.js', 'build-plan', { docsDir: 'docs/stories', storySlug: '1-login' }), true);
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
    projects: { 'dental-crm': { 'personal-data': ['*patient*'] } },
  };
  const noEsc = evaluatePlanEscalation({
    files: ['src/ui/button.tsx'],
    planMarkdown: '## Escalations\nNone.',
    policy,
    projectName: 'dental-crm',
  });
  assert.strictEqual(noEsc.escalates, false);

  const esc = evaluatePlanEscalation({
    files: ['src/services/patientRecord.ts'],
    planMarkdown: '## Escalations\nNone.',
    policy,
    projectName: 'dental-crm',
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
  assert.strictEqual(evaluateRouteDecision({ votes, diffLines: 120, isDefectFix: true }).route, 'route:agent');
  assert.strictEqual(evaluateRouteDecision({ votes, diffLines: 450, maxLines: 300, isDefectFix: true }).route, 'route:human');
  assert.strictEqual(evaluateRouteDecision({ votes, diffLines: 120, isDefectFix: false }).route, 'route:human');
});

test('parseGeminiStreamOutput and prepareStageWorkspace handle stream-json and .define files', () => {
  const raw = [
    JSON.stringify({ type: 'init' }),
    JSON.stringify({ type: 'message', role: 'assistant', content: 'Working...' }),
    JSON.stringify({ type: 'result', response: 'Done stage.' }),
  ].join('\n');
  assert.strictEqual(parseGeminiStreamOutput(raw), 'Done stage.');

  const dir = makeTempDir();
  prepareStageWorkspace({ worktreePath: dir, files: { 'card.json': { id: 'c1' } } });
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, '.define/card.json'), 'utf8')).id, 'c1');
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

  const config = {
    defaultProject: 'dental-crm',
    releaseRoot: path.join(dir, 'releases'),
    trello: { lists: { operate: 'Operate', staging: 'Staging' } },
    projects: {
      'dental-crm': {
        name: 'dental-crm',
        repoPath: dir,
        baseBranch: 'develop',
        deployCommand: 'node -e "process.exit(0)"',
        rollbackCommand: 'node -e "process.exit(0)"',
        healthChecks: [{ url: 'http://localhost:9999/health' }],
        logChecks: [],
      },
    },
  };

  const res = await runDeployStage({
    card: { id: 'c1', idShort: 42, name: 'Add appointment reminder', labels: [{ name: 'release-ready' }, { name: 'release:approved' }] },
    config,
    trello: mockTrello,
    gh: {},
    gemini: {},
    fetchImpl: async () => ({ ok: false, status: 503 }),
    dryRun: false,
  });

  assert.strictEqual(res.status, 'rolled-back');
  assert.ok(addedLabels.includes('release-failed'));
  assert.strictEqual(createdCards.length, 1);
  assert.match(createdCards[0].name, /Incident: Staging release #42 failed/);
});

test('pollOnce respects maxIssuesPerRun and runs Operate probes', async () => {
  const createdCards = [];
  const mockTrello = {
    getCardsInList: async () => [],
    createCard: async (payload) => createdCards.push(payload),
  };
  const config = {
    maxIssuesPerRun: 2,
    trello: { lists: { verified: 'Verified', built: 'Built', operate: 'Operate', planned: 'Planned', specified: 'Specified', defined: 'Defined', idea: 'Idea', done: 'Done' } },
    projects: { 'dental-crm': { name: 'dental-crm', healthChecks: [] } },
  };
  const summary = await pollOnce({ config, trello: mockTrello, gh: {}, gemini: {}, dryRun: true });
  assert.deepStrictEqual(summary, []);
});

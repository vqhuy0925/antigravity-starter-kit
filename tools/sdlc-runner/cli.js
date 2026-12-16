#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { loadConfig, getProjectConfig } = require('./lib/config');
const { TrelloClient, getCardProject, hasCardProjectLabel } = require('./lib/trello');
const { GitHubClient } = require('./lib/github');
const { GeminiRunner, resolveSpawnTarget } = require('./lib/gemini');
const { TelegramClient } = require('./lib/telegram');
const { runDefineStage } = require('./stages/define');
const { runDesignStage } = require('./stages/design');
const { runBuildStage } = require('./stages/build');
const { runVerifyStage } = require('./stages/verify');
const { runDeployStage } = require('./stages/deploy');
const { runOperateStage, runOperateProbes } = require('./stages/operate');
const { runLearnStage } = require('./stages/learn');
const { checkRequires, collectPreflight } = require('./lib/preflight');

function parseArgs(argv) {
  const args = argv.slice(2);
  const opts = { command: 'help', dryRun: false, config: null, stage: null, card: null };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') opts.command = 'help';
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--config' || a === '-c') opts.config = args[++i];
    else if (a === '--stage') opts.stage = args[++i];
    else if (a === '--card') opts.card = args[++i];
    else if (!a.startsWith('-') && opts.command === 'help') opts.command = a;
  }
  return opts;
}

function printHelp() {
  console.log(`Level 4 Autonomous SDLC Runner (Antigravity CLI 'agy' + Trello + GitHub + Telegram)

Usage:
  node tools/sdlc-runner/cli.js <command> [options]

Commands:
  watch                 Run one poll cycle across Trello lists, Telegram replies & Operate probes
  loop                  Run watch continuously on pollIntervalMinutes
  run                   Run a single stage for a specific Trello card
  doctor                Verify git, gh, agy (or gemini), Trello, and Telegram credentials

Options:
  -c, --config <path>   Path to sdlc-level4.config.json
  --stage <name>        Stage for 'run' (define|design|build|verify|deploy|operate|learn)
  --card <id>           Trello card ID or shortLink for 'run'
  --dry-run             Simulate without modifying Trello, Telegram, git remotes, or staging
  -h, --help            Show this help message
`);
}

function createDeps(config) {
  const apiKey = process.env[config.trello.apiKeyEnv] || '';
  const token = process.env[config.trello.tokenEnv] || '';
  const tgCfg = config.telegram || {};
  const botToken = tgCfg.botTokenEnv ? (process.env[tgCfg.botTokenEnv] || '') : '';
  return {
    trello: new TrelloClient({ apiKey, token, boardId: config.trello.boardId }),
    gh: new GitHubClient({ gitBin: config.gitBin, ghBin: config.ghBin }),
    gemini: new GeminiRunner({ config }),
    telegram: new TelegramClient({
      enabled: Boolean(tgCfg.enabled),
      botToken,
      chatId: tgCfg.chatId || '',
      allowedUserIds: tgCfg.allowedUserIds || [],
      statePath: tgCfg.statePath || null,
    }),
  };
}

function hasLabel(card, name) {
  return (card.labels || []).some((l) => l.name === name);
}

/**
 * Execute one full Level 4 poll cycle across Telegram replies, Operate probes, and Trello stage lists.
 * Supports both classic 9-column boards and compact Kanban boards (e.g. To Do -> Doing -> Ready to Test).
 */
async function pollOnce({ config, trello, gh, gemini, telegram = null, dryRun = false }) {
  const lists = config.trello.lists;
  const summary = [];
  let processed = 0;
  const limit = config.maxIssuesPerRun;

  // 0. Sync incoming human replies from Telegram group to Trello first
  if (telegram && typeof telegram.syncReplies === 'function' && telegram.isConfigured()) {
    const replies = await telegram.syncReplies({ trello, dryRun });
    for (const r of replies) {
      summary.push({ stage: 'telegram-reply', ...r });
    }
  }

  // 1. Operate health & staging log probes for all configured projects
  for (const projName of Object.keys(config.projects)) {
    const probe = await runOperateProbes({ projectName: projName, config, trello, telegram, dryRun });
    if (!probe.ok) summary.push({ stage: 'operate-probe', project: projName, failures: probe.failures, deduplicated: Boolean(probe.deduplicated) });
  }

  // Detect compact Kanban mode where multiple AI stages share the same list (e.g. "Doing")
  const sharedDoing = new Set([lists.defined, lists.specified, lists.planned, lists.built]).size < 4;

  // 2. Process stages in priority order (Deploy -> Verify -> Operate -> Build -> Design -> Define -> Learn)
  const queue = [
    {
      list: lists.verified,
      fn: runDeployStage,
      stage: 'deploy',
      filter: (c) => {
        try {
          const proj = getProjectConfig(config, getCardProject(c, config.defaultProject));
          return Boolean(proj.deployCommand);
        } catch {
          return false;
        }
      },
    },
    {
      list: lists.built,
      fn: runVerifyStage,
      stage: 'verify',
      filter: (c) => !hasLabel(c, 'ai-verified') && (!sharedDoing || hasLabel(c, 'ai-built')),
    },
    {
      list: lists.operate,
      fn: runOperateStage,
      stage: 'operate',
      filter: (c) => (hasLabel(c, 'incident') || hasLabel(c, 'defect')) && !hasLabel(c, 'ai-decision-recorded'),
    },
    {
      list: lists.planned,
      fn: runBuildStage,
      stage: 'build',
      filter: (c) => hasLabel(c, 'plan:approved') && !hasLabel(c, 'ai-built') && (!sharedDoing || hasLabel(c, 'ai-planned')),
    },
    {
      list: lists.specified,
      fn: runBuildStage,
      stage: 'build',
      filter: (c) => !hasLabel(c, 'ai-planned') && !hasLabel(c, 'ai-built') && (!sharedDoing || hasLabel(c, 'ai-specified')),
    },
    {
      list: lists.defined,
      fn: runDesignStage,
      stage: 'design',
      filter: (c) => !hasLabel(c, 'ai-specified') && (!sharedDoing || hasLabel(c, 'ai-defined')),
    },
    {
      list: lists.idea,
      fn: runDefineStage,
      stage: 'define',
      filter: (c) => !hasLabel(c, 'ai-defined'),
    },
    ...(config.learnEnabled ? [{ list: lists.done, fn: runLearnStage, stage: 'learn' }] : []),
  ];

  // Cache list fetches within a single poll cycle (especially helpful when multiple stages share "Doing")
  const listCache = new Map();
  const seenCardIds = new Set();

  for (const item of queue) {
    if (processed >= limit) break;
    if (!item.list) continue;
    let cards = listCache.get(item.list);
    if (!cards) {
      cards = await trello.getCardsInList(item.list);
      listCache.set(item.list, cards || []);
    }
    for (const card of cards || []) {
      if (processed >= limit) break;
      if (seenCardIds.has(card.id)) continue;
      if (config.requireProjectLabel && !hasCardProjectLabel(card)) continue;
      if (item.filter && !item.filter(card)) continue;

      seenCardIds.add(card.id);
      const res = await item.fn({ card, config, trello, gh, gemini, telegram, dryRun });
      if (res && res.status !== 'waiting' && res.status !== 'skipped') {
        processed += 1;
      }
      summary.push({ stage: item.stage, card: card.idShort, ...res });
    }
  }

  return summary;
}

async function runDoctor(config, { runCmd } = {}) {
  const cliName = config.cli || 'agy';
  const cliBin = config.cliBin || (cliName === 'gemini' ? config.geminiBin : config.agyBin) || cliName;
  const checks = [
    { name: 'git', cmd: config.gitBin, args: ['--version'] },
    { name: 'gh', cmd: config.ghBin, args: ['auth', 'status'] },
    { name: cliName, cmd: cliBin, args: ['--version'] },
  ];
  let allOk = true;
  for (const c of checks) {
    const target = resolveSpawnTarget(c.cmd, c.args);
    const res = spawnSync(target.command, target.args, { encoding: 'utf8', shell: target.useShell });
    const ok = res.status === 0;
    if (!ok) allOk = false;
    console.log(`${ok ? '✅' : '❌'} ${c.name}: ${ok ? 'ok' : (res.stderr || res.stdout || 'not found').trim().split(/\r?\n/)[0]}`);
  }

  const hasTrello = Boolean(process.env[config.trello.apiKeyEnv] && process.env[config.trello.tokenEnv] && config.trello.boardId);
  if (!hasTrello) allOk = false;
  console.log(`${hasTrello ? '✅' : '❌'} trello: ${hasTrello ? `board ${config.trello.boardId}` : `missing ${config.trello.apiKeyEnv}/${config.trello.tokenEnv} or boardId`}`);

  if (config.telegram && config.telegram.enabled) {
    const hasTg = Boolean(process.env[config.telegram.botTokenEnv] && config.telegram.chatId);
    if (!hasTg) allOk = false;
    console.log(`${hasTg ? '✅' : '❌'} telegram: ${hasTg ? `chat ${config.telegram.chatId}` : `missing ${config.telegram.botTokenEnv} or telegram.chatId`}`);
  } else {
    console.log('ℹ️  telegram: disabled (set telegram.enabled=true + TELEGRAM_BOT_TOKEN + chatId to enable)');
  }

  for (const [name, proj] of Object.entries(config.projects)) {
    if (proj.repos && Object.keys(proj.repos).length > 0) {
      for (const [rKey, repo] of Object.entries(proj.repos)) {
        const exists = repo.repoPath && fs.existsSync(repo.repoPath);
        if (!exists) allOk = false;
        console.log(`${exists ? '✅' : '❌'} project[${name}.${rKey}]: ${repo.repoPath}`);
      }
    } else {
      const exists = proj.repoPath && fs.existsSync(proj.repoPath);
      if (!exists) allOk = false;
      console.log(`${exists ? '✅' : '❌'} project[${name}]: ${proj.repoPath}`);
    }
  }

  const requiresFailed = new Map(checkRequires(config.requires).map((f) => [f.name, f.detail]));
  for (const key of Object.keys(config.requires || {})) {
    const name = `requires.${key}`;
    const bad = requiresFailed.has(name);
    if (bad) allOk = false;
    console.log(`${bad ? '❌' : '✅'} ${name}: ${bad ? requiresFailed.get(name) : config.requires[key]}`);
  }

  for (const [name, proj] of Object.entries(config.projects)) {
    for (const set of ['repo', 'deploy']) {
      const entries = (await collectPreflight({ config: { requires: {} }, proj, set, runCmd }));
      for (const e of entries) {
        if (!e.ok) allOk = false;
        console.log(`${e.ok ? '✅' : '❌'} ${set === 'deploy' ? 'deployPreflight' : 'preflight'}[${name}] ${e.name}${e.ok ? '' : `: ${e.detail.split(/\r?\n/)[0]}`}`);
      }
    }
  }
  return allOk;
}

async function main() {
  const opts = parseArgs(process.argv);
  if (opts.command === 'help') {
    printHelp();
    process.exit(0);
  }

  const configPath = opts.config || path.join(process.cwd(), 'sdlc-level4.config.json');
  const config = loadConfig(configPath);

  if (opts.command === 'doctor') {
    const ok = await runDoctor(config);
    process.exit(ok ? 0 : 1);
  }

  const deps = createDeps(config);

  if (opts.command === 'watch') {
    const summary = await pollOnce({ config, ...deps, dryRun: opts.dryRun });
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  if (opts.command === 'loop') {
    const intervalMs = config.pollIntervalMinutes * 60 * 1000;
    console.log(`Starting Level 4 Antigravity (${config.cli}) SDLC loop (every ${config.pollIntervalMinutes}m)...`);
    // eslint-disable-next-line no-constant-condition
    while (true) {
      try {
        const summary = await pollOnce({ config, ...deps, dryRun: opts.dryRun });
        console.log(`[${new Date().toISOString()}]`, JSON.stringify(summary));
      } catch (err) {
        console.error(`[${new Date().toISOString()}] Poll error:`, err.message);
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  }

  if (opts.command === 'run') {
    if (!opts.stage || !opts.card) {
      console.error('❌ --stage and --card are required for run');
      process.exit(1);
    }
    const card = await deps.trello.request('GET', `/cards/${opts.card}`, {
      fields: 'id,idShort,name,desc,labels,idList,shortUrl',
    });
    const map = {
      define: runDefineStage,
      design: runDesignStage,
      build: runBuildStage,
      verify: runVerifyStage,
      deploy: runDeployStage,
      operate: runOperateStage,
      learn: runLearnStage,
    };
    const fn = map[opts.stage];
    if (!fn) {
      console.error(`❌ Unknown stage: ${opts.stage}`);
      process.exit(1);
    }
    const res = await fn({ card, config, ...deps, dryRun: opts.dryRun });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  printHelp();
  process.exit(1);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('❌ Fatal error:', err.message);
    process.exit(1);
  });
}

module.exports = {
  parseArgs,
  pollOnce,
  runDoctor,
};

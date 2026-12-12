#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { loadConfig } = require('./lib/config');
const { TrelloClient } = require('./lib/trello');
const { GitHubClient } = require('./lib/github');
const { GeminiRunner } = require('./lib/gemini');
const { runDefineStage } = require('./stages/define');
const { runDesignStage } = require('./stages/design');
const { runBuildStage } = require('./stages/build');
const { runVerifyStage } = require('./stages/verify');
const { runDeployStage } = require('./stages/deploy');
const { runOperateStage, runOperateProbes } = require('./stages/operate');
const { runLearnStage } = require('./stages/learn');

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
  console.log(`Level 4 Autonomous SDLC Runner (Gemini CLI + Trello + GitHub)

Usage:
  node tools/sdlc-runner/cli.js <command> [options]

Commands:
  watch                 Run one poll cycle across all Trello stage lists & Operate probes
  loop                  Run watch continuously on pollIntervalMinutes
  run                   Run a single stage for a specific Trello card
  doctor                Verify git, gh, gemini, and Trello credentials

Options:
  -c, --config <path>   Path to sdlc-level4.config.json
  --stage <name>        Stage for 'run' (define|design|build|verify|deploy|operate|learn)
  --card <id>           Trello card ID or shortLink for 'run'
  --dry-run             Simulate without modifying Trello, git remotes, or staging
  -h, --help            Show this help message
`);
}

function createDeps(config) {
  const apiKey = process.env[config.trello.apiKeyEnv] || '';
  const token = process.env[config.trello.tokenEnv] || '';
  return {
    trello: new TrelloClient({ apiKey, token, boardId: config.trello.boardId }),
    gh: new GitHubClient({ gitBin: config.gitBin, ghBin: config.ghBin }),
    gemini: new GeminiRunner({ config }),
  };
}

/**
 * Execute one full Level 4 poll cycle across Trello lists & Operate probes.
 */
async function pollOnce({ config, trello, gh, gemini, dryRun = false }) {
  const lists = config.trello.lists;
  const summary = [];
  let processed = 0;
  const limit = config.maxIssuesPerRun;

  // 1. Operate health probes for all configured projects
  for (const projName of Object.keys(config.projects)) {
    const probe = await runOperateProbes({ projectName: projName, config, trello, dryRun });
    if (!probe.ok) summary.push({ stage: 'operate-probe', project: projName, failures: probe.failures });
  }

  // 2. Process stages in priority order (Deploy -> Verify -> Operate -> Build -> Design -> Define -> Learn)
  const queue = [
    { list: lists.verified, fn: runDeployStage, stage: 'deploy' },
    { list: lists.built, fn: runVerifyStage, stage: 'verify' },
    { list: lists.operate, fn: runOperateStage, stage: 'operate' },
    { list: lists.planned, fn: runBuildStage, stage: 'build', filter: (c) => (c.labels || []).some((l) => l.name === 'plan:approved') },
    { list: lists.specified, fn: runBuildStage, stage: 'build' },
    { list: lists.defined, fn: runDesignStage, stage: 'design' },
    { list: lists.idea, fn: runDefineStage, stage: 'define' },
    { list: lists.done, fn: runLearnStage, stage: 'learn' },
  ];

  for (const item of queue) {
    if (processed >= limit) break;
    const cards = await trello.getCardsInList(item.list);
    for (const card of cards) {
      if (processed >= limit) break;
      if (item.filter && !item.filter(card)) continue;
      const res = await item.fn({ card, config, trello, gh, gemini, dryRun });
      if (res && res.status !== 'waiting' && res.status !== 'skipped') {
        processed += 1;
      }
      summary.push({ stage: item.stage, card: card.idShort, ...res });
    }
  }

  return summary;
}

async function runDoctor(config) {
  const checks = [
    { name: 'git', cmd: config.gitBin, args: ['--version'] },
    { name: 'gh', cmd: config.ghBin, args: ['auth', 'status'] },
    { name: 'gemini', cmd: config.geminiBin, args: ['--version'] },
  ];
  let allOk = true;
  for (const c of checks) {
    const res = spawnSync(c.cmd, c.args, { encoding: 'utf8', shell: process.platform === 'win32' });
    const ok = res.status === 0;
    if (!ok) allOk = false;
    console.log(`${ok ? '✅' : '❌'} ${c.name}: ${ok ? 'ok' : (res.stderr || res.stdout || 'not found').trim().split(/\r?\n/)[0]}`);
  }

  const hasTrello = Boolean(process.env[config.trello.apiKeyEnv] && process.env[config.trello.tokenEnv] && config.trello.boardId);
  if (!hasTrello) allOk = false;
  console.log(`${hasTrello ? '✅' : '❌'} trello: ${hasTrello ? `board ${config.trello.boardId}` : `missing ${config.trello.apiKeyEnv}/${config.trello.tokenEnv} or boardId`}`);

  for (const [name, proj] of Object.entries(config.projects)) {
    const exists = proj.repoPath && fs.existsSync(proj.repoPath);
    if (!exists) allOk = false;
    console.log(`${exists ? '✅' : '❌'} project[${name}]: ${proj.repoPath}`);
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
    console.log(`Starting Level 4 Gemini SDLC loop (every ${config.pollIntervalMinutes}m)...`);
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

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
const { loadTeam } = require('./lib/team');
const { runDesignStage } = require('./stages/design');
const { runBuildStage } = require('./stages/build');
const { runVerifyStage } = require('./stages/verify');
const { runDeployStage } = require('./stages/deploy');
const { runOperateStage, runOperateProbes } = require('./stages/operate');
const { runLearnStage } = require('./stages/learn');
const { checkRequires, collectPreflight, runPreflight } = require('./lib/preflight');
const { RunnerState, releaseStaleClaims } = require('./lib/claims');
const { getBaseResult } = require('./lib/base-check');
const { appendCardEvent } = require('./lib/events');
const { HarnessIncidentStore } = require('./lib/harness-incidents');
const { classifyFailure } = require('./lib/harness-triage');
const { summarizePollState, writeWatcherStatus } = require('./lib/watcher-status');
const { runHarnessFixStage } = require('./stages/harness-fix');
const { getProjectRepos } = require('./stages/common');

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
    state: new RunnerState({ logDir: config.logDir }),
  };
}

function hasLabel(card, name) {
  return (card.labels || []).some((l) => l.name === name);
}

const BLOCKED_PREFIX = 'ai-blocked:';
const BLOCKED_LABELS = ['ai-blocked:env', 'ai-blocked:base-red'];

function isBlocked(card) {
  return (card.labels || []).some((l) => String(l.name || '').startsWith(BLOCKED_PREFIX));
}

function errorText(err) {
  return err && err.message ? err.message : String(err);
}

function labelColor(name) {
  if (name.startsWith(BLOCKED_PREFIX)) return 'orange';
  if (name === 'released') return 'green';
  return 'red';
}

/**
 * The preflight sets that blocked a card: the release phase and the preparation of Deploy use
 * `deployPreflight`, every other stage `preflight`. Without a record (the state file was lost), both.
 */
function preflightSets(record) {
  if (!record) return ['repo', 'deploy'];
  return record.stage === 'deploy' || record.stage === 'release' ? ['deploy'] : ['repo'];
}

const MAX_BACKOFF_MS = 6 * 60 * 60 * 1000;

/** How long a card that blocked `repeats` times in a row for the same cause waits before the next try. */
function backoffMs(config, repeats) {
  const intervalMs = (Number(config.pollIntervalMinutes) || 15) * 60 * 1000;
  return Math.min(intervalMs * 2 ** repeats, MAX_BACKOFF_MS);
}

async function environmentGreen({ config, proj, record, runCmd }) {
  for (const set of preflightSets(record)) {
    // The stages behind the repo set start git, gh and the agent CLI: those are measured too.
    const res = await runPreflight({ config, proj, set, runCmd, tools: set === 'repo' });
    if (!res.ok) return false;
  }
  return true;
}

/**
 * The base check of each repository the record names (every repository of the project without one),
 * with the command Build and Verify blamed the base for. Resolves to the green commits, or null while
 * one is red. A base that cannot be measured throws.
 */
async function baseGreen({ config, gh, proj, record, runCmd }) {
  const repos = getProjectRepos(proj);
  const keys = record && record.repos && record.repos.length > 0 ? record.repos : repos.map((r) => r.key);
  const greens = [];
  for (const key of new Set(keys)) {
    const repo = repos.find((r) => r.key === key) || repos[0];
    const base = await getBaseResult({ gh, repo, command: repo.checkCommand, config, runCmd });
    if (!base.ok) return null;
    greens.push({ key: repo.key, sha: base.sha });
  }
  return greens;
}

/** A comment on the open defect card of the project's red base; a person decides whether to close it. */
async function noteBaseGreen({ trello, config, proj, greens, cardsByList }) {
  const projectLabel = `project:${proj.name}`;
  const defect = (cardsByList.get(config.trello.lists.backlog) || []).find(
    (c) => hasLabel(c, 'defect') && hasLabel(c, 'base-red') && hasLabel(c, projectLabel)
  );
  if (!defect) return;
  const where = greens.map((g) => `${g.key} at ${g.sha.slice(0, 7)}`).join(', ');
  await trello.addComment(
    defect.id,
    `**AI Agent — Base branch green again (${proj.name})**\n\nThe base branch is green again: ${where}. The cards it blocked go on by themselves. A person decides whether this card is closed.`
  );
}

/**
 * Start of each poll (spec 3.4, 4.1, 5.2): post the failure reports Trello did not take, release stale
 * claims, and unblock the cards whose environment or base branch is green again. Errors stay with their
 * card. dryRun writes nothing to Trello, the state file or the event log, and reports what it would do.
 * Resolves to { summary, skip }: the cards with a pending report are skipped by this poll's queue.
 */
async function prePass({ config, trello, gh, state, runCmd, dryRun, cardsByList }) {
  const summary = [];
  const skip = new Set();
  const byId = new Map();
  for (const cards of cardsByList.values()) {
    for (const card of cards) if (!byId.has(card.id)) byId.set(card.id, card);
  }
  const cards = [...byId.values()];
  const note = (action, card, extra = {}) => summary.push({
    stage: 'pre-pass', action, card: card.idShort === undefined ? card.id : card.idShort, ...extra, ...(dryRun ? { dryRun: true } : {}),
  });

  // 1. Failure reports Trello would not take: the stage is not run again before its report is on the card.
  for (const report of state.getPendingReports()) {
    const card = byId.get(report.cardId) || { id: report.cardId, labels: [] };
    skip.add(report.cardId);
    try {
      if (!dryRun) {
        for (const label of report.labels || []) {
          await trello.addLabelToCard(report.cardId, label, labelColor(label));
        }
        if (report.comment) await trello.addComment(report.cardId, report.comment);
        state.clearPendingReport(report.cardId);
      }
      note('report-posted', card);
    } catch (err) {
      note('error', card, { error: errorText(err) });
    }
  }

  // 2. Working labels of a runner that is gone.
  for (const card of cards) {
    try {
      const released = await releaseStaleClaims({ trello, cards: [card], state, lockMinutes: config.lockMinutes || 60, dryRun });
      for (const { stage } of released) {
        if (!dryRun) {
          try {
            appendCardEvent(config.logDir, card.idShort, { stage: 'pre-pass', name: 'claim-released', result: stage });
          } catch (_) {
            // The event log is a record, never a reason to stop the poll.
          }
        }
        note('claim-released', card, { claim: stage });
      }
    } catch (err) {
      note('error', card, { error: errorText(err) });
    }
  }

  // 3 and 4. Blocked cards whose reason cleared.
  for (const card of cards) {
    if (skip.has(card.id)) continue;
    const label = BLOCKED_LABELS.find((name) => hasLabel(card, name));
    if (!label) {
      // A person removed the label by hand: the runner forgets the block and its repeats.
      if (!dryRun) {
        try {
          if (state.getBlocked(card.id)) state.forgetBlocked(card.id);
        } catch (err) {
          note('error', card, { error: errorText(err) });
        }
      }
      continue;
    }
    try {
      const proj = getProjectConfig(config, getCardProject(card, config.defaultProject));
      const stored = state.getBlocked(card.id);
      const record = stored && stored.label === label ? stored : null;
      // The same cause again: not before min(pollInterval x 2^repeats, 6 hours) since that block.
      if (record && record.repeats > 0 && typeof record.at === 'number' && state.now() - record.at < backoffMs(config, record.repeats)) {
        continue;
      }
      let greens = null;
      if (label === 'ai-blocked:env') {
        if (!(await environmentGreen({ config, proj, record, runCmd }))) continue;
      } else {
        greens = await baseGreen({ config, gh, proj, record, runCmd });
        if (!greens) continue;
      }
      if (!dryRun) {
        if ((await trello.removeLabelFromCard(card.id, label)) === false) {
          throw new Error(`could not remove the label ${label}`);
        }
        state.releaseBlocked(card.id);
      }
      note('unblocked', card, { label });
      if (greens && !dryRun) {
        try {
          await noteBaseGreen({ trello, config, proj, greens, cardsByList });
        } catch (err) {
          note('error', card, { error: `the defect card was not told: ${errorText(err)}` });
        }
      }
    } catch (err) {
      note('error', card, { error: errorText(err) });
    }
  }
  return { summary, skip };
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function acquireLoopLock({
  logDir,
  pid = process.pid,
  isAlive = isProcessAlive,
  forceReplace = false,
  killFn = (p) => { try { process.kill(p, 'SIGTERM'); } catch (_) {} },
}) {
  if (!logDir) return null;
  const lockFile = path.join(logDir, 'loop.pid');
  fs.mkdirSync(logDir, { recursive: true });
  if (fs.existsSync(lockFile)) {
    try {
      const prev = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
      const oldPid = Number(prev && prev.pid);
      if (oldPid && oldPid !== pid && isAlive(oldPid)) {
        if (!forceReplace) {
          throw new Error(`Another sdlc-runner loop is already running (pid ${oldPid})`);
        }
        killFn(oldPid);
      }
    } catch (err) {
      if (err && /already running/.test(err.message)) throw err;
    }
  }
  fs.writeFileSync(lockFile, JSON.stringify({ pid, startedAt: new Date().toISOString() }, null, 2), 'utf8');
  return lockFile;
}

function releaseLoopLock({ logDir, pid = process.pid }) {
  if (!logDir) return;
  const lockFile = path.join(logDir, 'loop.pid');
  if (!fs.existsSync(lockFile)) return;
  try {
    const cur = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    if (Number(cur && cur.pid) === pid) fs.unlinkSync(lockFile);
  } catch (_) {
    // Ignore corrupt lock on cleanup.
  }
}

function shouldRunOperateProbes({ config, dryRun, now = Date.now() }) {
  const intervalMin = config.operateProbeIntervalMinutes;
  if (!intervalMin || intervalMin <= 0 || dryRun || !config.logDir) return { run: true, stateFile: null };
  const stateFile = path.join(config.logDir, 'operate-probe-state.json');
  try {
    if (fs.existsSync(stateFile)) {
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (parsed && typeof parsed.lastProbeAt === 'number' && now - parsed.lastProbeAt < intervalMin * 60 * 1000) {
        return { run: false, stateFile };
      }
    }
  } catch (_) {
    // Corrupt state file: run probes and overwrite.
  }
  return { run: true, stateFile };
}

function recordOperateProbeRun(stateFile, now = Date.now()) {
  if (!stateFile) return;
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify({ lastProbeAt: now }), 'utf8');
}

/**
 * Execute one full Level 4 poll cycle: the pre-pass, Telegram replies, Operate probes, and Trello stage lists.
 * Supports both classic 9-column boards and compact Kanban boards (e.g. To Do -> Doing -> Ready to Test).
 * `state` defaults to the runner state under `config.logDir`; without either there is no pre-pass.
 */
async function pollOnce({ config, trello, gh, gemini, telegram = null, dryRun = false, state = null, runCmd = undefined }) {
  const lists = config.trello.lists;
  const summary = [];
  let processed = 0;
  const limit = config.maxIssuesPerRun;
  const runnerState = state || (config.logDir ? new RunnerState({ logDir: config.logDir }) : null);

  // The pre-pass looks at the cards of every configured list.
  let skip = new Set();
  if (runnerState) {
    const allCards = new Map();
    for (const name of new Set(Object.values(lists).filter(Boolean))) {
      allCards.set(name, (await trello.getCardsInList(name)) || []);
    }
    const pre = await prePass({ config, trello, gh, state: runnerState, runCmd, dryRun, cardsByList: allCards });
    summary.push(...pre.summary);
    skip = pre.skip;
  }

  // 0. Sync incoming human replies from Telegram group to Trello first
  if (telegram && typeof telegram.syncReplies === 'function' && telegram.isConfigured()) {
    const replies = await telegram.syncReplies({ trello, dryRun, state: runnerState });
    for (const r of replies) {
      summary.push({ stage: 'telegram-reply', ...r });
    }
  }

  // 1. Operate health & staging log probes for all configured projects (throttled when operateProbeIntervalMinutes is set)
  const probeGate = shouldRunOperateProbes({ config, dryRun });
  if (probeGate.run) {
    for (const projName of Object.keys(config.projects)) {
      const probe = await runOperateProbes({ projectName: projName, config, trello, telegram, dryRun });
      if (!probe.ok) summary.push({ stage: 'operate-probe', project: projName, failures: probe.failures, deduplicated: Boolean(probe.deduplicated) });
    }
    recordOperateProbeRun(probeGate.stateFile);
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
      // A plan that asked: Build looks for the team's answer itself, no label lets it go on.
      filter: (c) => hasLabel(c, 'ai-planned') && !hasLabel(c, 'ai-built'),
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

  // The pre-pass may have run for minutes and step 0 changed labels: the queue fetches the lists again,
  // once each in this cycle (several stages may share "Doing").
  const listCache = new Map();
  const seenCardIds = new Set();
  const stageDeps = { config, trello, gh, gemini, telegram, dryRun, state: runnerState, ...(runCmd ? { runCmd } : {}) };

  for (const item of queue) {
    if (processed >= limit) break;
    if (!item.list) continue;
    if (!listCache.has(item.list)) listCache.set(item.list, (await trello.getCardsInList(item.list)) || []);
    const cards = listCache.get(item.list);
    for (const card of cards) {
      if (processed >= limit) break;
      if (seenCardIds.has(card.id)) continue;
      // A blocked card waits for the pre-pass; a card whose failure report is pending waits for it to be posted.
      if (isBlocked(card) || skip.has(card.id)) continue;
      if (config.requireProjectLabel && !hasCardProjectLabel(card)) continue;
      if (item.filter && !item.filter(card)) continue;

      seenCardIds.add(card.id);
      const res = await item.fn({ card, ...stageDeps });
      // A blocked result does not count: cards that keep blocking would otherwise starve the queue.
      if (res && res.status !== 'waiting' && res.status !== 'skipped' && res.status !== 'blocked') {
        processed += 1;
      }
      if (config.selfHealEnabled && !dryRun && res && (res.status === 'failed' || res.status === 'blocked')) {
        const triage = classifyFailure({ error: res.error || res.reason || '', stack: res.output || '', failingFile: res.failingFile || '', failureClass: res.failureClass || null });
        if (triage === 'harness') {
          try {
            const incidentStore = new HarnessIncidentStore({ logDir: config.logDir });
            const recorded = incidentStore.recordFailure({
              cardId: card.id,
              stage: item.stage,
              failureClass: res.failureClass || 'stage-error',
              error: res.error || res.reason || '',
              failingFile: res.failingFile || '',
            });
            if (recorded.shouldTrigger) {
              await runHarnessFixStage({
                incident: recorded.incident,
                card,
                config,
                gh,
                gemini,
                telegram,
                dryRun,
                incidentStore,
                ...(runCmd ? { runCmd } : {}),
              });
            }
          } catch (_) {
            // Self-heal errors are isolated and never crash the poll cycle.
          }
        }
      }
      summary.push({ stage: item.stage, card: card.idShort, ...res });
    }
  }

  if (!dryRun) {
    const { state: overallState, cards } = summarizePollState(summary);
    writeWatcherStatus({ config, payload: { state: overallState, active: null, cards } });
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

  // Whose comment answers an open question. Nobody in the team: every question waits for ever.
  let team = [];
  let teamError = null;
  try {
    team = loadTeam(config);
  } catch (err) {
    teamError = err.message || String(err);
  }
  if (team.length === 0) allOk = false;
  console.log(`${team.length > 0 ? '✅' : '❌'} team: ${team.length > 0
    ? `${team.length} member(s) (${fs.existsSync(config.teamPath) ? config.teamPath : `${config.rolesPath}, the older roles file: move it to team.json`})`
    : teamError || `nobody (${config.teamPath}): no question is answered and no release is started by a reply`}`);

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
    const forceReplace = process.env.SDLC_SUPERVISOR === '1';
    acquireLoopLock({ logDir: config.logDir, forceReplace });
    process.once('exit', () => releaseLoopLock({ logDir: config.logDir }));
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
  createDeps,
  pollOnce,
  runDoctor,
  shouldRunOperateProbes,
  recordOperateProbeRun,
  acquireLoopLock,
  releaseLoopLock,
};

'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { loadConfig } = require('./lib/config');
const { GitHubClient } = require('./lib/github');
const { TrelloClient } = require('./lib/trello');
const { TelegramClient } = require('./lib/telegram');
const { RunnerState } = require('./lib/claims');
const { HarnessIncidentStore } = require('./lib/harness-incidents');
const { runShellCommand } = require('./stages/common');

const AI_FAILED_LABELS = [
  'ai-define-failed',
  'ai-design-failed',
  'ai-build-failed',
  'ai-verify-failed',
  'ai-release-failed',
  'ai-operate-failed',
  'ai-learn-failed',
  'ai-blocked:env',
];

function extractMergedRootCauses(logText) {
  const ids = new Set();
  const re = /^\s*Harness-Root-Cause:\s*([A-Za-z0-9_-]+)/gm;
  let m;
  while ((m = re.exec(String(logText || ''))) !== null) {
    ids.add(m[1]);
  }
  return [...ids];
}

async function clearCardHolds({ cardId, trello, state }) {
  if (state && typeof state.clearBlocked === 'function') {
    state.clearBlocked(cardId);
  }
  if (trello && typeof trello.removeLabelFromCard === 'function') {
    for (const label of AI_FAILED_LABELS) {
      await trello.removeLabelFromCard(cardId, label).catch(() => {});
    }
  }
}

function defaultIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function defaultFindLoopPids() {
  if (process.platform === 'win32') return [];
  try {
    const out = execFileSync('pgrep', ['-f', 'sdlc-runner/cli.js loop'], { encoding: 'utf8' });
    return out.split(/\r?\n/).map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
  } catch (_) {
    return [];
  }
}

/**
 * Terminate any orphaned `cli.js loop` processes (from `loop.pid` or `findLoopPids`)
 * that are not the supervisor's active child, ensuring only a single loop runs.
 */
function cleanupOrphanLoops({
  logDir = null,
  activePid = null,
  isAlive = defaultIsAlive,
  findLoopPids = defaultFindLoopPids,
  killFn = (p) => { try { process.kill(p, 'SIGTERM'); } catch (_) {} },
} = {}) {
  const candidates = new Set(findLoopPids() || []);
  const lockFile = logDir ? path.join(logDir, 'loop.pid') : null;
  if (lockFile && fs.existsSync(lockFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
      const lockPid = Number(parsed && parsed.pid);
      if (lockPid > 0) candidates.add(lockPid);
    } catch (_) {
      // Ignore corrupt lock file.
    }
  }
  const killed = [];
  for (const pid of candidates) {
    if (pid === process.pid || (activePid && pid === activePid)) continue;
    if (isAlive(pid)) {
      killFn(pid);
      killed.push(pid);
    }
  }
  if (killed.length > 0 && lockFile && fs.existsSync(lockFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
      if (killed.includes(Number(parsed && parsed.pid))) fs.unlinkSync(lockFile);
    } catch (_) {}
  }
  return killed;
}

/**
 * Single supervisor check cycle:
 * - Fetch `origin/main` in `harnessRepo`.
 * - If unchanged: keep `loop` running untouched.
 * - If advanced: stop `loop` gracefully, fast-forward `main`, run canary (`npm test` + `doctor`).
 *   - Canary fail: `git reset --hard <prevSha>`, restart `loop`, send Telegram alert.
 *   - Canary pass: clear holds on linked cards for merged `rootCauseId`(s), restart `loop`, trigger poll.
 */
async function checkAndAdvance({
  harnessRepo,
  configPath,
  gh,
  runCmd = null,
  telegram = null,
  incidentStore = null,
  trello = null,
  state = null,
  stopLoop,
  startLoop,
  triggerPoll = async () => {},
  cleanupOrphans = null,
}) {
  if (typeof cleanupOrphans === 'function') cleanupOrphans();
  const execCmd = runCmd || runShellCommand;
  gh.git(['fetch', 'origin', 'main'], harnessRepo);
  const prevSha = gh.git(['rev-parse', 'HEAD'], harnessRepo).trim();
  const newSha = gh.git(['rev-parse', 'origin/main'], harnessRepo).trim();

  if (prevSha === newSha) {
    return { status: 'unchanged', sha: prevSha };
  }

  await stopLoop();

  try {
    gh.git(['merge', '--ff-only', 'origin/main'], harnessRepo);
  } catch (err) {
    await startLoop();
    if (telegram && telegram.isConfigured()) {
      await telegram.sendMessage(`⚠️ Harness supervisor could not fast-forward main (${prevSha.slice(0, 7)} -> ${newSha.slice(0, 7)}): ${err.message}`).catch(() => {});
    }
    return { status: 'non-fast-forward', sha: prevSha, error: err.message };
  }

  const canaryCmds = [
    'npm test',
    `node tools/sdlc-runner/cli.js doctor --config ${configPath}`,
  ];
  for (const cmd of canaryCmds) {
    const res = await execCmd(cmd, harnessRepo, 10 * 60 * 1000);
    if (!res || !res.ok) {
      gh.git(['reset', '--hard', prevSha], harnessRepo);
      await startLoop();
      if (telegram && telegram.isConfigured()) {
        await telegram.sendMessage(`🚨 Harness canary failed (${cmd}) on ${newSha.slice(0, 7)}; rolled back to ${prevSha.slice(0, 7)}.`).catch(() => {});
      }
      return { status: 'rolled-back', sha: prevSha, failedCmd: cmd };
    }
  }

  const logText = gh.git(['log', `${prevSha}..${newSha}`, '--format=%B'], harnessRepo);
  const mergedIds = extractMergedRootCauses(logText);
  const clearedCards = [];

  if (incidentStore) {
    for (const id of mergedIds) {
      const inc = incidentStore.get(id);
      if (!inc) continue;
      for (const cardId of inc.cards || []) {
        await clearCardHolds({ cardId, trello, state });
        clearedCards.push(cardId);
      }
      incidentStore.markResolved(id);
    }
  }

  await startLoop();
  await triggerPoll();

  return { status: 'updated', prevSha, newSha, mergedIds, clearedCards: [...new Set(clearedCards)] };
}

function startSupervisor({ configPath, harnessRepo = path.resolve(__dirname, '../..'), intervalMs = 60 * 1000 }) {
  const config = loadConfig(configPath);
  const gh = new GitHubClient();
  const trello = new TrelloClient({ apiKey: config.trello.apiKey, token: config.trello.token, boardId: config.trello.boardId });
  const telegram = new TelegramClient({ botToken: config.telegram.botToken, chatId: config.telegram.chatId, allowedUserIds: config.telegram.allowedUserIds });
  const state = new RunnerState({ logDir: config.logDir });
  const incidentStore = new HarnessIncidentStore({ logDir: config.logDir });

  let child = null;
  const startLoop = async () => {
    if (child && !child.killed) return;
    cleanupOrphanLoops({ logDir: config.logDir, activePid: null });
    child = spawn(process.execPath, [path.join(__dirname, 'cli.js'), 'loop', '--config', configPath], {
      cwd: harnessRepo,
      stdio: 'inherit',
      env: { ...process.env, SDLC_SUPERVISOR: '1' },
    });
  };
  const stopLoop = async () => {
    if (!child || child.exitCode !== null) { child = null; return; }
    await new Promise((resolve) => {
      child.once('exit', () => { child = null; resolve(); });
      child.kill('SIGTERM');
      setTimeout(() => { if (child) child.kill('SIGKILL'); resolve(); }, 5000);
    });
  };
  const triggerPoll = async () => {
    await runShellCommand(`node tools/sdlc-runner/cli.js watch --config ${configPath}`, harnessRepo, 5 * 60 * 1000).catch(() => {});
  };
  const cleanupOrphans = () => cleanupOrphanLoops({ logDir: config.logDir, activePid: child ? child.pid : null });

  startLoop();
  const timer = setInterval(() => {
    checkAndAdvance({ harnessRepo, configPath, gh, telegram, incidentStore, trello, state, stopLoop, startLoop, triggerPoll, cleanupOrphans }).catch(() => {});
  }, intervalMs);

  return { stop: async () => { clearInterval(timer); await stopLoop(); } };
}

if (require.main === module) {
  const idx = process.argv.indexOf('--config');
  const configPath = idx >= 0 ? process.argv[idx + 1] : null;
  if (!configPath) {
    console.error('Usage: node tools/sdlc-runner/supervisor.js --config <path>');
    process.exit(1);
  }
  startSupervisor({ configPath });
}

module.exports = {
  checkAndAdvance,
  extractMergedRootCauses,
  clearCardHolds,
  cleanupOrphanLoops,
  startSupervisor,
};

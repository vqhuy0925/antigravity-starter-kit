'use strict';

const fs = require('fs');
const path = require('path');
const { getRepairRounds, getStageModel } = require('./config');
const { runPreflight } = require('./preflight');
const { takeSnapshot, changedSince, restoreChanges, commitPaths } = require('./snapshot');
const { matchesAny, isTestFile } = require('./rails');
const { StageFailure, formatFailureComment, tailOutput } = require('./failure');
const { appendCardEvent } = require('./events');
const { getBaseResult } = require('./base-check');
const { prepareStageWorkspace } = require('./gemini');
const { writeKnowledgeIndex } = require('./knowledge');
const { writeWatcherStatus } = require('./watcher-status');
const { AI_COMMENT_PREFIX } = require('./trello');
const {
  runShellCommand,
  resolveSkillDir,
  getProjectRepos,
  getWorkspaceDocsDir,
  getReposContext,
  createProjectWorktrees,
  removeProjectWorktrees,
  verifyProjectRails,
} = require('../stages/common');

const SEP = '\u0000';

const NEXT_ENVIRONMENT = 'Fix the machine as the cause says. The runner checks again at each poll and goes on by itself when it is green.';
const NEXT_BASE_RED = 'The base branch fails the same command; repair it first. The runner checks the base again at each poll and goes on by itself when it is green.';

/** What the engine keeps about a run that callbacks do not need to see. */
const internals = new WeakMap();

function priv(run) {
  return internals.get(run);
}

function now(run) {
  const clock = run.def.ctx.now;
  return clock ? clock() : Date.now();
}

function createRun(def) {
  const { config, card } = def.ctx;
  const run = {
    worktreePath: path.join(config.worktreeRoot, def.worktreeName),
    worktrees: [],
    snapshot: null,
    roundsUsed: 0,
    checkpoints: [],
    restored: [],
    /** Protected paths an agent step changed outside repair rounds (allowed, listed: spec 3.6). */
    protectedChanged: [],
    data: {},
    def,
    /** A log file under `<logDir>/runs/` for a gate or command of this stage. */
    logPathFor(name) {
      const stamp = new Date(now(run)).toISOString().replace(/[:.]/g, '-');
      const safe = String(name).replace(/[^A-Za-z0-9._-]+/g, '-');
      return path.join(config.logDir, 'runs', `${card.idShort}-${def.name}-${safe}-${stamp}.log`);
    },
    /** The environment of every gate command (spec 4.3), and the evidence directory it names (created). */
    gateEnv() {
      const evidenceDir = path.join(run.worktreePath, '.define', 'evidence');
      fs.mkdirSync(evidenceDir, { recursive: true });
      return {
        evidenceDir,
        env: { CI: '1', SDLC_CARD: String(card.idShort), SDLC_STORY_SLUG: String(def.storySlug), SDLC_EVIDENCE_DIR: evidenceDir },
      };
    },
    /** A read-only agent run from a runner step: whatever it changed outside `.define/` is restored. */
    readOnlyAgent(step) {
      return runAgentStep(run, { ...step, type: 'agent', readOnly: true });
    },
  };
  // pending: { snap, stage } of agent work not judged or committed yet; salvage: 'committed' | 'kept'.
  // budget: { max, used } repair rounds of the current segment; segmentStart: first step of that segment.
  internals.set(run, {
    worktreesAttempted: false, keepWorktree: false, pushError: null, pending: null, salvage: null, budget: null, segmentStart: 0,
  });
  return run;
}

function logEvent(run, name, result, startedAt, logPath = null) {
  const { config, card } = run.def.ctx;
  try {
    appendCardEvent(config.logDir, card.idShort, { stage: run.def.name, name, result, ms: now(run) - startedAt, logPath });
  } catch (_) {
    // The event log is a record, never a reason to fail a stage.
  }
}

function toFailure(err) {
  if (err instanceof StageFailure) return err;
  const message = err && err.message ? err.message : String(err);
  return new StageFailure({ failureClass: 'harness', cause: message, output: (err && err.stack) || '' });
}

function hasCardLabel(card, name) {
  return (card.labels || []).some((l) => l.name === name);
}

function displayPath(wt, file) {
  return wt.relDir ? `${wt.relDir}/${file}` : file;
}

// ---- tree state -------------------------------------------------------------------------------

function isTracked(gh, wt, file) {
  return Boolean(gh.git(['--literal-pathspecs', 'ls-files', '--', file], wt.wtPath));
}

/** Content hashes of every dirty file, and the content itself, so a later step can be undone exactly. */
function captureTree(run) {
  const { gh } = run.def.ctx;
  const hashes = takeSnapshot(gh, run.worktrees);
  const saved = new Map();
  for (const wt of run.worktrees) {
    const prefix = `${wt.key}${SEP}`;
    for (const key of hashes.keys()) {
      if (!key.startsWith(prefix)) continue;
      const full = path.join(wt.wtPath, key.slice(prefix.length));
      saved.set(key, fs.existsSync(full) && fs.statSync(full).isFile() ? fs.readFileSync(full) : null);
    }
  }
  return { hashes, saved };
}

/** Changes since `snap`, without files that appeared and vanished again (neither on disk nor tracked). */
function changesSince(run, snap) {
  const { gh } = run.def.ctx;
  const all = changedSince(gh, run.worktrees, snap.hashes);
  const result = {};
  for (const wt of run.worktrees) {
    result[wt.key] = (all[wt.key] || []).filter(
      (f) => fs.existsSync(path.join(wt.wtPath, f)) || isTracked(gh, wt, f)
    );
  }
  return result;
}

/**
 * Put changed files back as they were at `snap`: a file dirty then gets its old content, any other
 * goes back to HEAD (untracked ones are deleted). `trackedOnly` leaves untracked files alone.
 * Returns the restored paths per repository.
 */
function restoreTo(run, snap, changedByRepo, { trackedOnly }) {
  const { gh } = run.def.ctx;
  const restored = {};
  for (const wt of run.worktrees) {
    restored[wt.key] = [];
    const toHead = [];
    for (const file of changedByRepo[wt.key] || []) {
      if (trackedOnly && !isTracked(gh, wt, file)) continue;
      const key = `${wt.key}${SEP}${file}`;
      if (!snap.saved.has(key)) {
        toHead.push(file);
        continue;
      }
      const full = path.join(wt.wtPath, file);
      const content = snap.saved.get(key);
      if (content === null) fs.rmSync(full, { recursive: true, force: true });
      else {
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
      }
      restored[wt.key].push(file);
    }
    restored[wt.key].push(...restoreChanges(gh, wt, toHead));
  }
  return restored;
}

function judgeRails(run, stage, changedByRepo) {
  const { gh } = run.def.ctx;
  return verifyProjectRails({
    gh, proj: run.def.proj, worktrees: run.worktrees, stage, storySlug: run.def.storySlug, changedByRepo,
  });
}

function railsFailure(rails, snap) {
  const first = rails.violations[0];
  const more = rails.violations.length > 1 ? ` (and ${rails.violations.length - 1} more)` : '';
  return { gate: 'rails', cause: `${first}${more}`, output: rails.violations.join('\n'), logPath: null, uncommitted: snap };
}

/** Commit what changed as a local checkpoint, one commit per repository. Nothing in dryRun. */
function checkpoint(run, changedByRepo, message, stage) {
  const { gh, config, dryRun } = run.def.ctx;
  if (dryRun) return;
  for (const wt of run.worktrees) {
    const sha = commitPaths({
      gh,
      wt,
      paths: changedByRepo[wt.key] || [],
      message,
      model: getStageModel(config, stage),
      harnessVersion: config.harnessVersion,
      runBy: config.runBy,
      cli: config.cli,
    });
    if (sha) run.checkpoints.push(sha);
  }
}

// ---- lifecycle points -------------------------------------------------------------------------

/** Point 2: preflight. Red is class environment, before any worktree exists. */
async function checkPreflight(run) {
  const { def } = run;
  if (!def.preflight) return;
  const startedAt = now(run);
  const { config } = def.ctx;
  const runCmd = def.ctx.runCmd || runShellCommand;
  const res = await runPreflight({ config, proj: def.proj, set: def.preflight, runCmd, tools: true });
  logEvent(run, 'preflight', res.ok ? 'green' : 'red', startedAt);
  if (res.ok) return;
  throw new StageFailure({
    failureClass: 'environment',
    cause: `preflight ${res.failures.map((f) => f.name).join(', ')} failed`,
    output: res.failures.map((f) => `${f.name}: ${f.detail}`).join('\n'),
  });
}

/** Point 3: worktrees, then each repository's setupCommand; tracked files setup dirtied are restored. */
async function prepareWorkspace(run) {
  const { def } = run;
  const { gh, config } = def.ctx;
  const runCmd = def.ctx.runCmd || runShellCommand;
  priv(run).worktreesAttempted = true;
  run.worktrees = createProjectWorktrees({
    gh,
    proj: def.proj,
    worktreePath: run.worktreePath,
    branchName: def.branchName,
    fromOrigin: def.fromOrigin === undefined ? true : def.fromOrigin,
  });
  if (!def.skipSetup) {
    for (const wt of run.worktrees) {
      if (!wt.setupCommand) continue;
      const startedAt = now(run);
      const before = captureTree(run);
      const timeoutMs = (wt.checkTimeoutMinutes || config.checkTimeoutMinutes || 20) * 60 * 1000;
      const logPath = run.logPathFor(`setup-${wt.key}`);
      const res = await runCmd(wt.setupCommand, wt.wtPath, timeoutMs, null, logPath);
      restoreTo(run, before, changesSince(run, before), { trackedOnly: true });
      logEvent(run, `setup-${wt.key}`, res.ok ? 'green' : 'red', startedAt, logPath);
      if (!res.ok) {
        const why = res.startFailed ? 'could not start' : res.timedOut ? 'timed out' : `failed (exit ${res.exitCode})`;
        throw new StageFailure({
          failureClass: 'environment',
          cause: `setupCommand ${why} in ${wt.key}: ${wt.setupCommand}`,
          output: tailOutput(String(res.stdout || '').trim() ? res.stdout : res.stderr),
          logPath,
        });
      }
    }
  }
}

function revOrNull(gh, wt, rev) {
  try {
    return gh.git(['rev-parse', '-q', '--verify', rev], wt.wtPath) || null;
  } catch (_) {
    return null;
  }
}

/** HEAD and the merge in progress (or null) of each worktree, before an agent runs. */
function recordHeads(run) {
  const { gh } = run.def.ctx;
  const heads = new Map();
  for (const wt of run.worktrees) {
    heads.set(wt.key, { head: revOrNull(gh, wt, 'HEAD'), mergeHead: revOrNull(gh, wt, 'MERGE_HEAD') });
  }
  return heads;
}

/** Nothing of this run is pushed: the worktree is kept and the comment says why. */
function holdPush(run, why) {
  const p = priv(run);
  p.noPush = why;
  p.keepWorktree = true;
}

/**
 * The runner commits, never the agent (spec 3.5): a commit the agent made is undone with
 * `reset --mixed`, so what it held stays in the tree and is judged by rails, the secret scan and the
 * protected-path check like any other change. A merge in progress before the run that the agent
 * committed is put back in progress (`reset --soft` keeps the resolved index). HEAD moved with a merge
 * of the agent's own in progress, or an undo that fails, stops the stage and pushes nothing.
 */
function undoAgentCommits(run, heads) {
  const { gh } = run.def.ctx;
  for (const wt of run.worktrees) {
    const before = heads.get(wt.key);
    if (!before || !before.head) continue;
    const head = revOrNull(gh, wt, 'HEAD');
    if (head === before.head) continue;
    const mergeNow = revOrNull(gh, wt, 'MERGE_HEAD');
    if (mergeNow) {
      holdPush(run, `the agent committed and left a merge in progress in ${wt.key}`);
      throw new StageFailure({
        failureClass: 'needs-human',
        cause: `the agent committed in ${wt.key} and left a merge in progress; nothing was pushed`,
      });
    }
    try {
      if (before.mergeHead) {
        gh.git(['reset', '-q', '--soft', before.head], wt.wtPath);
        const mergeHeadFile = path.resolve(wt.wtPath, gh.git(['rev-parse', '--git-path', 'MERGE_HEAD'], wt.wtPath));
        fs.writeFileSync(mergeHeadFile, `${before.mergeHead}\n`);
      } else {
        gh.git(['reset', '-q', '--mixed', before.head], wt.wtPath);
      }
    } catch (err) {
      holdPush(run, `the commits the agent made in ${wt.key} could not be undone`);
      throw new StageFailure({
        failureClass: 'harness',
        cause: `the commits the agent made in ${wt.key} could not be undone: ${err.message || err}`,
      });
    }
  }
}

/** `runAgent`, then whatever the agent committed is undone, whether the run succeeded or not. */
async function runAgentUncommitted(run, args) {
  const heads = recordHeads(run);
  let res;
  try {
    res = await runAgent(run, args);
  } catch (err) {
    undoAgentCommits(run, heads);
    throw err;
  }
  undoAgentCommits(run, heads);
  return res;
}

/** Run the agent CLI; a non-zero exit or a timeout gets one more run, then class agent. */
async function runAgent(run, { stage, skill, files, timeoutMinutes }) {
  const { gemini, card, config } = run.def.ctx;
  fs.rmSync(path.join(run.worktreePath, '.define', 'skill'), { recursive: true, force: true });
  prepareStageWorkspace({
    worktreePath: run.worktreePath,
    skillDir: resolveSkillDir(config, skill),
    files: { 'card.json': card, ...(files || {}) },
  });
  // What the project already decided, from the run's own worktree. Never a reason to fail a stage.
  if (run.def.knowledge !== false) {
    writeKnowledgeIndex({ worktreePath: run.worktreePath, worktrees: run.worktrees, proj: run.def.proj, stage: stage || run.def.name });
  }
  // Without a limit of the step's own, the agent runner chooses one by stage.
  const args = { stage, worktreePath: run.worktreePath, cardId: card.idShort, ...(timeoutMinutes ? { timeoutMinutes } : {}) };
  let res = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    res = (await gemini.runStage(args)) || {};
    if (res.exitCode === 0 && !res.timedOut) return res;
    if (res.startFailed) {
      throw new StageFailure({
        failureClass: 'environment',
        cause: `agent CLI (${config.cli || 'agy'}) could not start for ${stage}`,
        output: tailOutput(res.stderr || res.stdout || ''),
        logPath: res.logPath || null,
      });
    }
  }
  const why = res.timedOut ? 'timed out' : `exited ${res.exitCode}`;
  throw new StageFailure({
    failureClass: 'agent',
    cause: `agent CLI (${config.cli || 'agy'}) ${why} twice in ${stage}`,
    output: tailOutput(res.stderr || res.stdout || ''),
    logPath: res.logPath || null,
  });
}

/** An agent step. Returns a red `rails` gate, or null. */
async function runAgentStep(run, step) {
  const { def } = run;
  const { card } = def.ctx;
  const startedAt = now(run);
  if (step.skipIf && step.skipIf(run)) {
    logEvent(run, step.name, 'skipped', startedAt);
    return null;
  }
  const snap = captureTree(run);
  run.snapshot = snap.hashes;
  if (!step.readOnly) priv(run).pending = { snap, stage: step.stage };
  const res = await runAgentUncommitted(run, {
    stage: step.stage, skill: step.skill, files: step.files ? step.files(run) : {}, timeoutMinutes: step.timeoutMinutes,
  });
  const changed = changesSince(run, snap);

  if (step.readOnly) {
    const restored = restoreTo(run, snap, changed, { trackedOnly: false });
    for (const wt of run.worktrees) {
      for (const file of restored[wt.key]) {
        if (!matchesAny(file, wt.generatedPaths || [])) run.restored.push(displayPath(wt, file));
      }
    }
    logEvent(run, step.name, 'ok', startedAt, res.logPath);
    return null;
  }

  const rails = judgeRails(run, step.stage, changed);
  if (!rails.ok) {
    logEvent(run, step.name, 'rails-red', startedAt, res.logPath);
    return railsFailure(rails, snap);
  }
  // Judged before the checkpoint: a deleted test file is recognised while it is still tracked.
  const touched = protectedChanges(run, changed);
  const message = step.commitMessage || `wip(${def.proj.name}): ${def.name} checkpoint for #${card.idShort}`;
  checkpoint(run, changed, message, step.stage);
  priv(run).pending = null;
  if (step.countsAsRepair && touched.length > 0) {
    logEvent(run, step.name, 'needs-human', startedAt, res.logPath);
    throw new StageFailure({
      failureClass: 'needs-human',
      cause: `${step.name} changed what the gates depend on: ${touched.map(describeTouched).join(', ')}`,
      logPath: res.logPath || null,
    });
  }
  for (const t of touched) {
    if (t.kind === 'protected' && !run.protectedChanged.includes(t.path)) run.protectedChanged.push(t.path);
  }
  logEvent(run, step.name, 'ok', startedAt, res.logPath);
  return null;
}

function findRepo(run, key) {
  const repos = getProjectRepos(run.def.proj);
  return repos.find((r) => r.key === key) || repos[0];
}

/**
 * A gate step. Tracked files it dirtied are put back, unless the step `keepsTree` (a merge: what it
 * left is the state the repair round starts from, and its snapshot is taken after it).
 * Returns a red gate, or null when green or skipped. A command that cannot start or timed out is
 * class environment; `needsHuman` is class needs-human at once; a red the base branch shares is base-red.
 */
async function runGate(run, step) {
  const { def } = run;
  const { gh, config, card } = def.ctx;
  const startedAt = now(run);
  if (step.skipIf && step.skipIf(run)) {
    logEvent(run, step.name, 'skipped', startedAt);
    return null;
  }
  const before = step.keepsTree ? null : captureTree(run);
  let res;
  try {
    res = (await step.run(run)) || {};
  } finally {
    if (before) restoreTo(run, before, changesSince(run, before), { trackedOnly: true });
  }
  const logPath = res.logPath || null;
  if (res.ok) {
    logEvent(run, step.name, 'green', startedAt, logPath);
    return null;
  }
  if (res.needsHuman) {
    logEvent(run, step.name, 'needs-human', startedAt, logPath);
    throw new StageFailure({ failureClass: 'needs-human', cause: `${step.name}: ${res.cause || 'red'}`, output: res.output || '', logPath });
  }
  // A command that could not start or timed out measured nothing: no base lookup, no repair round.
  if (res.startFailed || res.timedOut) {
    const why = res.startFailed ? 'could not start' : 'timed out';
    logEvent(run, step.name, res.startFailed ? 'start-failed' : 'timed-out', startedAt, logPath);
    throw new StageFailure({
      failureClass: 'environment',
      cause: `${step.name}: command ${why}${res.repo ? ` in ${res.repo}` : ''}${res.command ? `: ${res.command}` : ''}`,
      output: res.output || '',
      logPath,
    });
  }
  if (step.blameBase && !hasCardLabel(card, 'base-red')) {
    const repo = findRepo(run, res.repo);
    const command = res.command || repo.checkCommand;
    const runCmd = def.ctx.runCmd || runShellCommand;
    const base = await getBaseResult({ gh, repo, command, config, runCmd });
    if (!base.ok) {
      logEvent(run, step.name, 'base-red', startedAt, base.logPath);
      const failure = new StageFailure({
        failureClass: 'base-red',
        cause: `${step.name} is red on ${repo.baseBranch} too (${repo.key} at ${base.sha.slice(0, 7)}): ${command}`,
        output: base.output,
        logPath: base.logPath,
      });
      failure.repos = [repo.key];
      failure.sha = base.sha;
      if (def.onBaseRed) {
        try {
          await def.onBaseRed(run, failure);
        } catch (_) {
          // The stage's own report on a red base never changes the class.
        }
      }
      throw failure;
    }
  }
  logEvent(run, step.name, 'red', startedAt, logPath);
  return {
    gate: step.name,
    cause: res.cause || 'red',
    output: res.output || '',
    logPath,
    repo: res.repo,
    command: res.command,
    afterRepair: typeof res.afterRepair === 'function' ? res.afterRepair : null,
  };
}

/**
 * The step a repair round stands in for: the last writing agent step up to the red one, or null.
 * The round is judged by its rails (else `repair`) and runs with its time limit.
 */
function repairedStep(steps, redIndex) {
  for (let i = redIndex; i >= 0; i--) {
    const step = steps[i];
    if (step.type === 'agent' && !step.readOnly) return step;
  }
  return null;
}

/**
 * Protected paths changed, and test files deleted, in `changedByRepo`: [{ path, kind }] with the path
 * as the stage comment shows it and kind 'protected' or 'test-deleted'.
 */
function protectedChanges(run, changedByRepo) {
  const { gh } = run.def.ctx;
  const found = [];
  for (const wt of run.worktrees) {
    for (const file of changedByRepo[wt.key] || []) {
      if (matchesAny(file, wt.protectedPaths || [])) {
        found.push({ path: displayPath(wt, file), kind: 'protected' });
      } else if (isTestFile(file) && !fs.existsSync(path.join(wt.wtPath, file)) && isTracked(gh, wt, file)) {
        found.push({ path: displayPath(wt, file), kind: 'test-deleted' });
      }
    }
  }
  return found;
}

function describeTouched(t) {
  return `${t.path} (${t.kind === 'protected' ? 'protected path' : 'test file deleted'})`;
}

function failureText(red) {
  let output = red.output || '';
  if (red.logPath && fs.existsSync(red.logPath)) {
    try {
      output = fs.readFileSync(red.logPath, 'utf8');
    } catch (_) {
      // Keep the output the gate returned.
    }
  }
  return `# ${red.gate} failed: ${red.cause}\n\n${output}\n`;
}

function repairContext(run) {
  const { def } = run;
  const repos = getReposContext(def.proj);
  return {
    project: def.proj.name,
    docsDir: getWorkspaceDocsDir(def.proj),
    storySlug: def.storySlug,
    branchName: def.branchName,
    ...(repos ? { repos } : {}),
  };
}

/**
 * Run the gate steps of the current segment (from the last step that set `repairBudget`) up to and
 * including `redIndex` again, except `skipIndex`. The first red one (with its `index`), or null.
 */
async function rerunGates(run, redIndex, skipIndex = -1) {
  const steps = run.def.steps;
  for (let i = priv(run).segmentStart; i <= redIndex; i++) {
    if (steps[i].type !== 'gate' || i === skipIndex) continue;
    const red = await runGate(run, steps[i]);
    if (red) return { ...red, index: i };
  }
  return null;
}

/** The repair rounds of the current segment: the stage's `maxRepairRounds` until a step sets `repairBudget`. */
function currentBudget(run) {
  const p = priv(run);
  if (!p.budget) p.budget = { max: getRepairRounds(run.def.ctx.config, run.def.name), used: 0 };
  return p.budget;
}

/**
 * Repair rounds for the red gate at `redIndex`, until every gate up to it is green or the rounds
 * are used. Throws StageFailure (needs-human, story-red, agent, environment, base-red) otherwise.
 * A red gate with `afterRepair` (a conflicted merge) is finished by that function after a round,
 * instead of being run again; until it says ok, what the rounds changed stays uncommitted.
 */
async function repairGate(run, redIndex, failure) {
  const { def } = run;
  const { card } = def.ctx;
  const budget = currentBudget(run);
  const repaired = repairedStep(def.steps, redIndex);
  const railsStage = repaired ? repaired.stage : 'repair';
  let current = { index: redIndex, ...failure };
  // Changes not committed yet (a red rails gate, an unfinished merge) are judged again from where they started.
  let base = failure.uncommitted || null;
  let finishing = current.afterRepair ? current : null;

  while (budget.used < budget.max) {
    budget.used += 1;
    run.roundsUsed += 1;
    const n = run.roundsUsed;
    const name = `repair-${n}`;
    const startedAt = now(run);
    const snap = base || captureTree(run);
    run.snapshot = snap.hashes;
    priv(run).pending = { snap, stage: railsStage };
    const res = await runAgentUncommitted(run, {
      stage: 'repair',
      skill: 'sdlc-repair',
      files: { 'failure.md': failureText(current), 'context.json': repairContext(run) },
      timeoutMinutes: repaired ? repaired.timeoutMinutes : undefined,
    });
    const changed = changesSince(run, snap);
    const rails = judgeRails(run, railsStage, changed);
    if (!rails.ok) {
      current = railsFailure(rails, snap);
      base = snap;
      logEvent(run, name, 'rails-red', startedAt, res.logPath);
      continue;
    }
    base = null;
    const touched = protectedChanges(run, changed);
    const message = `wip(${def.proj.name}): ${def.name} repair ${n} for #${card.idShort}`;
    let finished = null;
    if (finishing) {
      finished = (await finishing.afterRepair(run, changed)) || {};
      // Only a finished gate leaves a tree that can be committed (an open merge cannot be).
      if (finished.ok) checkpoint(run, changesSince(run, snap), message, railsStage);
    } else {
      checkpoint(run, changed, message, railsStage);
    }
    priv(run).pending = null;
    if (touched.length > 0) {
      logEvent(run, name, 'needs-human', startedAt, res.logPath);
      throw new StageFailure({
        failureClass: 'needs-human',
        cause: `repair round ${n} changed what the gate depends on: ${touched.map(describeTouched).join(', ')}`,
        output: current.output,
        logPath: current.logPath,
      });
    }
    if (finished && !finished.ok) {
      current = { ...finishing, cause: finished.cause || 'still red', output: finished.output || '', logPath: null };
      base = snap;
      logEvent(run, name, 'red', startedAt, res.logPath);
      continue;
    }
    const skip = finishing ? finishing.index : -1;
    finishing = null;
    current = await rerunGates(run, redIndex, skip);
    if (current && current.afterRepair) finishing = current;
    logEvent(run, name, current ? 'red' : 'green', startedAt, res.logPath);
    if (!current) {
      fs.rmSync(path.join(run.worktreePath, '.define', 'failure.md'), { force: true });
      return;
    }
  }

  if (current.uncommitted) priv(run).keepWorktree = true;
  throw new StageFailure({
    failureClass: 'story-red',
    cause: `${current.gate}: ${current.cause}`,
    output: current.output,
    logPath: current.logPath,
  });
}

/** Point 4: the steps in order. Returns a runner step's `stop` result, or null. */
async function runSteps(run) {
  const steps = run.def.steps;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (step.repairBudget !== undefined) {
      // A new segment: the red gates from here on share these rounds, counted from zero.
      priv(run).budget = { max: Number(step.repairBudget), used: 0 };
      priv(run).segmentStart = i;
    }
    if (step.type === 'runner') {
      const startedAt = now(run);
      const res = await step.run(run);
      const stop = res && res.stop;
      logEvent(run, step.name, stop ? 'stop' : 'ok', startedAt);
      if (stop) return stop;
      continue;
    }
    let red;
    if (step.type === 'agent') red = await runAgentStep(run, step);
    else if (step.type === 'gate') red = await runGate(run, step);
    else throw new Error(`Unknown step type '${step.type}' in stage ${run.def.name}`);
    if (red) await repairGate(run, i, red);
  }
  return null;
}

/** Point 5: push every repository whose branch has commits no remote branch has. A failure keeps the worktree. */
function pushWork(run) {
  const { gh, dryRun } = run.def.ctx;
  if (dryRun || priv(run).noPush) return;
  for (const wt of run.worktrees) {
    try {
      const ahead = Number(gh.git(['rev-list', '--count', 'HEAD', '--not', '--remotes=origin'], wt.wtPath) || 0);
      if (ahead > 0) {
        gh.pushBranch(wt.wtPath, run.def.branchName);
        priv(run).pushed = true;
      }
    } catch (err) {
      priv(run).pushError = `${wt.key}: ${err.message || err}`;
      priv(run).keepWorktree = true;
    }
  }
}

/**
 * After a failure, keep agent work that was never judged (design 3.5): rails green, commit it as a
 * checkpoint; rails red, nothing changed in dryRun, or the salvage itself failing, keep the worktree.
 */
function salvagePartialWork(run) {
  const p = priv(run);
  const pending = p.pending;
  p.pending = null;
  if (!pending || run.worktrees.length === 0) return;
  const { def } = run;
  const keep = () => {
    p.keepWorktree = true;
    p.salvage = 'kept';
  };
  try {
    const changed = changesSince(run, pending.snap);
    if (!Object.values(changed).some((files) => files.length > 0)) return;
    if (def.ctx.dryRun || !judgeRails(run, pending.stage, changed).ok) {
      keep();
      return;
    }
    const before = run.checkpoints.length;
    checkpoint(run, changed, `wip(${def.proj.name}): ${def.name} partial work for #${def.ctx.card.idShort}`, pending.stage);
    if (run.checkpoints.length > before) p.salvage = 'committed';
  } catch (_) {
    keep();
  }
}

/**
 * A stage that fails never leaves a merge in progress: it could not be committed, pushed or resumed.
 * Runs before the salvage, whose checkpoint would otherwise commit half a merge. An abort that fails
 * keeps the worktree.
 */
function abortMerges(run) {
  const { gh } = run.def.ctx;
  for (const wt of run.worktrees) {
    try {
      gh.git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], wt.wtPath);
    } catch (_) {
      continue;
    }
    try {
      gh.git(['merge', '--abort'], wt.wtPath);
    } catch (_) {
      priv(run).keepWorktree = true;
    }
  }
}

function headSha(run) {
  if (run.worktrees.length === 0) return null;
  try {
    return run.def.ctx.gh.git(['rev-parse', '--short', 'HEAD'], run.worktrees[0].wtPath);
  } catch (_) {
    return null;
  }
}

function failureLabel(stageName, failureClass) {
  if (failureClass === 'environment') return 'ai-blocked:env';
  if (failureClass === 'base-red') return 'ai-blocked:base-red';
  return `ai-${stageName}-failed`;
}

function buildComment(run, failure) {
  const { def } = run;
  // A run the engine did not create (the release phase of Deploy) has no private state.
  const p = priv(run) || {};
  const defaultNext = failure.failureClass === 'environment' ? NEXT_ENVIRONMENT
    : failure.failureClass === 'base-red' ? NEXT_BASE_RED
      : def.nextOnFailure;
  let comment = formatFailureComment({
    stage: def.name,
    idShort: def.ctx.card.idShort,
    failureClass: failure.failureClass,
    cause: failure.cause,
    rounds: run.roundsUsed,
    branchName: run.worktrees.length > 0 ? def.branchName : null,
    pushed: Boolean(p.pushed),
    sha: headSha(run),
    next: failure.next || defaultNext,
    output: failure.output,
    logPath: failure.logPath,
  });
  if (p.keepWorktree) {
    const why = p.noPush ? `${p.noPush}; nothing was pushed`
      : p.pushError ? `the push failed (${p.pushError})`
      : p.salvage === 'kept' ? 'the partial work of the failed step is not committed'
        : 'the last changes are not committed';
    comment += `\n\nWorktree kept at \`${run.worktreePath}\`: ${why}.`;
  } else if (p.salvage === 'committed') {
    comment += '\n\nPartial work of the failed step was committed as a checkpoint.';
  }
  return comment;
}

/** What makes two blocks the same: the class and the cause, without any time stamp in it. */
function blockKey(failureClass, cause) {
  const plain = String(cause || '').replace(/\d{4}-\d{2}-\d{2}T\d{2}[:-]\d{2}[:-]\d{2}(?:[.-]\d+)?Z?/g, '<time>');
  return `${failureClass}: ${plain}`;
}

/**
 * Point 7: labels, the comment (not twice), blocked state; a Trello error stores a pending report.
 * A card the pre-pass unblocked that blocks again for the same class and cause gets its label back
 * and no comment (spec 4.1); `repeats` counts it for the pre-pass back-off.
 */
async function reportFailure(run, failure) {
  const { def } = run;
  const { card, trello, telegram, state, dryRun } = def.ctx;
  const failureClass = failure.failureClass;
  const blocked = failureClass === 'environment' || failureClass === 'base-red';
  const result = { status: blocked ? 'blocked' : 'failed', failureClass, error: failure.cause };
  if (dryRun) return result;

  const label = failureLabel(def.name, failureClass);
  const comment = buildComment(run, failure);
  let repeat = false;
  if (blocked) {
    const key = blockKey(failureClass, failure.cause);
    const last = typeof state.getLastBlocked === 'function' ? state.getLastBlocked(card.id) : null;
    repeat = Boolean(last && last.label === label && last.key === key);
    state.setBlocked(card.id, {
      label,
      stage: def.name,
      detail: failure.cause,
      repos: failure.repos || [],
      key,
      at: typeof state.now === 'function' ? state.now() : Date.now(),
      repeats: repeat ? (last.repeats || 0) + 1 : 0,
    });
  }
  try {
    await trello.addLabelToCard(card.id, label, blocked ? 'orange' : 'red');
    if (!repeat) {
      const comments = (await trello.getCardComments(card.id)) || [];
      const newestAi = comments.find((c) => String(c.text || '').startsWith(AI_COMMENT_PREFIX));
      if (!newestAi || String(newestAi.text).trim() !== comment.trim()) {
        await trello.addComment(card.id, comment);
      }
    }
  } catch (_) {
    state.addPendingReport(card.id, { labels: [label], comment: repeat ? null : comment });
  }
  if (!repeat && telegram && typeof telegram.isConfigured === 'function' && telegram.isConfigured()) {
    const icon = blocked ? '⚠️' : '❌';
    await telegram.sendMessage(
      `${icon} [#${card.idShort}] ${def.name} ${result.status} (${failureClass}): ${failure.cause}\nReply /retry ${card.idShort} to rerun.`,
    ).catch(() => {});
  }
  return result;
}

/** Point 6: the stage's own success handler; an exception gets one more call, then class harness. */
async function finishGreen(run) {
  const startedAt = now(run);
  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const result = await run.def.onSuccess(run);
      logEvent(run, 'onSuccess', 'ok', startedAt);
      return result;
    } catch (err) {
      lastError = err;
    }
  }
  logEvent(run, 'onSuccess', 'error', startedAt);
  return reportFailure(run, new StageFailure({
    failureClass: 'harness',
    cause: `the success handler failed twice: ${lastError && lastError.message ? lastError.message : lastError}`,
    output: (lastError && lastError.stack) || '',
  }));
}

function stopAsFailure(stop) {
  if (!stop || !stop.failureClass || (stop.status !== 'failed' && stop.status !== 'blocked')) return null;
  return new StageFailure({ failureClass: stop.failureClass, cause: stop.error || stop.failureClass });
}

/** Points 2 to 7. Resolves to the stage result. */
async function execute(run) {
  const { def } = run;
  let failure = null;
  let stop = null;
  try {
    await checkPreflight(run);
    await prepareWorkspace(run);
    stop = await runSteps(run);
  } catch (err) {
    failure = toFailure(err);
    abortMerges(run);
    // `pushOnFailure: false`: a failed stage commits no partial work and pushes nothing.
    if (def.pushOnFailure !== false) salvagePartialWork(run);
  }

  if (!failure || def.pushOnFailure !== false) {
    try {
      pushWork(run);
    } catch (err) {
      priv(run).pushError = err.message || String(err);
      priv(run).keepWorktree = true;
    }
  }
  if (!failure && priv(run).pushError) {
    failure = new StageFailure({ failureClass: 'harness', cause: `push failed: ${priv(run).pushError}` });
  }
  if (!failure) failure = stopAsFailure(stop);

  if (failure) return reportFailure(run, failure);
  if (stop) return stop;
  if (def.ctx.dryRun) return { status: 'dry-run', branchName: def.branchName };
  return finishGreen(run);
}

/** Point 8: release the claim and remove the worktrees, unless they are kept for a person to read. */
async function cleanup(run) {
  const { def } = run;
  const { card, trello, state, gh, dryRun } = def.ctx;
  try {
    await trello.releaseClaim(card.id, def.name, dryRun);
  } catch (_) {
    // The stale-claim pass at the next poll removes a label left behind.
  }
  state.clearClaim(card.id, def.name);
  const p = priv(run);
  if (p.worktreesAttempted && !p.keepWorktree) {
    removeProjectWorktrees({ gh, proj: def.proj, worktreePath: run.worktreePath });
  }
}

function outcomeName(result) {
  return result && result.failureClass ? `${result.status}:${result.failureClass}` : (result && result.status) || 'unknown';
}

/**
 * The lifecycle every stage shares (spec 3.2): claim, preflight, worktrees and setup, steps with
 * checkpoints and repair rounds, push, then the success handler or the failure report.
 * Rejects only when the cleanup itself cannot run.
 */
async function runStage(def) {
  const run = createRun(def);
  const { card, trello, telegram, state, dryRun } = def.ctx;
  const startedAt = now(run);

  state.recordClaim(card.id, def.name);
  let claimed;
  try {
    claimed = await trello.claimCard(card, def.name, dryRun);
  } catch (err) {
    // Nothing was done yet: the next poll tries again.
    state.clearClaim(card.id, def.name);
    return { status: 'failed', failureClass: 'harness', error: `claim failed: ${err.message || err}` };
  }
  if (!claimed) {
    state.clearClaim(card.id, def.name);
    return { status: 'skipped', reason: 'already claimed or failed' };
  }

  if (!dryRun) {
    writeWatcherStatus({
      config: def.ctx.config,
      payload: {
        state: 'working',
        active: { card: card.idShort, title: card.name, stage: def.name, startedAt: new Date().toISOString() },
      },
    });
  }

  let result;
  try {
    result = await execute(run);
  } catch (err) {
    // Reporting itself failed (for example the runner state could not be written).
    result = { status: 'failed', failureClass: 'harness', error: err.message || String(err) };
  } finally {
    await cleanup(run);
  }
  // A stage that ran and did not block ends any run of blocks: a later block is reported anew.
  if (!dryRun && result.status !== 'blocked' && result.status !== 'skipped' && typeof state.forgetBlocked === 'function') {
    try {
      state.forgetBlocked(card.id);
    } catch (_) {
      // Only the next repeat's comment depends on it.
    }
  }
  logEvent(run, 'outcome', outcomeName(result), startedAt);
  return result;
}

module.exports = { runStage, repairGate, reportFailure };

'use strict';

const fs = require('fs');
const path = require('path');
const { getCardProject } = require('../lib/trello');
const { getProjectConfig } = require('../lib/config');
const { RunnerState } = require('../lib/claims');
const { runStage, reportFailure } = require('../lib/stage-engine');
const { runPreflight } = require('../lib/preflight');
const { StageFailure, tailOutput } = require('../lib/failure');
const {
  getStoryBranch,
  getStoryFolderName,
  getWorkspaceDocsDir,
  getReposContext,
  getProjectRepos,
  readOptionalFile,
  runShellCommand,
} = require('./common');

const AI_IDENTITY = ['-c', 'user.name=AI Agent', '-c', 'user.email=ai-agent@noreply.local'];
const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getReleaseStatePath(config, projectName) {
  return path.join(config.releaseRoot, projectName, 'current.json');
}

function saveReleaseState(config, projectName, state) {
  const filePath = getReleaseStatePath(config, projectName);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(state, null, 2), 'utf8');
}

/** The clone `deployCommand` and `rollbackCommand` run in: the `deployRepo` clone, or `repoPath`. */
function getDeployCwd(proj) {
  return proj.deployRepo && proj.repos && proj.repos[proj.deployRepo]
    ? proj.repos[proj.deployRepo].repoPath
    : proj.repoPath;
}

/** One round over every health check: the failures, a probe that throws included. */
async function probeOnce(healthChecks, fetchImpl) {
  const failures = [];
  for (const hc of healthChecks) {
    const url = typeof hc === 'string' ? hc : hc.url;
    try {
      const res = await fetchImpl(url);
      if (!res.ok) failures.push(`${url} returned ${res.status}`);
    } catch (err) {
      failures.push(`${url} error: ${err.message}`);
    }
  }
  return failures;
}

/**
 * Probe every `intervalSeconds` until every check is green or `timeoutSeconds` have passed
 * (0: one round). Returns the failures of the last round.
 */
async function probeHealthChecks(healthChecks = [], fetchImpl = fetch, { timeoutSeconds = 0, intervalSeconds = 10, sleep = realSleep } = {}) {
  const rounds = timeoutSeconds > 0 && intervalSeconds > 0 ? Math.floor(timeoutSeconds / intervalSeconds) + 1 : 1;
  let failures = [];
  for (let round = 1; round <= rounds; round++) {
    if (round > 1) await sleep(intervalSeconds * 1000);
    failures = await probeOnce(healthChecks, fetchImpl);
    if (failures.length === 0) break;
  }
  return failures;
}

function mergeInProgress(gh, cwd) {
  try {
    gh.git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], cwd);
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Preparation (spec 7): the story branch of every repository with its base merged in, and a
 * read-only agent that writes the release notes. Nothing of it is committed or pushed.
 */
async function prepareRelease({ card, config, trello, gh, gemini, telegram, dryRun, state, runCmd, proj }) {
  const branchName = getStoryBranch(config, card);
  const storySlug = getStoryFolderName(card);
  const reposContext = getReposContext(proj);
  const ctx = { card, config, trello, gh, gemini, telegram, dryRun, runCmd, state };

  // The merge stays uncommitted, so it is never pushed; a repository that conflicts keeps its story branch alone.
  const mergeBase = async (run) => {
    const skipped = [];
    for (const wt of run.worktrees) {
      try {
        gh.git([...AI_IDENTITY, 'merge', '--no-commit', '--no-ff', `origin/${wt.baseBranch}`], wt.wtPath);
      } catch (_) {
        if (mergeInProgress(gh, wt.wtPath)) gh.git(['merge', '--abort'], wt.wtPath);
        skipped.push(wt.key);
      }
    }
    run.data.skippedMerges = skipped;
    return null;
  };

  const agentFiles = () => ({
    'context.json': {
      project: proj.name,
      baseBranch: proj.baseBranch,
      target: 'staging',
      docsDir: getWorkspaceDocsDir(proj),
      storySlug,
      branchName,
      ...(reposContext ? { repos: reposContext } : {}),
    },
  });

  return runStage({
    name: 'deploy',
    ctx,
    proj,
    branchName,
    storySlug,
    worktreeName: `${card.idShort}-deploy`,
    fromOrigin: false,
    steps: [
      { type: 'runner', name: 'merge-base', run: mergeBase },
      { type: 'agent', name: 'prepare', stage: 'deploy', skill: 'sdlc-deploy', readOnly: true, files: agentFiles },
    ],
    nextOnFailure: 'Read the log, then remove the `ai-deploy-failed` label to prepare the release again.',
    onSuccess: async (run) => {
      const notes = readOptionalFile(path.join(run.worktreePath, '.define/release-notes.md')) ||
        `Staging release prepared for #${card.idShort} (${card.name}).`;
      const skipped = run.data.skippedMerges || [];
      const skippedLine = skipped.length
        ? `\n\nNot merged with the base for these notes (conflict): ${skipped.join(', ')}`
        : '';
      await trello.addLabelToCard(card.id, 'release-ready', 'sky');
      await trello.addComment(
        card.id,
        `**AI Agent — Staging Release Ready (#${card.idShort})**\n\n${notes}${skippedLine}\n\nAdd label \`release:approved\` (or reply \`approve\` on Telegram) to deploy to staging.`
      );
      if (telegram && telegram.isConfigured()) {
        await telegram.notifyHumanGate({
          card,
          stage: 'deploy',
          project: proj.name,
          title: `Staging release approval: ${card.name}`,
          body: notes,
          hint: `Reply "approve" to this message (or send "/approve ${card.idShort}") to deploy to staging.`,
        }).catch(() => {});
      }
      return { status: 'release-ready' };
    },
  });
}

function environmentFailure(cause, err) {
  return new StageFailure({ failureClass: 'environment', cause, output: err ? tailOutput(err.message || String(err)) : '' });
}

/** Step 3: each clone on its base at `origin/<base>`, fast-forward only. Never discards anything. */
function bringClonesToBase(gh, proj) {
  for (const repo of getProjectRepos(proj)) {
    const cwd = repo.repoPath;
    const base = repo.baseBranch;
    try {
      gh.git(['fetch', 'origin'], cwd);
    } catch (err) {
      throw environmentFailure(`git fetch failed in the clone of ${repo.key} (${cwd})`, err);
    }
    let dirty;
    try {
      dirty = gh.git(['status', '--porcelain', '--untracked-files=no'], cwd);
    } catch (err) {
      throw environmentFailure(`git status failed in the clone of ${repo.key} (${cwd})`, err);
    }
    if (dirty) {
      throw new StageFailure({
        failureClass: 'environment',
        cause: `the clone of ${repo.key} has local changes (${cwd}); commit, stash or remove them`,
        output: dirty,
      });
    }
    try {
      gh.git(['checkout', base], cwd);
    } catch (err) {
      throw environmentFailure(`cannot check out ${base} in the clone of ${repo.key} (${cwd})`, err);
    }
    try {
      gh.git(['merge', '--ff-only', `origin/${base}`], cwd);
    } catch (err) {
      throw environmentFailure(`cannot fast-forward ${base} to origin/${base} in the clone of ${repo.key} (${cwd})`, err);
    }
    // A fast-forward succeeds when the local base already contains origin: commits never pushed would ship.
    const head = gh.git(['rev-parse', 'HEAD'], cwd);
    const remote = gh.git(['rev-parse', `origin/${base}`], cwd);
    if (head !== remote) {
      throw new StageFailure({
        failureClass: 'environment',
        cause: `the clone of ${repo.key} has commits not on origin/${base} (${cwd}); push them through a pull request or remove them`,
        output: `HEAD ${head}\norigin/${base} ${remote}`,
      });
    }
  }
}

/**
 * After the deploy (or the rollback) ran, a Trello error must never read as a release to run again:
 * post `comment` alone, or keep it with `labels` as a pending report when Trello cannot be reached.
 */
async function reportCardUpdateFailure({ card, trello, state, labels, comment }) {
  try {
    await trello.addComment(card.id, comment);
  } catch (_) {
    try {
      state.addPendingReport(card.id, { labels, comment });
    } catch (__) {
      // Nowhere left to record it; the result still says the card update failed.
    }
  }
}

function errorText(err) {
  return err && err.message ? err.message : String(err);
}

function commandWhy(res) {
  return res.timedOut ? 'timed out' : `failed (exit ${res.exitCode})`;
}

/** Step 6: today's rollback, incident card, labels and Telegram, after a failed deploy or health check. */
async function rollBack({ card, config, trello, state, telegram, proj, exec, deployEnv, changedList, kind, failures }) {
  let rollbackNote = 'No rollbackCommand configured.';
  if (proj.rollbackCommand) {
    const command = proj.rollbackCommand.replace(/\{changedRepos\}/g, changedList);
    const timeoutMs = (config.deployTimeoutMinutes || 30) * 60 * 1000;
    const rbRes = await exec(command, getDeployCwd(proj), timeoutMs, deployEnv, logPathFor(config, card, 'rollback'));
    rollbackNote = rbRes.ok ? 'Auto-rollback succeeded.' : `Auto-rollback failed (exit ${rbRes.exitCode}).`;
  }
  const what = kind === 'health' ? 'Health check failures' : 'Deploy failure';
  const incidentList = config.trello.lists.backlog || config.trello.lists.operate;
  const incidentName = `Incident: Staging release #${card.idShort} ${kind === 'health' ? 'failed health checks' : 'failed to deploy'}`;
  let incidentCard = null;
  try {
    await trello.addLabelToCard(card.id, 'release-failed', 'red');
    await trello.addLabelToCard(card.id, 'ai-release-failed', 'red');
    incidentCard = await trello.createCard({
      listName: incidentList,
      name: incidentName,
      desc: `Project: ${proj.name}\nFailures:\n- ${failures.join('\n- ')}\n\n${rollbackNote}`,
      labels: ['incident', `project:${proj.name}`],
    });
    await trello.addComment(
      card.id,
      `**AI Agent — Staging Release Failed (#${card.idShort})**\n\n${what}: ${failures.join('; ')}\n${rollbackNote}`
    );
  } catch (err) {
    const cardUpdateFailed = errorText(err);
    await reportCardUpdateFailure({
      card,
      trello,
      state,
      labels: ['release-failed', 'ai-release-failed'],
      comment: [
        `**AI Agent — Staging Release Failed (#${card.idShort}), card not updated**`,
        '',
        `${what}: ${failures.join('; ')}`,
        rollbackNote,
        '',
        `The rollback already ran; only the card update failed (${cardUpdateFailed}). Do not deploy or roll back again.`,
        `Set by hand: labels \`release-failed\` and \`ai-release-failed\`, and an incident card "${incidentName}" in \`${incidentList}\`.`,
      ].join('\n'),
    });
    return { status: 'rolled-back', failures, cardUpdateFailed };
  }
  if (telegram && telegram.isConfigured()) {
    await telegram.notifyHumanGate({
      card: incidentCard || card,
      stage: 'operate',
      project: proj.name,
      title: `Staging Release Rolled Back (#${card.idShort})`,
      body: `${what}:\n- ${failures.join('\n- ')}\n${rollbackNote}`,
      hint: 'Reply "fix", "schedule", or "dismiss" to triage this incident.',
    }).catch(() => {});
  }
  return { status: 'rolled-back', failures };
}

function logPathFor(config, card, name) {
  if (!config.logDir) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(config.logDir, 'runs', `${card.idShort}-release-${name}-${stamp}.log`);
}

/** Steps 1 to 6 of the release, with the claim held. Throws StageFailure for the failure report. */
async function releaseClaimed({ card, config, trello, gh, telegram, fetchImpl, dryRun, proj, exec, sleep, state }) {
  if (!proj.deployCommand) {
    throw new StageFailure({ failureClass: 'harness', cause: `No deployCommand configured for project '${proj.name}'` });
  }

  const preflight = await runPreflight({ config, proj, set: 'deploy', runCmd: exec });
  if (!preflight.ok) {
    throw new StageFailure({
      failureClass: 'environment',
      cause: `preflight ${preflight.failures.map((f) => f.name).join(', ')} failed`,
      output: preflight.failures.map((f) => `${f.name}: ${f.detail}`).join('\n'),
    });
  }

  const branchName = getStoryBranch(config, card);
  const changed = [];
  const open = [];
  for (const repo of getProjectRepos(proj)) {
    const prState = gh.getPullRequestState({ cwd: repo.repoPath, branchName, baseBranch: repo.baseBranch });
    if (prState === 'OPEN') open.push(repo.key);
    // A pull request closed without merging changed nothing.
    if (prState === 'MERGED') changed.push(repo.key);
  }
  if (open.length > 0) return { status: 'waiting', reason: `pull requests not merged: ${open.join(', ')}` };
  const changedList = changed.join(',');

  if (dryRun) return { status: 'dry-run', changedRepos: changed };

  bringClonesToBase(gh, proj);

  const deployEnv = { SDLC_CHANGED_REPOS: changedList };
  const command = proj.deployCommand.replace(/\{changedRepos\}/g, changedList);
  const cwd = getDeployCwd(proj);
  const timeoutMs = (config.deployTimeoutMinutes || 30) * 60 * 1000;
  const deployLog = logPathFor(config, card, 'deploy');
  const deployRes = await exec(command, cwd, timeoutMs, deployEnv, deployLog);
  const rollbackArgs = { card, config, trello, state, telegram, proj, exec, deployEnv, changedList };
  if (!deployRes.ok) {
    if (deployRes.startFailed) {
      // Nothing was deployed: no rollback, the machine is fixed first.
      throw new StageFailure({
        failureClass: 'environment',
        cause: `deployCommand could not start in ${cwd}`,
        output: tailOutput(deployRes.stderr || deployRes.stdout || ''),
        logPath: deployRes.logPath || deployLog,
      });
    }
    const text = String((deployRes.stderr || '').trim() ? deployRes.stderr : deployRes.stdout || '').trim();
    return rollBack({ ...rollbackArgs, kind: 'deploy', failures: [`deployCommand ${commandWhy(deployRes)}: ${text.slice(-500)}`] });
  }

  // loadConfig fills this in; a project object built by hand may lack it.
  const timeoutSeconds = proj.healthTimeoutSeconds == null ? 180 : Number(proj.healthTimeoutSeconds);
  const healthFailures = await probeHealthChecks(proj.healthChecks || [], fetchImpl, { timeoutSeconds, sleep });
  if (healthFailures.length > 0) {
    return rollBack({ ...rollbackArgs, kind: 'health', failures: healthFailures });
  }

  // The release went out and is healthy: from here on a failure is only bookkeeping.
  try {
    saveReleaseState(config, proj.name, {
      cardId: card.id,
      idShort: card.idShort,
      releasedAt: new Date().toISOString(),
    });
    await trello.addLabelToCard(card.id, 'released', 'green');
    await trello.moveCardToList(card.id, config.trello.lists.staging);
    await trello.addComment(card.id, `**AI Agent — Deployed to Staging (#${card.idShort})**\n\nAll health checks passed.`);
  } catch (err) {
    const cardUpdateFailed = errorText(err);
    await reportCardUpdateFailure({
      card,
      trello,
      state,
      labels: ['released'],
      comment: [
        `**AI Agent — Deployed to Staging (#${card.idShort}), card not updated**`,
        '',
        `The release went out and all health checks passed. Only the card update failed (${cardUpdateFailed}).`,
        `Set by hand: label \`released\`, and move the card to list \`${config.trello.lists.staging}\`. Do not deploy again.`,
      ].join('\n'),
    });
    return { status: 'released', cardUpdateFailed };
  }
  if (telegram && telegram.isConfigured()) {
    await telegram.sendMessage(`🚀 [#${card.idShort}] Deployed ${proj.name} to Staging — all health checks passed.`).catch(() => {});
  }
  return { status: 'released' };
}

/**
 * The release (spec 7), only with a person's `release:approved`: deploy preflight, every pull request
 * merged, each clone fast-forwarded to its base, `deployCommand` in the `deployRepo` clone, health checks
 * that wait. A failed deploy or health check is rolled back; any other failure is reported as the engine does.
 */
async function releaseApproved(args) {
  const { card, trello, state, dryRun } = args;
  // The engine's failure report, for a phase with no worktree and no agent.
  const run = {
    def: {
      name: 'release',
      ctx: { card, trello, state, dryRun },
      nextOnFailure: 'Read the cause, then remove the `ai-release-failed` label to run the release again.',
    },
    worktrees: [],
    roundsUsed: 0,
  };

  state.recordClaim(card.id, 'release');
  let claimed;
  try {
    claimed = await trello.claimCard(card, 'release', dryRun);
  } catch (err) {
    state.clearClaim(card.id, 'release');
    return { status: 'failed', failureClass: 'harness', error: `claim failed: ${err.message || err}` };
  }
  if (!claimed) {
    state.clearClaim(card.id, 'release');
    return { status: 'skipped', reason: 'already claimed or failed' };
  }

  try {
    return await releaseClaimed(args);
  } catch (err) {
    const failure = err instanceof StageFailure
      ? err
      : new StageFailure({ failureClass: 'harness', cause: err && err.message ? err.message : String(err), output: (err && err.stack) || '' });
    try {
      return await reportFailure(run, failure);
    } catch (reportErr) {
      return { status: 'failed', failureClass: 'harness', error: reportErr.message || String(reportErr) };
    }
  } finally {
    await trello.releaseClaim(card.id, 'release', dryRun).catch(() => {});
    state.clearClaim(card.id, 'release');
  }
}

/**
 * Deploy stage (Staging):
 * - Without `release-ready`: prepares release notes on the story branch with the base merged in, marks `release-ready`.
 * - With `release-ready` and `release:approved` (added by a person only): releases to staging, see `releaseApproved`.
 */
async function runDeployStage({
  card, config, trello, gh, gemini, telegram = null, fetchImpl = fetch, dryRun = false,
  state = null, runCmd = null, sleep = realSleep,
}) {
  const labels = (card.labels || []).map((l) => l.name);
  const proj = getProjectConfig(config, getCardProject(card, config.defaultProject));
  const runnerState = state || new RunnerState({ logDir: config.logDir });

  if (!labels.includes('release-ready')) {
    return prepareRelease({ card, config, trello, gh, gemini, telegram, dryRun, state: runnerState, runCmd, proj });
  }

  if (!labels.includes('release:approved')) {
    return { status: 'waiting', reason: 'waiting for release:approved label' };
  }

  return releaseApproved({
    card, config, trello, gh, telegram, fetchImpl, dryRun, proj, sleep,
    state: runnerState,
    exec: runCmd || runShellCommand,
  });
}

module.exports = {
  runDeployStage,
  probeHealthChecks,
  getDeployCwd,
  getReleaseStatePath,
  saveReleaseState,
};

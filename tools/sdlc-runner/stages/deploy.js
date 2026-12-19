'use strict';

const fs = require('fs');
const path = require('path');
const { getCardProject } = require('../lib/trello');
const { getProjectConfig } = require('../lib/config');
const { RunnerState } = require('../lib/claims');
const { runStage, reportFailure } = require('../lib/stage-engine');
const { runPreflight } = require('../lib/preflight');
const { StageFailure, tailOutput } = require('../lib/failure');
const { teamOrNobody, isTeamNote, noteText, oldestFirst } = require('../lib/team');
const { oneLine } = require('../lib/questions');
const { stageReport } = require('./ask');
const {
  getStoryBranch,
  getStoryFolderName,
  getWorkspaceDocsDir,
  getReposContext,
  getProjectRepos,
  readOptionalFile,
  readOptionalJson,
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

/**
 * What the runner did for one card, kept on disk so that no Trello error can make it deploy twice:
 * { outcome: 'deployed' | 'released' | 'rolled-back' | 'rollback-failed', at, bookkept?, failureLabelSeen? }.
 * 'deployed': `deployCommand` was green, the health result is not recorded yet.
 */
function getCardReleasePath(config, projectName, cardId) {
  return path.join(config.releaseRoot, projectName, 'cards', `${String(cardId).replace(/[^A-Za-z0-9._-]+/g, '-')}.json`);
}

/** The card's record, or null when there is none. An unreadable record throws: it is never taken as "none". */
function readCardRelease(config, projectName, cardId) {
  if (!config.releaseRoot) return null;
  let raw;
  try {
    raw = fs.readFileSync(getCardReleasePath(config, projectName, cardId), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  return JSON.parse(raw);
}

function writeCardRelease(config, projectName, cardId, record) {
  if (!config.releaseRoot) return;
  const filePath = getCardReleasePath(config, projectName, cardId);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify({ cardId, ...record }, null, 2), 'utf8');
}

/** Update the record; a write that fails is not a reason to fail a release that already ran. */
function noteCardRelease(config, projectName, cardId, record) {
  try {
    writeCardRelease(config, projectName, cardId, record);
  } catch (_) {
    // The labels remain the second guard.
  }
}

/** What the deploy agent judged at the preparation, kept beside the card's release record (outside every worktree). */
function getJudgementPath(config, projectName, cardId) {
  return getCardReleasePath(config, projectName, cardId).replace(/\.json$/, '-judgement.json');
}

/** { risk, rollbackSafe, reasons } as the agent wrote it, or null when it cannot be read. */
function readJudgement(config, projectName, cardId) {
  if (!config.releaseRoot) return null;
  try {
    const j = JSON.parse(fs.readFileSync(getJudgementPath(config, projectName, cardId), 'utf8'));
    if (!j || typeof j.rollbackSafe !== 'boolean') return null;
    return {
      risk: String(j.risk || 'unknown'),
      rollbackSafe: j.rollbackSafe,
      reasons: (Array.isArray(j.reasons) ? j.reasons : []).map((r) => oneLine(r, 200)).filter(Boolean),
    };
  } catch (_) {
    return null;
  }
}

/** The question comment of the Deploy stage starts with this; the `release` reply is counted from it. */
const RELEASE_QUESTION = '**AI Agent — Deploy: open question';
/** After one of these the release is asked again: an answer given before a failed release is spent. */
const RELEASE_STOPPED = ['**AI Agent — Staging Release Failed', '**AI Agent — Staging Release Unknown'];
const RELEASE_WORD = /^\s*release\b(?!-)/i;

/**
 * Why the runner cannot take this release back by itself: each reason is what the Deploy stage asks.
 * None: the release needs nobody; the runner releases, checks, and goes back by itself when the check fails.
 */
function getReleaseAsk({ judgement, proj, hasEarlierRelease }) {
  const reasons = [];
  if (!judgement) {
    reasons.push('the deploy agent gave no readable judgement of the way back');
  } else if (!judgement.rollbackSafe) {
    reasons.push(`the way back is not safe${judgement.reasons.length ? `: ${judgement.reasons.join('; ')}` : ''}`);
  }
  if (!proj.deployAutoRollback) reasons.push('the automatic way back is off (`deployAutoRollback`)');
  if (!proj.rollbackCommand) reasons.push('no `rollbackCommand` is configured, so nothing can take the release back');
  if (!hasEarlierRelease) reasons.push('a first release: there is no earlier release to go back to');
  return reasons;
}

/**
 * The state of the Deploy question on a card: `asked`, whether the newest of (question, stopped release)
 * comments is a question; `by`, the person in the team whose comment after it starts with the word
 * `release`. A keyword, not an agent's reading of a comment; from nobody outside the team.
 */
function getReleaseGo(comments, team) {
  const notes = oldestFirst(comments);
  let asked = false;
  let from = -1;
  notes.forEach((c, i) => {
    const text = String((c && c.text) || '');
    const stopped = RELEASE_STOPPED.some((m) => text.startsWith(m)) ||
      (/^\*\*AI Agent — Release failed \(#/.test(text) && !/^.*: environment\*\*/.test(text.split(/\r?\n/)[0]));
    if (text.startsWith(RELEASE_QUESTION)) { asked = true; from = i; }
    else if (stopped) { asked = false; from = i; }
  });
  if (!asked) return { asked: false, by: null };
  const go = notes.slice(from + 1).find((c) => isTeamNote(c, team) && RELEASE_WORD.test(noteText(c)));
  return { asked: true, by: go ? go.author : null };
}

function releaseQuestionComment(card, reasons) {
  return [
    `${RELEASE_QUESTION} (#${card.idShort})**`,
    '',
    'The runner cannot take this release back by itself:',
    ...reasons.map((r) => `- ${r}`),
    '',
    'Anyone in the team: to release, reply with a comment whose first word is `release`. Any other reply leaves it waiting. No label is needed.',
  ].join('\n');
}

/** The clone `deployCommand` and `rollbackCommand` run in: the `deployRepo` clone, or `repoPath`. */
function getDeployCwd(proj) {
  return proj.deployRepo && proj.repos && proj.repos[proj.deployRepo]
    ? proj.repos[proj.deployRepo].repoPath
    : proj.repoPath;
}

const PROBE_LIMIT_MS = 10 * 1000;

/** One request with a time limit: a URL that never answers is red, it never stalls the poll loop. */
function fetchWithLimit(fetchImpl, url, limitMs) {
  const controller = new AbortController();
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`no answer within ${Math.round(limitMs / 1000)}s`));
    }, limitMs);
  });
  return Promise.race([Promise.resolve().then(() => fetchImpl(url, { signal: controller.signal })), expired])
    .finally(() => clearTimeout(timer));
}

/**
 * One round over every health check: the failures, a probe that throws or does not answer in time
 * included. Each request waits 10 seconds at most, or what is left of the deadline when that is less.
 */
async function probeOnce(healthChecks, fetchImpl, deadline = null) {
  const failures = [];
  for (const hc of healthChecks) {
    const url = typeof hc === 'string' ? hc : hc.url;
    const left = deadline === null ? PROBE_LIMIT_MS : Math.max(deadline - Date.now(), 1000);
    try {
      const res = await fetchWithLimit(fetchImpl, url, Math.min(PROBE_LIMIT_MS, left));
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
  const deadline = timeoutSeconds > 0 ? Date.now() + timeoutSeconds * 1000 : null;
  let failures = [];
  for (let round = 1; round <= rounds; round++) {
    if (round > 1) await sleep(intervalSeconds * 1000);
    failures = await probeOnce(healthChecks, fetchImpl, deadline);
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
      // The agent's judgement of the way back is kept outside the worktree, for the release phase.
      let judged = null;
      try {
        judged = readOptionalJson(path.join(run.worktreePath, '.define/result.json'));
      } catch (_) {
        // An unreadable judgement is a reason to ask.
      }
      if (config.releaseRoot) {
        try {
          const jPath = getJudgementPath(config, proj.name, card.id);
          fs.mkdirSync(path.dirname(jPath), { recursive: true });
          fs.writeFileSync(jPath, JSON.stringify(judged || {}, null, 2), 'utf8');
        } catch (_) {
          // Not kept: the release is asked.
        }
      }
      const judgement = readJudgement(config, proj.name, card.id);
      const ask = getReleaseAsk({ judgement, proj, hasEarlierRelease: fs.existsSync(getReleaseStatePath(config, proj.name)) });
      await trello.addLabelToCard(card.id, 'release-ready', 'sky');
      await trello.addComment(card.id, stageReport({
        heading: `**AI Agent — Staging Release Ready (#${card.idShort})**`,
        done: `the release is prepared${judgement ? `; risk ${judgement.risk}, the way back ${judgement.rollbackSafe ? 'safe' : 'not safe'}` : ''}.`,
        open: ask.length === 0
          ? 'nothing. Once the pull requests are merged the runner releases, checks, and goes back by itself if the check fails.'
          : 'the release is asked in the next comment.',
        extra: [notes + skippedLine],
      }));
      if (ask.length > 0) {
        await trello.addComment(card.id, releaseQuestionComment(card, ask));
        if (telegram && telegram.isConfigured()) {
          await telegram.notifyHumanGate({
            card,
            stage: 'deploy',
            project: proj.name,
            title: `Release question: ${card.name}`,
            body: `${notes}\n\nThe runner cannot take this release back by itself:\n${ask.map((r) => `- ${r}`).join('\n')}`,
            hint: `Anyone in the team: reply "release" to this message (or send "#${card.idShort} release") to release to staging.`,
          }).catch(() => {});
        }
      }
      return { status: 'release-ready', ask };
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
 * After the deploy (or the rollback) ran, a Trello error must never read as a release to run again.
 * `labels` always go to a pending report (the poll pre-pass sets them); `comment` is posted now, and
 * only kept in the pending report when it could not be posted, so it is never posted twice.
 */
async function reportCardUpdateFailure({ card, trello, state, labels, comment }) {
  let posted = false;
  try {
    await trello.addComment(card.id, comment);
    posted = true;
  } catch (_) {
    // Kept below.
  }
  try {
    state.addPendingReport(card.id, { labels, comment: posted ? null : comment });
  } catch (_) {
    // Nowhere left to record it; the result still says the card update failed.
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
  let rollbackFailed = false;
  if (proj.rollbackCommand) {
    const command = proj.rollbackCommand.replace(/\{changedRepos\}/g, changedList);
    const timeoutMs = (config.deployTimeoutMinutes || 30) * 60 * 1000;
    const rbRes = await exec(command, getDeployCwd(proj), timeoutMs, deployEnv, logPathFor(config, card, 'rollback'));
    rollbackFailed = !rbRes.ok;
    rollbackNote = rbRes.ok ? 'Auto-rollback succeeded.' : `Auto-rollback failed (exit ${rbRes.exitCode}).`;
  }
  // A failed rollback is named as what it is; its record stops a second deploy or rollback the same way.
  const outcome = rollbackFailed ? 'rollback-failed' : 'rolled-back';
  const rolledBackAt = new Date().toISOString();
  noteCardRelease(config, proj.name, card.id, { idShort: card.idShort, outcome, at: rolledBackAt, failureLabelSeen: false });
  const what = kind === 'health' ? 'Health check failures' : 'Deploy failure';
  const incidentList = config.trello.lists.backlog || config.trello.lists.operate;
  const incidentName = `Incident: Staging release #${card.idShort} ${kind === 'health' ? 'failed health checks' : 'failed to deploy'}`;
  let incidentCard = null;
  try {
    await trello.addLabelToCard(card.id, 'release-failed', 'red');
    await trello.addLabelToCard(card.id, 'ai-release-failed', 'red');
    noteCardRelease(config, proj.name, card.id, { idShort: card.idShort, outcome, at: rolledBackAt, failureLabelSeen: true });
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
    return { status: outcome, failures, cardUpdateFailed };
  }
  if (telegram && telegram.isConfigured()) {
    await telegram.notifyHumanGate({
      card: incidentCard || card,
      stage: 'operate',
      project: proj.name,
      title: rollbackFailed ? `Staging Rollback Failed (#${card.idShort})` : `Staging Release Rolled Back (#${card.idShort})`,
      body: `${what}:\n- ${failures.join('\n- ')}\n${rollbackNote}`,
      hint: 'Reply "fix", "schedule", or "dismiss" to triage this incident.',
    }).catch(() => {});
  }
  return { status: outcome, failures };
}

function logPathFor(config, card, name) {
  if (!config.logDir) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(config.logDir, 'runs', `${card.idShort}-release-${name}-${stamp}.log`);
}

/** Steps 1 to 6 of the release, with the claim held. Throws StageFailure for the failure report. */
async function releaseClaimed({ card, config, trello, gh, telegram, fetchImpl, dryRun, proj, exec, sleep, state, releasedBy = null }) {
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
  noteCardRelease(config, proj.name, card.id, { idShort: card.idShort, outcome: 'deployed', at: new Date().toISOString() });
  const timeoutSeconds = proj.healthTimeoutSeconds == null ? 180 : Number(proj.healthTimeoutSeconds);
  const healthFailures = await probeHealthChecks(proj.healthChecks || [], fetchImpl, { timeoutSeconds, sleep });
  if (healthFailures.length > 0) {
    return rollBack({ ...rollbackArgs, kind: 'health', failures: healthFailures });
  }

  // The release went out and is healthy: from here on a failure is only bookkeeping.
  const releasedAt = new Date().toISOString();
  noteCardRelease(config, proj.name, card.id, { idShort: card.idShort, outcome: 'released', at: releasedAt, bookkept: false });
  try {
    saveReleaseState(config, proj.name, {
      cardId: card.id,
      idShort: card.idShort,
      releasedAt,
      // Who answered the Deploy question, or that nobody was asked.
      by: releasedBy || 'runner (the way back safe and automatic)',
    });
    await trello.addLabelToCard(card.id, 'released', 'green');
    await trello.moveCardToList(card.id, config.trello.lists.staging);
    noteCardRelease(config, proj.name, card.id, { idShort: card.idShort, outcome: 'released', at: releasedAt, bookkept: true });
    await trello.addComment(card.id, `**AI Agent — Deployed to Staging (#${card.idShort})**\n\nAll health checks passed. ${releasedBy ? 'Released on the answer of a person in the team.' : 'Nobody was asked: the way back is safe and automatic.'}`);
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
 * A card this runner deployed before is never deployed again by accident (fix round 2):
 * - released (record or label): finish the label and the move that are missing, nothing else;
 * - rolled back, or the rollback failed: while `ai-release-failed` was never on the card, set the failure labels and stop. Once the
 *   label was on the card (seen set, or seen now), only a person removing it releases the card again,
 *   which is how a release is approved again today (`claimCard` refuses a card with `ai-release-failed`);
 * - deployed with no recorded health result (the runner stopped mid-check): reported once with
 *   `ai-release-failed` (see `reportUnknownHealth`); as after a rollback, only a person removing that label
 *   releases the card again.
 * Returns the result, or null when the release may run.
 */
async function finishEarlierRelease({ card, labels, config, trello, state, telegram, proj, dryRun }) {
  const record = readCardRelease(config, proj.name, card.id);
  const outcome = record ? record.outcome : null;
  const hasReleased = labels.includes('released');

  if (hasReleased || outcome === 'released') {
    const missingLabel = !hasReleased;
    const missingMove = outcome === 'released' && record.bookkept === false;
    if (dryRun || (!missingLabel && !missingMove)) return { status: 'skipped', reason: 'already released' };
    try {
      if (missingLabel) await trello.addLabelToCard(card.id, 'released', 'green');
      if (missingMove) await trello.moveCardToList(card.id, config.trello.lists.staging);
      if (outcome === 'released') noteCardRelease(config, proj.name, card.id, { ...record, bookkept: true });
    } catch (err) {
      try {
        state.addPendingReport(card.id, { labels: ['released'], comment: null });
      } catch (_) {
        // The record still stops a second deploy.
      }
      return { status: 'released', alreadyReleased: true, cardUpdateFailed: errorText(err) };
    }
    return { status: 'released', alreadyReleased: true };
  }

  // A failed rollback stops a second deploy or rollback exactly as a rollback does.
  if (outcome === 'rolled-back' || outcome === 'rollback-failed') {
    if (labels.includes('ai-release-failed')) {
      if (!record.failureLabelSeen && !dryRun) noteCardRelease(config, proj.name, card.id, { ...record, failureLabelSeen: true });
      return { status: 'skipped', reason: 'rolled back; a person removes ai-release-failed to release again' };
    }
    if (!record.failureLabelSeen) {
      // The failure labels never reached the card: no person has approved again.
      if (dryRun) return { status: 'skipped', reason: 'rolled back; the failure labels are not on the card yet' };
      try {
        await trello.addLabelToCard(card.id, 'release-failed', 'red');
        await trello.addLabelToCard(card.id, 'ai-release-failed', 'red');
        noteCardRelease(config, proj.name, card.id, { ...record, failureLabelSeen: true });
      } catch (err) {
        try {
          state.addPendingReport(card.id, { labels: ['release-failed', 'ai-release-failed'], comment: null });
        } catch (_) {
          // The record still stops a second deploy.
        }
        return { status: outcome, alreadyRolledBack: true, cardUpdateFailed: errorText(err) };
      }
      return { status: outcome, alreadyRolledBack: true };
    }
    return null;
  }

  if (outcome === 'deployed') {
    return reportUnknownHealth({ card, labels, config, trello, state, telegram, proj, dryRun, record });
  }
  return null;
}

/**
 * A `deployed` record with no health result (the runner stopped mid-check) never deploys or rolls back
 * by itself. On first sight: `ai-release-failed`, one comment and a Telegram notice (a Trello error goes
 * to the pending report). Once the label was on the card, a person removing it releases again.
 */
async function reportUnknownHealth({ card, labels, config, trello, state, telegram, proj, dryRun, record }) {
  const skipped = { status: 'skipped', reason: 'deployed before with no recorded health result; a person checks staging' };
  if (labels.includes('ai-release-failed')) {
    if (!record.failureLabelSeen && !dryRun) noteCardRelease(config, proj.name, card.id, { ...record, failureLabelSeen: true });
    return skipped;
  }
  if (record.failureLabelSeen) return null;
  if (dryRun) return skipped;

  const comment = [
    `**AI Agent — Staging Release Unknown (#${card.idShort})**`,
    '',
    `deployed, health result unknown: check staging. \`deployCommand\` ran (${record.at || 'time unknown'}), then the runner stopped before the health checks gave a result. Nothing was rolled back and nothing deploys again by itself.`,
    `Next: check staging. Healthy: set \`released\` and move the card to \`${config.trello.lists.staging}\`. Not healthy: roll back by hand. To run the release again, remove \`ai-release-failed\`.`,
  ].join('\n');
  if (telegram && telegram.isConfigured()) {
    await telegram.notifyHumanGate({
      card,
      stage: 'deploy',
      project: proj.name,
      title: `Staging release #${card.idShort}: health result unknown`,
      body: 'deployCommand ran, then the runner stopped before the health checks gave a result. Check staging.',
      hint: 'See the card for what to do next.',
    }).catch(() => {});
  }
  try {
    await trello.addLabelToCard(card.id, 'ai-release-failed', 'red');
    noteCardRelease(config, proj.name, card.id, { ...record, failureLabelSeen: true });
    await trello.addComment(card.id, comment);
  } catch (err) {
    try {
      state.addPendingReport(card.id, { labels: ['ai-release-failed'], comment });
    } catch (_) {
      // The record still stops a second deploy.
    }
    return { ...skipped, cardUpdateFailed: errorText(err) };
  }
  return skipped;
}

/**
 * The release (spec 7), by itself when the runner can take it back by itself, else on the `release`
 * reply of a person in the team: deploy preflight, every pull request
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
 * - With `release-ready`: a release the runner can take back by itself (the deploy agent judged the way
 *   back safe, `deployAutoRollback` is on, a `rollbackCommand` exists, an earlier release runs) goes out
 *   without asking anyone. Any other is asked on the card, with the reasons, and waits for a comment from a
 *   person in the team whose first word is `release`. No label approves a release. See `releaseApproved`.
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

  let earlier;
  try {
    earlier = await finishEarlierRelease({ card, labels, config, trello, state: runnerState, telegram, proj, dryRun });
  } catch (err) {
    // An unreadable record is never read as "not deployed yet".
    return { status: 'failed', failureClass: 'harness', error: `release record unreadable: ${errorText(err)}` };
  }
  if (earlier) return earlier;

  const ask = getReleaseAsk({
    judgement: readJudgement(config, proj.name, card.id),
    proj,
    hasEarlierRelease: fs.existsSync(getReleaseStatePath(config, proj.name)),
  });
  let releasedBy = null;
  if (ask.length > 0) {
    const go = getReleaseGo(await trello.getCardComments(card.id), teamOrNobody(config));
    if (!go.asked) {
      // Not asked yet, or a release stopped since the last answer: asked (again), once.
      if (!dryRun && !labels.includes('ai-release-failed')) await trello.addComment(card.id, releaseQuestionComment(card, ask));
      return { status: 'waiting', reason: 'the release was asked on the card' };
    }
    if (!go.by) return { status: 'waiting', reason: 'waiting for a person in the team to reply `release`' };
    releasedBy = go.by;
  }

  return releaseApproved({
    releasedBy,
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
  getReleaseAsk,
  getReleaseGo,
  getJudgementPath,
  RELEASE_QUESTION,
};

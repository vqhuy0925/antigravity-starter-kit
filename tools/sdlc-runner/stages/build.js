'use strict';

const fs = require('fs');
const path = require('path');
const { getCardProject } = require('../lib/trello');
const { getProjectConfig } = require('../lib/config');
const { loadPlanPolicy, evaluatePlanEscalation } = require('../lib/policy');
const { RunnerState } = require('../lib/claims');
const { runStage } = require('../lib/stage-engine');
const { getBaseResult } = require('../lib/base-check');
const { StageFailure, tailOutput } = require('../lib/failure');
const {
  getStoryBranch,
  getStoryFolderName,
  readOptionalFile,
  runShellCommand,
  getWorkspaceDocsDir,
  getReposContext,
  countCommitsAhead,
} = require('./common');

/** Extract listed files from `## Files` section of plan.md. */
function extractPlanFiles(planMarkdown) {
  const m = String(planMarkdown || '').match(/##\s+Files\s*\r?\n([\s\S]*?)(?=\r?\n##\s+|$)/i);
  if (!m) return [];
  const files = [];
  for (const line of m[1].split(/\r?\n/)) {
    const bt = line.match(/`([^`]+)`/);
    if (bt) files.push(bt[1].trim());
  }
  return files;
}

/** True when tasks.md has at least one checked task (`- [x]`) and no open one (`- [ ]`). */
function allTasksChecked(tasksMarkdown) {
  const text = String(tasksMarkdown || '');
  return /^\s*- \[[xX]\]/m.test(text) && !/^\s*- \[ \]/m.test(text);
}

/**
 * The repositories whose files the plan names. Several repositories: the first path segment of a plan
 * file is the repository key. One repository: that repository, when the plan names any file.
 */
function reposNamedByPlan(planFiles, worktrees) {
  if (worktrees.length === 1) return planFiles.length > 0 ? [worktrees[0]] : [];
  const keys = new Set(planFiles.map((f) => String(f).replace(/\\/g, '/').replace(/^\.\//, '').split('/')[0]));
  return worktrees.filter((wt) => keys.has(wt.key));
}

function hasLabel(card, name) {
  return (card.labels || []).some((l) => l.name === name);
}

/** Files committed on the branch since it left `origin/<base>`. */
function committedSinceBase(gh, wt) {
  try {
    const out = gh.git(['-c', 'core.quotepath=off', 'diff', '--name-only', '-z', `origin/${wt.baseBranch}...HEAD`], wt.wtPath);
    return out.split('\0').filter(Boolean);
  } catch (_) {
    return [];
  }
}

/**
 * Does `checkCommand` run in this repository? Always for a single repository. Otherwise when it has
 * changes outside the story documents (dirty or committed since the base), or commits ahead of the base
 * and is not the documents repository.
 */
function needsCheck(gh, proj, worktrees, wt) {
  if (worktrees.length === 1) return true;
  const files = [...gh.getChangedFiles(wt.wtPath), ...committedSinceBase(gh, wt)];
  const nonDoc = files.filter((f) => !f.startsWith('.define/') && !f.startsWith(`${proj.docsDir}/`));
  if (nonDoc.length > 0) return true;
  return !wt.isDocsRepo && countCommitsAhead(gh, wt.wtPath, wt.baseBranch) > 0;
}

/**
 * One `defect` card per project while the base branch is red (labels `defect`, `base-red`, the project
 * label, in the backlog list). `reds`: [{ key, sha, output }]. Nothing in dryRun.
 */
async function openBaseDefect({ trello, config, dryRun }, proj, reds) {
  if (dryRun || reds.length === 0) return null;
  const listName = config.trello.lists.backlog;
  const projectLabel = `project:${proj.name}`;
  const open = (await trello.getCardsInList(listName)) || [];
  const alreadyOpen = open.some((c) => {
    const names = (c.labels || []).map((l) => l.name);
    return names.includes('defect') && names.includes('base-red') && names.includes(projectLabel);
  });
  if (alreadyOpen) return null;
  const first = reds[0];
  const desc = reds.length === 1
    ? first.output
    : reds.map((r) => `${r.key} at ${r.sha.slice(0, 7)}:\n${r.output}`).join('\n\n');
  return trello.createCard({
    listName,
    name: `Base branch red: ${proj.name}/${first.key} at ${first.sha.slice(0, 7)}`,
    desc,
    labels: ['defect', 'base-red', projectLabel],
  });
}

/** Open the defect card for a base-red failure; when Trello fails, the failure comment says so. */
async function reportBaseRed(ctx, proj, failure, reds) {
  try {
    await openBaseDefect(ctx, proj, reds);
  } catch (err) {
    failure.output = `${failure.output || ''}\n\nThe defect card for the red base could not be opened (${err.message || err}); open one by hand.`;
  }
}

/**
 * Build stage: Specified/Planned -> plan (if no tasks.md) -> escalation -> base results -> build -> check -> Built.
 * The shared lifecycle (claim, worktrees, rails, checkpoints, repair rounds, push, failure report) is `runStage`.
 */
async function runBuildStage({ card, config, trello, gh, gemini, telegram = null, dryRun = false, state = null, runCmd = null }) {
  const proj = getProjectConfig(config, getCardProject(card, config.defaultProject));
  const branchName = getStoryBranch(config, card);
  const storySlug = getStoryFolderName(card);
  const docsDir = getWorkspaceDocsDir(proj);
  const reposContext = getReposContext(proj);
  const ctx = {
    card, config, trello, gh, gemini, telegram, dryRun, runCmd,
    state: state || new RunnerState({ logDir: config.logDir }),
  };
  const storyFile = (run, name) => path.join(run.worktreePath, docsDir, storySlug, name);
  const agentFiles = () => ({
    'context.json': {
      project: proj.name,
      docsDir,
      storySlug,
      branchName,
      ...(reposContext ? { repos: reposContext } : {}),
    },
  });

  const escalationStep = async (run) => {
    const planMd = readOptionalFile(storyFile(run, 'plan.md')) || '';
    const escalation = evaluatePlanEscalation({
      files: extractPlanFiles(planMd),
      planMarkdown: planMd,
      policy: loadPlanPolicy(config.planPolicyPath),
      projectName: proj.name,
    });
    if (!escalation.escalates || hasLabel(card, 'plan:approved')) return null;
    if (!dryRun) {
      const reasonList = escalation.reasons.map((r) => `- ${r}`).join('\n');
      await trello.addLabelToCard(card.id, 'ai-planned', 'orange');
      if (config.trello.lists.planned !== config.trello.lists.specified) {
        await trello.moveCardToList(card.id, config.trello.lists.planned);
      }
      await trello.addComment(
        card.id,
        `**AI Agent — Plan Escalated (#${card.idShort})**\n\nReasons:\n${reasonList}\n\nAdd label \`plan:approved\` (or reply \`approve\` on Telegram) to proceed with Build.`
      );
      if (telegram && telegram.isConfigured()) {
        await telegram.notifyHumanGate({
          card,
          stage: 'plan',
          project: proj.name,
          title: `Plan needs approval: ${card.name}`,
          body: `Branch: ${branchName}\nEscalation reasons:\n${reasonList}`,
          hint: `Reply "approve" to this message (or send "/approve ${card.idShort}") to start Build.`,
        }).catch(() => {});
      }
    }
    return { stop: { status: 'planned', escalated: true, reasons: escalation.reasons } };
  };

  // Design 3.4: the base results before the build agent, for the repositories the plan names.
  const baseResultsStep = async (run) => {
    if (hasLabel(card, 'base-red')) return null;
    const planMd = readOptionalFile(storyFile(run, 'plan.md')) || '';
    const reds = [];
    for (const repo of reposNamedByPlan(extractPlanFiles(planMd), run.worktrees)) {
      const base = await getBaseResult({ gh, repo, command: repo.checkCommand, config, runCmd: runCmd || runShellCommand });
      if (!base.ok) {
        reds.push({ key: repo.key, sha: base.sha, output: base.output, logPath: base.logPath, baseBranch: repo.baseBranch, command: repo.checkCommand });
      }
    }
    if (reds.length === 0) return null;
    const first = reds[0];
    const where = reds.map((r) => `${r.key} at ${r.sha.slice(0, 7)}`).join(', ');
    const failure = new StageFailure({
      failureClass: 'base-red',
      cause: `checkCommand is red on ${first.baseBranch} (${where}): ${first.command}`,
      output: reds.map((r) => r.output).join('\n\n'),
      logPath: first.logPath,
    });
    failure.repos = reds.map((r) => r.key);
    await reportBaseRed(ctx, proj, failure, reds);
    throw failure;
  };

  const checkGate = async (run) => {
    const reports = [];
    run.data.checkReports = reports;
    const exec = runCmd || runShellCommand;
    const { env } = run.gateEnv();
    for (const wt of run.worktrees) {
      if (!needsCheck(gh, proj, run.worktrees, wt)) continue;
      const timeoutMs = (wt.checkTimeoutMinutes || config.checkTimeoutMinutes || 20) * 60 * 1000;
      const logPath = run.logPathFor(`check-${wt.key}`);
      const res = await exec(wt.checkCommand, wt.wtPath, timeoutMs, env, logPath);
      if (!res.ok) {
        const why = res.timedOut ? 'timed out' : `failed (exit ${res.exitCode})`;
        const both = [res.stdout, res.stderr].map((s) => String(s || '')).filter((s) => s.trim()).join('\n');
        return {
          ok: false,
          startFailed: Boolean(res.startFailed),
          repo: wt.key,
          command: wt.checkCommand,
          cause: `checkCommand ${why} in ${wt.key}: ${wt.checkCommand}`,
          output: tailOutput(both),
          logPath: res.logPath || logPath,
        };
      }
      reports.push({ repo: wt.key, command: wt.checkCommand, exitCode: res.exitCode, stdout: String(res.stdout || ''), stderr: String(res.stderr || '') });
    }
    return { ok: true };
  };

  return runStage({
    name: 'build',
    ctx,
    proj,
    branchName,
    storySlug,
    worktreeName: `${card.idShort}-build`,
    fromOrigin: false,
    preflight: 'repo',
    steps: [
      {
        type: 'agent',
        name: 'build-plan',
        stage: 'build-plan',
        skill: 'sdlc-build-plan',
        skipIf: (run) => fs.existsSync(storyFile(run, 'tasks.md')),
        commitMessage: `docs(${proj.name}): plan and failing tests for #${card.idShort}`,
        files: agentFiles,
      },
      { type: 'runner', name: 'escalation', run: escalationStep },
      { type: 'runner', name: 'base-results', run: baseResultsStep },
      {
        type: 'agent',
        name: 'build',
        stage: 'build',
        skill: 'sdlc-build',
        skipIf: (run) => allTasksChecked(readOptionalFile(storyFile(run, 'tasks.md'))),
        commitMessage: `feat(${proj.name}): implement #${card.idShort} ${storySlug}`,
        timeoutMinutes: config.buildTimeoutMinutes,
        files: agentFiles,
      },
      { type: 'gate', name: 'check', blameBase: true, run: checkGate },
    ],
    onBaseRed: (run, failure) => reportBaseRed(ctx, proj, failure, [{ key: failure.repos[0], sha: failure.sha, output: failure.output }]),
    nextOnFailure: 'Read the log, then remove the `ai-build-failed` label to run Build again.',
    onSuccess: async (run) => {
      const checkReports = run.data.checkReports || [];
      const updatedRepos = run.worktrees
        .filter((wt) => countCommitsAhead(gh, wt.wtPath, wt.baseBranch) > 0)
        .map((wt) => wt.key);

      const evidenceReport = [
        `Build & Test Evidence — #${card.idShort} (${card.name})`,
        `Project: ${proj.name}`,
        `Branch: ${branchName}`,
        `Repos updated: ${updatedRepos.join(', ') || 'none'}`,
        `Timestamp: ${new Date().toISOString()}`,
        '',
        ...checkReports.flatMap((r) => [
          `=== [${r.repo}] ${r.command} (exit ${r.exitCode}) ===`,
          r.stdout.slice(-4000),
          r.stderr ? `--- STDERR ---\n${r.stderr.slice(-1500)}` : '',
          '',
        ]),
      ].join('\n');
      if (typeof trello.uploadAttachment === 'function') {
        await trello.uploadAttachment(card.id, `evidence-tests-${card.idShort}.txt`, evidenceReport, 'text/plain').catch(() => {});
      }

      const checkedSummary = checkReports.length
        ? checkReports.map((r) => `\`[${r.repo}] ${r.command}\``).join(', ')
        : 'no code changes required tests';
      await trello.addLabelToCard(card.id, 'ai-built', 'green');
      if (config.trello.lists.built !== config.trello.lists.planned) {
        await trello.moveCardToList(card.id, config.trello.lists.built);
      }
      // Design 3.6: protected files the build step changed are allowed, and named here.
      const protectedLine = run.protectedChanged.length ? `\nProtected files changed: ${run.protectedChanged.join(', ')}` : '';
      await trello.addComment(
        card.id,
        `**AI Agent — Build Done (#${card.idShort})**\n\nBranch: \`${branchName}\`\nRepos updated: ${updatedRepos.map((r) => `\`${r}\``).join(', ') || 'none'}\nChecks passed: ${checkedSummary}\nTest evidence uploaded as \`evidence-tests-${card.idShort}.txt\`.${protectedLine}`
      );
      return { status: 'built', branchName };
    },
  });
}

module.exports = { runBuildStage, extractPlanFiles, allTasksChecked, reposNamedByPlan };

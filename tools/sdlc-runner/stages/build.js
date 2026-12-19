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
const { reportBaseRed } = require('../lib/base-defect');
const { teamOrNobody, replyNotes, hasReply, hasMarker } = require('../lib/team');
const { QUESTION_MARKERS, openQuestions, readQuestions, newItems, addStageQuestions, questionLine } = require('../lib/questions');
const { questionsFile, commitQuestions, stageReport, HOW_TO_ANSWER } = require('./ask');
const {
  getStoryBranch,
  getStoryFolderName,
  readOptionalFile,
  runShellCommand,
  getWorkspaceDocsDir,
  getReposContext,
  countCommitsAhead,
} = require('./common');

const PLAN_MARKER = QUESTION_MARKERS.Build;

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
 * Build stage: Specified/Planned -> plan (if no tasks.md) -> open questions -> base results -> build -> check -> Built.
 * A plan that escalates asks: each escalation is an open question of the Build stage in `questions.md`
 * (`[Build: <kind>]`), and the answer of a person in the team, recorded there, is the agreement. A plan
 * that escalates nothing goes on by itself.
 * The shared lifecycle (claim, worktrees, rails, checkpoints, repair rounds, push, failure report) is `runStage`.
 */
async function runBuildStage({ card, config, trello, gh, gemini, telegram = null, dryRun = false, state = null, runCmd = null }) {
  // A plan that waits takes no worktree and no agent until a person in the team replied to its questions.
  if (hasLabel(card, 'ai-planned')) {
    const comments = await trello.getCardComments(card.id);
    if (hasMarker(comments, PLAN_MARKER) && !hasReply(comments, PLAN_MARKER, teamOrNobody(config))) {
      return { status: 'waiting', reason: 'waiting for an answer from the team on the open questions of the plan' };
    }
  }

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

  const planEscalations = (run) => {
    const planMd = readOptionalFile(storyFile(run, 'plan.md')) || '';
    return evaluatePlanEscalation({
      files: extractPlanFiles(planMd),
      planMarkdown: planMd,
      policy: loadPlanPolicy(config.planPolicyPath),
      projectName: proj.name,
    }).reasons;
  };

  /** The plan waits: the question comment (its heading is what a reply is counted from) and `ai-planned`. */
  const askTheTeam = async (run, open, reasons, agentNote = '') => {
    const lines = [
      `${PLAN_MARKER} (#${card.idShort})** (a plan goes ahead by itself unless it touches one of these)`,
      '',
      ...open.map(questionLine),
      '',
      `Read \`plan.md\`, \`tasks.md\` and the acceptance tests on \`${branchName}\`; the questions are in \`questions.md\`. ${HOW_TO_ANSWER} The build starts when they are answered.`,
    ];
    if (agentNote.trim()) lines.push('', '---', '', agentNote.trim());
    const body = lines.join('\n');
    await trello.addLabelToCard(card.id, 'ai-planned', 'orange');
    if (config.trello.lists.planned !== config.trello.lists.specified) {
      await trello.moveCardToList(card.id, config.trello.lists.planned);
    }
    await trello.addComment(card.id, body);
    if (telegram && telegram.isConfigured()) {
      await telegram.notifyHumanGate({
        card,
        stage: 'plan',
        project: proj.name,
        title: `The plan has open questions: ${card.name}`,
        body: `Branch: ${branchName}\n${open.map(questionLine).join('\n')}`,
        hint: `Anyone in the team: reply to this message (or send "#${card.idShort} <your answer>"): go on, or what to change.`,
      }).catch(() => {});
    }
    return { stop: { status: 'planned', escalated: true, reasons, questions: open.map((q) => q.id) } };
  };

  /**
   * Each escalation of the plan that `questions.md` does not ask yet becomes a question of the Build
   * stage, written and committed by the runner. Nothing open: the build goes on by itself. Open, and a
   * person in the team answered after the question comment: the plan agent runs again with those
   * comments. Open and no answer: the plan waits. No label lets a plan go on, only an answer.
   */
  const questionStep = async (run) => {
    const reasons = planEscalations(run);
    const qPath = questionsFile(run, proj, storySlug);
    if (dryRun) {
      const pending = newItems(readQuestions(qPath), reasons);
      const open = openQuestions(readQuestions(qPath), 'Build');
      if (pending.length === 0 && open.length === 0) return null;
      return { stop: { status: 'planned', escalated: true, reasons, questions: open.map((q) => q.id) } };
    }
    const asked = addStageQuestions(qPath, 'Build', reasons, { create: true });
    if (asked.length > 0) {
      commitQuestions(run, { proj, storySlug, stage: 'build-plan', message: `docs(${proj.name}): the plan asks ${asked.join(', ')} for #${card.idShort}` });
    }
    const open = openQuestions(readQuestions(qPath), 'Build');
    if (open.length === 0) return null;
    // A question asked just now has no answer yet, whatever was said before it.
    const replies = asked.length > 0 ? [] : replyNotes(await trello.getCardComments(card.id), PLAN_MARKER, teamOrNobody(config));
    if (replies.length > 0) {
      run.data.answerNotes = replies;
      return null;
    }
    return askTheTeam(run, open, reasons);
  };

  /** After the answer run: what it still leaves open, or a new escalation of the changed plan, is asked. */
  const answeredStep = async (run) => {
    if (!run.data.answerNotes) return null;
    const reasons = planEscalations(run);
    const qPath = questionsFile(run, proj, storySlug);
    const asked = addStageQuestions(qPath, 'Build', reasons, { create: true });
    if (asked.length > 0) {
      commitQuestions(run, { proj, storySlug, stage: 'build-plan', message: `docs(${proj.name}): the plan asks ${asked.join(', ')} for #${card.idShort}` });
    }
    const open = openQuestions(readQuestions(qPath), 'Build');
    if (open.length === 0) return null;
    return askTheTeam(run, open, reasons, readOptionalFile(path.join(run.worktreePath, '.define/comment.md')) || '');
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
          timedOut: Boolean(res.timedOut),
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
      { type: 'runner', name: 'plan-questions', run: questionStep },
      {
        // The team answered: the plan agent records the answers and changes what they change.
        type: 'agent',
        name: 'plan-answer',
        stage: 'build-plan',
        skill: 'sdlc-build-plan',
        skipIf: (run) => !run.data.answerNotes,
        commitMessage: `docs(${proj.name}): answers recorded for the plan of #${card.idShort}`,
        files: (run) => {
          const base = agentFiles();
          return { 'notes.json': run.data.answerNotes, 'context.json': { ...base['context.json'], answer: true } };
        },
      },
      { type: 'runner', name: 'plan-answered', run: answeredStep },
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
      const protectedLine = run.protectedChanged.length ? `Protected files changed: ${run.protectedChanged.join(', ')}` : '';
      await trello.addComment(card.id, stageReport({
        heading: `**AI Agent — Build Done (#${card.idShort})**`,
        done: `the plan is built on \`${branchName}\` (repos updated: ${updatedRepos.map((r) => `\`${r}\``).join(', ') || 'none'}). Checks passed: ${checkedSummary}.`,
        open: 'nothing. Verify follows without waiting.',
        details: `\`plan.md\`, \`tasks.md\` and \`notes.md\` on the branch; the test output is attached as \`evidence-tests-${card.idShort}.txt\`.`,
        extra: [protectedLine],
      }));
      return { status: 'built', branchName };
    },
  });
}

module.exports = { runBuildStage, extractPlanFiles, allTasksChecked, reposNamedByPlan };

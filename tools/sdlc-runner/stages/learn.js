'use strict';

const path = require('path');
const { getCardProject } = require('../lib/trello');
const { getProjectConfig, getStageModel } = require('../lib/config');
const { commitWithAiIdentity } = require('../lib/rails');
const { RunnerState } = require('../lib/claims');
const { runStage } = require('../lib/stage-engine');
const { readCardEvents } = require('../lib/events');
const { StageFailure } = require('../lib/failure');
const { readOptionalFile, readOptionalJson } = require('./common');

const AI_IDENTITY = ['-c', 'user.name=AI Agent', '-c', 'user.email=ai-agent@noreply.local'];
const HARNESS_BASE = 'main';

function mergeInProgress(gh, cwd) {
  try {
    gh.git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], cwd);
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * The harness branch starts from the current base: with nothing of its own (a leftover of an earlier
 * run) it is fast-forwarded to the base; with commits of its own they are kept and the base is merged in.
 * A dry run works on a detached HEAD, so the local branch does not move.
 */
function bringBranchToBase({ gh, config, card, dryRun }, run) {
  const wt = run.worktrees[0];
  if (dryRun) gh.git(['checkout', '--detach'], wt.wtPath);
  const ahead = Number(gh.git(['rev-list', '--count', `${HARNESS_BASE}..HEAD`], wt.wtPath) || 0);
  if (ahead === 0) {
    gh.git(['merge', '--ff-only', HARNESS_BASE], wt.wtPath);
    return null;
  }
  try {
    gh.git([...AI_IDENTITY, 'merge', '--no-commit', '--no-ff', HARNESS_BASE], wt.wtPath);
  } catch (err) {
    throw new StageFailure({
      failureClass: 'needs-human',
      cause: `the unpushed work on ${run.def.branchName} does not merge with ${HARNESS_BASE}`,
      output: err.message || String(err),
    });
  }
  if (mergeInProgress(gh, wt.wtPath)) {
    commitWithAiIdentity({
      ghClient: gh,
      worktreePath: wt.wtPath,
      message: `merge(harness): ${HARNESS_BASE} into ${run.def.branchName} for #${card.idShort}`,
      model: getStageModel(config, 'learn'),
      harnessVersion: config.harnessVersion,
      runBy: config.runBy,
      cli: config.cli,
    });
  }
  return null;
}

/**
 * Learn stage (Level 4 feedback loop):
 * Records lessons on completed/failed/decided cards and optionally opens a `harness` PR
 * proposing updates to GEMINI.md, rules/, or skills/sdlc-*. The agent receives the card's
 * event log as `.define/history.json`. The shared lifecycle is `runStage`, over the kit's own
 * repository (`harnessRepo`, the kit directory unless a caller names another).
 */
async function runLearnStage({
  card, config, trello, gh, gemini, telegram = null, dryRun = false, state = null, runCmd = null, harnessRepo = null,
}) {
  if (!config.learnEnabled) return { status: 'skipped', reason: 'learnEnabled is false' };

  const labels = (card.labels || []).map((l) => l.name);
  if (labels.includes('ai-learned') || labels.includes('ai-learn-failed')) {
    return { status: 'skipped', reason: 'already learned or failed' };
  }

  const proj = getProjectConfig(config, getCardProject(card, config.defaultProject));
  const repoPath = harnessRepo || path.resolve(__dirname, '../../..');
  const branchName = `harness/learn-${card.idShort}`;
  // The workspace is the harness repository, not the project's.
  const harnessProj = { name: proj.name, repoPath, baseBranch: HARNESS_BASE, docsDir: proj.docsDir };

  return runStage({
    name: 'learn',
    ctx: { card, config, trello, gh, gemini, telegram, dryRun, runCmd, state: state || new RunnerState({ logDir: config.logDir }) },
    proj: harnessProj,
    branchName,
    storySlug: '',
    worktreeName: `${card.idShort}-learn`,
    fromOrigin: false,
    preflight: null,
    steps: [
      { type: 'runner', name: 'base', run: (run) => bringBranchToBase({ gh, config, card, dryRun }, run) },
      {
        type: 'runner',
        name: 'notes',
        run: async (run) => {
          run.data.comments = await trello.getCardComments(card.id);
          return null;
        },
      },
      {
        type: 'agent',
        name: 'learn',
        stage: 'learn',
        skill: 'sdlc-learn',
        commitMessage: `chore(harness): lesson from #${card.idShort}`,
        files: (run) => ({
          'notes.json': run.data.comments,
          'context.json': { project: proj.name },
          'history.json': readCardEvents(config.logDir, card.idShort),
        }),
      },
    ],
    nextOnFailure: 'Read the log, then remove the `ai-learn-failed` label to run Learn again.',
    onSuccess: async (run) => {
      const worktreePath = run.worktreePath;
      const result = readOptionalJson(path.join(worktreePath, '.define/result.json')) || { change: 'none' };
      const commentText = readOptionalFile(path.join(worktreePath, '.define/comment.md')) ||
        `**AI Agent — Learn (#${card.idShort})**\n\nLesson recorded.`;

      const ahead = Number(gh.git(['rev-list', '--count', `${HARNESS_BASE}..HEAD`], worktreePath) || 0);
      if (result.change === 'proposed' && ahead > 0) {
        const mrBody = readOptionalFile(path.join(worktreePath, '.define/mr.md')) || commentText;
        gh.ensurePullRequest({
          worktreePath,
          branchName,
          baseBranch: HARNESS_BASE,
          title: result.title || `Harness improvement from #${card.idShort}`,
          body: mrBody,
          labels: ['harness'],
        });
      }

      await trello.addComment(card.id, commentText);
      await trello.addLabelToCard(card.id, 'ai-learned', 'green');
      return { status: 'learned', change: result.change };
    },
  });
}

module.exports = { runLearnStage };

'use strict';

const fs = require('fs');
const path = require('path');
const { getCardProject } = require('../lib/trello');
const { getProjectConfig, getStageModel } = require('../lib/config');
const { commitWithAiIdentity } = require('../lib/rails');
const { RunnerState } = require('../lib/claims');
const { runStage } = require('../lib/stage-engine');
const { readCardEvents } = require('../lib/events');
const { StageFailure } = require('../lib/failure');
const { readOptionalFile, readOptionalJson, startFromBase, runShellCommand } = require('./common');

const HARNESS_BASE = 'main';

/**
 * The harness branch starts from the current `origin/main`, never from the local main:
 * with nothing of its own it is fast-forwarded; with commits of its own they are kept and the base is
 * merged in, the merge committed as AI Agent with the trailers. A conflict is for a person.
 */
function bringBranchToBase({ gh, config, card, dryRun }, run) {
  const wt = run.worktrees[0];
  run.data.startHead = gh.git(['rev-parse', 'HEAD'], wt.wtPath);
  const commitMerge = () => commitWithAiIdentity({
    ghClient: gh,
    worktreePath: wt.wtPath,
    message: `merge(harness): ${HARNESS_BASE} into ${run.def.branchName} for #${card.idShort}`,
    model: getStageModel(config, 'learn'),
    harnessVersion: config.harnessVersion,
    runBy: config.runBy,
    cli: config.cli,
  });
  try {
    startFromBase({ gh, wt, dryRun, commitMerge });
  } catch (err) {
    throw new StageFailure({
      failureClass: 'needs-human',
      cause: `the unpushed work on ${run.def.branchName} does not merge with origin/${HARNESS_BASE}`,
      output: err.message || String(err),
    });
  }
  return null;
}

/**
 * Only a proposal is kept. Otherwise nothing of the run is committed or pushed: the worktree is
 * detached at the base (so the engine has nothing to push) and the branch goes back to where it was.
 */
function keepOnlyProposal({ gh, dryRun }, run) {
  if (dryRun) return null;
  const result = readOptionalJson(path.join(run.worktreePath, '.define/result.json'));
  if (result && result.change === 'proposed') return null;
  const wt = run.worktrees[0];
  gh.git(['checkout', '--detach', `origin/${HARNESS_BASE}`], wt.wtPath);
  gh.git(['branch', '-f', run.def.branchName, run.data.startHead], wt.wtPath);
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
    fromOrigin: true,
    // Only a proposal reaches the kit's origin, never the work of a failed run.
    pushOnFailure: false,
    preflight: null,
    skipSetup: true,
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
      { type: 'runner', name: 'keep-proposal', run: (run) => keepOnlyProposal({ gh, dryRun }, run) },
    ],
    nextOnFailure: 'Read the log, then remove the `ai-learn-failed` label to run Learn again.',
    onSuccess: async (run) => {
      const worktreePath = run.worktreePath;
      const result = readOptionalJson(path.join(worktreePath, '.define/result.json')) || { change: 'none' };
      const commentText = readOptionalFile(path.join(worktreePath, '.define/comment.md')) ||
        `**AI Agent — Learn (#${card.idShort})**\n\nLesson recorded.`;

      const ahead = Number(gh.git(['rev-list', '--count', `origin/${HARNESS_BASE}..HEAD`], worktreePath) || 0);
      if (result.change === 'proposed' && ahead > 0) {
        if (!dryRun && (runCmd || fs.existsSync(path.join(worktreePath, 'package.json')))) {
          const execCmd = runCmd || runShellCommand;
          const testRes = await execCmd('npm test', worktreePath, 10 * 60 * 1000);
          if (!testRes || !testRes.ok) {
            throw new StageFailure({
              failureClass: 'test',
              cause: 'harness npm test failed in learn',
              output: (testRes && (testRes.stderr || testRes.stdout)) || 'npm test failed',
            });
          }
        }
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

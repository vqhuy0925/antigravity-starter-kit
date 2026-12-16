'use strict';

const path = require('path');
const { getCardProject } = require('../lib/trello');
const { getProjectConfig, getStageModel } = require('../lib/config');
const { prepareStageWorkspace } = require('../lib/gemini');
const { verifyWorktreeRails, commitAsAiAgent } = require('../lib/rails');
const { readOptionalFile, readOptionalJson, resolveSkillDir } = require('./common');

/**
 * Learn stage (Level 4 feedback loop):
 * Records lessons on completed/failed/decided cards and optionally opens a `harness` PR
 * proposing updates to GEMINI.md, rules/, or skills/sdlc-*.
 */
async function runLearnStage({ card, config, trello, gh, gemini, dryRun = false }) {
  if (!config.learnEnabled) return { status: 'skipped', reason: 'learnEnabled is false' };

  const labels = (card.labels || []).map((l) => l.name);
  if (labels.includes('ai-learned') || labels.includes('ai-learn-failed')) {
    return { status: 'skipped', reason: 'already learned or failed' };
  }

  const claimed = await trello.claimCard(card, 'learn', dryRun);
  if (!claimed) return { status: 'skipped', reason: 'already claimed' };

  const projectName = getCardProject(card, config.defaultProject);
  const proj = getProjectConfig(config, projectName);
  const harnessRepo = path.resolve(__dirname, '../../..');
  const branchName = `harness/learn-${card.idShort}`;
  const worktreePath = path.join(config.worktreeRoot, `${card.idShort}-learn`);

  try {
    gh.createWorktree({
      repoPath: harnessRepo,
      worktreePath,
      branchName,
      baseBranch: 'main',
      fromOrigin: false,
    });

    const comments = await trello.getCardComments(card.id);
    prepareStageWorkspace({
      worktreePath,
      skillDir: resolveSkillDir(config, 'sdlc-learn'),
      files: {
        'card.json': card,
        'notes.json': comments,
        'context.json': { project: proj.name },
      },
    });

    const res = await gemini.runStage({ stage: 'learn', worktreePath, cardId: card.idShort });
    if (res.exitCode !== 0 || res.timedOut) {
      throw new Error(`Agent (${config.cli || 'agy'}) learn run failed (exit ${res.exitCode})`);
    }

    const changedFiles = gh.getChangedFiles(worktreePath);
    const rail = verifyWorktreeRails({ worktreePath, changedFiles, stage: 'learn' });
    if (!rail.ok) {
      throw new Error(`Learn stage violated harness-only boundary: ${rail.violations.join('; ')}`);
    }

    const result = readOptionalJson(path.join(worktreePath, '.define/result.json')) || { change: 'none' };
    const commentText = readOptionalFile(path.join(worktreePath, '.define/comment.md')) ||
      `**AI Agent — Learn (#${card.idShort})**\n\nLesson recorded.`;

    if (!dryRun) {
      if (result.change === 'proposed') {
        const committed = commitAsAiAgent({
          ghClient: gh,
          worktreePath,
          message: `chore(harness): ${result.title || `lesson from #${card.idShort}`}`,
          model: getStageModel(config, 'learn'),
          harnessVersion: config.harnessVersion,
          runBy: config.runBy,
          cli: config.cli,
        });
        if (committed) {
          gh.pushBranch(worktreePath, branchName);
          const mrBody = readOptionalFile(path.join(worktreePath, '.define/mr.md')) || commentText;
          gh.ensurePullRequest({
            worktreePath,
            branchName,
            baseBranch: 'main',
            title: result.title || `Harness improvement from #${card.idShort}`,
            body: mrBody,
            labels: ['harness'],
          });
        }
      }

      await trello.addComment(card.id, commentText);
      await trello.addLabelToCard(card.id, 'ai-learned', 'green');
    }

    return { status: 'learned', change: result.change };
  } catch (err) {
    if (!dryRun) {
      await trello.addLabelToCard(card.id, 'ai-learn-failed', 'red').catch(() => {});
    }
    return { status: 'failed', error: err.message };
  } finally {
    await trello.releaseClaim(card.id, 'learn', dryRun).catch(() => {});
    gh.removeWorktree(harnessRepo, worktreePath);
  }
}

module.exports = { runLearnStage };

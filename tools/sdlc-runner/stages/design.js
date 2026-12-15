'use strict';

const path = require('path');
const { getCardProject, isDesignReady } = require('../lib/trello');
const { getProjectConfig, getStageModel } = require('../lib/config');
const { loadRoles, getProjectRoles } = require('../lib/policy');
const { prepareStageWorkspace } = require('../lib/gemini');
const {
  getStoryBranch,
  getStoryFolderName,
  readOptionalFile,
  readOptionalJson,
  resolveSkillDir,
  getWorkspaceDocsDir,
  getReposContext,
  createProjectWorktrees,
  removeProjectWorktrees,
  verifyProjectRails,
  commitAndPushWorktrees,
} = require('./common');

/**
 * Design stage: Defined -> Specified (stays in Doing in compact Kanban mode)
 * Records human answers into questions.md and writes spec.md with testable acceptance criteria.
 */
async function runDesignStage({ card, config, trello, gh, gemini, telegram = null, dryRun = false }) {
  const comments = await trello.getCardComments(card.id);
  if (!isDesignReady(comments)) {
    return { status: 'waiting', reason: 'waiting for human answers on open questions' };
  }

  const claimed = await trello.claimCard(card, 'design', dryRun);
  if (!claimed) return { status: 'skipped', reason: 'already claimed or failed' };

  const projectName = getCardProject(card, config.defaultProject);
  const proj = getProjectConfig(config, projectName);
  const roles = getProjectRoles(loadRoles(config.rolesPath), proj.name);
  const branchName = getStoryBranch(config, card);
  const storySlug = getStoryFolderName(card);
  const worktreePath = path.join(config.worktreeRoot, `${card.idShort}-design`);
  const workspaceDocsDir = getWorkspaceDocsDir(proj);
  const reposContext = getReposContext(proj);

  try {
    const worktrees = createProjectWorktrees({
      gh,
      proj,
      worktreePath,
      branchName,
      fromOrigin: false,
    });

    prepareStageWorkspace({
      worktreePath,
      skillDir: resolveSkillDir(config, 'sdlc-design'),
      files: {
        'card.json': card,
        'notes.json': comments,
        'context.json': {
          project: proj.name,
          docsDir: workspaceDocsDir,
          storySlug,
          branchName,
          roles,
          ...(reposContext ? { repos: reposContext } : {}),
        },
      },
    });

    const runRes = await gemini.runStage({ stage: 'design', worktreePath, cardId: card.idShort });
    if (runRes.exitCode !== 0 || runRes.timedOut) {
      throw new Error(`Agent (${config.cli || 'agy'}) design run failed (exit ${runRes.exitCode})`);
    }

    const railCheck = verifyProjectRails({ gh, proj, worktrees, stage: 'design', storySlug });
    if (!railCheck.ok) {
      throw new Error(`Rails rejected design output: ${railCheck.violations.join('; ')}`);
    }

    const result = readOptionalJson(path.join(worktreePath, '.define/result.json')) || { outcome: 'specified' };
    const commentText = readOptionalFile(path.join(worktreePath, '.define/comment.md')) ||
      `**AI Agent — Design (#${card.idShort})**\n\nUpdated specification on branch \`${branchName}\`.`;

    if (!dryRun) {
      commitAndPushWorktrees({
        gh,
        worktrees,
        branchName,
        message: `docs(${proj.name}): design spec for #${card.idShort}`,
        model: getStageModel(config, 'design'),
        harnessVersion: config.harnessVersion,
        runBy: config.runBy,
        cli: config.cli,
      });
      await trello.addComment(card.id, commentText);

      if (result.outcome === 'specified') {
        await trello.addLabelToCard(card.id, 'ai-specified', 'green');
        if (config.trello.lists.specified !== config.trello.lists.defined) {
          await trello.moveCardToList(card.id, config.trello.lists.specified);
        }
      } else if (telegram && telegram.isConfigured()) {
        await telegram.notifyHumanGate({
          card,
          stage: 'define',
          project: proj.name,
          title: `Design follow-up questions: ${card.name}`,
          body: commentText,
          hint: `Reply to this message (or send "#${card.idShort} <your answers>") to finalize Spec.`,
        }).catch(() => {});
      }
    }

    return { status: result.outcome || 'specified', branchName };
  } catch (err) {
    if (!dryRun) {
      await trello.addLabelToCard(card.id, 'ai-design-failed', 'red').catch(() => {});
      await trello.addComment(card.id, `**AI Agent — Design failed**\n\n${err.message}`).catch(() => {});
    }
    return { status: 'failed', error: err.message };
  } finally {
    await trello.releaseClaim(card.id, 'design', dryRun).catch(() => {});
    removeProjectWorktrees({ gh, proj, worktreePath });
  }
}

module.exports = { runDesignStage };

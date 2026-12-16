'use strict';

const path = require('path');
const { getCardProject, isDesignReady } = require('../lib/trello');
const { getProjectConfig } = require('../lib/config');
const { loadRoles, getProjectRoles } = require('../lib/policy');
const { RunnerState } = require('../lib/claims');
const { runStage } = require('../lib/stage-engine');
const {
  getStoryBranch,
  getStoryFolderName,
  readOptionalFile,
  readOptionalJson,
  getWorkspaceDocsDir,
  getReposContext,
} = require('./common');

/**
 * Design stage: Defined -> Specified (stays in Doing in compact Kanban mode)
 * Records human answers into questions.md and writes spec.md with testable acceptance criteria.
 * The shared lifecycle (claim, worktrees, rails, repair, push, failure report) is `runStage`.
 */
async function runDesignStage({ card, config, trello, gh, gemini, telegram = null, dryRun = false, state = null }) {
  const comments = await trello.getCardComments(card.id);
  if (!isDesignReady(comments)) {
    return { status: 'waiting', reason: 'waiting for human answers on open questions' };
  }

  const proj = getProjectConfig(config, getCardProject(card, config.defaultProject));
  const roles = getProjectRoles(loadRoles(config.rolesPath), proj.name);
  const branchName = getStoryBranch(config, card);
  const storySlug = getStoryFolderName(card);
  const docsDir = getWorkspaceDocsDir(proj);
  const reposContext = getReposContext(proj);

  return runStage({
    name: 'design',
    ctx: { card, config, trello, gh, gemini, telegram, dryRun, state: state || new RunnerState({ logDir: config.logDir }) },
    proj,
    branchName,
    storySlug,
    worktreeName: `${card.idShort}-design`,
    fromOrigin: false,
    preflight: null,
    steps: [{
      type: 'agent',
      name: 'design-agent',
      stage: 'design',
      skill: 'sdlc-design',
      commitMessage: `docs(${proj.name}): design spec for #${card.idShort}`,
      files: () => ({
        'notes.json': comments,
        'context.json': {
          project: proj.name,
          docsDir,
          storySlug,
          branchName,
          roles,
          ...(reposContext ? { repos: reposContext } : {}),
        },
      }),
    }],
    nextOnFailure: 'Read the log, then remove the `ai-design-failed` label to run Design again.',
    onSuccess: async (run) => {
      const result = readOptionalJson(path.join(run.worktreePath, '.define/result.json')) || { outcome: 'specified' };
      const commentText = readOptionalFile(path.join(run.worktreePath, '.define/comment.md')) ||
        `**AI Agent — Design (#${card.idShort})**\n\nUpdated specification on branch \`${branchName}\`.`;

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

      return { status: result.outcome || 'specified', branchName };
    },
  });
}

module.exports = { runDesignStage };

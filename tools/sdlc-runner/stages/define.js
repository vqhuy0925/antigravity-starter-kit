'use strict';

const path = require('path');
const { getCardProject, NO_OPEN_QUESTIONS_MARKER } = require('../lib/trello');
const { getProjectConfig } = require('../lib/config');
const { loadRoles, getProjectRoles } = require('../lib/policy');
const { RunnerState } = require('../lib/claims');
const { runStage } = require('../lib/stage-engine');
const {
  getStoryBranch,
  getStoryFolderName,
  readOptionalFile,
  getWorkspaceDocsDir,
  getReposContext,
} = require('./common');

/**
 * Define stage: To Do/Idea -> Doing/Defined
 * Generates intent.md, questions.md, and .define/comment.md via Antigravity CLI (`agy`).
 * Supports both single-repo and multi-repo projects (e.g. acme-app with backend + ui).
 * The shared lifecycle (claim, worktrees, rails, repair, push, failure report) is `runStage`.
 */
async function runDefineStage({ card, config, trello, gh, gemini, telegram = null, dryRun = false, state = null }) {
  const proj = getProjectConfig(config, getCardProject(card, config.defaultProject));
  const roles = getProjectRoles(loadRoles(config.rolesPath), proj.name);
  const branchName = getStoryBranch(config, card);
  const storySlug = getStoryFolderName(card);
  const docsDir = getWorkspaceDocsDir(proj);
  const reposContext = getReposContext(proj);

  return runStage({
    name: 'define',
    ctx: { card, config, trello, gh, gemini, telegram, dryRun, state: state || new RunnerState({ logDir: config.logDir }) },
    proj,
    branchName,
    storySlug,
    worktreeName: `${card.idShort}-define`,
    fromOrigin: true,
    preflight: null,
    steps: [{
      type: 'agent',
      name: 'define-agent',
      stage: 'define',
      skill: 'sdlc-define',
      commitMessage: `docs(${proj.name}): define #${card.idShort} ${storySlug}`,
      files: () => ({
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
    nextOnFailure: 'Read the log, then remove the `ai-define-failed` label to run Define again.',
    onSuccess: async (run) => {
      const commentText = readOptionalFile(path.join(run.worktreePath, '.define/comment.md')) ||
        `**AI Agent — Define (#${card.idShort})**\n\nDrafted \`intent.md\` and \`questions.md\` on branch \`${branchName}\`.`;
      const questionsText = readOptionalFile(path.join(run.worktreePath, docsDir, storySlug, 'questions.md')) || '';
      const hasOpenQuestions = /^###\s+Q-\d+.*\bopen:/m.test(questionsText);
      const finalComment = hasOpenQuestions ? commentText : `${commentText}\n\n${NO_OPEN_QUESTIONS_MARKER}`;

      await trello.addComment(card.id, finalComment);
      await trello.addLabelToCard(card.id, 'ai-defined', 'green');
      if (!card.labels?.some((l) => l.name.startsWith('project:'))) {
        await trello.addLabelToCard(card.id, `project:${proj.name}`, 'blue');
      }
      await trello.moveCardToList(card.id, config.trello.lists.defined);

      if (hasOpenQuestions && telegram && telegram.isConfigured()) {
        await telegram.notifyHumanGate({
          card,
          stage: 'define',
          project: proj.name,
          title: `Define needs answers: ${card.name}`,
          body: commentText,
          hint: `Reply to this message (or send "#${card.idShort} <your answers>") to continue to Design.`,
        }).catch(() => {});
      }

      return { status: 'defined', branchName, hasOpenQuestions };
    },
  });
}

module.exports = { runDefineStage };

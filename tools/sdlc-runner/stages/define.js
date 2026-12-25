'use strict';

const path = require('path');
const { getCardProject, NO_OPEN_QUESTIONS_MARKER } = require('../lib/trello');
const { getProjectConfig } = require('../lib/config');
const { RunnerState } = require('../lib/claims');
const { runStage } = require('../lib/stage-engine');
const { countOpen } = require('../lib/questions');
const { withHeading } = require('./ask');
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
 * The runner counts the open questions in `questions.md` itself: with none, Design starts without a reply.
 */
async function runDefineStage({ card, config, trello, gh, gemini, telegram = null, dryRun = false, state = null }) {
  const proj = getProjectConfig(config, getCardProject(card, config.defaultProject));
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
    skipSetup: true,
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
          ...(reposContext ? { repos: reposContext } : {}),
        },
      }),
    }],
    nextOnFailure: 'Read the log, then remove the `ai-define-failed` label to run Define again.',
    onSuccess: async (run) => {
      const written = readOptionalFile(path.join(run.worktreePath, '.define/comment.md')) ||
        `Drafted \`intent.md\` and \`questions.md\` on branch \`${branchName}\`.`;
      // The heading is the marker Design counts the team's replies from.
      const commentText = withHeading(written.replace(NO_OPEN_QUESTIONS_MARKER, ''), 'Define', card.idShort);
      const questionsText = readOptionalFile(path.join(run.worktreePath, docsDir, storySlug, 'questions.md')) || '';
      // Counted by the runner, fail closed: a heading that does not say `answered` is open.
      const hasOpenQuestions = countOpen(questionsText) > 0;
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
          title: `Define has open questions: ${card.name}`,
          body: commentText,
          hint: `Anyone in the team: reply to this message (or send "#${card.idShort} <your answers>"). Design starts when they are answered.`,
        }).catch(() => {});
      }

      return { status: 'defined', branchName, hasOpenQuestions };
    },
  });
}

module.exports = { runDefineStage };

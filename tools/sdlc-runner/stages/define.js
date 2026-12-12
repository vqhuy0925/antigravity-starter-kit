'use strict';

const path = require('path');
const { getCardProject, NO_OPEN_QUESTIONS_MARKER } = require('../lib/trello');
const { getProjectConfig, getStageModel } = require('../lib/config');
const { loadRoles, getProjectRoles } = require('../lib/policy');
const { prepareStageWorkspace } = require('../lib/gemini');
const { verifyWorktreeRails, commitAsAiAgent } = require('../lib/rails');
const { getStoryBranch, getStoryFolderName, readOptionalFile, resolveSkillDir } = require('./common');

/**
 * Define stage: Idea -> Defined
 * Generates intent.md, questions.md, and .define/comment.md via Gemini CLI.
 */
async function runDefineStage({ card, config, trello, gh, gemini, dryRun = false }) {
  const claimed = await trello.claimCard(card, 'define', dryRun);
  if (!claimed) return { status: 'skipped', reason: 'already claimed or failed' };

  const projectName = getCardProject(card, config.defaultProject);
  const proj = getProjectConfig(config, projectName);
  const roles = getProjectRoles(loadRoles(config.rolesPath), proj.name);
  const branchName = getStoryBranch(config, card);
  const storySlug = getStoryFolderName(card);
  const worktreePath = path.join(config.worktreeRoot, `${card.idShort}-define`);

  try {
    gh.createWorktree({
      repoPath: proj.repoPath,
      worktreePath,
      branchName,
      baseBranch: proj.baseBranch,
    });

    prepareStageWorkspace({
      worktreePath,
      skillDir: resolveSkillDir(config, 'sdlc-define'),
      files: {
        'card.json': card,
        'context.json': {
          project: proj.name,
          docsDir: proj.docsDir,
          storySlug,
          branchName,
          roles,
        },
      },
    });

    const runRes = await gemini.runStage({ stage: 'define', worktreePath, cardId: card.idShort });
    if (runRes.exitCode !== 0 || runRes.timedOut) {
      throw new Error(`Gemini define run failed (exit ${runRes.exitCode}, timedOut=${runRes.timedOut})`);
    }

    const changedFiles = gh.getChangedFiles(worktreePath);
    const railCheck = verifyWorktreeRails({
      worktreePath,
      changedFiles,
      stage: 'define',
      docsDir: proj.docsDir,
      storySlug,
    });
    if (!railCheck.ok) {
      throw new Error(`Rails rejected define output: ${railCheck.violations.join('; ')}`);
    }

    const commentText = readOptionalFile(path.join(worktreePath, '.define/comment.md')) ||
      `**AI Agent — Define (#${card.idShort})**\n\nDrafted \`intent.md\` and \`questions.md\` on branch \`${branchName}\`.`;
    const questionsText = readOptionalFile(path.join(worktreePath, proj.docsDir, storySlug, 'questions.md')) || '';
    const hasOpenQuestions = /^###\s+Q-\d+.*\bopen:/m.test(questionsText);
    const finalComment = hasOpenQuestions ? commentText : `${commentText}\n\n${NO_OPEN_QUESTIONS_MARKER}`;

    if (!dryRun) {
      commitAsAiAgent({
        ghClient: gh,
        worktreePath,
        message: `docs(${proj.name}): define #${card.idShort} ${storySlug}`,
        model: getStageModel(config, 'define'),
        harnessVersion: config.harnessVersion,
        runBy: config.runBy,
      });
      gh.pushBranch(worktreePath, branchName);
      await trello.addComment(card.id, finalComment);
      await trello.addLabelToCard(card.id, 'ai-defined', 'green');
      if (!card.labels?.some((l) => l.name.startsWith('project:'))) {
        await trello.addLabelToCard(card.id, `project:${proj.name}`, 'blue');
      }
      await trello.moveCardToList(card.id, config.trello.lists.defined);
    }

    return { status: 'defined', branchName, hasOpenQuestions };
  } catch (err) {
    if (!dryRun) {
      await trello.addLabelToCard(card.id, 'ai-define-failed', 'red').catch(() => {});
      await trello.addComment(card.id, `**AI Agent — Define failed**\n\n${err.message}`).catch(() => {});
    }
    return { status: 'failed', error: err.message };
  } finally {
    await trello.releaseClaim(card.id, 'define', dryRun).catch(() => {});
    gh.removeWorktree(proj.repoPath, worktreePath);
  }
}

module.exports = { runDefineStage };

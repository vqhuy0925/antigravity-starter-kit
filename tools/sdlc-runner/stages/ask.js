'use strict';

const path = require('path');
const { getStageModel } = require('../lib/config');
const { commitPaths } = require('../lib/snapshot');
const { AI_COMMENT_PREFIX } = require('../lib/trello');
const { getWorkspaceDocsDir } = require('./common');

/**
 * What the stages share when they ask the team (a stage stops only for an open question): where the
 * story's `questions.md` is, how the runner commits what it wrote there itself, and the shape of a
 * stage's comment. The runner writes the questions, so nothing depends on an agent remembering to ask.
 */

/** The worktree that holds the story's documents. */
function docsWorktree(run) {
  return run.worktrees.find((wt) => wt.isDocsRepo) || run.worktrees[0];
}

/** `questions.md` of the story in the stage workspace. */
function questionsFile(run, proj, storySlug) {
  return path.join(run.worktreePath, getWorkspaceDocsDir(proj), storySlug, 'questions.md');
}

/** Commit the story's `questions.md` as the runner wrote it. Nothing in dryRun. Returns the short sha or null. */
function commitQuestions(run, { proj, storySlug, message, stage }) {
  const { gh, config, dryRun } = run.def.ctx;
  if (dryRun) return null;
  const wt = docsWorktree(run);
  const sha = commitPaths({
    gh,
    wt,
    paths: [`${proj.docsDir}/${storySlug}/questions.md`],
    message,
    model: getStageModel(config, stage),
    harnessVersion: config.harnessVersion,
    runBy: config.runBy,
    cli: config.cli,
  });
  if (sha) run.checkpoints.push(sha);
  return sha;
}

/**
 * A stage's comment, kept short: what was done, what is open (the questions, or nothing), where the
 * details are. Anything red or open stays in sight; the proof is linked, not pasted.
 */
function stageReport({ heading, done, open = 'nothing.', details = null, extra = [] }) {
  const lines = [heading, '', `**Done:** ${done}`, '', `**Open:** ${open}`];
  if (details) lines.push('', `**Details:** ${details}`);
  for (const line of extra.filter(Boolean)) lines.push('', line);
  return lines.join('\n');
}

/** The agent's comment under a heading the runner can find again: added when the agent wrote another one. */
function withHeading(text, stageWord, idShort) {
  const body = String(text || '').trim();
  const marker = `${AI_COMMENT_PREFIX} ${stageWord}`;
  return body.startsWith(marker) ? body : `${marker} (#${idShort})**\n\n${body}`;
}

const HOW_TO_ANSWER = 'Anyone in the team: answer in a comment on this card (go on, or what to change). No label is needed.';

module.exports = { docsWorktree, questionsFile, commitQuestions, stageReport, withHeading, HOW_TO_ANSWER };

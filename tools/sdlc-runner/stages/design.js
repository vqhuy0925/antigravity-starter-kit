'use strict';

const fs = require('fs');
const path = require('path');
const { getCardProject, isDesignReady, DEFINE_MARKER } = require('../lib/trello');
const { getProjectConfig } = require('../lib/config');
const { RunnerState } = require('../lib/claims');
const { runStage } = require('../lib/stage-engine');
const { teamOrNobody, isTeamNote, noteText, oldestFirst, replyNotes, hasMarker } = require('../lib/team');
const { listQuestions, countOpen, readQuestions, addCheckQuestions } = require('../lib/questions');
const { readCheckResult, checkLine, keepCheckReport } = require('../lib/spec-check');
const { appendCardEvent } = require('../lib/events');
const { questionsFile, commitQuestions, withHeading } = require('./ask');
const {
  getStoryBranch,
  getStoryFolderName,
  readOptionalFile,
  readOptionalJson,
  getWorkspaceDocsDir,
  getReposContext,
} = require('./common');

const NEXT_STEP = '**Next, without waiting:** implementation plan → build (tests first) → verify. To change the specification: comment what is wrong and remove the label `ai-specified`; the AI writes it again.';

/** The team's comments after the Define comment, oldest first: the answers the Design agent records. */
function answersSinceDefine(comments, team) {
  if (hasMarker(comments, DEFINE_MARKER)) return replyNotes(comments, DEFINE_MARKER, team);
  // A card defined before the comments had a fixed heading: everything the team wrote.
  return oldestFirst(comments).filter((c) => isTeamNote(c, team))
    .map((c) => ({ id: c.id, author: c.author, date: c.date, text: noteText(c) }));
}

function readOutcome(worktreePath) {
  let result = null;
  try {
    result = readOptionalJson(path.join(worktreePath, '.define/result.json'));
  } catch (_) {
    // A result that cannot be read decides nothing: the open questions do.
  }
  return (result && (result.outcome || result.status)) || 'specified';
}

/**
 * Design stage: Defined -> Specified (stays in Doing in compact Kanban mode)
 * Records the team's answers into questions.md, reads the code and asks what it leaves open, then writes
 * spec.md with testable acceptance criteria. Before the specification is published a separate read-only
 * session checks it once (`CHECK.md`): it reports and never fixes; the Design agent corrects what the
 * documents settle, and what only a person can decide is asked as `[Design: check]`.
 * No sign-off follows: a specification whose questions are all answered starts the plan.
 * The shared lifecycle (claim, worktrees, rails, repair, push, failure report) is `runStage`.
 */
async function runDesignStage({ card, config, trello, gh, gemini, telegram = null, dryRun = false, state = null }) {
  const team = teamOrNobody(config);
  const comments = await trello.getCardComments(card.id);
  if (!isDesignReady(comments, team)) {
    return { status: 'waiting', reason: 'waiting for an answer from the team on the open questions' };
  }

  const proj = getProjectConfig(config, getCardProject(card, config.defaultProject));
  const branchName = getStoryBranch(config, card);
  const storySlug = getStoryFolderName(card);
  const docsDir = getWorkspaceDocsDir(proj);
  const reposContext = getReposContext(proj);
  const notes = answersSinceDefine(comments, team);
  const context = (extra = {}) => ({
    project: proj.name,
    docsDir,
    adrDir: proj.adrDir,
    storySlug,
    branchName,
    ...(reposContext ? { repos: reposContext } : {}),
    ...extra,
  });

  // The check runs once for each story, on a specification the agent calls written.
  const specCheck = async (run) => {
    if (config.designCheck === false || dryRun) return null;
    if (readOutcome(run.worktreePath) !== 'specified') return null;
    const qPath = questionsFile(run, proj, storySlug);
    if (listQuestions(readQuestions(qPath), 'Design').some((q) => q.kind === 'check')) return null;
    if (!fs.existsSync(path.join(path.dirname(qPath), 'spec.md'))) return null;

    fs.rmSync(path.join(run.worktreePath, '.define', 'check.json'), { force: true });
    const note = (result) => {
      try {
        appendCardEvent(config.logDir, card.idShort, { stage: 'design', name: 'spec-check-report', result });
      } catch (_) {
        // The event log is a record, never a reason to stop.
      }
    };
    try {
      await run.readOnlyAgent({ name: 'spec-check', stage: 'spec-check', skill: 'sdlc-design', files: () => ({ 'context.json': context() }) });
    } catch (err) {
      // A check that cannot run never holds a story.
      note(`not run: ${err.message || err}`);
      return null;
    }
    const check = readCheckResult(run.worktreePath);
    if (!check.ok) {
      note(`not usable: ${check.error}`);
      return null;
    }
    keepCheckReport(config.logDir, card.idShort, run.worktreePath);
    const ids = addCheckQuestions(qPath, check.person);
    if (ids.length > 0) {
      commitQuestions(run, { proj, storySlug, stage: 'design', message: `docs(${proj.name}): the spec check asks ${ids.join(', ')} for #${card.idShort}` });
    }
    run.data.check = { findings: check.findings.length, ids };
    note(`${check.findings.length} finding(s), ${ids.length} asked`);
    return null;
  };

  return runStage({
    name: 'design',
    ctx: { card, config, trello, gh, gemini, telegram, dryRun, state: state || new RunnerState({ logDir: config.logDir }) },
    proj,
    branchName,
    storySlug,
    worktreeName: `${card.idShort}-design`,
    fromOrigin: false,
    preflight: null,
    skipSetup: true,
    steps: [
      {
        type: 'agent',
        name: 'design-agent',
        stage: 'design',
        skill: 'sdlc-design',
        commitMessage: `docs(${proj.name}): design spec for #${card.idShort}`,
        files: () => ({ 'notes.json': notes, 'context.json': context() }),
      },
      { type: 'runner', name: 'spec-check', run: specCheck },
      {
        // The author corrects what the check found; the checker never does.
        type: 'agent',
        name: 'design-corrected',
        stage: 'design',
        skill: 'sdlc-design',
        skipIf: (run) => !(run.data.check && run.data.check.findings > 0),
        commitMessage: `docs(${proj.name}): design spec for #${card.idShort} after the spec check`,
        files: () => ({ 'notes.json': notes, 'context.json': context({ check: true }) }),
      },
    ],
    nextOnFailure: 'Read the log, then remove the `ai-design-failed` label to run Design again.',
    onSuccess: async (run) => {
      // The runner counts the open questions itself: a specification is written only when none is left.
      const open = countOpen(readQuestions(questionsFile(run, proj, storySlug)));
      const outcome = readOutcome(run.worktreePath) === 'specified' && open === 0 ? 'specified' : 'waiting';
      const written = readOptionalFile(path.join(run.worktreePath, '.define/comment.md')) ||
        `Updated the specification on branch \`${branchName}\`.`;
      const parts = [withHeading(written, 'Design', card.idShort)];
      if (run.data.check) parts.push(checkLine(run.data.check.findings, run.data.check.ids));
      if (outcome === 'specified') parts.push(`---\n\n${NEXT_STEP}`);
      const commentText = parts.join('\n\n');

      await trello.addComment(card.id, commentText);

      if (outcome === 'specified') {
        await trello.addLabelToCard(card.id, 'ai-specified', 'green');
        if (config.trello.lists.specified !== config.trello.lists.defined) {
          await trello.moveCardToList(card.id, config.trello.lists.specified);
        }
      } else if (telegram && telegram.isConfigured()) {
        await telegram.notifyHumanGate({
          card,
          stage: 'define',
          project: proj.name,
          title: `Design has open questions: ${card.name}`,
          body: commentText,
          hint: `Anyone in the team: reply to this message (or send "#${card.idShort} <your answers>"). The specification follows when they are answered.`,
        }).catch(() => {});
      }

      return { status: outcome, branchName };
    },
  });
}

module.exports = { runDesignStage, answersSinceDefine };

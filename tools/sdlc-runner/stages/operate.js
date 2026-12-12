'use strict';

const path = require('path');
const { getCardProject } = require('../lib/trello');
const { getProjectConfig } = require('../lib/config');
const { prepareStageWorkspace } = require('../lib/gemini');
const { verifyWorktreeRails } = require('../lib/rails');
const { probeHealthChecks } = require('./deploy');
const { readOptionalFile, resolveSkillDir } = require('./common');

/**
 * Run periodic Operate health checks for a project and open an `incident` card on failure.
 */
async function runOperateProbes({ projectName, config, trello, fetchImpl = fetch, dryRun = false }) {
  const proj = getProjectConfig(config, projectName);
  if (!proj.healthChecks.length) return { ok: true, failures: [] };

  const failures = await probeHealthChecks(proj.healthChecks, fetchImpl);
  if (failures.length > 0 && !dryRun) {
    await trello.createCard({
      listName: config.trello.lists.operate,
      name: `Incident: ${proj.name} staging health check failed`,
      desc: `Automated Operate probe detected failures:\n- ${failures.join('\n- ')}`,
      labels: ['incident', `project:${proj.name}`],
    });
  }
  return { ok: failures.length === 0, failures };
}

/**
 * Operate stage: diagnoses `defect` or `incident` cards on baseBranch without modifying code.
 * Respects human decisions: `decision:fix` (moves to Idea for Define->Design->Build), `decision:schedule`, `decision:dismiss`.
 */
async function runOperateStage({ card, config, trello, gh, gemini, dryRun = false }) {
  const labels = (card.labels || []).map((l) => l.name);
  const projectName = getCardProject(card, config.defaultProject);
  const proj = getProjectConfig(config, projectName);

  // Handle recorded human decision
  if (labels.includes('decision:fix')) {
    if (!dryRun) {
      await trello.addLabelToCard(card.id, 'ai-decision-recorded', 'green');
      await trello.addLabelToCard(card.id, 'idea', 'blue');
      await trello.moveCardToList(card.id, config.trello.lists.idea);
    }
    return { status: 'routed-to-idea' };
  }
  if (labels.includes('decision:schedule') || labels.includes('decision:dismiss')) {
    if (!dryRun) {
      await trello.addLabelToCard(card.id, 'ai-decision-recorded', 'green');
      await trello.moveCardToList(card.id, config.trello.lists.done);
    }
    return { status: 'decision-recorded' };
  }

  if (labels.includes('ai-diagnosed')) {
    return { status: 'waiting', reason: 'waiting for decision:fix | decision:schedule | decision:dismiss' };
  }

  const claimed = await trello.claimCard(card, 'operate', dryRun);
  if (!claimed) return { status: 'skipped', reason: 'already claimed or failed' };

  const worktreePath = path.join(config.worktreeRoot, `${card.idShort}-operate`);
  try {
    gh.createWorktree({
      repoPath: proj.repoPath,
      worktreePath,
      branchName: `operate-${card.idShort}`,
      baseBranch: proj.baseBranch,
    });

    const comments = await trello.getCardComments(card.id);
    prepareStageWorkspace({
      worktreePath,
      skillDir: resolveSkillDir(config, 'sdlc-operate'),
      files: {
        'card.json': card,
        'notes.json': comments,
        'context.json': { project: proj.name, baseBranch: proj.baseBranch },
      },
    });

    const res = await gemini.runStage({ stage: 'operate', worktreePath, cardId: card.idShort });
    if (res.exitCode !== 0 || res.timedOut) {
      throw new Error(`Gemini operate diagnosis failed (exit ${res.exitCode})`);
    }

    const changedFiles = gh.getChangedFiles(worktreePath);
    const rail = verifyWorktreeRails({ worktreePath, changedFiles, stage: 'operate' });
    if (!rail.ok) {
      throw new Error(`Operate must not modify repo files: ${rail.violations.join('; ')}`);
    }

    const diagnosis = readOptionalFile(path.join(worktreePath, '.define/comment.md')) ||
      `**AI Agent — Diagnosis (#${card.idShort})**\n\nRoot cause analysis completed. Add \`decision:fix\`, \`decision:schedule\`, or \`decision:dismiss\`.`;

    if (!dryRun) {
      await trello.addComment(card.id, diagnosis);
      await trello.addLabelToCard(card.id, 'ai-diagnosed', 'yellow');
    }
    return { status: 'diagnosed' };
  } catch (err) {
    if (!dryRun) {
      await trello.addLabelToCard(card.id, 'ai-operate-failed', 'red').catch(() => {});
      await trello.addComment(card.id, `**AI Agent — Operate failed**\n\n${err.message}`).catch(() => {});
    }
    return { status: 'failed', error: err.message };
  } finally {
    await trello.releaseClaim(card.id, 'operate', dryRun).catch(() => {});
    gh.removeWorktree(proj.repoPath, worktreePath);
  }
}

module.exports = { runOperateStage, runOperateProbes };

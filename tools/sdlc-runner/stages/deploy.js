'use strict';

const fs = require('fs');
const path = require('path');
const { getCardProject } = require('../lib/trello');
const { getProjectConfig } = require('../lib/config');
const { prepareStageWorkspace } = require('../lib/gemini');
const { readOptionalFile, runShellCommand, resolveSkillDir } = require('./common');

function getReleaseStatePath(config, projectName) {
  return path.join(config.releaseRoot, projectName, 'current.json');
}

function saveReleaseState(config, projectName, state) {
  const filePath = getReleaseStatePath(config, projectName);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(state, null, 2), 'utf8');
}

async function probeHealthChecks(healthChecks = [], fetchImpl = fetch) {
  const failures = [];
  for (const hc of healthChecks) {
    const url = typeof hc === 'string' ? hc : hc.url;
    try {
      const res = await fetchImpl(url);
      if (!res.ok) failures.push(`${url} returned ${res.status}`);
    } catch (err) {
      failures.push(`${url} error: ${err.message}`);
    }
  }
  return failures;
}

/**
 * Deploy stage (Staging):
 * - Without `release:approved`: prepares release notes & risk via Antigravity CLI, marks `release-ready`.
 * - With `release:approved`: executes staging deployCommand, probes healthChecks, auto-rolls back + creates Incident card on failure.
 */
async function runDeployStage({ card, config, trello, gh, gemini, telegram = null, fetchImpl = fetch, dryRun = false }) {
  const labels = (card.labels || []).map((l) => l.name);
  const projectName = getCardProject(card, config.defaultProject);
  const proj = getProjectConfig(config, projectName);

  // Phase 1: Prepare release if not yet release-ready
  if (!labels.includes('release-ready')) {
    const claimed = await trello.claimCard(card, 'deploy', dryRun);
    if (!claimed) return { status: 'skipped', reason: 'already claimed or failed' };

    const worktreePath = path.join(config.worktreeRoot, `${card.idShort}-prepare`);
    try {
      gh.createWorktree({
        repoPath: proj.repoPath,
        worktreePath,
        branchName: `prepare-${card.idShort}`,
        baseBranch: proj.baseBranch,
      });

      prepareStageWorkspace({
        worktreePath,
        skillDir: resolveSkillDir(config, 'sdlc-deploy'),
        files: {
          'card.json': card,
          'context.json': { project: proj.name, baseBranch: proj.baseBranch, target: 'staging' },
        },
      });

      const prepRes = await gemini.runStage({ stage: 'deploy', worktreePath, cardId: card.idShort });
      if (prepRes && (prepRes.exitCode !== 0 || prepRes.timedOut)) {
        throw new Error(`Agent (${config.cli || 'agy'}) deploy-prepare failed (exit ${prepRes.exitCode})`);
      }
      const notes = readOptionalFile(path.join(worktreePath, '.define/release-notes.md')) ||
        `Staging release prepared for #${card.idShort} (${card.name}).`;

      if (!dryRun) {
        await trello.addLabelToCard(card.id, 'release-ready', 'sky');
        await trello.addComment(
          card.id,
          `**AI Agent — Staging Release Ready (#${card.idShort})**\n\n${notes}\n\nAdd label \`release:approved\` (or reply \`approve\` on Telegram) to deploy to staging.`
        );
        if (telegram && telegram.isConfigured()) {
          await telegram.notifyHumanGate({
            card,
            stage: 'deploy',
            project: proj.name,
            title: `Staging release approval: ${card.name}`,
            body: notes,
            hint: `Reply "approve" to this message (or send "/approve ${card.idShort}") to deploy to staging.`,
          }).catch(() => {});
        }
      }
      return { status: 'release-ready' };
    } catch (err) {
      if (!dryRun) {
        await trello.addLabelToCard(card.id, 'ai-deploy-failed', 'red').catch(() => {});
        await trello.addComment(card.id, `**AI Agent — Deploy Prepare Failed**\n\n${err.message}`).catch(() => {});
      }
      return { status: 'failed', error: err.message };
    } finally {
      await trello.releaseClaim(card.id, 'deploy', dryRun).catch(() => {});
      gh.removeWorktree(proj.repoPath, worktreePath);
    }
  }

  // Phase 2: Execute staging deploy once `release:approved` is present
  if (!labels.includes('release:approved')) {
    return { status: 'waiting', reason: 'waiting for release:approved label' };
  }

  const claimed = await trello.claimCard(card, 'release', dryRun);
  if (!claimed) return { status: 'skipped', reason: 'already claimed or failed' };

  try {
    if (!proj.deployCommand) {
      throw new Error(`No deployCommand configured for project '${proj.name}'`);
    }

    if (!dryRun) {
      const deployRes = await runShellCommand(proj.deployCommand, proj.repoPath);
      if (!deployRes.ok) {
        throw new Error(`Deploy command failed (exit ${deployRes.exitCode}): ${deployRes.stderr.slice(-500)}`);
      }

      const healthFailures = await probeHealthChecks(proj.healthChecks, fetchImpl);
      if (healthFailures.length > 0) {
        let rollbackNote = 'No rollbackCommand configured.';
        if (proj.rollbackCommand) {
          const rbRes = await runShellCommand(proj.rollbackCommand, proj.repoPath);
          rollbackNote = rbRes.ok ? 'Auto-rollback succeeded.' : `Auto-rollback failed (exit ${rbRes.exitCode}).`;
        }
        const incidentList = config.trello.lists.backlog || config.trello.lists.operate;
        await trello.addLabelToCard(card.id, 'release-failed', 'red');
        await trello.addLabelToCard(card.id, 'ai-release-failed', 'red');
        const incidentCard = await trello.createCard({
          listName: incidentList,
          name: `Incident: Staging release #${card.idShort} failed health checks`,
          desc: `Project: ${proj.name}\nFailures:\n- ${healthFailures.join('\n- ')}\n\n${rollbackNote}`,
          labels: ['incident', `project:${proj.name}`],
        });
        await trello.addComment(
          card.id,
          `**AI Agent — Staging Release Failed (#${card.idShort})**\n\nHealth check failures: ${healthFailures.join('; ')}\n${rollbackNote}`
        );
        if (telegram && telegram.isConfigured()) {
          await telegram.notifyHumanGate({
            card: incidentCard || card,
            stage: 'operate',
            project: proj.name,
            title: `Staging Release Rolled Back (#${card.idShort})`,
            body: `Health check failures:\n- ${healthFailures.join('\n- ')}\n${rollbackNote}`,
            hint: 'Reply "fix", "schedule", or "dismiss" to triage this incident.',
          }).catch(() => {});
        }
        return { status: 'rolled-back', failures: healthFailures };
      }

      saveReleaseState(config, proj.name, {
        cardId: card.id,
        idShort: card.idShort,
        releasedAt: new Date().toISOString(),
      });
      await trello.addLabelToCard(card.id, 'released', 'green');
      await trello.moveCardToList(card.id, config.trello.lists.staging);
      await trello.addComment(card.id, `**AI Agent — Deployed to Staging (#${card.idShort})**\n\nAll health checks passed.`);
      if (telegram && telegram.isConfigured()) {
        await telegram.sendMessage(`🚀 [#${card.idShort}] Deployed ${proj.name} to Staging — all health checks passed.`).catch(() => {});
      }
    }

    return { status: 'released' };
  } catch (err) {
    if (!dryRun) {
      await trello.addLabelToCard(card.id, 'release-failed', 'red').catch(() => {});
      await trello.addLabelToCard(card.id, 'ai-release-failed', 'red').catch(() => {});
      await trello.addComment(card.id, `**AI Agent — Release Error**\n\n${err.message}`).catch(() => {});
    }
    return { status: 'failed', error: err.message };
  } finally {
    await trello.releaseClaim(card.id, 'release', dryRun).catch(() => {});
  }
}

module.exports = {
  runDeployStage,
  probeHealthChecks,
  getReleaseStatePath,
  saveReleaseState,
};

'use strict';

const path = require('path');
const { getCardProject } = require('../lib/trello');
const { getProjectConfig } = require('../lib/config');
const { prepareStageWorkspace } = require('../lib/gemini');
const { probeHealthChecks } = require('./deploy');
const {
  readOptionalFile,
  runShellCommand,
  resolveSkillDir,
  getReposContext,
  createProjectWorktrees,
  removeProjectWorktrees,
  verifyProjectRails,
} = require('./common');

/**
 * Inspect staging logs via shell commands (e.g. `ssh vps "docker logs --since 15m app_backend"`).
 * Flags any check whose command exits non-zero or whose output matches `errorPattern`.
 */
async function probeLogChecks(logChecks = [], { cwd = process.cwd(), runCmdFn = runShellCommand } = {}) {
  const failures = [];
  for (const check of logChecks) {
    if (!check || !check.command) continue;
    const name = check.name || 'staging-log';
    const pattern = check.errorPattern || 'ERROR|FATAL|Exception';
    const maxLines = Number(check.maxLines || 15);
    const res = await runCmdFn(check.command, cwd, Number(check.timeoutMs || 60 * 1000));
    if (!res.ok) {
      failures.push(`[${name}] log command failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim().slice(-300)}`);
      continue;
    }
    const regex = new RegExp(pattern, 'i');
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`.split(/\r?\n/);
    const matches = combined.filter((line) => line.trim() && regex.test(line));
    if (matches.length > 0) {
      const sample = matches.slice(-maxLines).join('\n');
      failures.push(`[${name}] matched /${pattern}/ (${matches.length} lines):\n${sample}`);
    }
  }
  return failures;
}

/**
 * Run periodic Operate health checks & staging log probes for a project.
 * Opens an `incident` card in `lists.backlog` (or `lists.operate`) on failure and alerts Telegram.
 */
async function runOperateProbes({
  projectName,
  config,
  trello,
  telegram = null,
  fetchImpl = fetch,
  runCmdFn = runShellCommand,
  dryRun = false,
}) {
  const proj = getProjectConfig(config, projectName);
  const hasHealth = Array.isArray(proj.healthChecks) && proj.healthChecks.length > 0;
  const hasLogs = Array.isArray(proj.logChecks) && proj.logChecks.length > 0;
  if (!hasHealth && !hasLogs) return { ok: true, failures: [] };

  const healthFailures = hasHealth ? await probeHealthChecks(proj.healthChecks, fetchImpl) : [];
  const logFailures = hasLogs ? await probeLogChecks(proj.logChecks, { cwd: proj.repoPath || process.cwd(), runCmdFn }) : [];
  const failures = [...healthFailures, ...logFailures];

  if (failures.length > 0 && !dryRun) {
    const incidentList = config.trello.lists.backlog || config.trello.lists.operate;
    const existingCards = typeof trello.getCardsInList === 'function'
      ? await trello.getCardsInList(incidentList)
      : [];
    const projectLabel = `project:${proj.name}`;
    const alreadyOpen = (existingCards || []).some((c) => {
      const names = (c.labels || []).map((l) => l.name);
      return names.includes('incident') && names.includes(projectLabel);
    });
    if (!alreadyOpen) {
      const cardName = logFailures.length > 0 && healthFailures.length === 0
        ? `Incident: ${proj.name} staging log errors detected`
        : `Incident: ${proj.name} staging health/log check failed`;
      const desc = `Automated Operate staging monitor detected failures:\n\n${failures.map((f) => `- ${f}`).join('\n')}`;
      const created = await trello.createCard({
        listName: incidentList,
        name: cardName,
        desc,
        labels: ['incident', projectLabel],
      });

      if (telegram && telegram.isConfigured()) {
        await telegram.notifyHumanGate({
          card: created || { id: 'incident', idShort: '?', shortUrl: '' },
          stage: 'operate',
          project: proj.name,
          title: cardName,
          body: failures.join('\n\n'),
          hint: 'Card added to Backlog. Reply "fix" to move to To Do for AI fix, or "schedule" / "dismiss".',
        }).catch(() => {});
      }
    }
    return { ok: false, failures, deduplicated: alreadyOpen };
  }
  return { ok: failures.length === 0, failures };
}

/**
 * Operate stage: diagnoses `defect` or `incident` cards on baseBranch without modifying code.
 * Respects human decisions: `decision:fix` (moves to To Do/Idea for Define->Doing->Ready to Test), `decision:schedule`, `decision:dismiss`.
 */
async function runOperateStage({ card, config, trello, gh, gemini, telegram = null, dryRun = false }) {
  const labels = (card.labels || []).map((l) => l.name);
  if (!labels.includes('incident') && !labels.includes('defect')) {
    return { status: 'skipped', reason: 'not an incident or defect card' };
  }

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
  const reposContext = getReposContext(proj);
  try {
    const worktrees = createProjectWorktrees({
      gh,
      proj,
      worktreePath,
      branchName: `operate-${card.idShort}`,
      fromOrigin: true,
    });

    const comments = await trello.getCardComments(card.id);
    prepareStageWorkspace({
      worktreePath,
      skillDir: resolveSkillDir(config, 'sdlc-operate'),
      files: {
        'card.json': card,
        'notes.json': comments,
        'context.json': {
          project: proj.name,
          baseBranch: proj.baseBranch,
          ...(reposContext ? { repos: reposContext } : {}),
        },
      },
    });

    const res = await gemini.runStage({ stage: 'operate', worktreePath, cardId: card.idShort });
    if (res.exitCode !== 0 || res.timedOut) {
      throw new Error(`Agent (${config.cli || 'agy'}) operate diagnosis failed (exit ${res.exitCode})`);
    }

    const rail = verifyProjectRails({ gh, proj, worktrees, stage: 'operate', storySlug: '' });
    if (!rail.ok) {
      throw new Error(`Operate must not modify repo files: ${rail.violations.join('; ')}`);
    }

    const diagnosis = readOptionalFile(path.join(worktreePath, '.define/comment.md')) ||
      `**AI Agent — Diagnosis (#${card.idShort})**\n\nRoot cause analysis completed. Add \`decision:fix\`, \`decision:schedule\`, or \`decision:dismiss\`.`;

    if (!dryRun) {
      await trello.addComment(card.id, diagnosis);
      await trello.addLabelToCard(card.id, 'ai-diagnosed', 'yellow');
      if (telegram && telegram.isConfigured()) {
        await telegram.notifyHumanGate({
          card,
          stage: 'operate',
          project: proj.name,
          title: `Incident diagnosed: ${card.name}`,
          body: diagnosis,
          hint: `Reply "fix" (moves to ${config.trello.lists.idea}), "schedule", or "dismiss".`,
        }).catch(() => {});
      }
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
    removeProjectWorktrees({ gh, proj, worktreePath });
  }
}

module.exports = { runOperateStage, runOperateProbes, probeLogChecks };

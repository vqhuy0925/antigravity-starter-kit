'use strict';

const path = require('path');
const { getCardProject } = require('../lib/trello');
const { getProjectConfig } = require('../lib/config');
const { RunnerState } = require('../lib/claims');
const { runStage } = require('../lib/stage-engine');
const { probeHealthChecks } = require('./deploy');
const { readOptionalFile, runShellCommand, getReposContext, startFromBase } = require('./common');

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

const DECISION_LABELS = ['decision:fix', 'decision:schedule', 'decision:dismiss'];

/**
 * Operate stage: diagnoses `defect` or `incident` cards on baseBranch without modifying code.
 * A person in the team decides with a label: `decision:fix` (moves to To Do/Idea for Define->Doing->Ready to Test),
 * `decision:schedule` or `decision:dismiss`. A decision counts only after the diagnosis: a label added before
 * it is taken off again, with a comment.
 * The diagnosis runs on the shared lifecycle (`runStage`) as a read-only agent step: what it changes is restored.
 */
async function runOperateStage({ card, config, trello, gh, gemini, telegram = null, dryRun = false, state = null, runCmd = null }) {
  const labels = (card.labels || []).map((l) => l.name);
  if (!labels.includes('incident') && !labels.includes('defect')) {
    return { status: 'skipped', reason: 'not an incident or defect card' };
  }

  const projectName = getCardProject(card, config.defaultProject);
  const proj = getProjectConfig(config, projectName);

  // A decision is a decision on the diagnosis: before it there is nothing to decide on.
  const decisions = DECISION_LABELS.filter((l) => labels.includes(l));
  if (decisions.length > 0 && !labels.includes('ai-diagnosed')) {
    if (!dryRun) {
      for (const l of decisions) await trello.removeLabelFromCard(card.id, l);
      await trello.addComment(
        card.id,
        `**AI Agent — Operate (#${card.idShort})**\n\nThe label ${decisions.map((l) => `\`${l}\``).join(', ')} was added before the diagnosis, so it does not count and was removed. The diagnosis follows; decide on it then.`
      );
    }
  } else if (labels.includes('decision:fix')) {
    if (!dryRun) {
      await trello.addLabelToCard(card.id, 'ai-decision-recorded', 'green');
      await trello.addLabelToCard(card.id, 'idea', 'blue');
      await trello.moveCardToList(card.id, config.trello.lists.idea);
    }
    return { status: 'routed-to-idea' };
  }
  if (labels.includes('ai-diagnosed') && (labels.includes('decision:schedule') || labels.includes('decision:dismiss'))) {
    if (!dryRun) {
      await trello.addLabelToCard(card.id, 'ai-decision-recorded', 'green');
      await trello.moveCardToList(card.id, config.trello.lists.done);
    }
    return { status: 'decision-recorded' };
  }

  if (labels.includes('ai-diagnosed')) {
    return { status: 'waiting', reason: 'waiting for a person in the team: decision:fix | decision:schedule | decision:dismiss' };
  }

  const reposContext = getReposContext(proj);
  return runStage({
    name: 'operate',
    ctx: { card, config, trello, gh, gemini, telegram, dryRun, runCmd, state: state || new RunnerState({ logDir: config.logDir }) },
    proj,
    branchName: `operate-${card.idShort}`,
    storySlug: '',
    worktreeName: `${card.idShort}-operate`,
    fromOrigin: true,
    preflight: null,
    steps: [
      {
        // Read-only: every diagnosis reads the current base, whatever a leftover branch points at.
        type: 'runner',
        name: 'base',
        run: (run) => {
          for (const wt of run.worktrees) startFromBase({ gh, wt, dryRun });
          return null;
        },
      },
      {
        type: 'runner',
        name: 'notes',
        run: async (run) => {
          run.data.comments = await trello.getCardComments(card.id);
          return null;
        },
      },
      {
        type: 'agent',
        name: 'diagnose',
        stage: 'operate',
        skill: 'sdlc-operate',
        readOnly: true,
        files: (run) => ({
          'notes.json': run.data.comments,
          'context.json': {
            project: proj.name,
            baseBranch: proj.baseBranch,
            ...(reposContext ? { repos: reposContext } : {}),
          },
        }),
      },
    ],
    nextOnFailure: 'Read the log, then remove the `ai-operate-failed` label to diagnose again.',
    onSuccess: async (run) => {
      const diagnosis = readOptionalFile(path.join(run.worktreePath, '.define/comment.md')) ||
        `**AI Agent — Diagnosis (#${card.idShort})**\n\nRoot cause analysis completed. Anyone in the team decides with a label: \`decision:fix\`, \`decision:schedule\`, or \`decision:dismiss\`.`;
      // Spec 5.1: what the diagnosis changed is restored, and named once.
      const restoredLine = run.restored.length ? `\n\nRestored after diagnosis: ${run.restored.join(', ')}` : '';
      await trello.addComment(card.id, `${diagnosis}${restoredLine}`);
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
      return { status: 'diagnosed' };
    },
  });
}

module.exports = { DECISION_LABELS, runOperateStage, runOperateProbes, probeLogChecks };

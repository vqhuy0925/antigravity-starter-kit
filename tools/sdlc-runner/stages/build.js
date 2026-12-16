'use strict';

const fs = require('fs');
const path = require('path');
const { getCardProject } = require('../lib/trello');
const { getProjectConfig, getStageModel } = require('../lib/config');
const { loadPlanPolicy, evaluatePlanEscalation } = require('../lib/policy');
const { prepareStageWorkspace } = require('../lib/gemini');
const {
  getStoryBranch,
  getStoryFolderName,
  readOptionalFile,
  runShellCommand,
  resolveSkillDir,
  getWorkspaceDocsDir,
  getReposContext,
  createProjectWorktrees,
  removeProjectWorktrees,
  verifyProjectRails,
  commitAndPushWorktrees,
  countCommitsAhead,
} = require('./common');

/** Extract listed files from `## Files` section of plan.md. */
function extractPlanFiles(planMarkdown) {
  const m = String(planMarkdown || '').match(/##\s+Files\s*\r?\n([\s\S]*?)(?=\r?\n##\s+|$)/i);
  if (!m) return [];
  const files = [];
  for (const line of m[1].split(/\r?\n/)) {
    const bt = line.match(/`([^`]+)`/);
    if (bt) files.push(bt[1].trim());
  }
  return files;
}

/**
 * Build stage: Specified/Planned -> Build-Plan (if no tasks.md) -> Build + Tests + Evidence -> Built.
 * For multi-repo projects (e.g. acme-app), automatically runs checkCommand, commits, and pushes only repos that changed.
 */
async function runBuildStage({ card, config, trello, gh, gemini, telegram = null, dryRun = false }) {
  const claimed = await trello.claimCard(card, 'build', dryRun);
  if (!claimed) return { status: 'skipped', reason: 'already claimed or failed' };

  const projectName = getCardProject(card, config.defaultProject);
  const proj = getProjectConfig(config, projectName);
  const branchName = getStoryBranch(config, card);
  const storySlug = getStoryFolderName(card);
  const worktreePath = path.join(config.worktreeRoot, `${card.idShort}-build`);
  const workspaceDocsDir = getWorkspaceDocsDir(proj);
  const reposContext = getReposContext(proj);
  const storyDocsRel = `${workspaceDocsDir}/${storySlug}`;
  const tasksPath = path.join(worktreePath, storyDocsRel, 'tasks.md');
  const planPath = path.join(worktreePath, storyDocsRel, 'plan.md');

  try {
    const worktrees = createProjectWorktrees({
      gh,
      proj,
      worktreePath,
      branchName,
      fromOrigin: false,
    });

    const policy = loadPlanPolicy(config.planPolicyPath);
    const hasPlanApproved = (card.labels || []).some((l) => l.name === 'plan:approved');

    // Step 1: Build-Plan if tasks.md does not exist yet
    if (!fs.existsSync(tasksPath)) {
      prepareStageWorkspace({
        worktreePath,
        skillDir: resolveSkillDir(config, 'sdlc-build-plan'),
        files: {
          'card.json': card,
          'context.json': {
            project: proj.name,
            docsDir: workspaceDocsDir,
            storySlug,
            branchName,
            ...(reposContext ? { repos: reposContext } : {}),
          },
        },
      });

      const planRes = await gemini.runStage({ stage: 'build-plan', worktreePath, cardId: card.idShort });
      if (planRes.exitCode !== 0 || planRes.timedOut) {
        throw new Error(`Agent (${config.cli || 'agy'}) build-plan failed (exit ${planRes.exitCode})`);
      }

      const planRail = verifyProjectRails({ gh, proj, worktrees, stage: 'build-plan', storySlug });
      if (!planRail.ok) {
        throw new Error(`Rails rejected build-plan output: ${planRail.violations.join('; ')}`);
      }

      if (!dryRun) {
        commitAndPushWorktrees({
          gh,
          worktrees,
          branchName,
          message: `docs(${proj.name}): plan and failing tests for #${card.idShort}`,
          model: getStageModel(config, 'build-plan'),
          harnessVersion: config.harnessVersion,
          runBy: config.runBy,
          cli: config.cli,
        });
      }

      const planMd = readOptionalFile(planPath) || '';
      const escalation = evaluatePlanEscalation({
        files: extractPlanFiles(planMd),
        planMarkdown: planMd,
        policy,
        projectName: proj.name,
      });

      if (escalation.escalates && !hasPlanApproved) {
        if (!dryRun) {
          const reasonList = escalation.reasons.map((r) => `- ${r}`).join('\n');
          await trello.addLabelToCard(card.id, 'ai-planned', 'orange');
          if (config.trello.lists.planned !== config.trello.lists.specified) {
            await trello.moveCardToList(card.id, config.trello.lists.planned);
          }
          await trello.addComment(
            card.id,
            `**AI Agent — Plan Escalated (#${card.idShort})**\n\nReasons:\n${reasonList}\n\nAdd label \`plan:approved\` (or reply \`approve\` on Telegram) to proceed with Build.`
          );
          if (telegram && telegram.isConfigured()) {
            await telegram.notifyHumanGate({
              card,
              stage: 'plan',
              project: proj.name,
              title: `Plan needs approval: ${card.name}`,
              body: `Branch: ${branchName}\nEscalation reasons:\n${reasonList}`,
              hint: `Reply "approve" to this message (or send "/approve ${card.idShort}") to start Build.`,
            }).catch(() => {});
          }
        }
        return { status: 'planned', escalated: true, reasons: escalation.reasons };
      }
    }

    // Step 2: Build implementation
    prepareStageWorkspace({
      worktreePath,
      skillDir: resolveSkillDir(config, 'sdlc-build'),
      files: {
        'card.json': card,
        'context.json': {
          project: proj.name,
          docsDir: workspaceDocsDir,
          storySlug,
          branchName,
          ...(reposContext ? { repos: reposContext } : {}),
        },
      },
    });

    const buildRes = await gemini.runStage({ stage: 'build', worktreePath, cardId: card.idShort });
    if (buildRes.exitCode !== 0 || buildRes.timedOut) {
      throw new Error(`Agent (${config.cli || 'agy'}) build failed (exit ${buildRes.exitCode})`);
    }

    const buildRail = verifyProjectRails({ gh, proj, worktrees, stage: 'build', storySlug });
    if (!buildRail.ok) {
      throw new Error(`Rails rejected build output: ${buildRail.violations.join('; ')}`);
    }

    // Watcher runs checkCommand on every repo that has code changes (with 1 automatic self-fix retry on failure)
    const runChangedChecks = async (changedByRepo) => {
      const reports = [];
      for (const wt of worktrees) {
        const changed = (changedByRepo[wt.key] || []).filter((f) => !f.startsWith('.define/'));
        const nonDocChanges = changed.filter((f) => !f.startsWith(`${proj.docsDir}/`));
        const commitsAhead = countCommitsAhead(gh, wt.wtPath, wt.baseBranch);
        if (worktrees.length > 1 && nonDocChanges.length === 0 && commitsAhead === 0) {
          continue;
        }
        if (worktrees.length > 1 && nonDocChanges.length === 0 && wt.isDocsRepo) {
          continue;
        }
        const check = await runShellCommand(wt.checkCommand, wt.wtPath);
        if (!check.ok) {
          const detail = (check.stderr || check.stdout || '').slice(-1200);
          return { ok: false, failedRepo: wt.key, command: wt.checkCommand, exitCode: check.exitCode, detail, reports };
        }
        reports.push({ repo: wt.key, command: wt.checkCommand, exitCode: check.exitCode, stdout: check.stdout, stderr: check.stderr });
      }
      return { ok: true, reports };
    };

    let checkOutcome = await runChangedChecks(buildRail.changedByRepo);
    if (!checkOutcome.ok) {
      // One automatic self-fix round in the same worktree so implementation work isn't discarded
      const fixPrompt = [
        `The automated check command '${checkOutcome.command}' failed in '${checkOutcome.failedRepo}' (exit ${checkOutcome.exitCode}).`,
        'Fix the failure (e.g. failing tests, lint errors, or missing test coverage) without weakening existing tests, then verify the check command passes.',
        '',
        'Failure output:',
        checkOutcome.detail,
      ].join('\n');

      const retryRes = await gemini.runStage({
        stage: 'build',
        worktreePath,
        cardId: `${card.idShort}-fix`,
        promptOverride: fixPrompt,
      });
      if (retryRes.exitCode !== 0 || retryRes.timedOut) {
        throw new Error(`[${checkOutcome.failedRepo}] Check command '${checkOutcome.command}' failed and self-fix run exited ${retryRes.exitCode}:\n${checkOutcome.detail.slice(-800)}`);
      }
      const retryRail = verifyProjectRails({ gh, proj, worktrees, stage: 'build', storySlug });
      if (!retryRail.ok) {
        throw new Error(`Rails rejected build self-fix output: ${retryRail.violations.join('; ')}`);
      }
      checkOutcome = await runChangedChecks(retryRail.changedByRepo);
      if (!checkOutcome.ok) {
        throw new Error(`[${checkOutcome.failedRepo}] Check command '${checkOutcome.command}' failed after self-fix retry (exit ${checkOutcome.exitCode}):\n${checkOutcome.detail.slice(-800)}`);
      }
    }
    const checkReports = checkOutcome.reports;

    if (!dryRun) {
      const pushedRepos = commitAndPushWorktrees({
        gh,
        worktrees,
        branchName,
        message: `feat(${proj.name}): implement #${card.idShort} ${storySlug}`,
        model: getStageModel(config, 'build'),
        harnessVersion: config.harnessVersion,
        runBy: config.runBy,
        cli: config.cli,
      });

      const evidenceReport = [
        `Build & Test Evidence — #${card.idShort} (${card.name})`,
        `Project: ${proj.name}`,
        `Branch: ${branchName}`,
        `Repos updated: ${pushedRepos.join(', ') || 'none'}`,
        `Timestamp: ${new Date().toISOString()}`,
        '',
        ...checkReports.flatMap((r) => [
          `=== [${r.repo}] ${r.command} (exit ${r.exitCode}) ===`,
          r.stdout.slice(-4000),
          r.stderr ? `--- STDERR ---\n${r.stderr.slice(-1500)}` : '',
          '',
        ]),
      ].join('\n');
      if (typeof trello.uploadAttachment === 'function') {
        await trello.uploadAttachment(card.id, `evidence-tests-${card.idShort}.txt`, evidenceReport, 'text/plain').catch(() => {});
      }

      const checkedSummary = checkReports.length
        ? checkReports.map((r) => `\`[${r.repo}] ${r.command}\``).join(', ')
        : 'no code changes required tests';
      await trello.addLabelToCard(card.id, 'ai-built', 'green');
      if (config.trello.lists.built !== config.trello.lists.planned) {
        await trello.moveCardToList(card.id, config.trello.lists.built);
      }
      await trello.addComment(
        card.id,
        `**AI Agent — Build Done (#${card.idShort})**\n\nBranch: \`${branchName}\`\nRepos updated: ${pushedRepos.map((r) => `\`${r}\``).join(', ') || 'none'}\nChecks passed: ${checkedSummary}\nTest evidence uploaded as \`evidence-tests-${card.idShort}.txt\`.`
      );
    }

    return { status: 'built', branchName };
  } catch (err) {
    if (!dryRun) {
      await trello.addLabelToCard(card.id, 'ai-build-failed', 'red').catch(() => {});
      await trello.addComment(card.id, `**AI Agent — Build failed**\n\n${err.message}`).catch(() => {});
    }
    return { status: 'failed', error: err.message };
  } finally {
    await trello.releaseClaim(card.id, 'build', dryRun).catch(() => {});
    removeProjectWorktrees({ gh, proj, worktreePath });
  }
}

module.exports = { runBuildStage, extractPlanFiles };

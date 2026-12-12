'use strict';

const fs = require('fs');
const path = require('path');
const { getCardProject } = require('../lib/trello');
const { getProjectConfig, getStageModel } = require('../lib/config');
const { loadPlanPolicy, evaluatePlanEscalation } = require('../lib/policy');
const { prepareStageWorkspace } = require('../lib/gemini');
const { verifyWorktreeRails, commitAsAiAgent } = require('../lib/rails');
const { getStoryBranch, getStoryFolderName, readOptionalFile, runShellCommand, resolveSkillDir } = require('./common');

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
 * Build stage: Specified/Planned -> Build-Plan (if no tasks.md) -> Build -> Built.
 */
async function runBuildStage({ card, config, trello, gh, gemini, dryRun = false }) {
  const claimed = await trello.claimCard(card, 'build', dryRun);
  if (!claimed) return { status: 'skipped', reason: 'already claimed or failed' };

  const projectName = getCardProject(card, config.defaultProject);
  const proj = getProjectConfig(config, projectName);
  const branchName = getStoryBranch(config, card);
  const storySlug = getStoryFolderName(card);
  const worktreePath = path.join(config.worktreeRoot, `${card.idShort}-build`);
  const storyDocsRel = `${proj.docsDir}/${storySlug}`;
  const tasksPath = path.join(worktreePath, storyDocsRel, 'tasks.md');
  const planPath = path.join(worktreePath, storyDocsRel, 'plan.md');

  try {
    gh.createWorktree({
      repoPath: proj.repoPath,
      worktreePath,
      branchName,
      baseBranch: proj.baseBranch,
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
          'context.json': { project: proj.name, docsDir: proj.docsDir, storySlug, branchName },
        },
      });

      const planRes = await gemini.runStage({ stage: 'build-plan', worktreePath, cardId: card.idShort });
      if (planRes.exitCode !== 0 || planRes.timedOut) {
        throw new Error(`Gemini build-plan failed (exit ${planRes.exitCode})`);
      }

      const planChanged = gh.getChangedFiles(worktreePath);
      const planRail = verifyWorktreeRails({
        worktreePath,
        changedFiles: planChanged,
        stage: 'build-plan',
        docsDir: proj.docsDir,
        storySlug,
      });
      if (!planRail.ok) {
        throw new Error(`Rails rejected build-plan output: ${planRail.violations.join('; ')}`);
      }

      if (!dryRun) {
        commitAsAiAgent({
          ghClient: gh,
          worktreePath,
          message: `docs(${proj.name}): plan and failing tests for #${card.idShort}`,
          model: getStageModel(config, 'build-plan'),
          harnessVersion: config.harnessVersion,
          runBy: config.runBy,
        });
        gh.pushBranch(worktreePath, branchName);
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
          await trello.addLabelToCard(card.id, 'ai-planned', 'orange');
          await trello.moveCardToList(card.id, config.trello.lists.planned);
          await trello.addComment(
            card.id,
            `**AI Agent — Plan Escalated (#${card.idShort})**\n\nReasons:\n${escalation.reasons.map((r) => `- ${r}`).join('\n')}\n\nAdd label \`plan:approved\` to proceed with Build.`
          );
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
        'context.json': { project: proj.name, docsDir: proj.docsDir, storySlug, branchName },
      },
    });

    const buildRes = await gemini.runStage({ stage: 'build', worktreePath, cardId: card.idShort });
    if (buildRes.exitCode !== 0 || buildRes.timedOut) {
      throw new Error(`Gemini build failed (exit ${buildRes.exitCode})`);
    }

    const buildChanged = gh.getChangedFiles(worktreePath);
    const buildRail = verifyWorktreeRails({
      worktreePath,
      changedFiles: buildChanged,
      stage: 'build',
      docsDir: proj.docsDir,
      storySlug,
    });
    if (!buildRail.ok) {
      throw new Error(`Rails rejected build output: ${buildRail.violations.join('; ')}`);
    }

    // Watcher runs the check command itself
    const check = runShellCommand(proj.checkCommand, worktreePath);
    if (!check.ok) {
      throw new Error(`Check command '${proj.checkCommand}' failed (exit ${check.exitCode}):\n${check.stderr.slice(-800) || check.stdout.slice(-800)}`);
    }

    if (!dryRun) {
      commitAsAiAgent({
        ghClient: gh,
        worktreePath,
        message: `feat(${proj.name}): implement #${card.idShort} ${storySlug}`,
        model: getStageModel(config, 'build'),
        harnessVersion: config.harnessVersion,
        runBy: config.runBy,
      });
      gh.pushBranch(worktreePath, branchName);
      await trello.addLabelToCard(card.id, 'ai-built', 'green');
      await trello.moveCardToList(card.id, config.trello.lists.built);
      await trello.addComment(
        card.id,
        `**AI Agent — Build Done (#${card.idShort})**\n\nBranch: \`${branchName}\`\nCheck: \`${proj.checkCommand}\` passed.`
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
    gh.removeWorktree(proj.repoPath, worktreePath);
  }
}

module.exports = { runBuildStage, extractPlanFiles };

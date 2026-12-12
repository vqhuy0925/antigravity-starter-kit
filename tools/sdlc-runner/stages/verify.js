'use strict';

const fs = require('fs');
const path = require('path');
const { getCardProject } = require('../lib/trello');
const { getProjectConfig, getStageModel } = require('../lib/config');
const { prepareStageWorkspace } = require('../lib/gemini');
const { verifyWorktreeRails, commitAsAiAgent } = require('../lib/rails');
const { evaluateRouteDecision } = require('../lib/route');
const { getStoryBranch, getStoryFolderName, readOptionalFile, readOptionalJson, runShellCommand, resolveSkillDir } = require('./common');

/**
 * Verify stage: Built -> Independent Review -> (1 Fix round if serious findings) -> 4-Specialist Route -> GitHub PR -> Verified.
 */
async function runVerifyStage({ card, config, trello, gh, gemini, dryRun = false }) {
  const claimed = await trello.claimCard(card, 'verify', dryRun);
  if (!claimed) return { status: 'skipped', reason: 'already claimed or failed' };

  const projectName = getCardProject(card, config.defaultProject);
  const proj = getProjectConfig(config, projectName);
  const branchName = getStoryBranch(config, card);
  const storySlug = getStoryFolderName(card);
  const worktreePath = path.join(config.worktreeRoot, `${card.idShort}-verify`);

  try {
    gh.createWorktree({
      repoPath: proj.repoPath,
      worktreePath,
      branchName,
      baseBranch: proj.baseBranch,
      fromOrigin: false,
    });

    // Merge baseBranch cleanly so review evaluates the exact mergeable tree
    let cleanMerge = true;
    try {
      gh.git(['merge', `origin/${proj.baseBranch}`, '--no-edit'], worktreePath);
    } catch {
      cleanMerge = false;
    }

    const diffStat = gh.git(['diff', '--shortstat', `origin/${proj.baseBranch}...HEAD`], worktreePath);
    const diffMatch = diffStat.match(/(\d+)\s+insertion.*?(\d+)\s+deletion|(\d+)\s+insertion|(\d+)\s+deletion/);
    const diffLines = diffMatch
      ? Number(diffMatch[1] || diffMatch[3] || 0) + Number(diffMatch[2] || diffMatch[4] || 0)
      : 0;

    // 1. Main review
    prepareStageWorkspace({
      worktreePath,
      skillDir: resolveSkillDir(config, 'sdlc-verify'),
      files: {
        'card.json': card,
        'context.json': { project: proj.name, docsDir: proj.docsDir, storySlug, branchName, baseBranch: proj.baseBranch },
      },
    });

    const revRes = await gemini.runStage({ stage: 'review', worktreePath, cardId: card.idShort });
    if (revRes.exitCode !== 0 || revRes.timedOut) {
      throw new Error(`Gemini review failed (exit ${revRes.exitCode})`);
    }

    let review = readOptionalJson(path.join(worktreePath, '.define/review.json')) || { serious: [] };
    if (Array.isArray(review.serious) && review.serious.length > 0) {
      // One fix round
      const fixRes = await gemini.runStage({ stage: 'fix', worktreePath, cardId: card.idShort });
      if (fixRes.exitCode !== 0 || fixRes.timedOut) {
        throw new Error(`Gemini fix round failed (exit ${fixRes.exitCode})`);
      }
      const fixChanged = gh.getChangedFiles(worktreePath);
      const rail = verifyWorktreeRails({ worktreePath, changedFiles: fixChanged, stage: 'fix', docsDir: proj.docsDir, storySlug });
      if (!rail.ok) throw new Error(`Rails rejected fix output: ${rail.violations.join('; ')}`);

      const checkAfterFix = runShellCommand(proj.checkCommand, worktreePath);
      if (!checkAfterFix.ok) throw new Error(`Checks failed after fix round (exit ${checkAfterFix.exitCode})`);

      if (!dryRun) {
        commitAsAiAgent({
          ghClient: gh,
          worktreePath,
          message: `fix(${proj.name}): address review findings for #${card.idShort}`,
          model: getStageModel(config, 'fix'),
          harnessVersion: config.harnessVersion,
          runBy: config.runBy,
        });
      }
    }

    // 2. Specialist route team (spec, security, scope, ux)
    const aspects = ['spec', 'security', 'scope', 'ux'];
    const votes = [];
    for (const aspect of aspects) {
      prepareStageWorkspace({
        worktreePath,
        skillDir: resolveSkillDir(config, 'sdlc-verify'),
        files: {
          'route-context.json': { aspect, storySlug, docsDir: proj.docsDir },
        },
      });
      await gemini.runStage({ stage: 'route', worktreePath, cardId: `${card.idShort}-${aspect}` });
      const vote = readOptionalJson(path.join(worktreePath, '.define/route.json'));
      votes.push(vote || { aspect, verdict: 'human', humanChecks: [{ reason: 'unverifiable', detail: 'Missing route.json' }] });
    }

    const isDefectFix = (card.labels || []).some((l) => l.name === 'decision:fix');
    const route = evaluateRouteDecision({
      votes,
      diffLines,
      maxLines: config.autoMergeMaxLines,
      escalatedPlan: (card.labels || []).some((l) => l.name === 'ai-planned'),
      checksGreen: true,
      cleanMerge,
      isDefectFix,
    });

    if (!dryRun) {
      gh.pushBranch(worktreePath, branchName);
      const prBody = readOptionalFile(path.join(worktreePath, '.define/mr.md')) ||
        `Automated PR for Trello card #${card.idShort}: ${card.name}\n\nRoute: \`${route.route}\``;
      const pr = gh.ensurePullRequest({
        worktreePath,
        branchName,
        baseBranch: proj.baseBranch,
        title: `[#${card.idShort}] ${card.name}`,
        body: prBody,
        labels: [route.route],
      });

      await trello.addLabelToCard(card.id, 'ai-verified', 'green');
      await trello.addLabelToCard(card.id, route.route, route.route === 'route:agent' ? 'sky' : 'orange');
      await trello.moveCardToList(card.id, config.trello.lists.verified);
      await trello.addComment(
        card.id,
        `**AI Agent — Verify Done (#${card.idShort})**\n\nPR: ${pr.url || branchName}\nRoute: \`${route.route}\`${route.railFailures.length ? `\nRails: ${route.railFailures.join('; ')}` : ''}`
      );
    }

    return { status: 'verified', route: route.route, branchName };
  } catch (err) {
    if (!dryRun) {
      await trello.addLabelToCard(card.id, 'ai-verify-failed', 'red').catch(() => {});
      await trello.addComment(card.id, `**AI Agent — Verify failed**\n\n${err.message}`).catch(() => {});
    }
    return { status: 'failed', error: err.message };
  } finally {
    await trello.releaseClaim(card.id, 'verify', dryRun).catch(() => {});
    gh.removeWorktree(proj.repoPath, worktreePath);
  }
}

module.exports = { runVerifyStage };

'use strict';

const fs = require('fs');
const path = require('path');
const { getCardProject } = require('../lib/trello');
const { getProjectConfig, getStageModel } = require('../lib/config');
const { prepareStageWorkspace } = require('../lib/gemini');
const { evaluateRouteDecision } = require('../lib/route');
const {
  getStoryBranch,
  getStoryFolderName,
  readOptionalFile,
  readOptionalJson,
  runShellCommand,
  isUiFile,
  collectEvidenceScreenshots,
  resolveSkillDir,
  getWorkspaceDocsDir,
  getReposContext,
  createProjectWorktrees,
  removeProjectWorktrees,
  verifyProjectRails,
  commitAndPushWorktrees,
  countCommitsAhead,
} = require('./common');

/** Upload verification report and any `.define/evidence/*` files to the Trello card. */
async function uploadVerifyEvidence({ trello, card, worktreePath, prUrls, route, diffStat }) {
  if (typeof trello.uploadAttachment !== 'function') return [];
  const uploaded = [];

  const reviewMd = readOptionalFile(path.join(worktreePath, '.define/review.md'));
  const mrMd = readOptionalFile(path.join(worktreePath, '.define/mr.md'));
  const reportBody = [
    `# Verification Evidence — #${card.idShort} (${card.name})`,
    '',
    `- **PR(s):** ${prUrls.length ? prUrls.join(', ') : 'N/A'}`,
    `- **Route:** \`${route.route}\``,
    `- **Diff:** ${diffStat || 'N/A'}`,
    `- **Timestamp:** ${new Date().toISOString()}`,
    '',
    reviewMd ? `## Review\n${reviewMd}` : '',
    mrMd ? `## PR Summary\n${mrMd}` : '',
  ].filter(Boolean).join('\n');

  const reportName = `evidence-verify-${card.idShort}.md`;
  await trello.uploadAttachment(card.id, reportName, reportBody, 'text/markdown').catch(() => {});
  uploaded.push(reportName);

  const evidenceDir = path.join(worktreePath, '.define', 'evidence');
  if (fs.existsSync(evidenceDir)) {
    for (const entry of fs.readdirSync(evidenceDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const filePath = path.join(evidenceDir, entry.name);
      const buf = fs.readFileSync(filePath);
      const mime = /\.png$/i.test(entry.name)
        ? 'image/png'
        : /\.jpe?g$/i.test(entry.name)
          ? 'image/jpeg'
          : 'application/octet-stream';
      await trello.uploadAttachment(card.id, entry.name, buf, mime).catch(() => {});
      uploaded.push(entry.name);
    }
  }
  return uploaded;
}

/**
 * Verify stage: Built -> Independent Review -> (1 Fix round if serious findings) -> 4-Specialist Route -> GitHub PR(s) + Evidence -> Ready to Test/Verified.
 */
async function runVerifyStage({ card, config, trello, gh, gemini, telegram = null, dryRun = false }) {
  const claimed = await trello.claimCard(card, 'verify', dryRun);
  if (!claimed) return { status: 'skipped', reason: 'already claimed or failed' };

  const projectName = getCardProject(card, config.defaultProject);
  const proj = getProjectConfig(config, projectName);
  const branchName = getStoryBranch(config, card);
  const storySlug = getStoryFolderName(card);
  const worktreePath = path.join(config.worktreeRoot, `${card.idShort}-verify`);
  const workspaceDocsDir = getWorkspaceDocsDir(proj);
  const reposContext = getReposContext(proj);

  try {
    const worktrees = createProjectWorktrees({
      gh,
      proj,
      worktreePath,
      branchName,
      fromOrigin: false,
    });

    // Merge baseBranch cleanly across all repos so review evaluates the exact mergeable trees
    let cleanMerge = true;
    let totalDiffLines = 0;
    let uiChanged = false;
    const diffStats = [];
    for (const wt of worktrees) {
      try {
        gh.git(['merge', `origin/${wt.baseBranch}`, '--no-edit'], wt.wtPath);
      } catch {
        cleanMerge = false;
      }
      const stat = gh.git(['diff', '--shortstat', `origin/${wt.baseBranch}...HEAD`], wt.wtPath);
      if (stat) diffStats.push(wt.relDir ? `[${wt.key}] ${stat}` : stat);
      const m = stat.match(/(\d+)\s+insertion.*?(\d+)\s+deletion|(\d+)\s+insertion|(\d+)\s+deletion/);
      if (m) {
        totalDiffLines += Number(m[1] || m[3] || 0) + Number(m[2] || m[4] || 0);
      }
      const changedNames = gh.git(['diff', '--name-only', `origin/${wt.baseBranch}...HEAD`], wt.wtPath);
      if (changedNames && changedNames.split(/\r?\n/).some((f) => isUiFile(f))) {
        uiChanged = true;
      }
    }
    const diffStat = diffStats.join(' | ');

    // Run E2E + UI snapshot suite on any repo with commits ahead & an e2eCommand configured
    const evidenceDir = path.join(worktreePath, '.define', 'evidence');
    fs.mkdirSync(evidenceDir, { recursive: true });
    for (const wt of worktrees) {
      if (!wt.e2eCommand) continue;
      const ahead = countCommitsAhead(gh, wt.wtPath, wt.baseBranch);
      if (ahead === 0) continue;
      const e2eRes = await runShellCommand(wt.e2eCommand, wt.wtPath, 10 * 60 * 1000, {
        SDLC_EVIDENCE_DIR: evidenceDir,
      });
      if (!e2eRes.ok) {
        throw new Error(`[${wt.key}] E2E command '${wt.e2eCommand}' failed (exit ${e2eRes.exitCode}):\n${e2eRes.stderr.slice(-800) || e2eRes.stdout.slice(-800)}`);
      }
    }

    // 1. Main review
    prepareStageWorkspace({
      worktreePath,
      skillDir: resolveSkillDir(config, 'sdlc-verify'),
      files: {
        'card.json': card,
        'context.json': {
          project: proj.name,
          docsDir: workspaceDocsDir,
          storySlug,
          branchName,
          baseBranch: proj.baseBranch,
          ...(reposContext ? { repos: reposContext } : {}),
        },
      },
    });

    // Capture any pre-existing dirty files (e.g. lockfiles touched by e2eCommand) so review rails only check files modified by the review agent.
    const preReviewChanged = new Set();
    for (const wt of worktrees) {
      for (const f of gh.getChangedFiles(wt.wtPath)) {
        if (!f.startsWith('.define/')) {
          preReviewChanged.add(`${wt.key}:${f}`);
        }
      }
    }

    const revRes = await gemini.runStage({ stage: 'review', worktreePath, cardId: card.idShort });
    if (revRes.exitCode !== 0 || revRes.timedOut) {
      throw new Error(`Agent (${config.cli || 'agy'}) review failed (exit ${revRes.exitCode})`);
    }

    const revDiffGh = {
      getChangedFiles: (wtPath) => {
        const wt = worktrees.find((w) => w.wtPath === wtPath);
        const key = wt ? wt.key : 'default';
        return gh.getChangedFiles(wtPath).filter((f) => f.startsWith('.define/') || !preReviewChanged.has(`${key}:${f}`));
      },
    };
    const revRail = verifyProjectRails({ gh: revDiffGh, proj, worktrees, stage: 'review', storySlug });
    if (!revRail.ok) {
      throw new Error(`Rails rejected review output: ${revRail.violations.join('; ')}`);
    }

    let review = readOptionalJson(path.join(worktreePath, '.define/review.json')) || { serious: [] };
    if (Array.isArray(review.serious) && review.serious.length > 0) {
      // One fix round
      const fixRes = await gemini.runStage({ stage: 'fix', worktreePath, cardId: card.idShort });
      if (fixRes.exitCode !== 0 || fixRes.timedOut) {
        throw new Error(`Agent (${config.cli || 'agy'}) fix round failed (exit ${fixRes.exitCode})`);
      }
      const fixRail = verifyProjectRails({ gh, proj, worktrees, stage: 'fix', storySlug });
      if (!fixRail.ok) throw new Error(`Rails rejected fix output: ${fixRail.violations.join('; ')}`);

      for (const wt of worktrees) {
        const changed = (fixRail.changedByRepo[wt.key] || []).filter((f) => !f.startsWith('.define/'));
        if (worktrees.length > 1 && changed.length === 0) continue;
        const checkAfterFix = await runShellCommand(wt.checkCommand, wt.wtPath);
        if (!checkAfterFix.ok) {
          throw new Error(`[${wt.key}] Checks failed after fix round (exit ${checkAfterFix.exitCode}):\n${checkAfterFix.stderr.slice(-800) || checkAfterFix.stdout.slice(-800)}`);
        }
      }

      if (!dryRun) {
        commitAndPushWorktrees({
          gh,
          worktrees,
          branchName,
          message: `fix(${proj.name}): address review findings for #${card.idShort}`,
          model: getStageModel(config, 'fix'),
          harnessVersion: config.harnessVersion,
          runBy: config.runBy,
          cli: config.cli,
        });
      }
    }

    // 2. Specialist route team (only needed when autoMerge is enabled; otherwise every PR routes to human QA)
    let route = { route: 'route:human', railFailures: [] };
    if (proj.autoMerge) {
      const aspects = ['spec', 'security', 'scope', 'ux'];
      const votes = [];
      const routeVotePath = path.join(worktreePath, '.define/route.json');
      for (const aspect of aspects) {
        fs.rmSync(routeVotePath, { force: true });
        prepareStageWorkspace({
          worktreePath,
          skillDir: resolveSkillDir(config, 'sdlc-verify'),
          files: {
            'route-context.json': { aspect, storySlug, docsDir: workspaceDocsDir, ...(reposContext ? { repos: reposContext } : {}) },
          },
        });
        await gemini.runStage({ stage: 'route', worktreePath, cardId: `${card.idShort}-${aspect}` });
        const vote = readOptionalJson(routeVotePath);
        votes.push(vote || { aspect, verdict: 'human', humanChecks: [{ reason: 'unverifiable', detail: 'Missing route.json' }] });
      }

      const screenshots = collectEvidenceScreenshots(worktreePath);
    if (uiChanged && screenshots.length > 0 && screenshots.every((s) => /-login\.png$/i.test(s.name))) {
      route.railFailures = [
        ...(route.railFailures || []),
        'Only login smoke screenshots found; add feature-specific E2E spec & screenshots',
      ];
    }
      const hasScreenshots = screenshots.length > 0;
      const isDefectFix = (card.labels || []).some((l) => l.name === 'decision:fix');
      route = evaluateRouteDecision({
        votes,
        diffLines: totalDiffLines,
        maxLines: config.autoMergeMaxLines,
        escalatedPlan: (card.labels || []).some((l) => l.name === 'ai-planned'),
        checksGreen: true,
        cleanMerge,
        uiChanged,
        hasScreenshots,
        isDefectFix,
      });
    }
    const screenshots = collectEvidenceScreenshots(worktreePath);
    if (uiChanged && screenshots.length > 0 && screenshots.every((s) => /-login\.png$/i.test(s.name))) {
      route.railFailures = [
        ...(route.railFailures || []),
        'Only login smoke screenshots found; add feature-specific E2E spec & screenshots',
      ];
    }

    if (!dryRun) {
      const prBody = readOptionalFile(path.join(worktreePath, '.define/mr.md')) ||
        `Automated PR for Trello card #${card.idShort}: ${card.name}\n\nRoute: \`${route.route}\``;

      const prUrls = [];
      for (const wt of worktrees) {
        const ahead = countCommitsAhead(gh, wt.wtPath, wt.baseBranch);
        if (ahead === 0) continue;
        gh.pushBranch(wt.wtPath, branchName);
        const pr = gh.ensurePullRequest({
          worktreePath: wt.wtPath,
          branchName,
          baseBranch: wt.baseBranch,
          title: wt.relDir ? `[#${card.idShort}] [${wt.key}] ${card.name}` : `[#${card.idShort}] ${card.name}`,
          body: prBody,
          labels: [route.route],
        });
        if (pr && pr.url) prUrls.push(wt.relDir ? `${wt.key}: ${pr.url}` : pr.url);
      }

      const uploadedFiles = await uploadVerifyEvidence({
        trello,
        card,
        worktreePath,
        prUrls,
        route,
        diffStat,
      });

      await trello.addLabelToCard(card.id, 'ai-verified', 'green');
      await trello.addLabelToCard(card.id, route.route, route.route === 'route:agent' ? 'sky' : 'orange');
      await trello.moveCardToList(card.id, config.trello.lists.verified);
      await trello.addComment(
        card.id,
        `**AI Agent — Ready to Test (#${card.idShort})**\n\nPR(s): ${prUrls.length ? prUrls.join(' | ') : branchName}\nRoute: \`${route.route}\`${uploadedFiles.length ? `\nEvidence: ${uploadedFiles.map((f) => `\`${f}\``).join(', ')}` : ''}${route.railFailures.length ? `\nRails: ${route.railFailures.join('; ')}` : ''}`
      );

      if (telegram && telegram.isConfigured()) {
        await telegram.notifyHumanGate({
          card,
          stage: 'verify',
          project: proj.name,
          title: `Ready to Test: ${card.name}`,
          body: `PR(s):\n${prUrls.length ? prUrls.join('\n') : branchName}\nRoute: ${route.route}\nEvidence uploaded: ${uploadedFiles.join(', ') || 'none'}`,
          hint: 'Review the PR(s) and test evidence on Trello, then merge when ready.',
        }).catch(() => {});

        if (typeof telegram.sendPhoto === 'function') {
          for (const shot of screenshots.slice(0, 4)) {
            await telegram.sendPhoto(shot.fullPath, shot.name, `[#${card.idShort}] UI Evidence: ${shot.name}`).catch(() => {});
          }
        }
      }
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
    removeProjectWorktrees({ gh, proj, worktreePath });
  }
}

module.exports = { runVerifyStage, uploadVerifyEvidence };

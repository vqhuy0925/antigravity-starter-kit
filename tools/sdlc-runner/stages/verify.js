'use strict';

const fs = require('fs');
const path = require('path');
const { getCardProject } = require('../lib/trello');
const { getProjectConfig, getStageModel } = require('../lib/config');
const { evaluateRouteDecision } = require('../lib/route');
const { RunnerState } = require('../lib/claims');
const { runStage } = require('../lib/stage-engine');
const { matchesAny, commitWithAiIdentity, isTestFile } = require('../lib/rails');
const { StageFailure, tailOutput } = require('../lib/failure');
const { reportBaseRed } = require('../lib/base-defect');
const {
  getStoryBranch,
  getStoryFolderName,
  readOptionalFile,
  readOptionalJson,
  runShellCommand,
  isUiFile,
  collectEvidenceScreenshots,
  getWorkspaceDocsDir,
  getReposContext,
  countCommitsAhead,
} = require('./common');

const ROUTE_ASPECTS = ['spec', 'security', 'scope', 'ux'];
const AI_IDENTITY = ['-c', 'user.name=AI Agent', '-c', 'user.email=ai-agent@noreply.local'];
// The lines git writes around a conflict: `<<<<<<< ours`, `=======`, `>>>>>>> theirs`.
const CONFLICT_MARKER = /^(?:<<<<<<<|>>>>>>>)(?: |\r?$)|^=======\r?$/m;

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

function hasLabel(card, name) {
  return (card.labels || []).some((l) => l.name === name);
}

function displayPath(wt, file) {
  return wt.relDir ? `${wt.relDir}/${file}` : file;
}

/** Paths git prints NUL-separated, as they are on disk. */
function gitPaths(gh, wt, args) {
  return gh.git(['-c', 'core.quotepath=off', ...args, '-z'], wt.wtPath).split('\0').filter(Boolean);
}

function unmergedPaths(gh, wt) {
  return gitPaths(gh, wt, ['diff', '--name-only', '--diff-filter=U']);
}

function mergeInProgress(gh, wt) {
  try {
    gh.git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], wt.wtPath);
    return true;
  } catch (_) {
    return false;
  }
}

function hasConflictMarker(wt, file) {
  const full = path.join(wt.wtPath, file);
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return false;
  return CONFLICT_MARKER.test(fs.readFileSync(full, 'utf8'));
}

/** Insertions plus deletions against the base, the diff stat line, and whether a UI file changed. */
function diffFacts(gh, worktrees) {
  let totalDiffLines = 0;
  let uiChanged = false;
  const stats = [];
  for (const wt of worktrees) {
    const stat = gh.git(['diff', '--shortstat', `origin/${wt.baseBranch}...HEAD`], wt.wtPath);
    if (stat) stats.push(wt.relDir ? `[${wt.key}] ${stat}` : stat);
    const ins = stat.match(/(\d+) insertion/);
    const del = stat.match(/(\d+) deletion/);
    totalDiffLines += Number(ins ? ins[1] : 0) + Number(del ? del[1] : 0);
    const names = gh.git(['diff', '--name-only', `origin/${wt.baseBranch}...HEAD`], wt.wtPath);
    if (names && names.split(/\r?\n/).some((f) => isUiFile(f))) uiChanged = true;
  }
  return { totalDiffLines, uiChanged, diffStat: stats.join(' | ') };
}

/**
 * What the story itself changed against the base that the pull request body names (design 3.6):
 * protected paths, and test files it deleted. After the merge gate `origin/<base>...HEAD` holds the
 * story's changes only, so a path that changed only on the base is not listed.
 */
function protectedLines(gh, wt) {
  const entries = gitPaths(gh, wt, ['diff', '--name-status', '--no-renames', `origin/${wt.baseBranch}...HEAD`]);
  const changed = [];
  const deletedTests = [];
  for (let i = 0; i + 1 < entries.length; i += 2) {
    const status = entries[i];
    const file = entries[i + 1];
    if (matchesAny(file, wt.protectedPaths || [])) changed.push(file);
    else if (status === 'D' && isTestFile(file)) deletedTests.push(file);
  }
  return [
    ...(changed.length ? [`Protected files changed: ${changed.join(', ')}`] : []),
    ...(deletedTests.length ? [`Test files deleted: ${deletedTests.join(', ')}`] : []),
  ];
}

/** `.define/review.json` has at least one `serious` finding. */
function hasSeriousFindings(run) {
  const file = path.join(run.worktreePath, '.define', 'review.json');
  let review;
  try {
    review = readOptionalJson(file);
  } catch (err) {
    throw new Error(`.define/review.json is not valid JSON: ${err.message}`);
  }
  return Boolean(review && Array.isArray(review.serious) && review.serious.length > 0);
}

function readVote(file, aspect) {
  try {
    const vote = readOptionalJson(file);
    if (vote) return vote;
  } catch (_) {
    // An unreadable vote counts as a missing one.
  }
  return { aspect, verdict: 'human', humanChecks: [{ reason: 'unverifiable', detail: 'Missing route.json' }] };
}

/**
 * Verify stage (spec 3.3): merge the base, `check`, `e2e-all`, then the read-only review, one fix round
 * for serious findings with the gates again, the specialist route, and the pull requests.
 * The shared lifecycle (claim, worktrees, rails, checkpoints, repair rounds, push, failure report) is `runStage`.
 * Verify never merges a pull request.
 */
async function runVerifyStage({ card, config, trello, gh, gemini, telegram = null, dryRun = false, state = null, runCmd = null }) {
  const proj = getProjectConfig(config, getCardProject(card, config.defaultProject));
  const branchName = getStoryBranch(config, card);
  const storySlug = getStoryFolderName(card);
  const docsDir = getWorkspaceDocsDir(proj);
  const reposContext = getReposContext(proj);
  const exec = runCmd || runShellCommand;
  const ctx = {
    card, config, trello, gh, gemini, telegram, dryRun, runCmd,
    state: state || new RunnerState({ logDir: config.logDir }),
  };
  const agentFiles = () => ({
    'context.json': {
      project: proj.name,
      docsDir,
      storySlug,
      branchName,
      baseBranch: proj.baseBranch,
      ...(reposContext ? { repos: reposContext } : {}),
    },
  });

  /**
   * Commit what is staged (a merge) as AI Agent, with the trailers every AI commit carries. Not in
   * dryRun: the local story branch must not move; the later gates run on the uncommitted merge.
   */
  const commitMerge = (wt) => !dryRun && commitWithAiIdentity({
    ghClient: gh,
    worktreePath: wt.wtPath,
    message: `merge(${proj.name}): ${wt.baseBranch} into ${branchName} for #${card.idShort}`,
    model: getStageModel(config, 'verify'),
    harnessVersion: config.harnessVersion,
    runBy: config.runBy,
    cli: config.cli,
  });

  /** After a repair round on a conflict: no marker, nothing unmerged, then the merge commit. */
  const finishMerge = async (conflicts, changed) => {
    const staged = [];
    for (const { wt, files } of conflicts) {
      if (!mergeInProgress(gh, wt)) return { ok: false, cause: `the merge of ${wt.baseBranch} in ${wt.key} is no longer in progress` };
      const paths = [...new Set([...files, ...((changed && changed[wt.key]) || [])])];
      const marked = paths.filter((f) => hasConflictMarker(wt, f));
      if (marked.length > 0) {
        const list = marked.map((f) => displayPath(wt, f));
        return { ok: false, cause: `conflict markers left in ${list.join(', ')}`, output: list.join('\n') };
      }
      const known = paths.filter(
        (f) => fs.existsSync(path.join(wt.wtPath, f)) || gh.git(['--literal-pathspecs', 'ls-files', '--', f], wt.wtPath)
      );
      if (known.length > 0) gh.git(['--literal-pathspecs', 'add', '-A', '--', ...known], wt.wtPath);
      const left = unmergedPaths(gh, wt);
      if (left.length > 0) {
        const list = left.map((f) => displayPath(wt, f));
        return { ok: false, cause: `still unmerged: ${list.join(', ')}`, output: list.join('\n') };
      }
      staged.push(wt);
    }
    for (const wt of staged) commitMerge(wt);
    return { ok: true };
  };

  // Spec 3.7: the runner merges; a clean merge is committed here, a conflict is left for a repair round.
  const mergeBaseGate = async (run) => {
    if (run.data.cleanMerge === undefined) run.data.cleanMerge = true;
    const conflicts = [];
    for (const wt of run.worktrees) {
      // Only in dryRun: the clean merge of the first pass is left uncommitted; it is still the merge.
      if (mergeInProgress(gh, wt)) continue;
      try {
        gh.git([...AI_IDENTITY, 'merge', '--no-commit', `origin/${wt.baseBranch}`], wt.wtPath);
      } catch (err) {
        const files = unmergedPaths(gh, wt);
        if (files.length === 0) throw err;
        conflicts.push({ wt, files });
        continue;
      }
      if (mergeInProgress(gh, wt)) commitMerge(wt);
    }
    if (conflicts.length === 0) return { ok: true };
    run.data.cleanMerge = false;

    for (const { wt, files } of conflicts) {
      const hit = files.find((f) => matchesAny(f, wt.protectedPaths || []));
      if (!hit) continue;
      for (const c of conflicts) gh.git(['merge', '--abort'], c.wt.wtPath);
      return { ok: false, needsHuman: true, cause: `conflict with ${wt.baseBranch} in protected path ${displayPath(wt, hit)}` };
    }
    const list = conflicts.flatMap(({ wt, files }) => files.map((f) => displayPath(wt, f)));
    const bases = [...new Set(conflicts.map((c) => c.wt.baseBranch))].join(', ');
    if (dryRun) {
      // A dry run repairs nothing: the conflict is the result (the engine aborts the merge).
      throw new StageFailure({
        failureClass: 'story-red',
        cause: `merge-base: merge conflict with ${bases} in ${list.join(', ')} (dry run: not repaired)`,
        output: `Unmerged paths:\n${list.join('\n')}`,
      });
    }
    return {
      ok: false,
      cause: `merge conflict with ${bases} in ${list.join(', ')}`,
      output: `Unmerged paths:\n${list.join('\n')}`,
      afterRepair: (r, changed) => finishMerge(conflicts, changed),
    };
  };

  const checkGate = async (run) => {
    const reports = [];
    run.data.checkReports = reports;
    const { env } = run.gateEnv();
    for (const wt of run.worktrees) {
      if (countCommitsAhead(gh, wt.wtPath, wt.baseBranch) === 0) continue;
      const timeoutMs = (wt.checkTimeoutMinutes || config.checkTimeoutMinutes || 20) * 60 * 1000;
      const logPath = run.logPathFor(`check-${wt.key}`);
      const res = await exec(wt.checkCommand, wt.wtPath, timeoutMs, env, logPath);
      if (!res.ok) {
        const why = res.timedOut ? 'timed out' : `failed (exit ${res.exitCode})`;
        const both = [res.stdout, res.stderr].map((s) => String(s || '')).filter((s) => s.trim()).join('\n');
        return {
          ok: false,
          startFailed: Boolean(res.startFailed),
          timedOut: Boolean(res.timedOut),
          repo: wt.key,
          command: wt.checkCommand,
          cause: `checkCommand ${why} in ${wt.key}: ${wt.checkCommand}`,
          output: tailOutput(both),
          logPath: res.logPath || logPath,
        };
      }
      reports.push({ repo: wt.key, command: wt.checkCommand, exitCode: res.exitCode });
    }
    return { ok: true };
  };

  // Today's E2E run as a gate: screenshots land in the evidence directory that onSuccess uploads.
  const e2eGate = async (run) => {
    const { env } = run.gateEnv();
    for (const wt of run.worktrees) {
      if (!wt.e2eCommand || countCommitsAhead(gh, wt.wtPath, wt.baseBranch) === 0) continue;
      const timeoutMs = (wt.e2eTimeoutMinutes || config.e2eTimeoutMinutes || 15) * 60 * 1000;
      const logPath = run.logPathFor(`e2e-${wt.key}`);
      const res = await exec(wt.e2eCommand, wt.wtPath, timeoutMs, env, logPath);
      if (!res.ok) {
        const why = res.timedOut ? 'timed out' : `failed (exit ${res.exitCode})`;
        const both = [res.stdout, res.stderr].map((s) => String(s || '')).filter((s) => s.trim()).join('\n');
        return {
          ok: false,
          startFailed: Boolean(res.startFailed),
          timedOut: Boolean(res.timedOut),
          repo: wt.key,
          command: wt.e2eCommand,
          cause: `e2eCommand ${why} in ${wt.key}: ${wt.e2eCommand}`,
          output: tailOutput(both),
          logPath: res.logPath || logPath,
        };
      }
    }
    return { ok: true };
  };

  // The specialist votes (autoMerge only) on the final commit; the gates before it are green.
  const routeStep = async (run) => {
    const facts = diffFacts(gh, run.worktrees);
    run.data.diffStat = facts.diffStat;
    const screenshots = collectEvidenceScreenshots(run.worktreePath);
    run.data.screenshots = screenshots;
    let route = { route: 'route:human', railFailures: [] };
    if (proj.autoMerge) {
      const votes = [];
      const votePath = path.join(run.worktreePath, '.define', 'route.json');
      for (const aspect of ROUTE_ASPECTS) {
        fs.rmSync(votePath, { force: true });
        await run.readOnlyAgent({
          name: `route-${aspect}`,
          stage: 'route',
          skill: 'sdlc-verify',
          files: () => ({
            'route-context.json': { aspect, storySlug, docsDir, ...(reposContext ? { repos: reposContext } : {}) },
          }),
        });
        votes.push(readVote(votePath, aspect));
      }
      route = evaluateRouteDecision({
        votes,
        diffLines: facts.totalDiffLines,
        maxLines: config.autoMergeMaxLines,
        escalatedPlan: hasLabel(card, 'ai-planned'),
        checksGreen: true,
        cleanMerge: run.data.cleanMerge !== false,
        uiChanged: facts.uiChanged,
        hasScreenshots: screenshots.length > 0,
        isDefectFix: hasLabel(card, 'decision:fix'),
      });
    }
    if (facts.uiChanged && screenshots.length > 0 && screenshots.every((s) => /-login\.png$/i.test(s.name))) {
      route.railFailures = [
        ...(route.railFailures || []),
        'Only login smoke screenshots found; add feature-specific E2E spec & screenshots',
      ];
    }
    run.data.route = route;
    return null;
  };

  // Decided once, before the fix runs: the fix agent may rewrite review.json, never switch off the gates after it.
  const decideFix = (run) => {
    run.data.fixRan = hasSeriousFindings(run);
    return !run.data.fixRan;
  };
  const noFix = (run) => !run.data.fixRan;

  return runStage({
    name: 'verify',
    ctx,
    proj,
    branchName,
    storySlug,
    worktreeName: `${card.idShort}-verify`,
    fromOrigin: false,
    preflight: 'repo',
    steps: [
      { type: 'gate', name: 'merge-base', keepsTree: true, run: mergeBaseGate },
      { type: 'gate', name: 'check', blameBase: true, run: checkGate },
      { type: 'gate', name: 'e2e-all', run: e2eGate },
      { type: 'agent', name: 'review', stage: 'review', skill: 'sdlc-verify', readOnly: true, files: agentFiles },
      {
        type: 'agent',
        name: 'fix',
        stage: 'fix',
        skill: 'sdlc-verify',
        skipIf: decideFix,
        repairBudget: 1,
        countsAsRepair: true,
        commitMessage: `fix(${proj.name}): address review findings for #${card.idShort}`,
        files: agentFiles,
      },
      // After the fix, with the fix's own round; nothing to check again when there was no fix.
      { type: 'gate', name: 'check', blameBase: true, skipIf: noFix, run: checkGate },
      { type: 'gate', name: 'e2e-all', skipIf: noFix, run: e2eGate },
      { type: 'runner', name: 'route', run: routeStep },
    ],
    onBaseRed: (run, failure) => reportBaseRed(ctx, proj, failure, [{ key: failure.repos[0], sha: failure.sha, output: failure.output }]),
    nextOnFailure: 'Read the log, then remove the `ai-verify-failed` label to run Verify again.',
    onSuccess: async (run) => {
      const route = run.data.route;
      const worktreePath = run.worktreePath;
      const prBody = readOptionalFile(path.join(worktreePath, '.define/mr.md')) ||
        `Automated PR for Trello card #${card.idShort}: ${card.name}\n\nRoute: \`${route.route}\``;

      // The engine pushed the branch; a pull request that cannot be opened fails here, before any label.
      const prUrls = [];
      for (const wt of run.worktrees) {
        if (countCommitsAhead(gh, wt.wtPath, wt.baseBranch) === 0) continue;
        const pr = gh.ensurePullRequest({
          worktreePath: wt.wtPath,
          branchName,
          baseBranch: wt.baseBranch,
          title: wt.relDir ? `[#${card.idShort}] [${wt.key}] ${card.name}` : `[#${card.idShort}] ${card.name}`,
          body: [prBody, protectedLines(gh, wt).join('\n')].filter(Boolean).join('\n\n'),
          labels: [route.route],
        });
        if (pr && pr.url) prUrls.push(wt.relDir ? `${wt.key}: ${pr.url}` : pr.url);
      }

      const uploadedFiles = await uploadVerifyEvidence({
        trello, card, worktreePath, prUrls, route, diffStat: run.data.diffStat,
      });

      await trello.addLabelToCard(card.id, 'ai-verified', 'green');
      await trello.addLabelToCard(card.id, route.route, route.route === 'route:agent' ? 'sky' : 'orange');
      await trello.moveCardToList(card.id, config.trello.lists.verified);
      const lines = [
        `**AI Agent — Ready to Test (#${card.idShort})**`,
        '',
        `PR(s): ${prUrls.length ? prUrls.join(' | ') : branchName}`,
        `Route: \`${route.route}\``,
        ...(uploadedFiles.length ? [`Evidence: ${uploadedFiles.map((f) => `\`${f}\``).join(', ')}`] : []),
        ...(route.railFailures.length ? [`Rails: ${route.railFailures.join('; ')}`] : []),
        ...(run.restored.length ? [`Restored after review: ${run.restored.join(', ')}`] : []),
      ];
      await trello.addComment(card.id, lines.join('\n'));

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
          for (const shot of (run.data.screenshots || []).slice(0, 4)) {
            await telegram.sendPhoto(shot.fullPath, shot.name, `[#${card.idShort}] UI Evidence: ${shot.name}`).catch(() => {});
          }
        }
      }

      return { status: 'verified', route: route.route, branchName };
    },
  });
}

module.exports = { runVerifyStage, uploadVerifyEvidence };

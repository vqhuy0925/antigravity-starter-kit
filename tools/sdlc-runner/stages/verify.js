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
const { teamOrNobody, isAiNote, replyNotes, hasReply, hasMarker } = require('../lib/team');
const { QUESTION_MARKERS, listQuestions, readQuestions, addStageQuestions, questionLine } = require('../lib/questions');
const { isDecisionRecordPath } = require('../lib/knowledge');
const { questionsFile, commitQuestions, stageReport, HOW_TO_ANSWER } = require('./ask');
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
const VERIFY_MARKER = QUESTION_MARKERS.Verify;
/** The review asked the team and the story waits for an answer. */
const WAITING_LABEL = 'ai-verify-waiting';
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

function readConsolidatedVotes(worktreePath, aspects) {
  const routesPath = path.join(worktreePath, '.define', 'routes.json');
  try {
    const parsed = readOptionalJson(routesPath);
    const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.votes) ? parsed.votes : null);
    if (list) {
      const byAspect = new Map(list.filter((v) => v && v.aspect).map((v) => [v.aspect, v]));
      return aspects.map((aspect) => byAspect.get(aspect) || {
        aspect,
        verdict: 'human',
        humanChecks: [{ reason: 'unverifiable', detail: `Missing ${aspect} vote in routes.json` }],
      });
    }
  } catch (_) {
    // Fall through to legacy single-file fallback or missing-vote error.
  }
  const singlePath = path.join(worktreePath, '.define', 'route.json');
  if (fs.existsSync(singlePath)) {
    const single = readVote(singlePath, aspects[0]);
    if (single && single.aspect === 'any') return aspects.map((aspect) => ({ ...single, aspect }));
    return aspects.map((aspect) => (single && single.aspect === aspect ? single : { ...single, aspect }));
  }
  return aspects.map((aspect) => ({
    aspect,
    verdict: 'human',
    humanChecks: [{ reason: 'unverifiable', detail: 'Missing routes.json' }],
  }));
}

/** Where the commits the review team voted on are kept while a story waits: outside every worktree. */
function waitingRecordPath(config, card) {
  return path.join(config.logDir, 'verdicts', `${card.idShort}-waiting.json`);
}

function readWaitingRecord(config, card) {
  try {
    return readOptionalJson(waitingRecordPath(config, card));
  } catch (_) {
    return null;
  }
}

/**
 * Verify stage (spec 3.3): merge the base, `check`, `e2e-all`, then the read-only review, one fix round
 * for serious findings with the gates again, the review team's votes, and the pull requests.
 * No person approves a pull request. Every vote `merge` and every rail held: `route:agent`, and the
 * runner merges at the reviewed commit when `autoMerge` is on (off: the pull request is left for a
 * person in the team to merge). Anything else is asked: each reason is an open question of the Verify
 * stage in `questions.md` (`[Verify: <reason>]`) and the story waits (`ai-verify-waiting`). When a
 * person in the team answers, the answer agent (`ANSWER.md`) records it and changes code only when the
 * answer asks: code unchanged, the story goes on at once; code changed, the check and the whole review again.
 * The shared lifecycle (claim, worktrees, rails, checkpoints, repair rounds, push, failure report) is `runStage`.
 */
async function runVerifyStage({ card, config, trello, gh, gemini, telegram = null, dryRun = false, state = null, runCmd = null }) {
  const team = teamOrNobody(config);
  let cardComments = null;
  let answerNotes = null;
  if (hasLabel(card, WAITING_LABEL)) {
    // A story that waits takes no worktree and no agent until a person in the team replied.
    cardComments = await trello.getCardComments(card.id);
    if (hasMarker(cardComments, VERIFY_MARKER)) {
      if (!hasReply(cardComments, VERIFY_MARKER, team)) {
        return { status: 'waiting', reason: 'waiting for an answer from the team on the open questions of the review' };
      }
      answerNotes = replyNotes(cardComments, VERIFY_MARKER, team);
    }
  }
  const answering = Boolean(answerNotes);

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
    if (env && env.SDLC_EVIDENCE_DIR) {
      fs.rmSync(env.SDLC_EVIDENCE_DIR, { recursive: true, force: true });
      fs.mkdirSync(env.SDLC_EVIDENCE_DIR, { recursive: true });
    }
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

  /** Did anything but the story's documents (and decision records) change since the reviewed commits? */
  const codeChangedSince = (run, record) => {
    if (!record || !record.heads) return true;
    for (const wt of run.worktrees) {
      const from = record.heads[wt.key];
      if (!from) return true;
      let names;
      try {
        names = gitPaths(gh, wt, ['diff', '--name-only', from, 'HEAD']);
      } catch (_) {
        return true;
      }
      const prefix = `${proj.docsDir}/${storySlug}/`;
      const isDoc = (f) => wt.isDocsRepo && (f.startsWith(prefix) || isDecisionRecordPath(f, proj.adrDir || 'docs/adr'));
      if (names.some((f) => !isDoc(f.replace(/\\/g, '/')))) return true;
    }
    return false;
  };

  // After the answer agent: code unchanged, the reviewed commit still stands and nothing runs again.
  const answeredStep = async (run) => {
    if (!answering) return null;
    run.data.codeChanged = dryRun ? false : codeChangedSince(run, readWaitingRecord(config, card));
    if (!run.data.codeChanged) {
      run.data.route = { route: 'route:human', railFailures: [], voteFailures: [], questions: [], answered: true };
    }
    return null;
  };
  /** The gates, the review and the votes run on a first pass, and again when an answer changed code. */
  const reviewStands = (run) => answering && run.data.codeChanged === false;

  // The review team votes on the final commit, for any kind of work; the gates before it are green.
  const routeStep = async (run) => {
    if (reviewStands(run)) return null;
    const facts = diffFacts(gh, run.worktrees);
    run.data.diffStat = facts.diffStat;
    const screenshots = collectEvidenceScreenshots(run.worktreePath);
    run.data.screenshots = screenshots;
    let route;
    {
      const routesPath = path.join(run.worktreePath, '.define', 'routes.json');
      const votePath = path.join(run.worktreePath, '.define', 'route.json');
      fs.rmSync(routesPath, { force: true });
      fs.rmSync(votePath, { force: true });
      await run.readOnlyAgent({
        name: 'route-all',
        stage: 'route',
        skill: 'sdlc-verify',
        files: () => ({
          'route-context.json': { aspects: ROUTE_ASPECTS, storySlug, docsDir, ...(reposContext ? { repos: reposContext } : {}) },
        }),
      });
      const votes = readConsolidatedVotes(run.worktreePath, ROUTE_ASPECTS);
      route = evaluateRouteDecision({
        votes,
        diffLines: facts.totalDiffLines,
        maxLines: config.autoMergeMaxLines,
        checksGreen: true,
        cleanMerge: run.data.cleanMerge !== false,
        uiChanged: facts.uiChanged,
        hasScreenshots: screenshots.length > 0,
      });
      run.data.votes = votes;
    }
    const moreRails = [];
    if (facts.uiChanged && screenshots.length > 0 && screenshots.every((s) => /-login\.png$/i.test(s.name))) {
      moreRails.push(['a UI change has its screenshots', 'Only login smoke screenshots found; add feature-specific E2E spec & screenshots']);
    }
    // Everyone who wrote on the card is in the team: text from anyone else may have steered the work.
    const comments = cardComments || (dryRun ? [] : await trello.getCardComments(card.id)) || [];
    const outsiders = [...new Set(comments.filter((c) => !isAiNote(c) && c.author && !team.includes(c.author)).map((c) => c.author))];
    if (outsiders.length > 0) {
      moreRails.push(['everyone who wrote on the card is in the team', `${outsiders.length} author(s) of comments on the card are not in the team`]);
    }
    // No dependency, config, CI or deploy file: the story changed only source, tests and its documents.
    const protectedTouched = run.worktrees.flatMap((wt) => protectedLines(gh, wt));
    if (protectedTouched.length > 0) {
      moreRails.push(['only source, tests and the story documents changed', protectedTouched.join('; ')]);
    }
    for (const [name, detail] of moreRails) {
      route.railFailures.push(detail);
      route.questions.push(`rail: ${name}: ${detail}`);
      route.route = 'route:human';
    }
    run.data.route = route;
    return null;
  };

  /**
   * What the review team could not decide becomes open questions of the Verify stage, written and
   * committed by the runner. The same text is asked once: a point a person already answered is decided.
   */
  const questionStep = async (run) => {
    if (dryRun) return null;
    const route = run.data.route;
    const qPath = questionsFile(run, proj, storySlug);
    const asked = route.route === 'route:agent' ? [] : addStageQuestions(qPath, 'Verify', route.questions || [], { create: true });
    if (asked.length > 0) {
      commitQuestions(run, { proj, storySlug, stage: 'verify', message: `docs(${proj.name}): the review asks ${asked.join(', ')} for #${card.idShort}` });
    }
    const all = listQuestions(readQuestions(qPath), 'Verify');
    run.data.open = all.filter((q) => q.open);
    // A story the team was asked about stays traceable as such, also when the second review is clean.
    if (all.length > 0) route.route = 'route:human';
    return null;
  };

  // Decided once, before the fix runs: the fix agent may rewrite review.json, never switch off the gates after it.
  const decideFix = (run) => {
    run.data.fixRan = hasSeriousFindings(run);
    return !run.data.fixRan;
  };
  const noFix = (run) => reviewStands(run) || !run.data.fixRan;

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
      {
        // A person in the team answered: the answers are recorded, and code changes only when one asks.
        type: 'agent',
        name: 'answer',
        stage: 'answer',
        skill: 'sdlc-verify',
        skipIf: () => !answering,
        commitMessage: `docs(${proj.name}): answers recorded for the review of #${card.idShort}`,
        files: () => ({ ...agentFiles(), 'notes.json': answerNotes }),
      },
      { type: 'runner', name: 'answer-recorded', run: answeredStep },
      { type: 'gate', name: 'merge-base', keepsTree: true, skipIf: reviewStands, run: mergeBaseGate },
      { type: 'gate', name: 'check', blameBase: true, skipIf: reviewStands, run: checkGate },
      { type: 'gate', name: 'e2e-all', skipIf: reviewStands, run: e2eGate },
      // The reviewer session only reads; the fixer is a new session. The reviewer never fixes.
      { type: 'agent', name: 'review', stage: 'review', skill: 'sdlc-verify', readOnly: true, skipIf: reviewStands, files: agentFiles },
      {
        type: 'agent',
        name: 'fix',
        stage: 'fix',
        skill: 'sdlc-verify',
        skipIf: (run) => reviewStands(run) || decideFix(run),
        repairBudget: 1,
        countsAsRepair: true,
        commitMessage: `fix(${proj.name}): address review findings for #${card.idShort}`,
        files: agentFiles,
      },
      // After the fix, with the fix's own round; nothing to check again when there was no fix.
      { type: 'gate', name: 'check', blameBase: true, skipIf: noFix, run: checkGate },
      { type: 'gate', name: 'e2e-all', skipIf: noFix, run: e2eGate },
      { type: 'runner', name: 'route', run: routeStep },
      { type: 'runner', name: 'review-questions', run: questionStep },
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
      const prList = prUrls.length ? prUrls.join(' | ') : branchName;
      const reviewLine = route.answered
        ? 'the answers are recorded in `questions.md`; they changed no code, so the reviewed commit stands and nothing was run again.'
        : `the base branch is merged in and the checks are green; a reviewer session that only reads reviewed the change${run.data.fixRan ? ', a separate fixer session fixed its serious findings and the checks ran again' : ''}; the review team (${ROUTE_ASPECTS.join(', ')}) voted on the final commit.`;
      const extra = [
        ...(route.railFailures.length ? [`Rails: ${route.railFailures.join('; ')}`] : []),
        ...(run.restored.length ? [`Restored after review: ${run.restored.join(', ')}`] : []),
      ];
      const details = `PR(s): ${prList}${uploadedFiles.length ? `; evidence: ${uploadedFiles.map((f) => `\`${f}\``).join(', ')}` : ''}`;
      const open = run.data.open || [];

      if (open.length > 0) {
        // Asked, not approved: the story waits for an answer, and the reviewed commits are kept.
        const heads = {};
        for (const wt of run.worktrees) heads[wt.key] = gh.git(['rev-parse', 'HEAD'], wt.wtPath);
        fs.mkdirSync(path.dirname(waitingRecordPath(config, card)), { recursive: true });
        fs.writeFileSync(waitingRecordPath(config, card), JSON.stringify({ heads, votes: run.data.votes || [], at: new Date().toISOString() }, null, 2));

        await trello.addLabelToCard(card.id, route.route, 'orange');
        await trello.addLabelToCard(card.id, WAITING_LABEL, 'orange');
        await trello.addComment(card.id, [
          `${VERIFY_MARKER} (#${card.idShort})**`,
          '',
          `**Done:** ${reviewLine}`,
          '',
          '**Open:** what the review cannot decide:',
          ...open.map(questionLine),
          '',
          `${HOW_TO_ANSWER} Nobody approves the pull request: with the questions answered it is merged; an answer that changes code brings the check and the review again.`,
          '',
          `**Details:** ${details}; the questions are in \`questions.md\`.`,
          ...extra.flatMap((line) => ['', line]),
        ].join('\n'));
        if (telegram && telegram.isConfigured()) {
          await telegram.notifyHumanGate({
            card,
            stage: 'verify',
            project: proj.name,
            title: `The review has open questions: ${card.name}`,
            body: `PR(s):\n${prUrls.length ? prUrls.join('\n') : branchName}\n${open.map(questionLine).join('\n')}`,
            hint: `Anyone in the team: reply to this message (or send "#${card.idShort} <your answer>"): go on, or what to change.`,
          }).catch(() => {});
        }
        return { status: 'waiting', route: route.route, branchName, questions: open.map((q) => q.id) };
      }

      // Nothing open: merged by the runner at the reviewed commit, on a machine with autoMerge on.
      let mergeLine = 'the pull request is left for a person in the team to merge (`autoMerge` is off).';
      let merged = false;
      if (proj.autoMerge) {
        const failures = [];
        for (const wt of run.worktrees) {
          if (countCommitsAhead(gh, wt.wtPath, wt.baseBranch) === 0) continue;
          try {
            gh.mergePrAtCommit(wt.wtPath, branchName, gh.git(['rev-parse', 'HEAD'], wt.wtPath));
          } catch (err) {
            failures.push(`${wt.key}: ${String(err.message || err).split(/\r?\n/)[0]}`);
          }
        }
        merged = failures.length === 0;
        mergeLine = merged
          ? 'merged at the reviewed commit; nobody approves a pull request.'
          : `the merge did not go through (${failures.join('; ')}); the pull request is left for a person in the team to merge.`;
      }
      fs.rmSync(waitingRecordPath(config, card), { force: true });

      if (hasLabel(card, WAITING_LABEL)) await trello.removeLabelFromCard(card.id, WAITING_LABEL);
      await trello.addLabelToCard(card.id, 'ai-verified', 'green');
      await trello.addLabelToCard(card.id, route.route, route.route === 'route:agent' ? 'sky' : 'orange');
      await trello.moveCardToList(card.id, config.trello.lists.verified);
      await trello.addComment(card.id, stageReport({
        heading: `**AI Agent — Ready to Test (#${card.idShort})**`,
        done: `${reviewLine} Route: \`${route.route}\`${route.route === 'route:agent' ? ' (every vote merge, every rail held)' : ' (the team answered what the review asked)'}.`,
        open: `nothing; ${mergeLine}`,
        details,
        extra,
      }));

      if (telegram && telegram.isConfigured()) {
        await telegram.notifyHumanGate({
          card,
          stage: 'verify',
          project: proj.name,
          title: `Ready to Test: ${card.name}`,
          body: `PR(s):\n${prUrls.length ? prUrls.join('\n') : branchName}\nRoute: ${route.route}\nEvidence uploaded: ${uploadedFiles.join(', ') || 'none'}`,
          hint: merged ? 'Merged. Nothing to do.' : 'Nothing is open. A person in the team merges the PR(s).',
        }).catch(() => {});

        if (typeof telegram.sendPhoto === 'function') {
          for (const shot of (run.data.screenshots || []).slice(0, 4)) {
            await telegram.sendPhoto(shot.fullPath, shot.name, `[#${card.idShort}] UI Evidence: ${shot.name}`).catch(() => {});
          }
        }
      }

      return { status: 'verified', route: route.route, branchName, merged };
    },
  });
}

module.exports = { runVerifyStage, uploadVerifyEvidence, WAITING_LABEL };

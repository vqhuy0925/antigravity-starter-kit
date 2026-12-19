'use strict';

const CLOSED_HUMAN_REASONS = new Set([
  'business-rule',
  'security',
  'personal-data',
  'copy-meaning',
  'dependency',
  'schema',
  'infrastructure',
  'unverifiable',
]);

function oneLine(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

/**
 * The review team's votes and the rails no vote can override, for any kind of work.
 * `route:agent` when every specialist votes `merge` and every rail holds: the merge needs nobody.
 * Anything else is asked, not approved: `questions` holds one item per reason, as `<kind>: <what>` for
 * `questions.md`. The kind is the specialist's reason from the closed list, `serious finding` or `rail`.
 * A plan that escalated was asked and answered before the build, so it is no rail; nor is the kind of work.
 */
function evaluateRouteDecision({
  votes = [],
  diffLines = 0,
  maxLines = 300,
  checksGreen = true,
  cleanMerge = true,
  uiChanged = false,
  hasScreenshots = false,
}) {
  const rails = [];
  if (diffLines > maxLines) rails.push(['code diff size', `Diff size (${diffLines} lines) exceeds AutoMergeMaxLines (${maxLines})`]);
  if (!checksGreen) rails.push(['checks green', 'Automated checks are not green']);
  if (!cleanMerge) rails.push(['no conflict with the base branch', 'Branch did not merge base cleanly']);
  if (uiChanged && !hasScreenshots) rails.push(['a UI change has its screenshots', 'UI files changed without verification screenshots']);
  const railFailures = rails.map((r) => r[1]);
  const questions = rails.map(([name, detail]) => `rail: ${name}: ${detail}`);

  const voteFailures = [];
  for (const v of votes) {
    const aspect = v && v.aspect ? v.aspect : 'unknown';
    const serious = (v && Array.isArray(v.serious) ? v.serious : []).filter(Boolean);
    const checks = (v && Array.isArray(v.humanChecks) ? v.humanChecks : []).filter(Boolean);
    if (v && v.verdict === 'merge' && serious.length === 0 && checks.length === 0) continue;
    const details = [];
    for (const s of serious) {
      const summary = oneLine(typeof s === 'string' ? s : s.summary || s.title);
      details.push(`serious finding: ${summary}`);
      questions.push(`serious finding: ${aspect}: ${summary}`);
    }
    for (const c of checks) {
      const reason = CLOSED_HUMAN_REASONS.has(c.reason) ? c.reason : 'unverifiable';
      details.push(`${reason}: ${oneLine(c.detail)}`);
      questions.push(`${reason}: ${aspect}: ${oneLine(c.detail)}`);
    }
    if (details.length === 0) {
      details.push('verdict was not merge');
      questions.push(`unverifiable: ${aspect}: the vote was not merge and gave no reason`);
    }
    voteFailures.push(`${aspect}: ${details.join('; ')}`);
  }

  if (votes.length === 0) {
    voteFailures.push('No specialist review votes recorded');
    questions.push('unverifiable: no specialist vote');
  }

  const allPassed = railFailures.length === 0 && voteFailures.length === 0;
  return {
    route: allPassed ? 'route:agent' : 'route:human',
    railFailures,
    voteFailures,
    questions,
  };
}

module.exports = {
  CLOSED_HUMAN_REASONS,
  evaluateRouteDecision,
};

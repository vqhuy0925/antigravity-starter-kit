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

/**
 * Evaluate the 4-specialist review team votes + deterministic hard rails.
 * Returns `route:agent` only when all specialists vote `merge` and all hard rails hold.
 */
function evaluateRouteDecision({
  votes = [],
  diffLines = 0,
  maxLines = 300,
  escalatedPlan = false,
  checksGreen = true,
  cleanMerge = true,
  uiChanged = false,
  hasScreenshots = false,
  isDefectFix = true,
}) {
  const railFailures = [];

  if (!isDefectFix) railFailures.push('Only freed work types (e.g. decision:fix) qualify for route:agent');
  if (escalatedPlan) railFailures.push('Plan had escalations');
  if (diffLines > maxLines) railFailures.push(`Diff size (${diffLines} lines) exceeds AutoMergeMaxLines (${maxLines})`);
  if (!checksGreen) railFailures.push('Automated checks are not green');
  if (!cleanMerge) railFailures.push('Branch did not merge base cleanly');
  if (uiChanged && !hasScreenshots) railFailures.push('UI files changed without verification screenshots');

  const voteFailures = [];
  for (const v of votes) {
    if (!v || v.verdict !== 'merge') {
      const details = (v && v.humanChecks && v.humanChecks.length)
        ? v.humanChecks.map((c) => `${CLOSED_HUMAN_REASONS.has(c.reason) ? c.reason : 'unverifiable'}: ${c.detail}`).join('; ')
        : 'verdict was not merge';
      voteFailures.push(`${v ? v.aspect : 'unknown'}: ${details}`);
    }
  }

  if (votes.length === 0) {
    voteFailures.push('No specialist review votes recorded');
  }

  const allPassed = railFailures.length === 0 && voteFailures.length === 0;
  return {
    route: allPassed ? 'route:agent' : 'route:human',
    railFailures,
    voteFailures,
  };
}

module.exports = {
  CLOSED_HUMAN_REASONS,
  evaluateRouteDecision,
};

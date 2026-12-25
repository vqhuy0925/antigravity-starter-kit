'use strict';

const fs = require('fs');
const { matchesAny } = require('./rails');

const DEFAULT_PLAN_POLICY = {
  default: {
    infrastructure: ['Dockerfile*', '*/Dockerfile*', 'docker-compose*.yml', '*nginx*.conf', 'scripts/deploy*', '.npmrc', '*/.npmrc'],
    security: ['*auth*', '*session*', '*crypto*', '*password*', '*token*'],
    schema: ['*migration*', '*.sql'],
  },
  projects: {},
};

function loadJsonOrDefault(filePath, fallback) {
  if (!filePath || !fs.existsSync(filePath)) return fallback;
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function loadPlanPolicy(policyPath) {
  return loadJsonOrDefault(policyPath, DEFAULT_PLAN_POLICY);
}

function loadRoles(rolesPath) {
  return loadJsonOrDefault(rolesPath, { '*': { PO: [], Dev: [], QE: [], Govern: [] } });
}

function getProjectRoles(roles, projectName) {
  const base = roles['*'] || { PO: [], Dev: [], QE: [], Govern: [] };
  const proj = (projectName && roles[projectName]) || {};
  return {
    PO: proj.PO || base.PO || [],
    Dev: proj.Dev || base.Dev || [],
    QE: proj.QE || base.QE || [],
    Govern: base.Govern || [],
  };
}

/**
 * What makes an implementation plan stop and ask: each reason (`<kind>: <what>`) becomes an open question
 * of the Build stage in `questions.md`, and a person in the team answers it in a comment; no label is
 * needed. Found in the plan's file list by the `plan-policy.json` globs (the agent's report alone is not
 * trusted) and in each bullet of a `## Escalations` section of `plan.md` that is not `none`.
 */
function evaluatePlanEscalation({ files = [], planMarkdown = '', policy = DEFAULT_PLAN_POLICY, projectName = null }) {
  const reasons = [];
  const rules = {
    ...(policy.default || {}),
    ...((projectName && policy.projects && policy.projects[projectName]) || {}),
  };

  const escItems = [];
  const escMatch = planMarkdown.match(/##\s+Escalations\s*\r?\n([\s\S]*?)(?=\r?\n##\s+|$)/i);
  if (escMatch) {
    for (const line of escMatch[1].split(/\r?\n/)) {
      const item = line.replace(/^\s*(?:[-*+]|\d+\.)\s*/, '').trim();
      if (item && !/^none\b[.:]?/i.test(item)) escItems.push(item);
    }
  }

  for (const [category, patterns] of Object.entries(rules)) {
    for (const file of files) {
      if (matchesAny(file, patterns)) {
        const baseName = file.split(/[\\/]/).pop();
        const alreadyExplained = escItems.some((item) => item.includes(file) || (baseName && item.includes(baseName)));
        if (!alreadyExplained) reasons.push(`${category}: ${file}`);
      }
    }
  }
  reasons.push(...escItems);

  const unique = [...new Set(reasons)];
  return {
    escalates: unique.length > 0,
    reasons: unique,
  };
}

module.exports = {
  DEFAULT_PLAN_POLICY,
  loadPlanPolicy,
  loadRoles,
  getProjectRoles,
  evaluatePlanEscalation,
};

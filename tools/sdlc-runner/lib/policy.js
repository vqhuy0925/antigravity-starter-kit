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
 * Evaluate whether an implementation plan escalates to human approval (`plan:approved`).
 * Checks both `plan-policy.json` file globs and any non-empty `## Escalations` section in `plan.md`.
 */
function evaluatePlanEscalation({ files = [], planMarkdown = '', policy = DEFAULT_PLAN_POLICY, projectName = null }) {
  const reasons = [];
  const rules = {
    ...(policy.default || {}),
    ...((projectName && policy.projects && policy.projects[projectName]) || {}),
  };

  for (const [category, patterns] of Object.entries(rules)) {
    for (const file of files) {
      if (matchesAny(file, patterns)) {
        reasons.push(`${category}: ${file}`);
      }
    }
  }

  const escMatch = planMarkdown.match(/##\s+Escalations\s*\r?\n([\s\S]*?)(?=\r?\n##\s+|$)/i);
  if (escMatch) {
    const body = escMatch[1].trim();
    if (body && !/^none\.?$/i.test(body) && !/^-+\s*none\.?$/i.test(body)) {
      reasons.push(`plan.md escalations: ${body.split(/\r?\n/)[0].trim()}`);
    }
  }

  return {
    escalates: reasons.length > 0,
    reasons,
  };
}

module.exports = {
  DEFAULT_PLAN_POLICY,
  loadPlanPolicy,
  loadRoles,
  getProjectRoles,
  evaluatePlanEscalation,
};

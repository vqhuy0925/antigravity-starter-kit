'use strict';

const { runShellCommand, getProjectRepos } = require('../stages/common');
const { tailOutput } = require('./failure');

const PREFLIGHT_TIMEOUT_MS = 60 * 1000;

function parseVersion(text) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(text).trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function compareVersions(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/** Entries of `requires` the machine does not meet. Only `>=x.y.z` is understood. */
function checkRequires(requires, { nodeVersion = process.versions.node } = {}) {
  const failures = [];
  for (const [key, range] of Object.entries(requires || {})) {
    const name = `requires.${key}`;
    const m = /^>=\s*(\d+\.\d+\.\d+)$/.exec(String(range).trim());
    if (!m) {
      failures.push({ name, detail: `unsupported range '${range}' (use >=x.y.z)` });
      continue;
    }
    if (key !== 'node') {
      failures.push({ name, detail: `unknown requirement '${key}' (only node is checked)` });
      continue;
    }
    if (compareVersions(parseVersion(nodeVersion) || [0, 0, 0], parseVersion(m[1])) < 0) {
      failures.push({ name, detail: `node ${nodeVersion} is older than required ${m[1]}` });
    }
  }
  return failures;
}

/** Every entry of a set with its result: [{ name, ok, detail }]. */
async function collectPreflight({ config, proj, set, runCmd = runShellCommand, nodeVersion }) {
  const requires = (config && config.requires) || {};
  const entries = [];
  const failedRequires = new Map(checkRequires(requires, nodeVersion ? { nodeVersion } : {}).map((f) => [f.name, f.detail]));
  for (const key of Object.keys(requires)) {
    const name = `requires.${key}`;
    entries.push({ name, ok: !failedRequires.has(name), detail: failedRequires.get(name) || '' });
  }

  const commands = [];
  if (set === 'deploy') {
    const cwd = proj.deployRepo && proj.repos && proj.repos[proj.deployRepo]
      ? proj.repos[proj.deployRepo].repoPath
      : proj.repoPath;
    for (const e of proj.deployPreflight || []) commands.push({ name: `deploy: ${e.name}`, command: e.command, cwd });
  } else {
    for (const repo of getProjectRepos(proj)) {
      for (const e of repo.preflight || []) commands.push({ name: `${repo.key}: ${e.name}`, command: e.command, cwd: repo.repoPath });
    }
  }

  for (const c of commands) {
    const res = await runCmd(c.command, c.cwd, PREFLIGHT_TIMEOUT_MS);
    entries.push({ name: c.name, ok: Boolean(res.ok), detail: res.ok ? '' : tailOutput(res.stdout || res.stderr || '') });
  }
  return entries;
}

async function runPreflight(opts) {
  const entries = await collectPreflight(opts);
  const failures = entries.filter((e) => !e.ok).map(({ name, detail }) => ({ name, detail }));
  return { ok: failures.length === 0, failures };
}

module.exports = { checkRequires, runPreflight, collectPreflight };

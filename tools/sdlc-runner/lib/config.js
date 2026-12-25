'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_LISTS = {
  backlog: 'Backlog',
  idea: 'Idea',
  defined: 'Defined',
  specified: 'Specified',
  planned: 'Planned',
  built: 'Built',
  verified: 'Verified',
  staging: 'Staging',
  operate: 'Operate',
  done: 'Done',
};

const DEFAULT_GEMINI_MODELS = {
  default: 'gemini-2.5-pro',
  define: 'gemini-2.5-flash',
  design: 'gemini-2.5-flash',
  'build-plan': 'gemini-2.5-pro',
  build: 'gemini-2.5-pro',
  review: 'gemini-2.5-pro',
  fix: 'gemini-2.5-pro',
  route: 'gemini-2.5-pro',
  deploy: 'gemini-2.5-flash',
  operate: 'gemini-2.5-pro',
  learn: 'gemini-2.5-flash',
};

// Retained as an alias for backwards compatibility.
const DEFAULT_MODELS = DEFAULT_GEMINI_MODELS;

/**
 * Load and validate a Level 4 SDLC runner JSON config file.
 * Defaults to Antigravity CLI (`agy`), with optional fallback to `gemini` CLI.
 * Supports both single-repo projects (`repoPath`) and multi-repo workspaces (`repos`).
 */
function loadConfig(configPath) {
  if (!configPath) throw new Error('Config path is required');
  const resolved = path.resolve(configPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Config file not found: ${resolved}`);
  }
  const raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  const baseDir = path.dirname(resolved);

  const trello = raw.trello || {};
  const lists = { ...DEFAULT_LISTS, ...(trello.lists || {}) };
  if (!trello.lists || !trello.lists.backlog) {
    lists.backlog = lists.operate || DEFAULT_LISTS.backlog;
  }

  // Default to Antigravity CLI (`agy`). Honor explicit `cli: 'gemini'` or legacy `geminiBin`-only configs.
  const cli = raw.cli
    ? String(raw.cli).toLowerCase()
    : (raw.geminiBin && !raw.agyBin && !raw.cliBin ? 'gemini' : 'agy');
  if (cli !== 'agy' && cli !== 'gemini') {
    throw new Error(`Unsupported cli '${cli}' in config (expected 'agy' or 'gemini')`);
  }

  const cliBin = raw.cliBin || (cli === 'agy' ? (raw.agyBin || 'agy') : (raw.geminiBin || 'gemini'));

  // For `agy`, leave models unset by default so `agy` uses the account's configured default model
  // unless the user explicitly sets `model` or `stageModels` (check available names with `agy models`).
  const baseModels = cli === 'gemini' ? { ...DEFAULT_GEMINI_MODELS } : {};
  const models = { ...baseModels, ...(raw.stageModels || {}) };
  if (raw.model !== undefined && raw.model !== null && raw.model !== '') {
    models.default = raw.model;
  }

  const checkTimeoutMinutes = Number(raw.checkTimeoutMinutes || 20);
  const e2eTimeoutMinutes = Number(raw.e2eTimeoutMinutes || 15);
  const maxRepairRounds = typeof raw.maxRepairRounds === 'number'
    ? { default: raw.maxRepairRounds }
    : { default: 2, ...(raw.maxRepairRounds && typeof raw.maxRepairRounds === 'object' ? raw.maxRepairRounds : {}) };

  const projects = {};
  for (const [name, proj] of Object.entries(raw.projects || {})) {
    const projCheckTimeout = Number(proj.checkTimeoutMinutes || checkTimeoutMinutes);
    const projE2eTimeout = Number(proj.e2eTimeoutMinutes || e2eTimeoutMinutes);
    let repos = null;
    if (proj.repos && typeof proj.repos === 'object' && Object.keys(proj.repos).length > 0) {
      repos = {};
      for (const [rKey, rCfg] of Object.entries(proj.repos)) {
        repos[rKey] = {
          key: rKey,
          repoPath: rCfg.repoPath ? path.resolve(baseDir, rCfg.repoPath) : null,
          baseBranch: rCfg.baseBranch || proj.baseBranch || raw.baseBranch || 'main',
          checkCommand: rCfg.checkCommand || proj.checkCommand || 'npm test',
          e2eCommand: rCfg.e2eCommand || null,
          setupCommand: rCfg.setupCommand || null,
          preflight: Array.isArray(rCfg.preflight) ? rCfg.preflight : [],
          generatedPaths: Array.isArray(rCfg.generatedPaths) ? rCfg.generatedPaths : [],
          protectedPaths: Array.isArray(rCfg.protectedPaths) ? rCfg.protectedPaths : [],
          checkTimeoutMinutes: Number(rCfg.checkTimeoutMinutes || projCheckTimeout),
          e2eTimeoutMinutes: Number(rCfg.e2eTimeoutMinutes || projE2eTimeout),
        };
      }
    }
    const repoKeys = repos ? Object.keys(repos) : [];
    const docsRepo = repos ? (proj.docsRepo && repos[proj.docsRepo] ? proj.docsRepo : repoKeys[0]) : null;
    const primaryRepoPath = proj.repoPath
      ? path.resolve(baseDir, proj.repoPath)
      : (docsRepo && repos[docsRepo] ? repos[docsRepo].repoPath : null);

    const deployCommand = proj.deployCommand || null;
    const deployRepo = proj.deployRepo || null;
    if (repoKeys.length > 1 && deployCommand && !(deployRepo && repos[deployRepo])) {
      throw new Error(`Project '${name}' has several repositories and a deployCommand: set deployRepo to one of ${repoKeys.join(', ')}`);
    }

    projects[name] = {
      name,
      repoPath: primaryRepoPath,
      repos,
      docsRepo,
      baseBranch: proj.baseBranch || raw.baseBranch || 'main',
      docsDir: proj.docsDir || 'docs/stories',
      // Decision records that bind every story, in the documents repository.
      adrDir: proj.adrDir || 'docs/adr',
      checkCommand: proj.checkCommand || 'npm test',
      e2eCommand: proj.e2eCommand || null,
      deployCommand,
      deployRepo,
      // 0 means one probe, no wait; only a missing value gets the default.
      healthTimeoutSeconds: proj.healthTimeoutSeconds === undefined || proj.healthTimeoutSeconds === null ? 180 : Number(proj.healthTimeoutSeconds),
      deployPreflight: Array.isArray(proj.deployPreflight) ? proj.deployPreflight : [],
      setupCommand: proj.setupCommand || null,
      preflight: Array.isArray(proj.preflight) ? proj.preflight : [],
      generatedPaths: Array.isArray(proj.generatedPaths) ? proj.generatedPaths : [],
      protectedPaths: Array.isArray(proj.protectedPaths) ? proj.protectedPaths : [],
      checkTimeoutMinutes: projCheckTimeout,
      e2eTimeoutMinutes: projE2eTimeout,
      rollbackCommand: proj.rollbackCommand || null,
      healthChecks: Array.isArray(proj.healthChecks) ? proj.healthChecks : [],
      logChecks: Array.isArray(proj.logChecks) ? proj.logChecks : [],
      autoMerge: Boolean(proj.autoMerge ?? raw.autoMerge ?? false),
      // On: a release whose way back the deploy agent judged safe goes out without asking anyone.
      deployAutoRollback: Boolean(proj.deployAutoRollback ?? raw.deployAutoRollback ?? false),
    };
  }

  const logDir = path.resolve(baseDir, raw.logDir || '.sdlc-logs');
  const rawTg = raw.telegram || {};
  const telegram = {
    enabled: Boolean(rawTg.enabled),
    botTokenEnv: rawTg.botTokenEnv || 'TELEGRAM_BOT_TOKEN',
    chatId: rawTg.chatId ? String(rawTg.chatId) : '',
    allowedUserIds: Array.isArray(rawTg.allowedUserIds) ? rawTg.allowedUserIds.map(String) : [],
    statePath: rawTg.statePath ? path.resolve(baseDir, rawTg.statePath) : path.join(logDir, 'telegram-state.json'),
  };

  return {
    configPath: resolved,
    baseDir,
    runBy: raw.runBy || process.env.USER || process.env.USERNAME || 'unknown',
    harnessVersion: raw.harnessVersion || '1.0.0',
    branchPrefix: raw.branchPrefix || 'sdlc/',
    worktreeRoot: path.resolve(baseDir, raw.worktreeRoot || '.sdlc-worktrees'),
    logDir,
    releaseRoot: path.resolve(baseDir, raw.releaseRoot || '.sdlc-releases'),
    pollIntervalMinutes: Number(raw.pollIntervalMinutes || 15),
    operateProbeIntervalMinutes: raw.operateProbeIntervalMinutes != null ? Number(raw.operateProbeIntervalMinutes) : null,
    maxIssuesPerRun: Number(raw.maxIssuesPerRun || 2),
    lockMinutes: Number(raw.lockMinutes || 60),
    stageTimeoutMinutes: Number(raw.stageTimeoutMinutes || 20),
    buildTimeoutMinutes: Number(raw.buildTimeoutMinutes || 90),
    checkTimeoutMinutes,
    e2eTimeoutMinutes,
    deployTimeoutMinutes: Number(raw.deployTimeoutMinutes || 30),
    maxRepairRounds,
    requires: raw.requires && typeof raw.requires === 'object' ? raw.requires : {},
    autoMergeMaxLines: Number(raw.autoMergeMaxLines || 300),
    operateFailThreshold: Number(raw.operateFailThreshold || 2),
    learnEnabled: Boolean(raw.learnEnabled ?? true),
    requireProjectLabel: Boolean(raw.requireProjectLabel ?? false),
    buildAuthors: Array.isArray(raw.buildAuthors) ? raw.buildAuthors : [],
    releaseAuthorizers: Array.isArray(raw.releaseAuthorizers) ? raw.releaseAuthorizers : [],
    cli,
    cliBin,
    agyBin: cli === 'agy' ? cliBin : (raw.agyBin || 'agy'),
    geminiBin: cli === 'gemini' ? cliBin : (raw.geminiBin || 'gemini'),
    ghBin: raw.ghBin || 'gh',
    gitBin: raw.gitBin || 'git',
    models,
    trello: {
      boardId: trello.boardId || '',
      apiKeyEnv: trello.apiKeyEnv || 'TRELLO_API_KEY',
      tokenEnv: trello.tokenEnv || 'TRELLO_TOKEN',
      lists,
    },
    telegram,
    // The team: whose comment answers an open question. `rolesPath` is read only while there is no team file.
    teamPath: path.resolve(baseDir, raw.teamPath || './team.json'),
    rolesPath: raw.rolesPath ? path.resolve(baseDir, raw.rolesPath) : null,
    // A separate read-only session checks a specification before it is published.
    designCheck: raw.designCheck !== false,
    planPolicyPath: raw.planPolicyPath ? path.resolve(baseDir, raw.planPolicyPath) : null,
    defaultProject: raw.defaultProject || Object.keys(projects)[0] || null,
    projects,
  };
}

/** Resolve the model name for a given SDLC stage, or null to let `agy` use its default model. */
function getStageModel(config, stage) {
  const configured = config.models && (config.models[stage] || config.models.default);
  if (configured) return configured;
  return config.cli === 'gemini' ? 'gemini-2.5-pro' : null;
}

/** Repair rounds allowed for a stage: its own value, else the default. */
function getRepairRounds(config, stage) {
  const rounds = config.maxRepairRounds || {};
  const n = rounds[stage] !== undefined ? rounds[stage] : rounds.default;
  return Number.isFinite(Number(n)) ? Number(n) : 2;
}

/** Resolve project configuration by project name or fallback defaultProject. */
function getProjectConfig(config, projectName) {
  const name = projectName || config.defaultProject;
  if (!name || !config.projects[name]) {
    throw new Error(`Unknown project '${name || ''}' in config`);
  }
  return config.projects[name];
}

module.exports = {
  DEFAULT_LISTS,
  DEFAULT_MODELS,
  DEFAULT_GEMINI_MODELS,
  loadConfig,
  getStageModel,
  getProjectConfig,
  getRepairRounds,
};

'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_LISTS = {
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

const DEFAULT_MODELS = {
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

/**
 * Load and validate a Level 4 SDLC runner JSON config file.
 * Resolves defaults for Trello lists, Gemini stage models, and project targets.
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

  const models = { ...DEFAULT_MODELS, ...(raw.stageModels || {}) };
  if (raw.model) models.default = raw.model;

  const projects = {};
  for (const [name, proj] of Object.entries(raw.projects || {})) {
    projects[name] = {
      name,
      repoPath: proj.repoPath ? path.resolve(baseDir, proj.repoPath) : null,
      baseBranch: proj.baseBranch || raw.baseBranch || 'develop',
      docsDir: proj.docsDir || 'docs/stories',
      checkCommand: proj.checkCommand || 'npm test',
      e2eCommand: proj.e2eCommand || null,
      deployCommand: proj.deployCommand || null,
      rollbackCommand: proj.rollbackCommand || null,
      healthChecks: Array.isArray(proj.healthChecks) ? proj.healthChecks : [],
      logChecks: Array.isArray(proj.logChecks) ? proj.logChecks : [],
      autoMerge: Boolean(proj.autoMerge ?? raw.autoMerge ?? false),
    };
  }

  return {
    configPath: resolved,
    baseDir,
    runBy: raw.runBy || process.env.USER || process.env.USERNAME || 'unknown',
    harnessVersion: raw.harnessVersion || '1.0.0',
    branchPrefix: raw.branchPrefix || 'sdlc/',
    worktreeRoot: path.resolve(baseDir, raw.worktreeRoot || '.sdlc-worktrees'),
    logDir: path.resolve(baseDir, raw.logDir || '.sdlc-logs'),
    releaseRoot: path.resolve(baseDir, raw.releaseRoot || '.sdlc-releases'),
    pollIntervalMinutes: Number(raw.pollIntervalMinutes || 15),
    maxIssuesPerRun: Number(raw.maxIssuesPerRun || 2),
    lockMinutes: Number(raw.lockMinutes || 60),
    stageTimeoutMinutes: Number(raw.stageTimeoutMinutes || 20),
    buildTimeoutMinutes: Number(raw.buildTimeoutMinutes || 90),
    autoMergeMaxLines: Number(raw.autoMergeMaxLines || 300),
    operateFailThreshold: Number(raw.operateFailThreshold || 2),
    learnEnabled: Boolean(raw.learnEnabled ?? true),
    buildAuthors: Array.isArray(raw.buildAuthors) ? raw.buildAuthors : [],
    releaseAuthorizers: Array.isArray(raw.releaseAuthorizers) ? raw.releaseAuthorizers : [],
    geminiBin: raw.geminiBin || 'gemini',
    ghBin: raw.ghBin || 'gh',
    gitBin: raw.gitBin || 'git',
    models,
    trello: {
      boardId: trello.boardId || '',
      apiKeyEnv: trello.apiKeyEnv || 'TRELLO_API_KEY',
      tokenEnv: trello.tokenEnv || 'TRELLO_TOKEN',
      lists,
    },
    rolesPath: raw.rolesPath ? path.resolve(baseDir, raw.rolesPath) : null,
    planPolicyPath: raw.planPolicyPath ? path.resolve(baseDir, raw.planPolicyPath) : null,
    defaultProject: raw.defaultProject || Object.keys(projects)[0] || null,
    projects,
  };
}

/** Resolve the Gemini model name for a given SDLC stage. */
function getStageModel(config, stage) {
  return (config.models && (config.models[stage] || config.models.default)) || 'gemini-2.5-pro';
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
  loadConfig,
  getStageModel,
  getProjectConfig,
};

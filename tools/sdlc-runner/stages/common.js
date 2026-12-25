'use strict';

const fs = require('fs');
const path = require('path');
const { runCommand } = require('../lib/proc');
const { verifyWorktreeRails } = require('../lib/rails');

/** Create a URL-safe 1-3 word slug from a card title. */
function slugifyTitle(title) {
  const words = String(title || 'story')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 3);
  return words.join('-') || 'story';
}

function getStoryBranch(config, card) {
  const slug = slugifyTitle(card.name);
  return `${config.branchPrefix}${card.idShort}-${slug}`;
}

function getStoryFolderName(card) {
  return `${card.idShort}-${slugifyTitle(card.name)}`;
}

function readOptionalFile(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return fs.readFileSync(filePath, 'utf8');
}

function readOptionalJson(filePath) {
  const raw = readOptionalFile(filePath);
  if (!raw) return null;
  return JSON.parse(raw);
}

/** Run a shell command (like npm test, E2E suite, or deploy script) in cwd. Async; see `runCommand`. */
function runShellCommand(command, cwd, timeoutMs = 10 * 60 * 1000, extraEnv = null, logPath = null) {
  return runCommand({ command, cwd, timeoutMs, env: extraEnv, logPath });
}

/** Return true if a repo-relative file path looks like a frontend UI file. */
function isUiFile(filePath) {
  const norm = String(filePath || '').replace(/\\/g, '/');
  return /\.(vue|tsx|jsx|css|scss|sass|less|html)$/i.test(norm) ||
    /(^|\/)src\/(pages|components|layouts|views)\//i.test(norm);
}

/** Return sorted list of PNG/JPG snapshot files under `<worktreePath>/.define/evidence/`. */
function collectEvidenceScreenshots(worktreePath) {
  const dir = path.join(worktreePath, '.define', 'evidence');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && /\.(png|jpe?g|webp)$/i.test(e.name))
    .map((e) => ({ name: e.name, fullPath: path.join(dir, e.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function resolveSkillDir(config, skillName) {
  return path.resolve(__dirname, '../../../skills', skillName);
}

/**
 * Normalize a project config into a list of git repositories (1 for single-repo, N for multi-repo).
 */
function getProjectRepos(proj) {
  if (proj.repos && Object.keys(proj.repos).length > 0) {
    const keys = Object.keys(proj.repos);
    const docsKey = proj.docsRepo && proj.repos[proj.docsRepo] ? proj.docsRepo : keys[0];
    return keys.map((key) => ({
      key,
      repoPath: proj.repos[key].repoPath,
      baseBranch: proj.repos[key].baseBranch || proj.baseBranch || 'main',
      checkCommand: proj.repos[key].checkCommand || proj.checkCommand || 'npm test',
      e2eCommand: proj.repos[key].e2eCommand || null,
      setupCommand: proj.repos[key].setupCommand || null,
      preflight: proj.repos[key].preflight || [],
      generatedPaths: proj.repos[key].generatedPaths || [],
      protectedPaths: proj.repos[key].protectedPaths || [],
      checkTimeoutMinutes: proj.repos[key].checkTimeoutMinutes,
      e2eTimeoutMinutes: proj.repos[key].e2eTimeoutMinutes,
      relDir: key,
      isDocsRepo: key === docsKey,
    }));
  }
  return [
    {
      key: 'default',
      repoPath: proj.repoPath,
      baseBranch: proj.baseBranch || 'main',
      checkCommand: proj.checkCommand || 'npm test',
      e2eCommand: proj.e2eCommand || null,
      setupCommand: proj.setupCommand || null,
      preflight: proj.preflight || [],
      generatedPaths: proj.generatedPaths || [],
      protectedPaths: proj.protectedPaths || [],
      checkTimeoutMinutes: proj.checkTimeoutMinutes,
      e2eTimeoutMinutes: proj.e2eTimeoutMinutes,
      relDir: '',
      isDocsRepo: true,
    },
  ];
}

/** Resolve docsDir relative to the stage workspace root (e.g. `backend/docs/stories` for multi-repo). */
function getWorkspaceDocsDir(proj) {
  if (proj.repos && Object.keys(proj.repos).length > 0) {
    const docsKey = proj.docsRepo && proj.repos[proj.docsRepo] ? proj.docsRepo : Object.keys(proj.repos)[0];
    return `${docsKey}/${proj.docsDir}`;
  }
  return proj.docsDir;
}

/** Build the repo layout descriptor included in `.define/context.json` so `agy` knows every repo directory. */
function getReposContext(proj) {
  const repos = getProjectRepos(proj);
  if (repos.length === 1 && !repos[0].relDir) return null;
  const map = {};
  for (const r of repos) {
    map[r.key] = {
      dir: r.relDir,
      baseBranch: r.baseBranch,
      checkCommand: r.checkCommand,
      ...(r.e2eCommand ? { e2eCommand: r.e2eCommand } : {}),
    };
  }
  return map;
}

/**
 * Bridge sub-repo skills, rules, and instruction/knowledge docs into the multi-repo workspace root
 * (`<worktreePath>/.agents/` and `<worktreePath>/GEMINI.md`) so `agy` discovers them natively
 * without polluting any child git repository.
 */
function bridgeWorkspaceContext({ worktreePath, worktrees }) {
  const isMulti = worktrees.length > 1 || (worktrees[0] && Boolean(worktrees[0].relDir));
  if (!isMulti) return;

  const targetSkills = path.join(worktreePath, '.agents', 'skills');
  const targetRules = path.join(worktreePath, '.agents', 'rules');
  const docRefs = [];
  const ksearchScripts = [];

  for (const wt of worktrees) {
    const repoSkills = path.join(wt.wtPath, '.agents', 'skills');
    if (fs.existsSync(repoSkills)) {
      fs.mkdirSync(targetSkills, { recursive: true });
      for (const entry of fs.readdirSync(repoSkills, { withFileTypes: true })) {
        const src = path.join(repoSkills, entry.name);
        const dst = path.join(targetSkills, entry.name);
        if (!fs.existsSync(dst)) {
          fs.cpSync(src, dst, { recursive: true });
        }
      }
    }

    const repoRules = path.join(wt.wtPath, '.agents', 'rules');
    if (fs.existsSync(repoRules)) {
      fs.mkdirSync(targetRules, { recursive: true });
      for (const entry of fs.readdirSync(repoRules, { withFileTypes: true })) {
        const src = path.join(repoRules, entry.name);
        const dst = path.join(targetRules, `${wt.key}-${entry.name}`);
        if (entry.isFile()) {
          fs.copyFileSync(src, dst);
        }
      }
    }

    for (const candidate of ['AGENTS.md', 'GEMINI.md', 'MASTER_DOC.md', 'index.md', '.agents/AGENTS.md']) {
      if (fs.existsSync(path.join(wt.wtPath, candidate))) {
        docRefs.push(`${wt.relDir}/${candidate}`);
      }
    }

    if (fs.existsSync(path.join(wt.wtPath, 'tools', 'ksearch.mjs'))) {
      ksearchScripts.push(`${wt.relDir}/tools/ksearch.mjs`);
    }
  }

  const lines = [
    '# Multi-Repo Workspace Context (Auto-Generated by Level 4 SDLC Runner)',
    '',
    'This workspace mounts the project repositories side-by-side:',
    ...worktrees.map((wt) => `- \`${wt.relDir}/\` (baseBranch: \`${wt.baseBranch}\`)`),
    '',
  ];

  if (ksearchScripts.length > 0) {
    lines.push('## Knowledge Base Fast Search (Run First!)');
    for (const script of ksearchScripts) {
      lines.push(`- Before scanning source code, run \`node ${script} "<keywords>"\` to find domain rules, entities, services, UI views, and tests.`);
    }
    lines.push('');
  }

  if (docRefs.length > 0) {
    lines.push('## Repository Knowledge & Guidelines');
    for (const ref of docRefs) {
      lines.push(`- Read \`${ref}\``);
    }
    lines.push('');
  }

  lines.push('Project skills from all mounted repos are bridged into `.agents/skills/` and rules into `.agents/rules/`.');
  fs.writeFileSync(path.join(worktreePath, 'GEMINI.md'), lines.join('\n'), 'utf8');
}

const IGNORED_SYNC_SKIP_DIRS = new Set(['.git', 'node_modules', 'build', 'dist', 'target', '.gradle', '.quasar', '.next']);

/**
 * Symlink (or copy on EPERM) gitignored runtime config/key files (`.env`, `.env.*`, `*.pem`,
 * `local.properties`) from `repoPath` into `worktreePath` when missing, so worktrees do not fail
 * with false environment/base-red errors.
 */
function syncIgnoredRuntimeFiles(repoPath, worktreePath) {
  if (!repoPath || !worktreePath) return [];
  const srcRoot = path.resolve(repoPath);
  const dstRoot = path.resolve(worktreePath);
  if (srcRoot === dstRoot || !fs.existsSync(srcRoot) || !fs.existsSync(dstRoot)) return [];

  const synced = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!IGNORED_SYNC_SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name));
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      const name = entry.name;
      const isRuntimeFile = /^(?:\.env(?:\..+)?|local\.properties)$/i.test(name) || /\.pem$/i.test(name);
      if (!isRuntimeFile || /\.(?:example|template|sample)$/i.test(name)) continue;

      const src = path.join(dir, name);
      const rel = path.relative(srcRoot, src);
      const dst = path.join(dstRoot, rel);
      if (fs.existsSync(dst)) continue;
      try {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        try {
          fs.symlinkSync(src, dst);
        } catch (err) {
          if (err && (err.code === 'EPERM' || err.code === 'EXDEV')) fs.copyFileSync(src, dst);
          else throw err;
        }
        synced.push(rel.replace(/\\/g, '/'));
      } catch (_) {
        // Non-fatal: setupCommand may handle project-specific files.
      }
    }
  };
  walk(srcRoot);
  return synced;
}

/** Create git worktree(s) for a single-repo or multi-repo project inside `worktreePath`. */
function createProjectWorktrees({ gh, proj, worktreePath, branchName, fromOrigin = true }) {
  const repos = getProjectRepos(proj);
  const isMulti = repos.length > 1 || Boolean(repos[0].relDir);
  if (isMulti) {
    fs.mkdirSync(worktreePath, { recursive: true });
  }
  const worktrees = repos.map((repo) => {
    const wtPath = repo.relDir ? path.join(worktreePath, repo.relDir) : worktreePath;
    gh.createWorktree({
      repoPath: repo.repoPath,
      worktreePath: wtPath,
      branchName,
      baseBranch: repo.baseBranch,
      fromOrigin,
    });
    syncIgnoredRuntimeFiles(repo.repoPath, wtPath);
    return { ...repo, wtPath };
  });
  bridgeWorkspaceContext({ worktreePath, worktrees });
  return worktrees;
}

/** Clean up all git worktree(s) created for a stage run. */
function removeProjectWorktrees({ gh, proj, worktreePath }) {
  const repos = getProjectRepos(proj);
  const isMulti = repos.length > 1 || Boolean(repos[0].relDir);
  for (const repo of repos) {
    const wtPath = repo.relDir ? path.join(worktreePath, repo.relDir) : worktreePath;
    gh.removeWorktree(repo.repoPath, wtPath);
  }
  if (isMulti && fs.existsSync(worktreePath)) {
    fs.rmSync(worktreePath, { recursive: true, force: true });
  }
}

/**
 * Verify worktree rails across all repos in a stage workspace.
 * When changedByRepo is given, judge those files instead of everything dirty in the tree.
 */
function verifyProjectRails({ gh, proj, worktrees, stage, storySlug, changedByRepo: given }) {
  const violations = [];
  const changedByRepo = {};
  for (const wt of worktrees) {
    const changed = given ? given[wt.key] || [] : gh.getChangedFiles(wt.wtPath);
    changedByRepo[wt.key] = changed;
    if (changed.length === 0) continue;

    // Non-docs repos cannot be modified during Define/Design
    if ((stage === 'define' || stage === 'design') && !wt.isDocsRepo) {
      for (const f of changed) {
        if (!f.startsWith('.define/')) {
          violations.push(`Out-of-scope file in '${wt.key}' for stage '${stage}': ${f}`);
        }
      }
      continue;
    }

    const res = verifyWorktreeRails({
      worktreePath: wt.wtPath,
      changedFiles: changed,
      stage,
      docsDir: wt.isDocsRepo ? proj.docsDir : '__none__',
      adrDir: wt.isDocsRepo ? proj.adrDir || 'docs/adr' : null,
      storySlug,
    });
    if (!res.ok) {
      for (const v of res.violations) {
        violations.push(wt.relDir ? `[${wt.key}] ${v}` : v);
      }
    }
  }
  return { ok: violations.length === 0, violations, changedByRepo };
}

/** Count commits ahead of origin/<baseBranch> for a repo worktree. */
function countCommitsAhead(gh, wtPath, baseBranch) {
  try {
    const out = gh.git(['rev-list', '--count', `origin/${baseBranch}..HEAD`], wtPath);
    return Number(out.trim() || 0);
  } catch {
    return 0;
  }
}

function mergeInProgress(gh, cwd) {
  try {
    gh.git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], cwd);
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * Bring a stage worktree to the current `origin/<baseBranch>` (fetched when the worktree was created).
 * A branch with no commits of its own (a leftover of an earlier run) is fast-forwarded. A branch with
 * commits of its own: with `commitMerge`, the base is merged in (`--no-commit`; a conflict throws) and
 * `commitMerge(wt)` commits it; without, the worktree is detached at the base and the branch is left as
 * it was. In dryRun the worktree is detached first, so no branch moves. Returns what was done.
 */
function startFromBase({ gh, wt, dryRun = false, commitMerge = null }) {
  const base = `origin/${wt.baseBranch}`;
  if (dryRun) gh.git(['checkout', '--detach'], wt.wtPath);
  const ahead = Number(gh.git(['rev-list', '--count', `${base}..HEAD`], wt.wtPath) || 0);
  if (ahead === 0) {
    gh.git(['merge', '--ff-only', base], wt.wtPath);
    return 'fast-forward';
  }
  if (!commitMerge) {
    gh.git(['checkout', '--detach', base], wt.wtPath);
    return 'detached';
  }
  gh.git(['-c', 'user.name=AI Agent', '-c', 'user.email=ai-agent@noreply.local', 'merge', '--no-commit', '--no-ff', base], wt.wtPath);
  if (mergeInProgress(gh, wt.wtPath)) commitMerge(wt);
  return 'merged';
}

module.exports = {
  mergeInProgress,
  startFromBase,
  slugifyTitle,
  getStoryBranch,
  getStoryFolderName,
  readOptionalFile,
  readOptionalJson,
  runShellCommand,
  isUiFile,
  collectEvidenceScreenshots,
  resolveSkillDir,
  getProjectRepos,
  getWorkspaceDocsDir,
  getReposContext,
  bridgeWorkspaceContext,
  syncIgnoredRuntimeFiles,
  createProjectWorktrees,
  removeProjectWorktrees,
  verifyProjectRails,
  countCommitsAhead,
};

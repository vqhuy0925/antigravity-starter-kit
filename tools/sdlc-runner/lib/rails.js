'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { findSecret } = require('../../../hooks/secret-scan');
const { isDecisionRecordPath } = require('./knowledge');

/**
 * Convert a simple wildcard pattern (`*` matches anything including `/`) into a RegExp.
 */
function globToRegex(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function matchesAny(filePath, patterns) {
  const norm = filePath.replace(/\\/g, '/');
  return patterns.some((p) => globToRegex(p).test(norm));
}

const TEST_FILE_PATTERNS = [
  '*.test.*',
  '*.spec.*',
  '*Test.java',
  '*Tests.java',
  'test/*',
  'tests/*',
  'src/test/*',
  '*/src/test/*',
  'e2e/*',
];

function isTestFile(filePath) {
  return matchesAny(filePath, TEST_FILE_PATTERNS);
}

/**
 * Check whether a modified path is permitted for a given SDLC stage.
 */
function isPathAllowedForStage(filePath, stage, { docsDir = 'docs/stories', storySlug = '', adrDir = null } = {}) {
  const norm = filePath.replace(/\\/g, '/');
  if (norm === '.git' || norm.startsWith('.git/')) return false;
  if (norm.startsWith('.define/')) return true;

  const storyPrefix = storySlug ? `${docsDir}/${storySlug}/` : `${docsDir}/`;
  // An answer that decides for the whole project is recorded as a decision record, outside the story folder.
  const isDecision = Boolean(adrDir) && isDecisionRecordPath(norm, adrDir);

  switch (stage) {
    case 'define':
      return norm.startsWith(storyPrefix);
    case 'design':
      return norm.startsWith(storyPrefix) || isDecision;
    case 'build-plan':
      return (
        norm.startsWith(storyPrefix) ||
        isDecision ||
        isTestFile(norm) ||
        matchesAny(norm, [
          'package.json',
          'package-lock.json',
          'build.gradle',
          '*/build.gradle',
          'pom.xml',
          '*/pom.xml',
          'tsconfig*.json',
          '*.config.*',
          '.gitignore',
        ])
      );
    case 'build':
    case 'fix':
    case 'answer':
    case 'repair':
      return true;
    case 'review':
    case 'route':
    case 'spec-check':
    case 'deploy':
    case 'operate':
      return false; // Read-only outside .define/
    case 'learn':
      return (
        norm === 'GEMINI.md' ||
        norm.startsWith('rules/') ||
        norm.startsWith('skills/sdlc-')
      );
    default:
      return false;
  }
}

/**
 * Return only added lines for a file tracked on HEAD, or null if untracked / non-git.
 */
function addedLinesIfTracked(worktreePath, file) {
  try {
    execFileSync('git', ['cat-file', '-e', `HEAD:${file}`], { cwd: worktreePath, stdio: 'pipe' });
    const diff = execFileSync('git', ['diff', '-U0', 'HEAD', '--', file], {
      cwd: worktreePath, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
    });
    return diff
      .split(/\r?\n/)
      .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
      .map((l) => l.slice(1))
      .join('\n');
  } catch (_) {
    return null;
  }
}

/**
 * Scan changed files in worktree for scope violations and hardcoded secrets.
 */
function verifyWorktreeRails({ worktreePath, changedFiles, stage, docsDir, storySlug, adrDir = null }) {
  const violations = [];
  for (const file of changedFiles) {
    if (!isPathAllowedForStage(file, stage, { docsDir, storySlug, adrDir })) {
      violations.push(`Out-of-scope file for stage '${stage}': ${file}`);
      continue;
    }
    const full = path.join(worktreePath, file);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      const added = addedLinesIfTracked(worktreePath, file);
      const content = added !== null ? added : fs.readFileSync(full, 'utf8');
      const secretLabel = findSecret(content);
      if (secretLabel) {
        violations.push(`Secret detected (${secretLabel}) in ${file}`);
      }
    }
  }
  return { ok: violations.length === 0, violations };
}

/**
 * Commit what is already staged, as AI Agent, with the Level 4 trailers.
 * Identity comes from git config when set, else AI Agent <ai-agent@noreply.local>.
 */
function commitWithAiIdentity({ ghClient, worktreePath, message, model, harnessVersion, runBy, cli = 'agy' }) {
  const toolLabel = cli === 'gemini' ? 'Gemini CLI' : 'Antigravity CLI (agy)';
  const fullMessage = [
    message,
    '',
    `AI-Tool: ${toolLabel}`,
    `AI-Model: ${model || 'default'}`,
    `Harness-Version: ${harnessVersion}`,
    `Run-By: ${runBy}`,
  ].join('\n');

  let authorName = 'AI Agent';
  let authorEmail = 'ai-agent@noreply.local';
  if (typeof ghClient.execFn === 'function') {
    const gitBin = ghClient.gitBin || 'git';
    const nameRes = ghClient.execFn(gitBin, ['config', 'user.name'], { cwd: worktreePath });
    const emailRes = ghClient.execFn(gitBin, ['config', 'user.email'], { cwd: worktreePath });
    if (nameRes.status === 0 && (nameRes.stdout || '').trim() && emailRes.status === 0 && (emailRes.stdout || '').trim()) {
      authorName = nameRes.stdout.trim();
      authorEmail = emailRes.stdout.trim();
    }
  }

  ghClient.git(
    ['-c', `user.name=${authorName}`, '-c', `user.email=${authorEmail}`, 'commit', '-m', fullMessage],
    worktreePath
  );
}

module.exports = {
  globToRegex,
  matchesAny,
  isPathAllowedForStage,
  verifyWorktreeRails,
  commitWithAiIdentity,
  isTestFile,
};

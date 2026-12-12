'use strict';

const fs = require('fs');
const path = require('path');
const { findSecret } = require('../../../hooks/secret-scan');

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

/**
 * Check whether a modified path is permitted for a given SDLC stage.
 */
function isPathAllowedForStage(filePath, stage, { docsDir = 'docs/stories', storySlug = '' } = {}) {
  const norm = filePath.replace(/\\/g, '/');
  if (norm === '.git' || norm.startsWith('.git/')) return false;
  if (norm.startsWith('.define/')) return true;

  const storyPrefix = storySlug ? `${docsDir}/${storySlug}/` : `${docsDir}/`;

  switch (stage) {
    case 'define':
    case 'design':
      return norm.startsWith(storyPrefix);
    case 'build-plan':
      return (
        norm.startsWith(storyPrefix) ||
        matchesAny(norm, [
          '*.test.*',
          '*.spec.*',
          'test/*',
          'tests/*',
          'e2e/*',
          'package.json',
          'package-lock.json',
          'tsconfig*.json',
          '*.config.*',
          '.gitignore',
        ])
      );
    case 'build':
    case 'fix':
      return true;
    case 'review':
    case 'route':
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
 * Scan changed files in worktree for scope violations and hardcoded secrets.
 */
function verifyWorktreeRails({ worktreePath, changedFiles, stage, docsDir, storySlug }) {
  const violations = [];
  for (const file of changedFiles) {
    if (!isPathAllowedForStage(file, stage, { docsDir, storySlug })) {
      violations.push(`Out-of-scope file for stage '${stage}': ${file}`);
      continue;
    }
    const full = path.join(worktreePath, file);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      const content = fs.readFileSync(full, 'utf8');
      const secretLabel = findSecret(content);
      if (secretLabel) {
        violations.push(`Secret detected (${secretLabel}) in ${file}`);
      }
    }
  }
  return { ok: violations.length === 0, violations };
}

/**
 * Commit staged changes as AI Agent with mandatory Level 4 trailers.
 */
function commitAsAiAgent({ ghClient, worktreePath, message, model, harnessVersion, runBy }) {
  ghClient.git(['add', '-A'], worktreePath);
  const status = ghClient.git(['status', '--porcelain'], worktreePath);
  if (!status) return false;

  const fullMessage = [
    message,
    '',
    'AI-Tool: Gemini CLI',
    `AI-Model: ${model}`,
    `Harness-Version: ${harnessVersion}`,
    `Run-By: ${runBy}`,
  ].join('\n');

  ghClient.git(
    ['-c', 'user.name=AI Agent', '-c', 'user.email=ai-agent@noreply.local', 'commit', '-m', fullMessage],
    worktreePath
  );
  return true;
}

module.exports = {
  globToRegex,
  matchesAny,
  isPathAllowedForStage,
  verifyWorktreeRails,
  commitAsAiAgent,
};

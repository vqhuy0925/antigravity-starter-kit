'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { StageFailure, tailOutput } = require('./failure');
const { runShellCommand, syncIgnoredRuntimeFiles } = require('../stages/common');

/** The commit `origin/<baseBranch>` points at, after a fetch. */
function baseSha(gh, repo) {
  gh.git(['fetch', 'origin'], repo.repoPath);
  return gh.git(['rev-parse', `origin/${repo.baseBranch}`], repo.repoPath);
}

function resultOutput(res) {
  return tailOutput(String(res.stdout || '').trim() ? res.stdout : res.stderr);
}

/**
 * Does `command` pass on the base branch? Cached per repository, base commit and command, so a story that
 * went red is compared with a base result that was measured once.
 * Resolves to { ok, sha, output, logPath, cached }. A setup command that fails, or a command that cannot
 * start, throws StageFailure (environment) and caches nothing.
 */
async function getBaseResult({ gh, repo, command, config, runCmd = runShellCommand }) {
  const sha = baseSha(gh, repo);
  const sha7 = sha.slice(0, 7);
  const hash = crypto.createHash('sha1').update(command).digest('hex').slice(0, 12);
  const cacheFile = path.join(config.logDir, 'base-checks', `${repo.key}-${sha}-${hash}.json`);

  if (fs.existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      return { ok: cached.ok, sha, output: cached.output, logPath: cached.logPath, cached: true };
    } catch (_) {
      // unreadable cache file: measure again
    }
  }

  const timeoutMs = (repo.checkTimeoutMinutes || config.checkTimeoutMinutes || 20) * 60 * 1000;
  const runsDir = path.join(config.logDir, 'runs');
  const logPath = path.join(runsDir, `base-${repo.key}-${sha7}-${hash}.log`);
  const worktreePath = path.join(config.worktreeRoot, `base-${repo.key}-${sha7}`);
  fs.mkdirSync(runsDir, { recursive: true });

  gh.createDetachedWorktree({ repoPath: repo.repoPath, worktreePath, ref: `origin/${repo.baseBranch}` });
  syncIgnoredRuntimeFiles(repo.repoPath, worktreePath);
  try {
    if (repo.setupCommand) {
      const setupLog = path.join(runsDir, `base-${repo.key}-${sha7}-setup.log`);
      const setup = await runCmd(repo.setupCommand, worktreePath, timeoutMs, null, setupLog);
      if (!setup.ok) {
        throw new StageFailure({
          failureClass: 'environment',
          cause: `setup command failed on ${repo.baseBranch} (${repo.key}): ${repo.setupCommand}`,
          output: resultOutput(setup),
          logPath: setupLog,
        });
      }
    }
    const res = await runCmd(command, worktreePath, timeoutMs, null, logPath);
    // Not a measurement of the base branch: the command did not start, hung, or was killed.
    if (res.startFailed || res.timedOut || res.signal) {
      const why = res.timedOut ? `timed out after ${timeoutMs / 60000} minutes`
        : res.signal ? `was killed (${res.signal})` : 'could not start';
      throw new StageFailure({
        failureClass: 'environment',
        cause: `command ${why} on ${repo.baseBranch} (${repo.key}): ${command}`,
        output: resultOutput(res),
        logPath,
      });
    }
    const result = { ok: !!res.ok, sha, output: resultOutput(res), logPath, cached: false };
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, JSON.stringify({ ok: result.ok, output: result.output, logPath }), 'utf8');
    return result;
  } finally {
    // A cleanup failure (for example a file lock) never replaces the result or the error.
    try { gh.removeWorktree(repo.repoPath, worktreePath); } catch (_) { /* swallowed */ }
  }
}

module.exports = { baseSha, getBaseResult };

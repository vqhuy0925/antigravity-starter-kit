'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');
const { formatCommandError } = require('./failure');

/**
 * Git + GitHub (`gh`) CLI wrapper with injectable execFn for testing.
 */
function defaultExec(bin, args, opts = {}) {
  const res = spawnSync(bin, args, {
    cwd: opts.cwd,
    encoding: 'utf8',
    env: opts.env ? { ...process.env, ...opts.env } : process.env,
    maxBuffer: 20 * 1024 * 1024,
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
  };
}

class GitHubClient {
  constructor({ gitBin = 'git', ghBin = 'gh', execFn = defaultExec } = {}) {
    this.gitBin = gitBin;
    this.ghBin = ghBin;
    this.execFn = execFn;
  }

  git(args, cwd, env = null) {
    const res = this.execFn(this.gitBin, args, { cwd, env });
    if (res.status !== 0) {
      throw new Error(formatCommandError(this.gitBin, args, res));
    }
    return res.stdout.trim();
  }

  gh(args, cwd) {
    const res = this.execFn(this.ghBin, args, { cwd });
    if (res.status !== 0) {
      throw new Error(formatCommandError(this.ghBin, args, res));
    }
    return res.stdout.trim();
  }

  /** Create or reset a worktree for a branch from origin/<baseBranch>. */
  createWorktree({ repoPath, worktreePath, branchName, baseBranch, fromOrigin = true }) {
    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
    if (fs.existsSync(worktreePath)) {
      this.execFn(this.gitBin, ['worktree', 'remove', '--force', worktreePath], { cwd: repoPath });
    }
    this.git(['fetch', 'origin', '--prune'], repoPath);

    const remoteCheck = this.execFn(this.gitBin, ['ls-remote', '--heads', 'origin', branchName], { cwd: repoPath });
    if (remoteCheck.status === 0 && remoteCheck.stdout.trim()) {
      this.git(['worktree', 'add', '-B', branchName, worktreePath, `origin/${branchName}`], repoPath);
    } else if (fromOrigin) {
      this.git(['worktree', 'add', '-B', branchName, worktreePath, `origin/${baseBranch}`], repoPath);
    } else {
      this.git(['worktree', 'add', '-B', branchName, worktreePath, baseBranch], repoPath);
    }
    return worktreePath;
  }

  removeWorktree(repoPath, worktreePath) {
    if (!fs.existsSync(worktreePath)) return;
    this.execFn(this.gitBin, ['worktree', 'remove', '--force', worktreePath], { cwd: repoPath });
  }

  pushBranch(worktreePath, branchName) {
    this.git(['push', '-u', 'origin', branchName], worktreePath);
  }

  /** Return changed files relative to worktree root (staged + unstaged + individual untracked files). */
  getChangedFiles(worktreePath) {
    const res = this.execFn(this.gitBin, ['status', '--porcelain', '-uall'], { cwd: worktreePath });
    if (res.status !== 0) {
      throw new Error(formatCommandError(this.gitBin, ['status', '--porcelain', '-uall'], res));
    }
    const raw = (res.stdout || '').replace(/\r?\n$/, '');
    if (!raw) return [];
    return raw
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const entry = line.slice(3).trim();
        const renamed = entry.includes(' -> ') ? entry.split(' -> ').pop() : entry;
        return renamed.replace(/^"(.*)"$/, '$1');
      });
  }

  /** Create a PR if none exists for branchName, or return existing PR URL. */
  ensurePullRequest({ worktreePath, branchName, baseBranch, title, body, labels = [] }) {
    const existingRaw = this.execFn(
      this.ghBin,
      ['pr', 'list', '--head', branchName, '--base', baseBranch, '--json', 'number,url,state', '--state', 'open'],
      { cwd: worktreePath }
    );
    if (existingRaw.status === 0 && existingRaw.stdout.trim()) {
      const parsed = JSON.parse(existingRaw.stdout);
      if (parsed.length > 0) return parsed[0];
    }

    const bodyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-pr-')), 'body.md');
    fs.writeFileSync(bodyFile, body, 'utf8');
    try {
      const baseArgs = ['pr', 'create', '--base', baseBranch, '--head', branchName, '--title', title, '--body-file', bodyFile];
      const args = [...baseArgs];
      for (const label of labels) {
        // Best-effort ensure label exists in repo; ignore failure (e.g. read-only token)
        this.execFn(this.ghBin, ['label', 'create', label, '--force'], { cwd: worktreePath });
        args.push('--label', label);
      }
      try {
        const url = this.gh(args, worktreePath);
        return { url, number: null, state: 'OPEN' };
      } catch (err) {
        if (labels.length > 0 && /could not add label/i.test(String(err.message || err))) {
          const url = this.gh(baseArgs, worktreePath);
          return { url, number: null, state: 'OPEN' };
        }
        throw err;
      }
    } finally {
      fs.rmSync(path.dirname(bodyFile), { recursive: true, force: true });
    }
  }

  /** State of the newest PR for a branch: 'OPEN' | 'MERGED' | 'CLOSED' | null. */
  getPullRequestState({ cwd, branchName, baseBranch }) {
    const out = this.gh(
      ['pr', 'list', '--head', branchName, '--base', baseBranch, '--state', 'all', '--json', 'state,number,url', '--limit', '1'],
      cwd
    );
    if (!out) return null;
    const parsed = JSON.parse(out);
    return parsed.length > 0 ? parsed[0].state : null;
  }

  addPrLabels(cwd, prRef, labels = []) {
    if (!labels.length) return;
    this.gh(['pr', 'edit', String(prRef), '--add-label', labels.join(',')], cwd);
  }

  commentOnPr(cwd, prRef, body) {
    this.gh(['pr', 'comment', String(prRef), '--body', body], cwd);
  }

  mergePrAtCommit(cwd, prRef, expectedSha) {
    this.gh(['pr', 'merge', String(prRef), '--squash', '--match-head-commit', expectedSha], cwd);
  }
}

module.exports = {
  GitHubClient,
  defaultExec,
};

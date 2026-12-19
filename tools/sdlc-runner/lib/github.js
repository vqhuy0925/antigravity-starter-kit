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

    this.git(['worktree', 'prune'], repoPath);

    const remoteCheck = this.execFn(this.gitBin, ['ls-remote', '--heads', 'origin', branchName], { cwd: repoPath });
    const remoteExists = remoteCheck.status === 0 && Boolean(remoteCheck.stdout.trim());
    const ok = (args) => this.execFn(this.gitBin, args, { cwd: repoPath }).status === 0;
    const localExists = ok(['rev-parse', '--verify', '--quiet', `refs/heads/${branchName}`]);
    // Unpushed checkpoints must survive: reuse the local branch unless it is strictly behind the remote
    // (an ancestor of it, not equal). A diverged branch is kept too, never reset.
    const localBehindRemote = localExists && remoteExists
      && ok(['merge-base', '--is-ancestor', `refs/heads/${branchName}`, `origin/${branchName}`])
      && !ok(['merge-base', '--is-ancestor', `origin/${branchName}`, `refs/heads/${branchName}`]);

    if (localExists && !localBehindRemote) {
      this.git(['worktree', 'add', worktreePath, branchName], repoPath);
    } else if (remoteExists) {
      this.git(['worktree', 'add', '-B', branchName, worktreePath, `origin/${branchName}`], repoPath);
    } else if (fromOrigin) {
      this.git(['worktree', 'add', '-B', branchName, worktreePath, `origin/${baseBranch}`], repoPath);
    } else {
      this.git(['worktree', 'add', '-B', branchName, worktreePath, baseBranch], repoPath);
    }
    return worktreePath;
  }

  /** A worktree at `ref` with no branch. An old one at the same path (a crashed run) is removed first. */
  createDetachedWorktree({ repoPath, worktreePath, ref }) {
    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
    if (fs.existsSync(worktreePath)) {
      this.execFn(this.gitBin, ['worktree', 'remove', '--force', worktreePath], { cwd: repoPath });
    }
    this.git(['worktree', 'prune'], repoPath);
    this.git(['worktree', 'add', '--detach', worktreePath, ref], repoPath);
    return worktreePath;
  }

  removeWorktree(repoPath, worktreePath) {
    if (!fs.existsSync(worktreePath)) return;
    this.execFn(this.gitBin, ['worktree', 'remove', '--force', worktreePath], { cwd: repoPath });
  }

  pushBranch(worktreePath, branchName) {
    this.git(['push', '-u', 'origin', branchName], worktreePath);
  }

  /**
   * Return changed files relative to worktree root (staged + unstaged + individual untracked files).
   * Uses NUL-separated output, so paths come back as they are on disk (no quotes, no octal escapes).
   */
  getChangedFiles(worktreePath) {
    const args = ['status', '--porcelain=v1', '-z', '-uall'];
    const res = this.execFn(this.gitBin, args, { cwd: worktreePath });
    if (res.status !== 0) {
      throw new Error(formatCommandError(this.gitBin, args, res));
    }
    const entries = (res.stdout || '').split('\0');
    const files = [];
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry) continue;
      files.push(entry.slice(3));
      // For a rename or copy the next entry is the old name: skip it.
      if (entry[0] === 'R' || entry[0] === 'C' || entry[1] === 'R' || entry[1] === 'C') i++;
    }
    return files;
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

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { commitWithAiIdentity } = require('./rails');

const SEP = '\u0000';

function isRunnerFile(file) {
  const norm = file.replace(/\\/g, '/');
  return norm === '.define' || norm.startsWith('.define/');
}

function hashFile(wtPath, file) {
  const full = path.join(wtPath, file);
  try {
    if (!fs.statSync(full).isFile()) return 'absent';
    return crypto.createHash('sha1').update(fs.readFileSync(full)).digest('hex');
  } catch {
    return 'absent';
  }
}

/** Dirty or untracked files of one worktree, outside .define/, with their content hash. */
function dirtyState(gh, wt) {
  const state = new Map();
  for (const file of gh.getChangedFiles(wt.wtPath)) {
    if (isRunnerFile(file)) continue;
    state.set(file, hashFile(wt.wtPath, file));
  }
  return state;
}

/** Map "<repoKey>\0<path>" -> sha1 of content or 'absent', for every dirty file. */
function takeSnapshot(gh, worktrees) {
  const snapshot = new Map();
  for (const wt of worktrees) {
    for (const [file, hash] of dirtyState(gh, wt)) snapshot.set(`${wt.key}${SEP}${file}`, hash);
  }
  return snapshot;
}

/** Files that differ from the snapshot, per repo key. */
function changedSince(gh, worktrees, snapshot) {
  const result = {};
  for (const wt of worktrees) {
    const current = dirtyState(gh, wt);
    const changed = [];
    for (const [file, hash] of current) {
      if (snapshot.get(`${wt.key}${SEP}${file}`) !== hash) changed.push(file);
    }
    const prefix = `${wt.key}${SEP}`;
    for (const key of snapshot.keys()) {
      if (!key.startsWith(prefix)) continue;
      const file = key.slice(prefix.length);
      // Dirty at the snapshot, clean or gone now.
      if (!current.has(file)) changed.push(file);
    }
    result[wt.key] = changed;
  }
  return result;
}

/** Put tracked paths back to HEAD and delete untracked ones (never outside the worktree). */
function restoreChanges(gh, wt, paths) {
  const root = path.resolve(wt.wtPath);
  const restored = [];
  for (const file of paths) {
    const full = path.resolve(root, file);
    if (full === root || !full.startsWith(root + path.sep)) continue;
    const tracked = gh.git(['--literal-pathspecs', 'ls-files', '--', file], wt.wtPath);
    if (tracked) {
      gh.git(['--literal-pathspecs', 'checkout', 'HEAD', '--', file], wt.wtPath);
      restored.push(file);
      continue;
    }
    if (!fs.existsSync(full)) continue;
    fs.rmSync(full, { recursive: true, force: true });
    restored.push(file);
  }
  return restored;
}

/** Commit only the named paths as AI Agent. Returns the short sha, or null when nothing was staged. */
function commitPaths({ gh, wt, paths, message, model, harnessVersion, runBy, cli }) {
  if (!paths || paths.length === 0) return null;
  // Unstages anything staged before, so the commit holds only the named paths.
  gh.git(['reset', '-q'], wt.wtPath);
  // A path neither on disk nor tracked (an untracked file deleted again) would make add fail.
  const known = paths.filter(
    (p) => fs.existsSync(path.resolve(wt.wtPath, p)) || gh.git(['--literal-pathspecs', 'ls-files', '--', p], wt.wtPath)
  );
  if (known.length === 0) return null;
  gh.git(['--literal-pathspecs', 'add', '-A', '--', ...known], wt.wtPath);
  const staged = gh.git(['diff', '--cached', '--name-only'], wt.wtPath);
  if (!staged) return null;
  commitWithAiIdentity({ ghClient: gh, worktreePath: wt.wtPath, message, model, harnessVersion, runBy, cli });
  return gh.git(['rev-parse', '--short', 'HEAD'], wt.wtPath);
}

module.exports = { takeSnapshot, changedSince, restoreChanges, commitPaths };

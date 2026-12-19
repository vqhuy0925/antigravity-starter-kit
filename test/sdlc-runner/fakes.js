'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-runner-test-'));
}

const GIT_ID = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'core.autocrlf=false'];

function git(args, cwd) {
  const res = spawnSync('git', [...GIT_ID, ...args], { cwd, encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout;
}

/** A bare origin and a clone with one pushed commit. */
function makeGitFixture({ files = { 'README.md': 'x\n' }, baseBranch = 'main' } = {}) {
  const root = makeTempDir();
  const originPath = path.join(root, 'origin.git');
  const repoPath = path.join(root, 'repo');
  fs.mkdirSync(originPath);
  git(['init', '--bare', '-b', baseBranch], originPath);
  fs.mkdirSync(repoPath);
  git(['init', '-b', baseBranch], repoPath);
  git(['remote', 'add', 'origin', originPath], repoPath);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(repoPath, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  git(['add', '-A'], repoPath);
  git(['commit', '-m', 'initial'], repoPath);
  git(['push', '-u', 'origin', baseBranch], repoPath);
  return { originPath, repoPath };
}

const TRELLO_METHODS = [
  'claimCard', 'releaseClaim', 'addLabelToCard', 'removeLabelFromCard', 'addComment',
  'moveCardToList', 'getCardComments', 'getCardsInList', 'createCard', 'uploadAttachment',
];

/** Records every call into `.calls` as [method, ...args]. `getCardComments` returns `.comments` (newest first). */
function fakeTrello() {
  const trello = { calls: [], comments: [], _failures: {} };
  trello.failNext = (method, error) => {
    trello._failures[method] = error;
  };
  for (const method of TRELLO_METHODS) {
    trello[method] = async (...args) => {
      trello.calls.push([method, ...args]);
      const failure = trello._failures[method];
      if (failure) {
        delete trello._failures[method];
        throw failure;
      }
      if (method === 'claimCard') return true;
      if (method === 'getCardComments') return trello.comments;
      if (method === 'getCardsInList') return [];
      return undefined;
    };
  }
  return trello;
}

/** `script` entries are async ({ stage, worktreePath, promptOverride }) => ({ exitCode, timedOut }). */
function fakeAgent(script = []) {
  const calls = [];
  return {
    calls,
    async runStage(args) {
      const n = calls.length;
      calls.push(args);
      if (n < script.length) return script[n](args);
      return { exitCode: 0, timedOut: false };
    },
  };
}

module.exports = { makeTempDir, makeGitFixture, fakeTrello, fakeAgent, git };

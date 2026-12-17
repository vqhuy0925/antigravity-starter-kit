'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { formatCommandError, tailOutput, formatFailureComment, StageFailure, FAILURE_CLASSES } = require('../../tools/sdlc-runner/lib/failure');
const { appendCardEvent, readCardEvents } = require('../../tools/sdlc-runner/lib/events');
const { GitHubClient } = require('../../tools/sdlc-runner/lib/github');

test('formatCommandError shows stderr and hides the arguments', () => {
  const msg = formatCommandError('gh', ['pr', 'create', '--title', 'T', '--body', 'SECRET BODY'], { status: 1, stdout: '', stderr: 'pull request create failed: No commits between main and x\n' });
  assert.strictEqual(msg, 'gh pr failed (exit 1): pull request create failed: No commits between main and x');
  assert.ok(!msg.includes('SECRET BODY'));
});

test('formatCommandError falls back to stdout when stderr is empty', () => {
  assert.match(formatCommandError('git', ['merge', 'x'], { status: 1, stdout: 'CONFLICT (content)', stderr: '' }), /CONFLICT/);
});

test('tailOutput keeps the last 40 lines and at most 3000 characters', () => {
  const t = tailOutput(Array.from({ length: 100 }, (_, i) => `line${i}`).join('\n'));
  assert.strictEqual(t.split('\n').length, 40);
  assert.match(t, /line99$/);
  assert.ok(tailOutput('y'.repeat(10000)).length <= 3000);
});

test('formatFailureComment names the branch only when the work was pushed', () => {
  const c = formatFailureComment({ stage: 'learn', idShort: 9, failureClass: 'agent', cause: 'x', rounds: 0, branchName: 'harness/9-x', sha: 'abc1234', pushed: false });
  assert.ok(c.includes('Tried: 0 repair round(s)'), c);
  assert.ok(!c.includes('work kept'), c);
});

test('formatFailureComment has heading, cause, tried, next, tail and log', () => {
  const c = formatFailureComment({ stage: 'build', idShort: 173, failureClass: 'story-red', cause: 'check in acme-backend, exit 1', rounds: 2, branchName: 'sdlc/173-x', sha: 'abc1234', next: 'Read the log, fix or remove the label to retry.', output: 'boom', logPath: '/l/x.log' });
  assert.ok(c.startsWith('**AI Agent — Build failed (#173): story-red**'));
  for (const s of ['Cause: check in acme-backend, exit 1', 'Tried: 2 repair round(s); work kept on `sdlc/173-x` (abc1234)', 'Next: Read the log', 'boom', 'Log: /l/x.log']) assert.ok(c.includes(s), s);
});

test('StageFailure carries class, cause, output, log and next', () => {
  const f = new StageFailure({ failureClass: 'environment', cause: 'gh missing', output: 'o', logPath: '/l', next: 'install' });
  assert.ok(f instanceof Error);
  assert.ok(FAILURE_CLASSES.includes(f.failureClass));
  assert.strictEqual(f.message, 'gh missing');
  assert.strictEqual(f.next, 'install');
});

test('ensurePullRequest passes the body by file', () => {
  const calls = [];
  let fileBody = null;
  let fileUsed = null;
  const execFn = (bin, args) => {
    calls.push(args);
    if (args[0] === 'pr' && args[1] === 'list') return { status: 0, stdout: '[]', stderr: '' };
    if (args[0] === 'pr' && args[1] === 'create') {
      fileUsed = args[args.indexOf('--body-file') + 1];
      fileBody = fs.readFileSync(fileUsed, 'utf8');
      return { status: 0, stdout: 'https://x/pr/1\n', stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  const gh = new GitHubClient({ execFn });
  const pr = gh.ensurePullRequest({ worktreePath: '.', branchName: 'b', baseBranch: 'main', title: 'T', body: 'Body with "quotes"\nand lines', labels: ['ai'] });
  const create = calls.find((a) => a[0] === 'pr' && a[1] === 'create');
  assert.strictEqual(pr.url, 'https://x/pr/1');
  assert.ok(create.includes('--body-file'));
  assert.ok(!create.includes('--body'));
  assert.strictEqual(fileBody, 'Body with "quotes"\nand lines');
  assert.ok(!fs.existsSync(fileUsed));
});

test('ensurePullRequest retries without labels and still uses --body-file', () => {
  const creates = [];
  const execFn = (bin, args) => {
    if (args[0] === 'pr' && args[1] === 'list') return { status: 0, stdout: '[]', stderr: '' };
    if (args[0] === 'pr' && args[1] === 'create') {
      creates.push(args);
      if (args.includes('--label')) return { status: 1, stdout: '', stderr: 'could not add label: nope' };
      return { status: 0, stdout: 'https://x/pr/2', stderr: '' };
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  const pr = new GitHubClient({ execFn }).ensurePullRequest({ worktreePath: '.', branchName: 'b', baseBranch: 'main', title: 'T', body: 'B', labels: ['ai'] });
  assert.strictEqual(pr.url, 'https://x/pr/2');
  assert.strictEqual(creates.length, 2);
  assert.ok(creates[1].includes('--body-file') && !creates[1].includes('--label'));
});

test('getPullRequestState returns OPEN, MERGED and null', () => {
  const mk = (stdout) => new GitHubClient({ execFn: () => ({ status: 0, stdout, stderr: '' }) });
  const q = { cwd: '.', branchName: 'b', baseBranch: 'main' };
  assert.strictEqual(mk('[{"state":"OPEN","number":1,"url":"u"}]').getPullRequestState(q), 'OPEN');
  assert.strictEqual(mk('[{"state":"MERGED","number":1,"url":"u"}]').getPullRequestState(q), 'MERGED');
  assert.strictEqual(mk('[]').getPullRequestState(q), null);
});

test('git errors use the readable command error', () => {
  const gh = new GitHubClient({ execFn: () => ({ status: 128, stdout: '', stderr: 'fatal: nope\n' }) });
  assert.throws(() => gh.git(['push', '--force', 'SECRET'], '.'), (e) => e.message === 'git push failed (exit 128): fatal: nope');
});

test('card events append and read back in order', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-'));
  try {
    assert.deepStrictEqual(readCardEvents(dir, 7), []);
    appendCardEvent(dir, 7, { name: 'a' });
    appendCardEvent(dir, 7, { name: 'b' });
    const ev = readCardEvents(dir, 7);
    assert.deepStrictEqual(ev.map((e) => e.name), ['a', 'b']);
    assert.ok(ev.every((e) => !Number.isNaN(Date.parse(e.at))));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('formatCommandError skips -c options and their values', () => {
  assert.strictEqual(
    formatCommandError('git', ['-c', 'user.name=X', '-c', 'user.email=Y', 'commit', '-m', 'm'], { status: 1, stdout: '', stderr: 'nothing to commit' }),
    'git commit failed (exit 1): nothing to commit'
  );
});

test('formatCommandError skips -C and its path', () => {
  assert.strictEqual(
    formatCommandError('git', ['-C', '/some/path', 'push'], { status: 1, stdout: '', stderr: 'rejected' }),
    'git push failed (exit 1): rejected'
  );
});

test('formatCommandError without a subcommand names only the binary', () => {
  assert.strictEqual(formatCommandError('git', ['--version'], { status: 2, stdout: '', stderr: 'x' }), 'git failed (exit 2): x');
});

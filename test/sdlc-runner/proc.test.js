'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { runCommand } = require('../../tools/sdlc-runner/lib/proc');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sdlc-proc-test-'));
}

test('runCommand returns exit code, output tail and writes the full log', async () => {
  const dir = makeTempDir(); const logPath = path.join(dir, 'a.log');
  const res = await runCommand({ command: `node -e "console.log('out');console.error('err');process.exit(3)"`, cwd: dir, timeoutMs: 20000, logPath });
  assert.strictEqual(res.ok, false); assert.strictEqual(res.exitCode, 3); assert.strictEqual(res.timedOut, false);
  assert.match(res.stdout, /out/); assert.match(res.stderr, /err/);
  const log = fs.readFileSync(logPath, 'utf8'); assert.match(log, /out/); assert.match(log, /err/);
});

test('runCommand keeps only a tail in memory but the whole output on disk', async () => {
  const dir = makeTempDir(); const logPath = path.join(dir, 'big.log');
  const res = await runCommand({ command: `node -e "process.stdout.write('x'.repeat(1024*1024));console.log('END')"`, cwd: dir, timeoutMs: 20000, logPath });
  assert.ok(res.stdout.length <= 200 * 1024); assert.match(res.stdout, /END/);
  assert.ok(fs.statSync(logPath).size >= 1024 * 1024);
});

test('runCommand kills the whole process tree on timeout', async () => {
  const dir = makeTempDir(); const pidFile = path.join(dir, 'child.pid');
  fs.writeFileSync(path.join(dir, 'parent.js'),
    `const c=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});require('fs').writeFileSync(${JSON.stringify(pidFile)},String(c.pid));setInterval(()=>{},1000);`);
  const res = await runCommand({ command: 'node parent.js', cwd: dir, timeoutMs: 1500 });
  assert.strictEqual(res.timedOut, true); assert.strictEqual(res.ok, false);
  const childPid = Number(fs.readFileSync(pidFile, 'utf8'));
  await new Promise((r) => setTimeout(r, 500));
  assert.throws(() => process.kill(childPid, 0)); // grandchild is gone
});

test('runCommand flags a command that cannot start', async () => {
  const res = await runCommand({ command: 'definitely-not-a-binary-xyz', cwd: makeTempDir(), timeoutMs: 10000 });
  assert.strictEqual(res.ok, false); assert.strictEqual(res.startFailed, true);
});

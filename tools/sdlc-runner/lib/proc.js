'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

/** Most output kept in memory per stream; the full output goes to the log file. */
const TAIL_BYTES = 200 * 1024;
/** cmd.exe reports a missing binary as exit 1 with this text on stderr. */
const CMD_NOT_FOUND = /is not recognized as an internal or external command/i;
/** How long to wait for the pipes to close after the tree was killed. */
const KILL_GRACE_MS = 3000;

/** Quote a single argument for Windows `cmd.exe` when spawning `.cmd`/`.bat` shims. */
function quoteCmdArg(arg) {
  const str = String(arg);
  if (!/[\s"&|<>^()]/.test(str)) return str;
  return `"${str.replace(/"/g, '\\"')}"`;
}

/**
 * On Windows, resolve `.exe` directly so `spawn(..., { shell: false })` preserves argv safely.
 * Fall back to `shell: true` with quoted args only for `.cmd`/`.bat` shims.
 */
function resolveSpawnTarget(bin, args) {
  if (process.platform !== 'win32') {
    return { command: bin, args, useShell: false };
  }
  let resolved = bin;
  if (!/[\\/]/.test(bin) && !/\.(exe|cmd|bat)$/i.test(bin)) {
    const where = spawnSync('where.exe', [bin], { encoding: 'utf8' });
    if (where.status === 0 && where.stdout.trim()) {
      const candidates = where.stdout.trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      resolved = candidates.find((c) => /\.exe$/i.test(c))
        || candidates.find((c) => /\.(cmd|bat)$/i.test(c))
        || bin;
    }
  }
  const useShell = !/\.exe$/i.test(resolved);
  if (!useShell) {
    return { command: resolved, args, useShell: false };
  }
  return {
    command: quoteCmdArg(resolved),
    args: args.map(quoteCmdArg),
    useShell: true,
  };
}

/** Kill a process and all its descendants. */
function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true });
    } else {
      process.kill(-pid, 'SIGKILL');
    }
  } catch {
    // Already gone.
  }
}

function appendTail(tail, str) {
  const next = tail + str;
  return next.length > TAIL_BYTES ? next.slice(-TAIL_BYTES) : next;
}

/**
 * Run one command asynchronously. Everything it prints goes to `logPath` (when given);
 * only the last TAIL_BYTES of each stream stay in memory. On timeout the whole process tree is killed.
 * `args === null` runs `command` as a shell line; otherwise `command` is a binary spawned with `args`.
 */
function runCommand({ command, args = null, cwd, env = null, timeoutMs, logPath = null, onData = null }) {
  return new Promise((resolve) => {
    let logStream = null;
    if (logPath) {
      fs.mkdirSync(path.dirname(logPath), { recursive: true });
      logStream = fs.createWriteStream(logPath, { flags: 'w' });
    }

    let spawnCommand = command;
    let spawnArgs = [];
    let useShell = true;
    if (args !== null) {
      const target = resolveSpawnTarget(command, args);
      spawnCommand = target.command;
      spawnArgs = target.args;
      useShell = target.useShell;
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let spawnError = false;
    let settled = false;
    let timer = null;
    let graceTimer = null;

    const finish = (code, signal = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      const exitCode = code ?? 1;
      const startFailed = spawnError || exitCode === 127 || exitCode === 9009
        || (process.platform === 'win32' && exitCode === 1 && CMD_NOT_FOUND.test(stderr));
      const done = () => resolve({
        ok: exitCode === 0 && !timedOut && !spawnError,
        exitCode,
        timedOut,
        signal: signal || null,
        startFailed,
        stdout,
        stderr,
        logPath,
      });
      if (logStream) logStream.end(done); else done();
    };

    let child;
    try {
      child = spawn(spawnCommand, spawnArgs, {
        cwd,
        env: env ? { ...process.env, ...env } : { ...process.env },
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: useShell,
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (err) {
      spawnError = true;
      stderr = err.message;
      if (logStream) logStream.write(`${err.message}\n`);
      finish(1);
      return;
    }

    const handle = (name) => (chunk) => {
      const str = chunk.toString('utf8');
      if (name === 'stdout') stdout = appendTail(stdout, str); else stderr = appendTail(stderr, str);
      if (logStream) logStream.write(str);
      if (onData) {
        try { onData(str, name); } catch { /* a listener must not break the run */ }
      }
    };
    child.stdout.on('data', handle('stdout'));
    child.stderr.on('data', handle('stderr'));

    child.on('error', (err) => {
      spawnError = true;
      stderr = appendTail(stderr, err.message);
      if (logStream) logStream.write(`${err.message}\n`);
      finish(1);
    });
    child.on('close', (code, signal) => finish(code, signal));

    if (timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        killTree(child.pid);
        graceTimer = setTimeout(() => finish(null), KILL_GRACE_MS);
      }, timeoutMs);
    }
  });
}

module.exports = { TAIL_BYTES, runCommand, killTree, quoteCmdArg, resolveSpawnTarget };

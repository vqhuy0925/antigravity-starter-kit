'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { getStageModel } = require('./config');

const STAGE_PROMPTS = {
  define: 'Follow .define/skill/SKILL.md for the Trello card in .define/card.json and context in .define/context.json.',
  design: 'Follow .define/skill/SKILL.md for the Trello card in .define/card.json and answers in .define/notes.json.',
  'build-plan': 'Follow .define/skill/SKILL.md to plan the feature described in .define/context.json.',
  build: 'Follow .define/skill/SKILL.md to build the feature described in .define/context.json along its agreed plan.',
  review: 'Follow .define/skill/SKILL.md to review the change described in .define/context.json.',
  fix: 'Follow .define/skill/FIX.md to fix the findings in .define/review.json.',
  route: 'Follow .define/skill/ROUTE.md as the reviewer for the aspect named in .define/route-context.json.',
  deploy: 'Follow .define/skill/SKILL.md to write release notes and judge the risk of the staging release in .define/context.json.',
  operate: 'Follow .define/skill/SKILL.md to diagnose the finding in .define/card.json (comments in .define/notes.json) without modifying source code.',
  learn: 'Follow .define/skill/SKILL.md to learn from the completed/failed card in .define/card.json (context in .define/context.json).',
};

/**
 * Copy a stage skill directory into `<worktree>/.define/skill/` and write `.define/*.json` inputs.
 */
function prepareStageWorkspace({ worktreePath, skillDir, files = {} }) {
  const defineDir = path.join(worktreePath, '.define');
  const targetSkillDir = path.join(defineDir, 'skill');
  fs.mkdirSync(targetSkillDir, { recursive: true });

  if (skillDir && fs.existsSync(skillDir)) {
    fs.cpSync(skillDir, targetSkillDir, { recursive: true });
  }

  for (const [name, content] of Object.entries(files)) {
    if (content === undefined) continue;
    const outPath = path.join(defineDir, name);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const serialized = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
    fs.writeFileSync(outPath, serialized, 'utf8');
  }
  return defineDir;
}

/**
 * Build CLI arguments for Antigravity CLI (`agy`) or legacy Gemini CLI (`gemini`).
 */
function buildCliArgs({ cli = 'agy', prompt, model = null }) {
  const args = ['-p', prompt];
  if (model) {
    args.push('--model', model);
  }
  args.push('--output-format', 'stream-json');
  if (cli === 'gemini') {
    args.push('--yolo');
  } else {
    args.push('--dangerously-skip-permissions');
  }
  return args;
}

/**
 * Extract the final assistant text from an `agy` or `gemini` stream-json JSONL output.
 */
function parseGeminiStreamOutput(rawOutput) {
  const lines = String(rawOutput || '').split(/\r?\n/).filter((l) => l.trim());
  let lastText = '';
  for (const line of lines) {
    try {
      const evt = JSON.parse(line);
      if (evt.type === 'message' && evt.role === 'assistant' && evt.content) {
        lastText = typeof evt.content === 'string' ? evt.content : JSON.stringify(evt.content);
      } else if (evt.event === 'result' && evt.result && typeof evt.result.response === 'string' && evt.result.response) {
        lastText = evt.result.response;
      } else if (typeof evt.response === 'string' && evt.response) {
        lastText = evt.response;
      } else if (typeof evt.text === 'string' && evt.text) {
        lastText = evt.text;
      }
    } catch {
      // Non-JSON log lines are preserved in the log file, ignored for text extraction.
    }
  }
  return lastText.trim();
}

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

/**
 * Run Antigravity CLI (`agy`) or Gemini CLI (`gemini`) in headless `-p` mode inside a worktree.
 */
function defaultSpawnGemini({ bin, args, cwd, timeoutMs, logPath }) {
  return new Promise((resolve) => {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const logStream = fs.createWriteStream(logPath, { flags: 'w' });
    const target = resolveSpawnTarget(bin, args);
    const child = spawn(target.command, target.args, {
      cwd,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: target.useShell,
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      stdout += str;
      logStream.write(str);
    });
    child.stderr.on('data', (chunk) => {
      const str = chunk.toString('utf8');
      stderr += str;
      logStream.write(str);
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      stderr += err.message;
      logStream.write(`${err.message}\n`);
      logStream.end();
      resolve({
        exitCode: 1,
        timedOut,
        stdout,
        stderr,
        logPath,
        finalText: '',
      });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      logStream.end();
      resolve({
        exitCode: code ?? 1,
        timedOut,
        stdout,
        stderr,
        logPath,
        finalText: parseGeminiStreamOutput(stdout),
      });
    });
  });
}

class GeminiRunner {
  constructor({ config, spawnFn = defaultSpawnGemini } = {}) {
    this.config = config;
    this.spawnFn = spawnFn;
  }

  async runStage({ stage, worktreePath, cardId = 'manual', promptOverride = null, timeoutMinutes = null }) {
    const cli = this.config.cli || 'agy';
    const bin = this.config.cliBin || (cli === 'gemini' ? (this.config.geminiBin || 'gemini') : (this.config.agyBin || 'agy'));
    const model = getStageModel(this.config, stage);
    const prompt = promptOverride || STAGE_PROMPTS[stage] || STAGE_PROMPTS.define;
    const args = buildCliArgs({ cli, prompt, model });
    const minutes = timeoutMinutes || (stage === 'build' ? this.config.buildTimeoutMinutes : this.config.stageTimeoutMinutes);
    const timeoutMs = minutes * 60 * 1000;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const logPath = path.join(this.config.logDir, 'runs', `${cardId}-${stage}-${stamp}.jsonl`);

    return this.spawnFn({
      bin,
      args,
      cwd: worktreePath,
      timeoutMs,
      logPath,
      model,
      cli,
    });
  }
}

module.exports = {
  STAGE_PROMPTS,
  GeminiRunner,
  AgentRunner: GeminiRunner,
  buildCliArgs,
  quoteCmdArg,
  resolveSpawnTarget,
  prepareStageWorkspace,
  parseGeminiStreamOutput,
  defaultSpawnGemini,
};

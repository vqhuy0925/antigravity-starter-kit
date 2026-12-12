'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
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
 * Extract the final assistant text from a Gemini CLI stream-json JSONL output.
 */
function parseGeminiStreamOutput(rawOutput) {
  const lines = String(rawOutput || '').split(/\r?\n/).filter((l) => l.trim());
  let lastText = '';
  for (const line of lines) {
    try {
      const evt = JSON.parse(line);
      if (evt.type === 'message' && evt.role === 'assistant' && evt.content) {
        lastText = typeof evt.content === 'string' ? evt.content : JSON.stringify(evt.content);
      } else if (evt.type === 'result' && evt.response) {
        lastText = String(evt.response);
      } else if (typeof evt.text === 'string') {
        lastText = evt.text;
      }
    } catch {
      // Non-JSON log lines are preserved in the log file, ignored for text extraction.
    }
  }
  return lastText.trim();
}

/**
 * Run Gemini CLI in headless `-p` mode inside a worktree.
 */
function defaultSpawnGemini({ bin, args, cwd, timeoutMs, logPath }) {
  return new Promise((resolve) => {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const logStream = fs.createWriteStream(logPath, { flags: 'w' });
    const child = spawn(bin, args, {
      cwd,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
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
    const model = getStageModel(this.config, stage);
    const prompt = promptOverride || STAGE_PROMPTS[stage] || STAGE_PROMPTS.define;
    const args = ['-p', prompt, '--model', model, '--output-format', 'stream-json', '--yolo'];
    const minutes = timeoutMinutes || (stage === 'build' ? this.config.buildTimeoutMinutes : this.config.stageTimeoutMinutes);
    const timeoutMs = minutes * 60 * 1000;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const logPath = path.join(this.config.logDir, 'runs', `${cardId}-${stage}-${stamp}.jsonl`);

    return this.spawnFn({
      bin: this.config.geminiBin,
      args,
      cwd: worktreePath,
      timeoutMs,
      logPath,
      model,
    });
  }
}

module.exports = {
  STAGE_PROMPTS,
  GeminiRunner,
  prepareStageWorkspace,
  parseGeminiStreamOutput,
  defaultSpawnGemini,
};

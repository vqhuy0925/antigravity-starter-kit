'use strict';

const fs = require('fs');
const path = require('path');
const { runCommand, quoteCmdArg, resolveSpawnTarget } = require('./proc');
const { getStageModel } = require('./config');

const STAGE_PROMPTS = {
  define: 'Follow .define/skill/SKILL.md for the Trello card in .define/card.json and context in .define/context.json.',
  design: 'Follow .define/skill/SKILL.md for the Trello card in .define/card.json and answers in .define/notes.json.',
  'spec-check': 'Follow .define/skill/CHECK.md to check the specification of the story named in .define/context.json. Report only; change no file but .define/check.json.',
  'build-plan': 'Follow .define/skill/SKILL.md to plan the feature described in .define/context.json. When .define/context.json has "answer": true, follow its section "When a person answered" instead of planning again.',
  answer: 'Follow .define/skill/ANSWER.md to record the answers in .define/notes.json to the open questions of the Verify stage.',
  build: 'Follow .define/skill/SKILL.md to build the feature described in .define/context.json along its agreed plan.',
  review: 'Follow .define/skill/SKILL.md to review the change described in .define/context.json.',
  fix: 'Follow .define/skill/FIX.md to fix the findings in .define/review.json.',
  repair: 'Follow .define/skill/SKILL.md to repair the failure described in .define/failure.md.',
  route: 'Follow .define/skill/ROUTE.md to evaluate all aspects named in .define/route-context.json and write .define/routes.json.',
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

/**
 * Run Antigravity CLI (`agy`) or Gemini CLI (`gemini`) in headless `-p` mode inside a worktree.
 */
async function defaultSpawnGemini({ bin, args, cwd, timeoutMs, logPath }) {
  const res = await runCommand({ command: bin, args, cwd, timeoutMs, logPath });
  // stdout is only a tail: parse the final text from the full log when there is one.
  let raw = res.stdout;
  if (logPath && fs.existsSync(logPath)) raw = fs.readFileSync(logPath, 'utf8');
  return {
    exitCode: res.exitCode,
    timedOut: res.timedOut,
    startFailed: res.startFailed,
    stdout: res.stdout,
    stderr: res.stderr,
    logPath,
    finalText: parseGeminiStreamOutput(raw),
  };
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

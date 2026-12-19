'use strict';

const FAILURE_CLASSES = ['environment', 'base-red', 'story-red', 'needs-human', 'agent', 'harness'];

class StageFailure extends Error {
  constructor({ failureClass, cause, output = '', logPath = null, next = null }) {
    super(cause);
    this.name = 'StageFailure';
    this.failureClass = failureClass;
    this.cause = cause;
    this.output = output;
    this.logPath = logPath;
    this.next = next;
  }
}

const VALUE_OPTIONS = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace']);

/** First argument that is neither an option nor the value of an option that takes a separate value. */
function findSubcommand(args) {
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (VALUE_OPTIONS.has(a)) { i++; continue; }
    if (!a.startsWith('-')) return a;
  }
  return undefined;
}

/** "<bin> <first non-flag arg> failed (exit <n>): <stderr, or stdout when stderr is empty>". Never prints other arguments. */
function formatCommandError(bin, args, res) {
  const sub = findSubcommand(args || []);
  const head = sub === undefined ? bin : `${bin} ${sub}`;
  const text = String((res.stderr || '').trim() ? res.stderr : res.stdout || '').trim();
  return `${head} failed (exit ${res.status}): ${text}`;
}

function tailOutput(text, maxLines = 40, maxChars = 3000) {
  const lines = String(text || '').split(/\r?\n/);
  let out = lines.slice(-maxLines).join('\n');
  if (out.length > maxChars) out = out.slice(out.length - maxChars);
  return out;
}

/** `pushed`: the work reached the branch on origin in this run; only then does the comment say it is kept there. */
function formatFailureComment({ stage, idShort, failureClass, cause, rounds, branchName, sha, next, output, logPath, pushed = true }) {
  const stageName = String(stage).charAt(0).toUpperCase() + String(stage).slice(1);
  const lines = [`**AI Agent — ${stageName} failed (#${idShort}): ${failureClass}**`, '', `Cause: ${cause}`];
  if (branchName) {
    const kept = pushed ? `; work kept on \`${branchName}\`${sha ? ` (${sha})` : ''}` : '';
    lines.push(`Tried: ${rounds || 0} repair round(s)${kept}`);
  }
  if (next) lines.push(`Next: ${next}`);
  const tail = tailOutput(output);
  if (tail.trim()) lines.push('', '```', tail, '```');
  if (logPath) lines.push('', `Log: ${logPath}`);
  return lines.join('\n');
}

module.exports = { FAILURE_CLASSES, StageFailure, formatCommandError, tailOutput, formatFailureComment };

'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

/** Create a URL-safe 1-3 word slug from a card title. */
function slugifyTitle(title) {
  const words = String(title || 'story')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 3);
  return words.join('-') || 'story';
}

function getStoryBranch(config, card) {
  const slug = slugifyTitle(card.name);
  return `${config.branchPrefix}${card.idShort}-${slug}`;
}

function getStoryFolderName(card) {
  return `${card.idShort}-${slugifyTitle(card.name)}`;
}

function readOptionalFile(filePath) {
  if (!fs.existsSync(filePath)) return null;
  return fs.readFileSync(filePath, 'utf8');
}

function readOptionalJson(filePath) {
  const raw = readOptionalFile(filePath);
  if (!raw) return null;
  return JSON.parse(raw);
}

/** Run a shell command (like npm test or deploy script) in cwd. */
function runShellCommand(command, cwd, timeoutMs = 10 * 60 * 1000) {
  const res = spawnSync(command, {
    cwd,
    shell: true,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 20 * 1024 * 1024,
  });
  return {
    ok: res.status === 0,
    exitCode: res.status ?? 1,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
  };
}

function resolveSkillDir(config, skillName) {
  return path.resolve(__dirname, '../../../skills', skillName);
}

module.exports = {
  slugifyTitle,
  getStoryBranch,
  getStoryFolderName,
  readOptionalFile,
  readOptionalJson,
  runShellCommand,
  resolveSkillDir,
};

'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Derive an overall watcher state (`failed` > `waiting` > `idle`) from a poll summary.
 */
function summarizePollState(summary = []) {
  const cards = [];
  let hasFailed = false;
  let hasWaiting = false;
  for (const item of summary) {
    if (!item || item.card === undefined) continue;
    const status = item.status || 'unknown';
    if (status === 'failed' || status === 'blocked') hasFailed = true;
    else if (status === 'waiting') hasWaiting = true;
    cards.push({
      card: item.card,
      stage: item.stage || '',
      status,
      ...(item.reason ? { reason: item.reason } : {}),
      ...(item.error ? { error: item.error } : {}),
    });
  }
  const state = hasFailed ? 'failed' : hasWaiting ? 'waiting' : 'idle';
  return { state, cards };
}

/**
 * Safely write `watcher-status.json` to `config.logDir` and optional `config.statusMirrorPath`.
 */
function writeWatcherStatus({ config, payload }) {
  if (!config) return false;
  const body = JSON.stringify({
    updatedAt: new Date().toISOString(),
    ...payload,
  }, null, 2);

  const targets = [];
  if (config.logDir) targets.push(path.join(config.logDir, 'watcher-status.json'));
  if (config.statusMirrorPath) targets.push(config.statusMirrorPath);
  if (targets.length === 0) return false;

  let wrote = false;
  for (const target of targets) {
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, body, 'utf8');
      wrote = true;
    } catch (_) {
      // Status telemetry must never break the runner.
    }
  }
  return wrote;
}

module.exports = { summarizePollState, writeWatcherStatus };

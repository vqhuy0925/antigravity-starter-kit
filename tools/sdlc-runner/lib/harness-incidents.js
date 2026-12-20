'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/**
 * Normalize dynamic tokens (timestamps, PIDs, temp paths, hex IDs, line:col)
 * so identical harness failures produce a deterministic `rootCauseId`.
 */
function normalizeError(msg) {
  return String(msg || '')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, '<TS>')
    .replace(/\bpid\s*[:=]?\s*\d+\b/gi, 'pid <PID>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<UUID>')
    .replace(/sdlc-runner-test-[A-Za-z0-9_-]+/g, '<TMP>')
    .replace(/\.sdlc-worktrees[\\/][^\s\\/:]+/g, '.sdlc-worktrees/<WT>')
    .replace(/:\d+:\d+/g, ':<L>:<C>')
    .replace(/\b[0-9a-f]{7,40}\b/gi, '<HEX>')
    .replace(/\s+/g, ' ')
    .trim();
}

function computeRootCauseId({ stage = '', error = '', failingFile = '' }) {
  const payload = `${String(stage)}|${normalizeError(error)}|${String(failingFile).replace(/\\/g, '/')}`;
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 12);
}

function atomicWriteJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      if ((err.code === 'EPERM' || err.code === 'EBUSY') && attempt < 4) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

/**
 * Persistent incident store (`<logDir>/harness-incidents.json`) for deduplicating
 * harness failures and enforcing the 1-PR-per-root-cause circuit breaker.
 */
class HarnessIncidentStore {
  constructor({ logDir, now = () => new Date().toISOString() }) {
    this.file = path.join(logDir, 'harness-incidents.json');
    this.now = now;
  }

  _load() {
    if (!fs.existsSync(this.file)) return { incidents: {} };
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (parsed && typeof parsed.incidents === 'object' && !Array.isArray(parsed.incidents)) {
        return { incidents: parsed.incidents };
      }
    } catch (_) {
      // Fall through to empty store on corrupt file.
    }
    return { incidents: {} };
  }

  _save(data) {
    atomicWriteJson(this.file, data);
  }

  get(rootCauseId) {
    return this._load().incidents[rootCauseId] || null;
  }

  list() {
    return Object.values(this._load().incidents);
  }

  recordFailure({ cardId = null, stage = '', failureClass = 'stage-error', error = '', failingFile = '', operateFlag = null }) {
    const rootCauseId = computeRootCauseId({ stage, error, failingFile });
    if (failureClass === 'needs-human' || operateFlag === 'app') {
      return { shouldTrigger: false, rootCauseId, incident: null };
    }

    const data = this._load();
    const existing = data.incidents[rootCauseId];
    const cards = existing && Array.isArray(existing.cards) ? [...existing.cards] : [];
    if (cardId && !cards.includes(cardId)) cards.push(cardId);

    const incident = {
      rootCauseId,
      stage,
      failureClass,
      failingFile: String(failingFile || '').replace(/\\/g, '/'),
      normalizedError: normalizeError(error),
      count: (existing ? existing.count : 0) + 1,
      cards,
      status: existing ? existing.status : 'open',
      prUrl: existing ? existing.prUrl || null : null,
      branchName: existing ? existing.branchName || null : null,
      updatedAt: this.now(),
    };
    data.incidents[rootCauseId] = incident;
    this._save(data);

    if (incident.status === 'pr-open' || incident.status === 'dismissed') {
      return { shouldTrigger: false, rootCauseId, incident };
    }
    const threshold = failureClass === 'environment' ? 2 : 1;
    return { shouldTrigger: incident.count >= threshold, rootCauseId, incident };
  }

  markPrOpen(rootCauseId, { prUrl = null, branchName = null } = {}) {
    const data = this._load();
    const cur = data.incidents[rootCauseId];
    if (!cur) return null;
    cur.status = 'pr-open';
    cur.prUrl = prUrl;
    cur.branchName = branchName;
    cur.updatedAt = this.now();
    this._save(data);
    return cur;
  }

  markDismissed(rootCauseId) {
    const data = this._load();
    const cur = data.incidents[rootCauseId];
    if (!cur) return null;
    cur.status = 'dismissed';
    cur.updatedAt = this.now();
    this._save(data);
    return cur;
  }

  markResolved(rootCauseId) {
    const data = this._load();
    const cur = data.incidents[rootCauseId];
    if (!cur) return null;
    cur.status = 'resolved';
    cur.updatedAt = this.now();
    this._save(data);
    return cur;
  }
}

module.exports = {
  HarnessIncidentStore,
  computeRootCauseId,
  normalizeError,
  atomicWriteJson,
};

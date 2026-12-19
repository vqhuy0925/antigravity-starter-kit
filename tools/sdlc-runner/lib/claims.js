'use strict';

const fs = require('fs');
const path = require('path');

const WORKING_PREFIX = 'ai-working:';

function defaultIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/**
 * Small persisted state: claims (who is working on a card), cards blocked for a
 * reason that can clear by itself, and failure reports not yet posted.
 * Stored whole in `<logDir>/runner-state.json`, re-read on every access and
 * written through a temp file and a rename so a crash cannot leave half a file.
 */
class RunnerState {
  constructor({ logDir, now = () => Date.now(), isAlive = defaultIsAlive, pid = process.pid }) {
    this.file = path.join(logDir, 'runner-state.json');
    this.now = now;
    this.isAlive = isAlive;
    this.pid = pid;
  }

  _load() {
    let data = {};
    try {
      data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      data = {};
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) data = {};
    return {
      claims: data.claims && typeof data.claims === 'object' ? data.claims : {},
      blocked: data.blocked && typeof data.blocked === 'object' ? data.blocked : {},
      lastBlocked: data.lastBlocked && typeof data.lastBlocked === 'object' ? data.lastBlocked : {},
      pendingReports: data.pendingReports && typeof data.pendingReports === 'object' ? data.pendingReports : {},
    };
  }

  _save(data) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${this.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, this.file);
  }

  _update(fn) {
    const data = this._load();
    fn(data);
    this._save(data);
  }

  recordClaim(cardId, stage) {
    this._update((d) => { d.claims[`${cardId}:${stage}`] = { pid: this.pid, at: this.now() }; });
  }

  clearClaim(cardId, stage) {
    this._update((d) => { delete d.claims[`${cardId}:${stage}`]; });
  }

  isClaimStale(cardId, stage, lockMinutes) {
    const record = this._load().claims[`${cardId}:${stage}`];
    if (!record) return true;
    if (!this.isAlive(record.pid)) return true;
    return this.now() - record.at > lockMinutes * 60 * 1000;
  }

  /**
   * `key` (class and cause without time stamps), `at` (when it blocked) and `repeats` (how often in a
   * row for that key) let the runner see a repeat after it unblocked the card.
   */
  setBlocked(cardId, { label, stage, detail, repos = [], key, at, repeats }) {
    const extra = key === undefined ? {} : { key, at, repeats: repeats || 0 };
    this._update((d) => { d.blocked[cardId] = { label, stage, detail, repos, ...extra }; });
  }

  getBlocked(cardId) {
    return this._load().blocked[cardId] || null;
  }

  clearBlocked(cardId) {
    this._update((d) => { delete d.blocked[cardId]; });
  }

  /** The runner unblocked the card: the block is remembered as the last one, so a repeat is known. */
  releaseBlocked(cardId) {
    this._update((d) => {
      const record = d.blocked[cardId];
      delete d.blocked[cardId];
      if (record && record.key !== undefined) d.lastBlocked[cardId] = record;
    });
  }

  getLastBlocked(cardId) {
    return this._load().lastBlocked[cardId] || null;
  }

  /** Forget the block and the last one (a person removed the label, or the stage ended otherwise). */
  forgetBlocked(cardId) {
    const data = this._load();
    if (!data.blocked[cardId] && !data.lastBlocked[cardId]) return;
    this._update((d) => {
      delete d.blocked[cardId];
      delete d.lastBlocked[cardId];
    });
  }

  /** One report per card: a newer one keeps its own comment and the labels of both, so no label is lost. */
  addPendingReport(cardId, { labels, comment }) {
    this._update((d) => {
      const older = d.pendingReports[cardId];
      const all = [...((older && older.labels) || []), ...(labels || [])];
      d.pendingReports[cardId] = { labels: [...new Set(all)], comment };
    });
  }

  getPendingReports() {
    return Object.entries(this._load().pendingReports).map(([cardId, r]) => ({ cardId, labels: r.labels, comment: r.comment }));
  }

  clearPendingReport(cardId) {
    this._update((d) => { delete d.pendingReports[cardId]; });
  }
}

/** Remove `ai-working:<stage>` labels whose claim is stale. dryRun reports without removing. */
async function releaseStaleClaims({ trello, cards, state, lockMinutes, dryRun }) {
  const released = [];
  for (const card of cards) {
    for (const label of card.labels || []) {
      if (!label.name.startsWith(WORKING_PREFIX)) continue;
      const stage = label.name.slice(WORKING_PREFIX.length);
      if (!state.isClaimStale(card.id, stage, lockMinutes)) continue;
      if (!dryRun) {
        await trello.removeLabelFromCard(card.id, label.name);
        state.clearClaim(card.id, stage);
      }
      released.push({ card, stage });
    }
  }
  return released;
}

module.exports = { RunnerState, releaseStaleClaims, defaultIsAlive };

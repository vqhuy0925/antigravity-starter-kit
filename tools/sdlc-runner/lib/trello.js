'use strict';

const { isTeamNote, isFailureNote } = require('./team');

const AI_COMMENT_PREFIX = '**AI Agent —';
const NO_OPEN_QUESTIONS_MARKER = '<!-- ai-sdlc:no-open-questions -->';
/** The comments of Define and Design start with these; the team's replies are counted from them. */
const DEFINE_MARKER = `${AI_COMMENT_PREFIX} Define`;
const DESIGN_MARKER = `${AI_COMMENT_PREFIX} Design`;

/**
 * Zero-dependency Trello REST client using native fetch.
 * Supports dependency injection of fetchImpl for deterministic testing.
 */
class TrelloClient {
  constructor({ apiKey, token, boardId, fetchImpl = fetch, baseUrl = 'https://api.trello.com/1' }) {
    this.apiKey = apiKey;
    this.token = token;
    this.boardId = boardId;
    this.fetchImpl = fetchImpl;
    this.baseUrl = baseUrl;
    this._listsCache = null;
    this._labelsCache = null;
  }

  async request(method, path, query = {}, body = null) {
    if (!this.apiKey || !this.token) {
      throw new Error('Missing Trello credentials (TRELLO_API_KEY / TRELLO_TOKEN)');
    }
    const url = new URL(`${this.baseUrl}${path}`);
    url.searchParams.set('key', this.apiKey);
    url.searchParams.set('token', this.token);
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
    const opts = { method, headers: { Accept: 'application/json' } };
    if (body !== null) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await this.fetchImpl(url.toString(), opts);
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new Error(`Trello API ${method} ${path} failed (${res.status}): ${text.slice(0, 300)}`);
        }
        return res.json();
      } catch (err) {
        lastErr = err;
        const isHttpErr = err && typeof err.message === 'string' && err.message.startsWith('Trello API ');
        if (isHttpErr || attempt === 2) throw err;
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
      }
    }
    throw lastErr;
  }

  async getLists(force = false) {
    if (!this._listsCache || force) {
      this._listsCache = await this.request('GET', `/boards/${this.boardId}/lists`, { filter: 'open' });
    }
    return this._listsCache;
  }

  async getListIdByName(name) {
    const lists = await this.getLists();
    const match = lists.find((l) => l.name.toLowerCase() === String(name).toLowerCase());
    return match ? match.id : null;
  }

  async getCardsInList(listName) {
    const listId = await this.getListIdByName(listName);
    if (!listId) return [];
    return this.request('GET', `/lists/${listId}/cards`, {
      fields: 'id,idShort,name,desc,labels,idList,dateLastActivity,shortUrl,closed',
    });
  }

  async getCardByShortId(idShort) {
    return this.request('GET', `/boards/${this.boardId}/cards/${idShort}`, {
      fields: 'id,idShort,name,desc,labels,idList,shortUrl,closed',
    });
  }

  async getBoardLabels(force = false) {
    if (!this._labelsCache || force) {
      this._labelsCache = await this.request('GET', `/boards/${this.boardId}/labels`, { limit: 200 });
    }
    return this._labelsCache;
  }

  async ensureLabel(name, color = 'sky') {
    const labels = await this.getBoardLabels();
    const existing = labels.find((l) => l.name === name);
    if (existing) return existing;
    const created = await this.request('POST', '/labels', {
      name,
      color,
      idBoard: this.boardId,
    });
    this._labelsCache = [...labels, created];
    return created;
  }

  /**
   * Add a label. When the add fails, the card's labels are read: a label already on the card is done
   * (whatever Trello answers for a second add); otherwise, or when the read fails too, the add's error.
   */
  async addLabelToCard(cardId, labelName, color = 'sky') {
    const label = await this.ensureLabel(labelName, color);
    try {
      await this.request('POST', `/cards/${cardId}/idLabels`, { value: label.id });
    } catch (err) {
      let onCard = false;
      try {
        const card = await this.request('GET', `/cards/${cardId}`, { fields: 'idLabels' });
        onCard = Boolean(card && Array.isArray(card.idLabels) && card.idLabels.includes(label.id));
      } catch (_) {
        // The add's own error is the one to report.
      }
      if (!onCard) throw err;
    }
    return label;
  }

  async removeLabelFromCard(cardId, labelName) {
    const labels = await this.getBoardLabels();
    const label = labels.find((l) => l.name === labelName);
    if (!label) return false;
    try {
      await this.request('DELETE', `/cards/${cardId}/idLabels/${label.id}`);
      return true;
    } catch {
      return false;
    }
  }

  async moveCardToList(cardId, listName) {
    const listId = await this.getListIdByName(listName);
    if (!listId) throw new Error(`Trello list '${listName}' not found on board ${this.boardId}`);
    return this.request('PUT', `/cards/${cardId}`, { idList: listId });
  }

  async getCardComments(cardId) {
    const actions = await this.request('GET', `/cards/${cardId}/actions`, {
      filter: 'commentCard',
      limit: 50,
    });
    return actions.map((a) => ({
      id: a.id,
      date: a.date,
      author: a.memberCreator ? a.memberCreator.username : 'unknown',
      text: (a.data && a.data.text) || '',
    }));
  }

  async addComment(cardId, text) {
    return this.request('POST', `/cards/${cardId}/actions/comments`, {}, { text });
  }

  /**
   * Upload a text or binary evidence file as an attachment on a Trello card.
   */
  async uploadAttachment(cardId, filename, content, mimeType = 'text/plain') {
    if (!this.apiKey || !this.token) {
      throw new Error('Missing Trello credentials (TRELLO_API_KEY / TRELLO_TOKEN)');
    }
    const url = new URL(`${this.baseUrl}/cards/${cardId}/attachments`);
    url.searchParams.set('key', this.apiKey);
    url.searchParams.set('token', this.token);

    const form = new FormData();
    form.append('name', filename);
    const blob = new Blob([content], { type: mimeType });
    form.append('file', blob, filename);

    const res = await this.fetchImpl(url.toString(), { method: 'POST', body: form });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Trello attachment upload '${filename}' failed (${res.status}): ${text.slice(0, 300)}`);
    }
    return res.json();
  }

  async createCard({ listName, name, desc, labels = [] }) {
    const listId = await this.getListIdByName(listName);
    if (!listId) throw new Error(`Trello list '${listName}' not found`);
    const card = await this.request('POST', '/cards', { idList: listId, name, desc });
    for (const labelName of labels) {
      await this.addLabelToCard(card.id, labelName);
    }
    return card;
  }

  /**
   * Claim a card with a working label (`ai-working:<stage>`), returning false if already claimed or failed.
   */
  async claimCard(card, stage, dryRun = false) {
    const labelNames = (card.labels || []).map((l) => l.name);
    const workingLabel = `ai-working:${stage}`;
    const failedLabel = `ai-${stage}-failed`;
    if (labelNames.includes(workingLabel) || labelNames.includes(failedLabel)) {
      return false;
    }
    if (!dryRun) {
      await this.addLabelToCard(card.id, workingLabel, 'yellow');
    }
    return true;
  }

  async releaseClaim(cardId, stage, dryRun = false) {
    if (!dryRun) {
      await this.removeLabelFromCard(cardId, `ai-working:${stage}`);
    }
  }
}

/** Extract `project:<name>` label from a Trello card, or fallback defaultProject. */
function getCardProject(card, defaultProject = null) {
  const labels = (card.labels || []).map((l) => l.name);
  const proj = labels.find((n) => n.startsWith('project:'));
  return proj ? proj.slice('project:'.length) : defaultProject;
}

/** Return true if the Trello card explicitly carries a `project:<name>` label. */
function hasCardProjectLabel(card) {
  return (card.labels || []).some((l) => l.name && l.name.startsWith('project:'));
}

/**
 * Is a Defined card ready for the Design stage? The conversation is the Define comment, the Design
 * stage's own comments and what the team wrote: ready when its newest part is a comment from a person
 * in the team, or a Define comment the runner marked as having no open question. A comment from outside
 * the team starts nothing, and neither does an AI comment of another stage or a failure report.
 */
function isDesignReady(comments, team = []) {
  const talk = (comments || []).filter((c) => {
    if (isTeamNote(c, team)) return true;
    const text = String((c && c.text) || '');
    return !isFailureNote(c) && (text.startsWith(DEFINE_MARKER) || text.startsWith(DESIGN_MARKER));
  });
  // Trello returns comments newest first.
  const newest = talk[0];
  if (!newest) return false;
  if (isTeamNote(newest, team)) return true;
  return newest.text.startsWith(DEFINE_MARKER) && newest.text.includes(NO_OPEN_QUESTIONS_MARKER);
}

module.exports = {
  AI_COMMENT_PREFIX,
  DEFINE_MARKER,
  DESIGN_MARKER,
  NO_OPEN_QUESTIONS_MARKER,
  TrelloClient,
  getCardProject,
  hasCardProjectLabel,
  isDesignReady,
};

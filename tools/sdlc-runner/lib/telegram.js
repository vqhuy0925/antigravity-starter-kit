'use strict';

const fs = require('fs');
const path = require('path');

const MAX_TELEGRAM_LEN = 3900;
const MAX_TRACKED_MESSAGES = 200;

/**
 * Parse a Telegram reply into a structured intent: a comment for the card (an answer to an open
 * question, or the word `release`), or an Operate decision (fix/schedule/dismiss). No reply approves
 * anything: a plan and a release go on when a question is answered, not on a label.
 */
function parseTelegramReplyText(rawText, trackedStage = null) {
  const text = String(rawText || '').trim();
  if (!text) return null;

  // Support explicit `#123 ...` or `/approve 123` / `/fix 123`
  let explicitCardShort = null;
  let body = text;

  const cmdMatch = text.match(/^\/(release|approve|fix|schedule|dismiss|answer|retry|redo)\s+#?(\d+)(?:\s+([\s\S]*))?$/i);
  if (cmdMatch) {
    explicitCardShort = Number(cmdMatch[2]);
    const cmd = cmdMatch[1].toLowerCase();
    const rest = (cmdMatch[3] || '').trim();
    // `/release 12` writes the comment whose first word is `release`; `/approve` and `/answer` are plain comments.
    if (cmd === 'release') return { cardShort: explicitCardShort, action: 'comment', text: rest ? `release ${rest}` : 'release' };
    if (cmd === 'retry' || cmd === 'redo') return { cardShort: explicitCardShort, action: 'retry', text: rest || cmd };
    const isComment = cmd === 'answer' || cmd === 'approve';
    return {
      cardShort: explicitCardShort,
      action: isComment ? 'comment' : cmd,
      text: rest || cmd,
    };
  }

  const hashMatch = text.match(/^#(\d+)\s+([\s\S]+)$/);
  if (hashMatch) {
    explicitCardShort = Number(hashMatch[1]);
    body = hashMatch[2].trim();
  }

  let action = 'comment';
  if (trackedStage === 'operate') {
    if (/^(fix|decision:fix)\b/i.test(body)) action = 'fix';
    else if (/^(schedule|decision:schedule)\b/i.test(body)) action = 'schedule';
    else if (/^(dismiss|decision:dismiss)\b/i.test(body)) action = 'dismiss';
  }

  return {
    cardShort: explicitCardShort,
    action,
    text: body,
  };
}

/**
 * Zero-dependency two-way Telegram Bot API client using native fetch.
 * Sends stage/HITL notifications to a group and polls user replies via `getUpdates`.
 */
class TelegramClient {
  constructor({
    enabled = false,
    botToken = '',
    chatId = '',
    allowedUserIds = [],
    statePath = null,
    fetchImpl = fetch,
    baseUrl = 'https://api.telegram.org',
  } = {}) {
    this.enabled = Boolean(enabled);
    this.botToken = botToken;
    this.chatId = chatId ? String(chatId) : '';
    this.allowedUserIds = (allowedUserIds || []).map((id) => String(id));
    this.statePath = statePath;
    this.fetchImpl = fetchImpl;
    this.baseUrl = baseUrl;
  }

  isConfigured() {
    return Boolean(this.enabled && this.botToken && this.chatId);
  }

  loadState() {
    if (!this.statePath || !fs.existsSync(this.statePath)) {
      return { lastUpdateId: 0, messages: {} };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      return {
        lastUpdateId: Number(parsed.lastUpdateId || 0),
        messages: parsed.messages && typeof parsed.messages === 'object' ? parsed.messages : {},
      };
    } catch {
      return { lastUpdateId: 0, messages: {} };
    }
  }

  saveState(state) {
    if (!this.statePath) return;
    const keys = Object.keys(state.messages || {});
    if (keys.length > MAX_TRACKED_MESSAGES) {
      const trimmed = {};
      for (const k of keys.slice(-MAX_TRACKED_MESSAGES)) {
        trimmed[k] = state.messages[k];
      }
      state.messages = trimmed;
    }
    fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
    fs.writeFileSync(this.statePath, JSON.stringify(state, null, 2), 'utf8');
  }

  async api(method, payload = {}) {
    if (!this.botToken) throw new Error('Missing Telegram bot token (TELEGRAM_BOT_TOKEN)');
    const res = await this.fetchImpl(`${this.baseUrl}/bot${this.botToken}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) {
      throw new Error(`Telegram API ${method} failed (${res.status}): ${data.description || 'unknown error'}`);
    }
    return data.result;
  }

  async verifyBot() {
    return this.api('getMe', {});
  }

  async sendMessage(text, { replyToMessageId = null, cardContext = null } = {}) {
    if (!this.isConfigured()) return null;
    const trimmed = String(text || '').slice(0, MAX_TELEGRAM_LEN);
    const payload = {
      chat_id: this.chatId,
      text: trimmed,
      disable_web_page_preview: true,
    };
    if (replyToMessageId) {
      payload.reply_to_message_id = replyToMessageId;
    }
    const msg = await this.api('sendMessage', payload);
    if (cardContext && msg && msg.message_id) {
      const state = this.loadState();
      state.messages[String(msg.message_id)] = {
        ...cardContext,
        sentAt: new Date().toISOString(),
      };
      this.saveState(state);
    }
    return msg;
  }

  /** Upload a PNG/JPG UI snapshot photo directly into the Telegram group. */
  async sendPhoto(filePathOrBuffer, filename = 'evidence.png', caption = '') {
    if (!this.isConfigured()) return null;
    const data = Buffer.isBuffer(filePathOrBuffer)
      ? filePathOrBuffer
      : fs.readFileSync(filePathOrBuffer);
    const mime = /\.jpe?g$/i.test(filename) ? 'image/jpeg' : 'image/png';
    const form = new FormData();
    form.append('chat_id', this.chatId);
    if (caption) form.append('caption', String(caption).slice(0, 1000));
    form.append('photo', new Blob([data], { type: mime }), filename);

    const res = await this.fetchImpl(`${this.baseUrl}/bot${this.botToken}/sendPhoto`, {
      method: 'POST',
      body: form,
    });
    const parsed = await res.json().catch(() => ({}));
    if (!res.ok || parsed.ok === false) {
      throw new Error(`Telegram sendPhoto '${filename}' failed (${res.status}): ${parsed.description || 'unknown error'}`);
    }
    return parsed.result;
  }

  async notifyHumanGate({ card, stage, project, title, body, hint = null }) {
    if (!this.isConfigured()) return null;
    const lines = [
      `[#${card.idShort}] ${title}`,
      project ? `Project: ${project}` : null,
      card.shortUrl ? `Trello: ${card.shortUrl}` : null,
      '',
      String(body || '').slice(0, 2600),
      hint ? `\n👉 ${hint}` : null,
    ].filter((l) => l !== null);

    return this.sendMessage(lines.join('\n'), {
      cardContext: {
        cardId: card.id,
        idShort: card.idShort,
        stage,
        project: project || null,
      },
    });
  }

  /**
   * Poll Telegram group replies and translate them into Trello comments or human-gate labels.
   */
  async syncReplies({ trello, dryRun = false, state: runnerState = null }) {
    if (!this.isConfigured()) return [];

    const state = this.loadState();
    const updates = await this.api('getUpdates', {
      offset: state.lastUpdateId ? state.lastUpdateId + 1 : undefined,
      timeout: 0,
      allowed_updates: ['message'],
    });

    const actions = [];
    let maxUpdateId = state.lastUpdateId;

    for (const upd of updates || []) {
      if (upd.update_id > maxUpdateId) maxUpdateId = upd.update_id;
      const msg = upd.message;
      if (!msg || !msg.text || (msg.from && msg.from.is_bot)) continue;
      if (String(msg.chat && msg.chat.id) !== this.chatId) continue;

      const senderId = msg.from ? String(msg.from.id) : '';
      const senderName = (msg.from && (msg.from.username || msg.from.first_name)) || 'user';
      if (this.allowedUserIds.length > 0 && !this.allowedUserIds.includes(senderId)) {
        continue;
      }

      const replyToId = msg.reply_to_message ? String(msg.reply_to_message.message_id) : null;
      const tracked = replyToId ? state.messages[replyToId] : null;
      const parsed = parseTelegramReplyText(msg.text, tracked ? tracked.stage : null);
      if (!parsed) continue;

      let targetCardId = tracked ? tracked.cardId : null;
      let targetCardShort = tracked ? tracked.idShort : parsed.cardShort;
      let targetStage = tracked ? tracked.stage : null;

      if (!targetCardId && targetCardShort && typeof trello.getCardByShortId === 'function') {
        const found = await trello.getCardByShortId(targetCardShort).catch(() => null);
        if (found) {
          targetCardId = found.id;
          targetCardShort = found.idShort;
          const labels = (found.labels || []).map((l) => l.name);
          if (labels.includes('incident') || labels.includes('ai-diagnosed') || labels.includes('ai-operate-failed')) targetStage = 'operate';
          else if (labels.includes('release-ready') || labels.includes('ai-release-failed')) targetStage = 'deploy';
          else if (labels.includes('ai-verify-waiting') || labels.includes('ai-verify-failed') || labels.includes('ai-built')) targetStage = 'verify';
          else if (labels.includes('ai-planned') || labels.includes('ai-build-failed') || labels.includes('ai-specified')) targetStage = 'build';
          else if (labels.includes('ai-design-failed') || labels.includes('ai-defined')) targetStage = 'design';
          else if (labels.includes('ai-learn-failed')) targetStage = 'learn';
          else targetStage = 'define';
        }
      }

      if (!targetCardId) continue;

      // Re-evaluate action if stage was resolved after card lookup
      const finalParsed = parseTelegramReplyText(msg.text, targetStage) || parsed;
      const record = {
        cardId: targetCardId,
        cardShort: targetCardShort,
        stage: targetStage,
        action: finalParsed.action,
        sender: senderName,
      };

      if (!dryRun) {
        // The reply is a comment on the card: the stage that asked reads it as the team's answer.
        // `/retry` only clears failure labels & blocked state without spamming a comment on Trello.
        let confirmation = `✅ Recorded reply on Trello #${targetCardShort}. The stage that asked reads it on the next poll.`;
        if (finalParsed.action === 'retry') {
          const failureLabels = [
            'ai-define-failed', 'ai-design-failed', 'ai-build-failed', 'ai-verify-failed',
            'ai-release-failed', 'ai-operate-failed', 'ai-learn-failed', 'ai-blocked:env', 'base-red',
          ];
          for (const lbl of failureLabels) {
            await trello.removeLabelFromCard(targetCardId, lbl).catch(() => {});
          }
          if (runnerState && typeof runnerState.clearBlocked === 'function') runnerState.clearBlocked(targetCardId);
          confirmation = `🔄 Cleared failure labels on #${targetCardShort} (${targetStage || 'stage'}). It will rerun on the next poll.`;
        } else {
          const comment = `**Human Reply (Telegram @${senderName})**\n\n${finalParsed.text}`;
          await trello.addComment(targetCardId, comment);

          if (targetStage === 'deploy' && !/^\s*release\b(?!-)/i.test(finalParsed.text)) {
            confirmation = `✅ Recorded reply on Trello #${targetCardShort}. To release, the reply must start with the word "release".`;
          } else if (['fix', 'schedule', 'dismiss'].includes(finalParsed.action) && targetStage === 'operate') {
            await trello.addLabelToCard(targetCardId, `decision:${finalParsed.action}`, 'orange');
            confirmation = `✅ Added \`decision:${finalParsed.action}\` to #${targetCardShort}.`;
          }
        }

        await this.sendMessage(confirmation, { replyToMessageId: msg.message_id }).catch(() => {});
      }

      actions.push(record);
    }

    if (!dryRun && maxUpdateId !== state.lastUpdateId) {
      state.lastUpdateId = maxUpdateId;
      this.saveState(state);
    }

    return actions;
  }
}

module.exports = {
  TelegramClient,
  parseTelegramReplyText,
};

'use strict';

const fs = require('fs');
const path = require('path');

function cardLogPath(logDir, idShort) {
  return path.join(logDir, 'cards', `${idShort}.jsonl`);
}

function appendCardEvent(logDir, idShort, event) {
  const file = cardLogPath(logDir, idShort);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`, 'utf8');
}

function readCardEvents(logDir, idShort) {
  const file = cardLogPath(logDir, idShort);
  if (!fs.existsSync(file)) return [];
  const events = [];
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line) continue;
    try {
      events.push(JSON.parse(line));
    } catch (_) {
      // A line cut short (the runner stopped mid-write) is skipped; the rest of the log still counts.
    }
  }
  return events;
}

module.exports = { appendCardEvent, readCardEvents };

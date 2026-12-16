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
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
}

module.exports = { appendCardEvent, readCardEvents };

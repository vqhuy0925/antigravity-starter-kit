'use strict';

const fs = require('fs');

/** Every comment the runner or an agent posts starts with this. */
const AI_MARKER = '**AI Agent';
/** The header the runner puts on a reply it copies from Telegram to the card. */
const TELEGRAM_REPLY = /^\*\*Human Reply \(Telegram @[^)]*\)\*\*\s*/;
const USERNAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

/**
 * The team: the Trello usernames (without @) whose comment counts, one flat list with no roles.
 * Anyone in it answers any open question of any stage; a comment from anyone else starts nothing.
 * Read from `teamPath` (`{ "team": ["name"] }`). Without that file, an older `rolesPath` file gives
 * everyone it names. No file, or an empty list: nobody is in the team, so no question is answered.
 * A name that is not a bare username throws, with the file's path.
 */
function loadTeam(config) {
  const teamPath = config && config.teamPath;
  let names = [];
  let source = teamPath;
  if (teamPath && fs.existsSync(teamPath)) {
    const data = readJson(teamPath);
    names = Array.isArray(data) ? data : (data && data.team) || [];
  } else if (config && config.rolesPath && fs.existsSync(config.rolesPath)) {
    source = config.rolesPath;
    for (const roles of Object.values(readJson(config.rolesPath) || {})) {
      for (const members of Object.values(roles || {})) {
        if (Array.isArray(members)) names.push(...members);
      }
    }
  }
  const clean = [...new Set(names.filter(Boolean).map(String))];
  const bad = clean.filter((n) => !USERNAME.test(n));
  if (bad.length > 0) throw new Error(`team file ${source}: '${bad.join("', '")}' is not a Trello username`);
  return clean;
}

/** `loadTeam` for the checks that must not stop a poll: a file that cannot be read counts as an empty team. */
function teamOrNobody(config) {
  try {
    return loadTeam(config);
  } catch (_) {
    return [];
  }
}

function isAiNote(comment) {
  return String((comment && comment.text) || '').startsWith(AI_MARKER);
}

/** The engine's failure report of a stage: `**AI Agent — <Stage> failed (#<n>): <class>**`. */
function isFailureNote(comment) {
  return /^\*\*AI Agent — [A-Za-z][A-Za-z -]* failed\b/.test(String((comment && comment.text) || ''));
}

/** A comment a person in the team wrote: not the AI's, and its author is in `team`. An empty team: nobody's. */
function isTeamNote(comment, team = []) {
  const author = comment && comment.author;
  return Boolean(author && team.includes(author) && !isAiNote(comment));
}

/** What the person wrote, without the header of a reply copied from Telegram. */
function noteText(comment) {
  return String((comment && comment.text) || '').replace(TELEGRAM_REPLY, '');
}

/** Trello gives a card's comments newest first; the stages read them oldest first. */
function oldestFirst(comments) {
  return [...(comments || [])].reverse();
}

/**
 * The team's comments after the newest comment that starts with one of `markers`, oldest first, as
 * { id, author, date, text }: what a stage's agent gets as `.define/notes.json`. Only a person in the
 * team answers a question. No comment with a marker: nothing.
 */
function replyNotes(comments, markers, team = []) {
  const notes = oldestFirst(comments);
  const starts = [].concat(markers);
  let last = -1;
  notes.forEach((c, i) => {
    const text = String((c && c.text) || '');
    // A failure report of the stage asks nothing: an answer given before it still stands.
    if (!isFailureNote(c) && starts.some((m) => text.startsWith(m))) last = i;
  });
  if (last < 0) return [];
  return notes.slice(last + 1)
    .filter((c) => isTeamNote(c, team))
    .map((c) => ({ id: c.id, author: c.author, date: c.date, text: noteText(c) }));
}

/** Did a person in the team reply to the stage's newest question comment? */
function hasReply(comments, markers, team = []) {
  return replyNotes(comments, markers, team).length > 0;
}

/** Is there a comment that starts with one of `markers` (a failure report does not count)? */
function hasMarker(comments, markers) {
  const starts = [].concat(markers);
  return (comments || []).some((c) => !isFailureNote(c) && starts.some((m) => String((c && c.text) || '').startsWith(m)));
}

module.exports = {
  AI_MARKER,
  loadTeam,
  teamOrNobody,
  isAiNote,
  isFailureNote,
  isTeamNote,
  noteText,
  oldestFirst,
  replyNotes,
  hasReply,
  hasMarker,
};

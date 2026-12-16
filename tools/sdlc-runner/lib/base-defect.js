'use strict';

/**
 * One `defect` card per project while the base branch is red (labels `defect`, `base-red`, the project
 * label, in the backlog list). `reds`: [{ key, sha, output }]. Nothing in dryRun.
 */
async function openBaseDefect({ trello, config, dryRun }, proj, reds) {
  if (dryRun || reds.length === 0) return null;
  const listName = config.trello.lists.backlog;
  const projectLabel = `project:${proj.name}`;
  const open = (await trello.getCardsInList(listName)) || [];
  const alreadyOpen = open.some((c) => {
    const names = (c.labels || []).map((l) => l.name);
    return names.includes('defect') && names.includes('base-red') && names.includes(projectLabel);
  });
  if (alreadyOpen) return null;
  const first = reds[0];
  const desc = reds.length === 1
    ? first.output
    : reds.map((r) => `${r.key} at ${r.sha.slice(0, 7)}:\n${r.output}`).join('\n\n');
  return trello.createCard({
    listName,
    name: `Base branch red: ${proj.name}/${first.key} at ${first.sha.slice(0, 7)}`,
    desc,
    labels: ['defect', 'base-red', projectLabel],
  });
}

/** Open the defect card for a base-red failure; when Trello fails, the failure comment says so. */
async function reportBaseRed(ctx, proj, failure, reds) {
  try {
    await openBaseDefect(ctx, proj, reds);
  } catch (err) {
    failure.output = `${failure.output || ''}\n\nThe defect card for the red base could not be opened (${err.message || err}); open one by hand.`;
  }
}

module.exports = { openBaseDefect, reportBaseRed };

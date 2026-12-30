# Plan: Export Live Watcher Status JSON (`feat/watcher-status-json`)

## Goal
Emit a lightweight, machine-readable `watcher-status.json` file (and optional `statusMirrorPath`) so desktop UI tools like Smooth can display real-time SDLC watcher progress without tailing CLI logs.

## Planned Changes
1. **`tools/sdlc-runner/lib/watcher-status.js`**
   - Add `writeWatcherStatus({ config, payload })` and `summarizePollState(summary)` helpers that write `<logDir>/watcher-status.json` (and mirror to `config.statusMirrorPath` if set) safely without throwing.
2. **`tools/sdlc-runner/lib/stage-engine.js`**
   - Emit `state: 'working'` with `{ card, title, stage, startedAt }` once a stage claim succeeds, and clear `active` in `finally`.
3. **`tools/sdlc-runner/cli.js`**
   - Emit aggregated poll summary (`idle` / `waiting` / `failed` + card list) at the end of `pollOnce` when `!dryRun`.
4. **Tests (`test/sdlc-runner/harness-self-heal.test.js`)**
   - Verify `writeWatcherStatus` writes both `<logDir>/watcher-status.json` and `statusMirrorPath`, and `summarizePollState` computes `failed` / `waiting` / `idle` accurately.

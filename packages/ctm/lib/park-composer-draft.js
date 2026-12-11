'use strict';

// The park decision's
// draft truth is the agent's own composer row, read from the server's headless mirror, not the
// browser's keystroke accounting. `lifecycle-draft` presence never produces a `draft` protection
// any more (that phantom refused parks and lead model switches on an empty composer).
//
// The verdict reuses `composerState` (lib/terminal-composer.js) unchanged: one glyph rule for the
// phone path and the park path alike. The verdict carries only a length, never the text.

const { composerState, hasSelectorDialog } = require('./terminal-composer');

/** @typedef {'text'|'empty'|'unknown'} ComposerDraftState */
/** @typedef {'composer-text'|'composer-empty'|'composer-dialog'|'rows-unavailable'|'no-composer-row'|'rows-error'} ComposerDraftReason */
/** @typedef {{ state: ComposerDraftState, reason: ComposerDraftReason, chars: number, at: number }} ComposerDraftVerdict */

// Same bound as server.js's Submit-current-input probe (~16548).
const PARK_COMPOSER_READ_TIMEOUT_MS = 900;

/**
 * Pure. `rows === null|undefined` (not a row list) is unreadable; a row list with no composer row
 * is unreadable for a different reason. Only visible, non-dim composer text is a draft.
 * @param {Array<{text: string, wrapped: boolean, dim: boolean}>|null|undefined} rows
 * @param {number} [now]
 * @returns {ComposerDraftVerdict}
 */
function composerDraftVerdict(rows, now = Date.now()) {
  if (!Array.isArray(rows)) return { state: 'unknown', reason: 'rows-unavailable', chars: 0, at: now };
  // A vendor dialog OWNS the
  // prompt row while it is up, so the glyph row composerState picks is the dialog's own highlighted
  // option and its label is not a draft. `unknown` is exactly the honest state (the composer is not
  // readable while a dialog holds the screen) and it already has its disposition everywhere the
  // verdict is consumed: lib/session-lifecycle.js turns it into the `composer-unknown` protection,
  // lib/park-relaunch-policy.js waits on that protection, and evaluateManualPark -- which owns the
  // relaunch path -- reads 'unknown' as "not a draft" for a caller who is present and asked. The
  // reason is diagnostic only (it reaches the park log), so no policy entry keys on it.
  if (hasSelectorDialog(rows)) return { state: 'unknown', reason: 'composer-dialog', chars: 0, at: now };
  const composer = composerState(rows);
  if (composer.row === -1) return { state: 'unknown', reason: 'no-composer-row', chars: 0, at: now };
  if (composer.empty) return { state: 'empty', reason: 'composer-empty', chars: 0, at: now };
  return { state: 'text', reason: 'composer-text', chars: composer.text.length, at: now };
}

/**
 * Never throws. Flushes the mirror's feed first (so text typed in the last milliseconds is in the
 * rows) and reads them through the caller's bounded reader. Any failure — flush, worker, timeout —
 * is the single `unknown` state, never a phantom draft.
 * @param {{id?: string, _flushHeadlessFeed?: Function}|null|undefined} session
 * @param {{getRows?: (sessionId: string, timeoutMs: number) => Promise<Array|null>, timeoutMs?: number, now?: () => number}} [options]
 * @returns {Promise<ComposerDraftVerdict>}
 */
async function readComposerDraft(session, { getRows, timeoutMs = PARK_COMPOSER_READ_TIMEOUT_MS, now = Date.now } = {}) {
  try {
    if (session && typeof session._flushHeadlessFeed === 'function') session._flushHeadlessFeed();
    const rows = await getRows(session && session.id, timeoutMs);
    return composerDraftVerdict(rows, now());
  } catch {
    // HANDLE: an unreadable screen is 'unknown' — automatic parks wait, manual parks proceed.
    return { state: 'unknown', reason: 'rows-error', chars: 0, at: now() };
  }
}

module.exports = { composerDraftVerdict, readComposerDraft, PARK_COMPOSER_READ_TIMEOUT_MS };

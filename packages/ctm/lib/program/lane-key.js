'use strict';

// The KEY DOOR's own tables and pure helpers — the closed key set with the exact bytes each key
// writes, the per-dialog budget and the fresh-screen re-read — kept beside the door that uses them
// (lib/program/lane-decision-doors.js#laneKey) in their own module so the door file stays a list of
// refusals and so the tables can be pinned on their own by tests/program-lane-key.test.js.
//
// The other half is here too (`dialogFactFor`, `laneLivenessFor`): the LEDGER's `dialog` fact is the
// same subject — the dialog on a lane, and the id the EM's key is fenced on — and
// lib/program/watchdog-wiring.js is at its file-size ceiling, so the progress ledger's tick reads the
// fact from this module rather than growing a second reading of one liveness verdict.
//
// WHY THE BYTES ARE A TABLE HERE. `memda_program_lane_approval` settles a PARKED ROW (allow/deny);
// a blocking dialog has no row and no vocabulary — the EM's answer IS a keystroke. The set is fixed
// (`enter | esc | up | down | tab | space | y | n | 1..9`) along with the bytes, and they stay OUT of
// the approval door: widening that two-value enum would have put "how do I type into a session?" on
// a door whose contract is "settle this parked approval". One table, one door, no widening.
//
// NOTHING HERE WRITES. The write leaf is the server's `_writeLifecyclePty` and it is injected into
// the door as a dep — bin/pty-input-path-lint.js keeps every other write out of this repo's
// lib/**, and this module deliberately owns no writer at all.

const { detectBlockingDialog, describeMenuDialog, DIALOG_QUIET_MS } = require('../blocking-dialog');
// The fresh re-read recomputes the id with the SAME classifier the raise used. The raise has two
// halves (`server/parts/30-wait-state.js#_blockingWaitFor`): the generic safety net above, and the
// LANE MENU, which the reconcile names through `evaluateWaitState` and turns into a fact through
// `describeMenuDialog`. Both are lib-scope leaves, so the door can replay that half exactly.
//
// `evaluateWaitState` is required LAZILY, at its point of use below — `../wait-state` pulls in
// `../resume-viewport-classifier`, which requires the CTM-only `strip-ansi` npm package. The capability
// census loads THIS module (through lib/api/permissions.js) from the repo root, where only the root
// `node_modules` exists and the CTM package's deps do not, so the require must not run at module load.

/**
 * Verbatim: the CLOSED key set and the bytes each key writes. `\r` is Enter (never `\n`: the TUI
 * reads a carriage return as "confirm" and `\n` as a literal newline in some composers); `\x1b` is a
 * bare Escape (arrow prefixes are the CSI forms the provider's own keymap uses).
 *
 * The literal is written in the published order and `KEYS` below is an EXplicit array because an object
 * whose keys look like integers enumerates them first (`1…9` before `enter`) — the published order (the
 * MCP enum, the refusal's `accepted` list) is the intended one, not JavaScript's.
 * @type {Readonly<Object<string, string>>}
 */
const KEY_BYTES = Object.freeze({
  enter: '\r', esc: '\x1b', up: '\x1b[A', down: '\x1b[B', tab: '\t', space: ' ',
  y: 'y', n: 'n',
  1: '1', 2: '2', 3: '3', 4: '4', 5: '5', 6: '6', 7: '7', 8: '8', 9: '9',
});

/** The key names, in the published order — the MCP enum and the refusal's `accepted` list. */
const KEYS = Object.freeze(['enter', 'esc', 'up', 'down', 'tab', 'space', 'y', 'n', '1', '2', '3', '4', '5', '6', '7', '8', '9']);

/**
 * At most 5 keys per dialog_id. Five is the intended bound: a dialog the EM cannot
 * clear in five keystrokes is not a dialog CTM should keep poking — the next move is the owner
 * question, never a sixth key.
 * @type {number}
 */
const KEY_BUDGET = 5;

/**
 * The bytes for `key`, or `null` when the key is not in the closed set. A non-string, an empty
 * string and a typo all answer `null` — the caller turns that into `invalid_request`, never a
 * best-effort write.
 * @param {string} key
 * @returns {string|null}
 */
function bytesForKey(key) {
  if (typeof key !== 'string') return null;
  const name = key.trim();
  if (!name || !Object.prototype.hasOwnProperty.call(KEY_BYTES, name)) return null;
  return KEY_BYTES[name];
}

/**
 * The budget read: how many keys this program has already sent for THIS dialog_id. Counted from
 * the durable `lane.key` program events the door appends — the same rows that make the send
 * auditable — so the budget survives a restart (an in-memory counter would reset with the process,
 * and the process restarts often).
 * @param {object} db an open core handle
 * @param {string} programId
 * @param {string} dialogId
 * @returns {number} 0 when nothing is readable (no table, no JSON1) — "no keys yet", never a throw
 */
function keysSentForDialog(db, programId, dialogId) {
  if (!db || typeof db.prepare !== 'function' || !programId || !dialogId) return 0;
  try {
    const row = db.prepare(
      "SELECT COUNT(*) AS n FROM program_events WHERE program_id = ? AND kind = 'lane.key' "
      + "AND json_extract(payload_json, '$.dialog_id') = ?",
    ).get(String(programId), String(dialogId));
    const n = row ? Number(row.n) : 0;
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
  } catch {
    return 0; // expected: no program_events table (or no JSON1) reads as "no keys sent yet"
  }
}

/**
 * The fresh re-read: the dialog_id the lane's screen holds RIGHT NOW, recomputed with the SAME
 * classifier the raise used over a fresh viewport — never the id the session recorded at detection
 * time, which can be up to one probe interval stale.
 *
 * THE RAISE HAS TWO HALVES (`server/parts/30-wait-state.js#_blockingWaitFor`), and this must recognise
 * BOTH or it refuses a key on a dialog the raise itself stamped. The generic safety net
 * (`detectBlockingDialog`) is FOOTER-anchored (`DIALOG_FOOTER_RE`); the LANE MENU is not — a numbered
 * menu the reconcile names through `evaluateWaitState` becomes a fact through `describeMenuDialog`
 * regardless of footer, which is how Codex's hook-trust screen (`enter confirm · esc skip`, no
 * vocabulary footer) reaches the EM. So when
 * the footer-anchored detector answers null, this replays the lane-menu half — the same
 * `evaluateWaitState` -> `describeMenuDialog` sequence `_detectLaneMenuWait` runs, over the same screen
 * read, gated on the same two signals (no ready composer, the same quiet window).
 *
 * The kind never enters the id — `describeMenuDialog` hashes the window alone — so only "is this screen
 * a lane menu at all" is decided here. A read that is not `ok` answers `null`: the door cannot confirm
 * the dialog it was named, so it refuses `dialog_changed` rather than writing a key at a screen it never
 * saw.
 * @param {{ok:boolean, text?:string, composerVisible?:boolean, recognisedKind?:(string|null),
 *   quietMs?:number}|null} read the injected `readViewport` answer
 * @param {{providerId?:string}} [ctx] the lane's provider id, so `evaluateWaitState` reads with the SAME
 *   provider detector the reconcile did. Absent, the provider-agnostic detectors still name the menu.
 * @returns {string|null}
 */
function dialogIdOfRead(read, ctx = {}) {
  if (!read || read.ok !== true) return null;
  const dialog = detectBlockingDialog(read.text, {
    composerVisible: read.composerVisible === true,
    recognisedKind: read.recognisedKind || null,
    quietMs: Number(read.quietMs),
  });
  if (dialog) return dialog.dialog_id;
  // The lane-menu half of the same raise, gated exactly as `_detectLaneMenuWait` gates it: quiet, no
  // ready composer, and a menu the classifier names a `choice`. Off a menu the classifier answers
  // `none`, and the door keeps its refusal.
  if (read.composerVisible === true) return null;
  if (!(Number(read.quietMs) >= DIALOG_QUIET_MS)) return null;
  // Lazy require (see the note at the top of this file): `../wait-state` -> `../resume-viewport-classifier`
  // -> the CTM-only `strip-ansi`, which is absent when the capability census loads this module from the
  // repo root. Only reached once the footer-anchored detector above has answered null.
  // eslint-disable-next-line global-require
  const { evaluateWaitState } = require('../wait-state');
  const ws = evaluateWaitState({ providerId: ctx.providerId, viewportText: read.text });
  if (!ws || ws.kind !== 'choice') return null;
  const menu = describeMenuDialog(read.text, { kind: ws.kind });
  return menu ? menu.dialog_id : null;
}

/**
 * The lane's LIVE blocking dialog, as the progress ledger's `dialog` fact — the
 * fact whose row carries the excerpt the EM answers on. It lives here, beside the key door, because
 * the two are one subject ("what dialog is on this lane, and how does the EM answer it") and because
 * lib/program/watchdog-wiring.js is at its file-size ceiling: the ledger's tick calls this instead of
 * growing a second reading of the same liveness.
 *
 * Reads NOTHING but its arguments: the caller hands over the lane's liveness (lib/program/
 * lane-liveness.js#laneLiveness) and the lane's own activity stamp. `state:'live'` + `block_code:
 * 'dialog'` is the exact verdict (a dialog-blocked session STAYS live — see lane-liveness.js); a
 * liveness that is anything else, or one whose recorded dialog carries no id, is NO fact. The id is
 * required on purpose: the EM's tool fences on it (`dialog_changed`), so a row that cannot name
 * one is unanswerable.
 *
 * The `sinceMs` is the lane's own activity stamp — the newest agent output, which for a dialog IS when
 * the screen painted it and stopped. Null is passed through (the row then carries no age): a lane CTM
 * cannot stamp must still reach its EM.
 * @param {{liveness?:object|null, activityMs?:number|null}} args
 * @returns {{dialog_id:string, excerpt:string, dialog_kind:string|null, sinceMs:number|null}|null}
 */
function dialogFactFor({ liveness, activityMs = null } = {}) {
  if (!liveness || String(liveness.state || '') !== 'live' || String(liveness.block_code || '') !== 'dialog') return null;
  const dialogId = liveness.dialog_id === undefined || liveness.dialog_id === null ? '' : String(liveness.dialog_id).trim();
  if (!dialogId) return null;
  const at = Number(activityMs);
  // The dialog's KIND rides
  // the fact itself — `outside_read` names the read-permission menu, anything else is the generic `choice`
  // menu. It is null-normalized here (never ''), so the progress ledger can carry the real kind through to
  // the rendered line instead of re-guessing it from the excerpt text.
  const rawKind = liveness.dialog_kind;
  // A usage-limit dialog carries the episode's display facts (`usageLimit` on the
  // liveness, put there by server/parts/30-wait-state.js). It rides the fact AS-IS and ONLY when the
  // liveness named one, so a `choice`/`outside_read` fact keeps its exact four-key shape.
  const usageLimit = liveness.usageLimit && typeof liveness.usageLimit === 'object' ? liveness.usageLimit : null;
  return {
    dialog_id: dialogId,
    excerpt: typeof liveness.dialog === 'string' ? liveness.dialog : '',
    dialog_kind: rawKind === undefined || rawKind === null || rawKind === '' ? null : String(rawKind),
    sinceMs: Number.isFinite(at) && at > 0 ? Math.trunc(at) : null,
    ...(usageLimit ? { usage_limit: usageLimit } : {}),
  };
}

/**
 * One lane's liveness, as the ledger's tick reads it: the reader, or null when none is wired. An
 * unreadable runtime map answers "unknown" — never a failed tick (the tick's whole pass is bounded,
 * and a lane with no verdict simply carries no dialog fact). Named for the reader it wraps so it never
 * reads as a second liveness CLASSIFIER (that is lib/program/lane-liveness.js, and there is one).
 * @param {((sessionId:string)=>(object|null))|null} reader
 * @param {string|null|undefined} ctmSessionId
 * @returns {object|null}
 */
function readLiveness(reader, ctmSessionId) {
  if (typeof reader !== 'function' || !ctmSessionId) return null;
  try {
    return reader(String(ctmSessionId)) || null;
  } catch {
    return null; // expected: an unreadable runtime map reads "unknown" — never a failed tick
  }
}

module.exports = {
  KEY_BYTES,
  KEYS,
  KEY_BUDGET,
  bytesForKey,
  keysSentForDialog,
  dialogIdOfRead,
  dialogFactFor,
  readLiveness,
};

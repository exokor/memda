'use strict';

// The RULING OPEN-ITEMS
// PUSH. After a ruling is filed, CTM tells the EM of every program in the fan-out set what is open
// there and may therefore be settled by the owner's words — one `attention` row per program.
//
// THE RULE (verbatim in spirit). CTM does not guess which items the ruling settles. It lists ALL
// of them — every open follow-up, every open owner question of the program, and every `open`/`escalated`
// lane question — newest first, at most 20 lines plus an "and N more" line, and sends NOTHING when the
// list is empty. Each listed follow-up records the ruling id in `rulings_listed_json` (idempotent), so a
// reader can answer "which ruling named this?" the other way round.
//
// NO SECOND EVENT WRITER. The row is enqueued through the SAME writer the watchdog uses for its
// EM `attention` rows (lib/program/watchdog.js#enqueueProgramEvent, injected here as a dep), so no
// renderer, delivery class or store op is added — only a new `reason`.
//
// FAILURE IS REPORTED, NEVER THROWN. The ruling is already stored when this runs; a sweep failure
// costs a wake, never the ruling the owner gave. Every program is swept under its own try/catch and the
// whole call is wrapped again by the caller (lib/program/rulings.js#addRuling).
//
// With CTM_PROGRAM_FOLLOWUPS off, notify() enqueues nothing (the flag is read lazily, at call
// time, through lib/program/followups-flag.js).

const { programFollowupsEnabled } = require('./followups-flag');

// The cap: at most this many item lines, then "and N more".
const ITEM_MAX = 20;
// Verbatim: the one instruction the EM reads on the row.
const RULING_OPEN_ITEMS_NEXT_STEP = 'For each item, in this turn: start it (lane_create follows_up), '
  + 'settle it (memda_program_followup), answer it, or leave it open on purpose.';

/** An ISO stamp (or epoch ms) as a sortable number; an unreadable value sorts oldest (0). */
function msOf(value) {
  if (value === undefined || value === null || value === '') return 0;
  const parsed = typeof value === 'number' ? value : Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Line: `- fu_… [implement] <text> (from lane <slug>)` (the parenthetical only when a lane is known). */
function followupLine(row) {
  const slug = row && row.lane_slug ? ` (from lane ${String(row.lane_slug)})` : '';
  return `- ${String(row.id)} [${String(row.kind)}] ${String(row.text)}${slug}`;
}

/** Line: `- oq_… <ask>` (the ask is the card headline; fall back to the question text). */
function ownerQuestionLine(row) {
  const ask = row && (row.ask || row.question) ? String(row.ask || row.question) : '';
  return `- ${String(row.id)} ${ask}`;
}

/** Line: `- q_… lane <slug>: <question>`. */
function laneQuestionLine(row) {
  const slug = row && row.lane_slug ? String(row.lane_slug) : 'lane';
  return `- ${String(row.id)} lane ${slug}: ${String(row && row.question)}`;
}

/**
 * The ruling sweep.
 * @param {object} deps
 * @param {Function} deps.store the program store's single owner mutation: store(op, args)
 * @param {Function} deps.enqueueProgramEvent `(store, programId, target, kind, payload, at)` — the
 *   watchdog's own writer (lib/program/watchdog.js#enqueueProgramEvent), shared rather than copied
 * @param {Function} deps.emTargetFor `(programId) => emSessionId|null` — the program's active EM
 * @param {object} deps.followups the lib/program/followups.js instance (its `openForRuling` +
 *   `appendRulingListed` are the only readers/writers this module uses)
 * @param {Function} [deps.now] () => epoch ms
 * @param {object} [deps.log] a logger with `.error` (default console)
 */
function createRulingOpenItems(deps = {}) {
  const store = typeof deps.store === 'function' ? deps.store : (deps.store && deps.store.mutate);
  if (typeof store !== 'function') throw new TypeError('program/ruling-open-items: deps.store (op, args) is required');
  const enqueueProgramEvent = typeof deps.enqueueProgramEvent === 'function' ? deps.enqueueProgramEvent : null;
  if (!enqueueProgramEvent) throw new TypeError('program/ruling-open-items: deps.enqueueProgramEvent is required');
  const followups = deps.followups && typeof deps.followups === 'object' ? deps.followups : null;
  if (!followups || typeof followups.openForRuling !== 'function') {
    throw new TypeError('program/ruling-open-items: deps.followups (openForRuling) is required');
  }
  const clock = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const logger = deps.log && typeof deps.log.error === 'function' ? deps.log : console;
  const emTargetFor = typeof deps.emTargetFor === 'function' ? deps.emTargetFor : () => null;

  /** One program: collect the open items, and enqueue the attention row when there is at least one. */
  async function notifyOne({ rulingId, version, programId }) {
    const collected = await followups.openForRuling({ programId, rulingId, limit: ITEM_MAX });
    const items = [];
    for (const row of collected.followups || []) {
      items.push({ type: 'followup', id: String(row.id), at: msOf(row.created_at), line: followupLine(row) });
    }
    for (const row of collected.ownerQuestions || []) {
      items.push({ type: 'owner_question', id: String(row.id), at: msOf(row.asked_at_ms), line: ownerQuestionLine(row) });
    }
    for (const row of collected.laneQuestions || []) {
      items.push({ type: 'lane_question', id: String(row.id), at: msOf(row.asked_at), line: laneQuestionLine(row) });
    }
    if (!items.length) return false; // Nothing is sent when the list is empty
    items.sort((a, b) => b.at - a.at); // newest first
    const shown = items.slice(0, ITEM_MAX);
    const more = items.length - shown.length;
    const lines = shown.map((item) => item.line);
    if (more > 0) lines.push(`and ${more} more`);
    await enqueueProgramEvent(store, programId, emTargetFor(programId), 'attention', {
      id: `ruling_open_items:${rulingId}:${programId}`,
      reason: 'ruling_open_items',
      detail: `Ruling ${rulingId} (v${version}) was added. Open items it may settle:\n${lines.join('\n')}`,
      next_step: RULING_OPEN_ITEMS_NEXT_STEP,
      ruling_id: rulingId,
      items: shown.map((item) => ({ type: item.type, id: item.id })),
    }, clock());
    // Each LISTED follow-up records the ruling id (idempotent). REPORT-only — the row is already
    // enqueued, so a failed bookkeeping write must not undo the push.
    for (const item of shown) {
      if (item.type !== 'followup') continue;
      try {
        await followups.appendRulingListed(item.id, rulingId);
      } catch (error) {
        logger.error('[ruling-open-items] could not record the ruling on follow-up', item.id, (error && error.message) || error);
      }
    }
    return true;
  }

  /**
   * Sweep every program in the fan-out set. Never throws — a failed program is logged and the
   * rest continue.
   * @returns {Promise<{sent:number, skipped?:string}>}
   */
  async function notify({ rulingId, version = 0, programIds = [] } = {}) {
    const rid = rulingId === undefined || rulingId === null ? '' : String(rulingId);
    if (!rid) return { sent: 0 };
    if (!programFollowupsEnabled()) return { sent: 0, skipped: 'flag_off' };
    const targets = Array.isArray(programIds) ? programIds.map((id) => String(id)).filter(Boolean) : [];
    let sent = 0;
    for (const programId of targets) {
      try {
        if (await notifyOne({ rulingId: rid, version: Number(version) || 0, programId })) sent += 1;
      } catch (error) {
        // REPORT: the ruling is already stored — the sweep only costs a wake.
        logger.error('[ruling-open-items] sweep failed for program', programId, (error && error.message) || error);
      }
    }
    return { sent };
  }

  return Object.freeze({ notify });
}

module.exports = {
  createRulingOpenItems,
  RULING_OPEN_ITEMS_NEXT_STEP,
  followupLine,
  ownerQuestionLine,
  laneQuestionLine,
};

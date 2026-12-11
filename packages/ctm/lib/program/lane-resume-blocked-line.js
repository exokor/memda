'use strict';

// The EM's ONE sentence for a resume-blocked notice (`lane.resume_blocked`) — the lane sat on a screen
// CTM did not answer (a menu, a generic dialog, or a screen the resume hard ceiling gave up on) long
// enough that only the EM can clear or end it. A sibling module for the same reason
// lib/program/lane-silence-line.js is one: lib/program/events-render.js is at its size cap, so the
// sentence lives here and the renderer's own `case` is one call. PURE — the payload is the whole input,
// no clock, no I/O, no `process.env`, and NO requires (the leaf the renderer can pull in without a cycle,
// since the producer in lib/program/lane-resume-blocked.js is the one that reaches lib/program/lane-key.js
// and lib/program/lane-dialog-owner.js).
//
// FIT. The renderer clips to LINE_BODY_MAX (398 chars) and `clip` truncates the TAIL, so a long excerpt
// would otherwise eat the slug and the key list — the two things the EM needs to act. The excerpt is
// therefore BUDGETED here: the slug and the key hint are laid down first and the excerpt is the part that
// gives way (a trailing ellipsis marks the cut). The advertised keys are the producer's own
// (`keys_hint`, from lib/program/lane-dialog-owner.js#laneDialogOwnerKeys), never re-derived here.

/**
 * @param {object} [payload] the `lane.resume_blocked` payload: `slug` (or `ticket_id`), `title`,
 *   `excerpt`, `keys_hint`
 * @param {number} [max] the renderer's line budget (LINE_BODY_MAX by default)
 * @returns {string} the sentence, with NO `watchdog: ` prefix (the renderer adds any)
 */
function laneResumeBlockedLine(payload = {}, max = 398) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const slug = String(p.slug || p.ticket_id || 'unknown').trim() || 'unknown';
  const title = p.title === null || p.title === undefined || String(p.title).trim() === ''
    ? '' : `: ${String(p.title).trim()}`;
  const keys = String(p.keys_hint || '').trim();
  const head = `Lane ${slug} is stuck on a screen CTM did not answer${title}. `;
  const tail = `Answer with memda_program_lane_key${keys ? ` (keys: ${keys})` : ''} or end the lane.`;
  // Whitespace folded to single spaces so a multi-line viewport excerpt stays one line.
  const excerpt = String(p.excerpt == null ? '' : p.excerpt).replace(/\s+/g, ' ').trim();
  if (!excerpt) return `${head}${tail}`;
  const label = 'Excerpt: ';
  const budget = Math.max(0, Math.floor(Number(max) || 0) - head.length - tail.length - label.length - '. '.length);
  const shown = excerpt.length > budget
    ? (budget > 1 ? `${excerpt.slice(0, budget - 1).trimEnd()}…` : '')
    : excerpt;
  return shown ? `${head}${label}${shown}. ${tail}` : `${head}${tail}`;
}

module.exports = { laneResumeBlockedLine };

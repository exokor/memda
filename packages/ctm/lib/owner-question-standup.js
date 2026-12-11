'use strict';

// The standup "Waiting on
// you" overlay. A session that asked its owner a question and kept working used to read
// "Work is still running; no operator action is needed yet." — a sentence that can let a long owner
// wait go unnoticed. This module rewrites a built snapshot's card so the open question IS the goal.
//
// WHY A SEPARATE MODULE. lib/session-standup.js is size- and function-frozen (the classifier is at its
// own-line ceiling), so the rule lives here and is applied to the built snapshot by its caller instead
// of inside `classifySessionStandup`. It walks the snapshot's session cards — `snapshot.sessions`, the
// very card objects `snapshot.lanes[].sessions` shares — so one pass covers every surface.
//
// PURE AND FAIL-OPEN. The reader is injected (`openOwnerQuestions(sessionId)` -> rows, oldest first);
// with no reader, with the flag off, or when the reader THROWS, the snapshot is returned untouched.
// A throw is REPORTed, never propagated: a card must never fail to render because the question store
// is unreadable, and a session with no open question is byte-identical to before.
//
// The age stamp is the store's own `formatAge` ("2h 0m", "23h 7m"), so the card and the delivery
// block never disagree about how long the owner has been waited on.

const { ownerQuestionsEnabled, formatAge } = require('./program/owner-questions');

const GOAL_PREFIX = 'Waiting on you: ';
const GOAL_MAX_CHARS = 120;

// The standup file's own truncation (whitespace collapsed, `...` when clipped) — kept local so this
// module does not reach back into the frozen file for one leaf.
function truncateText(value, max = GOAL_MAX_CHARS) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).trim()}...`;
}

// Every card a snapshot carries. `sessions` and the per-lane `sessions` are the same objects
// (buildSessionStandupSnapshot filters one array), so reading `sessions` alone is not enough when a
// caller hands in a lanes-only snapshot: flatten both, deduped by identity.
function snapshotCards(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return [];
  const cards = [];
  const seen = new Set();
  const push = (card) => {
    if (!card || typeof card !== 'object' || seen.has(card)) return;
    seen.add(card);
    cards.push(card);
  };
  for (const card of Array.isArray(snapshot.sessions) ? snapshot.sessions : []) push(card);
  for (const lane of Array.isArray(snapshot.lanes) ? snapshot.lanes : []) {
    for (const card of lane && Array.isArray(lane.sessions) ? lane.sessions : []) push(card);
  }
  return cards;
}

/**
 * While a session has open questions the card says so. `openOwnerQuestions(sessionId)` answers the
 * open rows oldest-first (the store's `openSummary`); row 0 is the question the card names.
 * @param {object} snapshot the object buildSessionStandupSnapshot returned (mutated in place, returned)
 * @param {Function|null} openOwnerQuestions the injected reader, `(sessionId) => rows`
 * @param {number} nowMs the clock the age stamp is measured from
 * @returns {object} the same snapshot
 */
function applyOwnerQuestionsToStandup(snapshot, openOwnerQuestions, nowMs) {
  if (typeof openOwnerQuestions !== 'function' || !ownerQuestionsEnabled()) return snapshot;
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  for (const card of snapshotCards(snapshot)) {
    const sessionId = card.id || card.sessionId;
    if (!sessionId) continue;
    let rows;
    try {
      rows = openOwnerQuestions(String(sessionId));
    } catch (error) {
      // REPORT: the reader is the caller's; a throw here leaves THIS card unchanged rather than
      // taking the whole snapshot down.
      console.error('[owner-question-standup] open owner questions read failed:', (error && error.message) || error);
      continue;
    }
    const oldest = Array.isArray(rows) ? rows[0] : null; // oldest first
    if (!oldest || !oldest.question) continue;
    card.goal = truncateText(`${GOAL_PREFIX}${oldest.question}`, GOAL_MAX_CHARS);
    card.recommendation = `Answer the open question in the session (asked ${formatAge(now - Number(oldest.asked_at_ms))} ago).`;
  }
  return snapshot;
}

module.exports = { applyOwnerQuestionsToStandup };

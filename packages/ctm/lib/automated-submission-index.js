'use strict';

// CTM types automated
// prompts into an agent's PTY (Super Agent program updates, session asks). The provider
// records them as ordinary user text, so the stored row is `human` and each one used to
// become a full "YOU" turn. CTM already knows exactly which text it wrote — its own
// submission ledger, `ctm_remote_submissions` + `ctm_remote_submission_text`
// (lib/remote-relay-store.js) — so this module is the exact join between that ledger and a
// stored row.
//
// Identification is by TEXT HASH, never by a prefix: a prefix ("[program ") would also
// match an owner pasting an update, and a spliced draft must stay `human`. The
// normalisation is the one the PTY write itself uses
// (shared PTY write: CRLF -> LF, then trim — lib/remote-submission-observer.js).
//
// The join happens at READ TIME: the page models ask this
// module for the automation envelope of a prompt's text and add it to the outgoing record.
// Nothing is written, no migration is needed, and history is covered without a backfill.
//
// Read-only, prepared statements, per-session in-memory cache that refreshes on a miss
// whose newest ledger row is newer than the cache. A DB fault answers "no match" (logged
// once) — a page build never throws because a ledger read failed.
//
// For rows whose `source` was stripped by an older status sweep that replaced
// result_json, the message-id family is the fallback:
// `pe-`/`lane-`/`park-` are CTM's own automated submissions even when the stored source is
// `unknown`.

const crypto = require('node:crypto');

const { boolFlag, registerFlag } = require('./env-flags');
// The ONE paste recogniser (public/js/pasted-content.js, Claude Code's strict wrapper rule).
const { soleBody } = require('../public/js/pasted-content.js');

const FLAG = 'CTM_CONVO_SESSION_UPDATES';
registerFlag(FLAG, {
  kind: 'bool',
  default: true,
  expires: null,
  desc: 'Mark CTM\'s own automated PTY submissions (program updates, session asks) on the conversation '
    + 'page models, by an exact join against the submission ledger; 0 makes every page skip the lookup',
});

// The relay sources CTM sets for text IT wrote (server/parts/13-remote-terminal.js). Queue
// autosend, phone sends and remote-api sends are the OWNER's text and are deliberately absent.
// `session-ask` and `landing-rewake` are kept for completeness but are not written by any
// producer today: session asks and landing notices arrive as `program-events`.
const AUTOMATED_SOURCES = Object.freeze(['program-events', 'program-lane', 'session-ask', 'landing-rewake']);

// id-family fallback: message-id prefixes CTM's own producers mint. Used only when the
// stored `source` is missing/unknown (an older sweep replaced result_json), so an
// already-damaged row is still recognised as CTM-automated text.
const AUTOMATED_ID_PREFIXES = Object.freeze(['pe-', 'lane-', 'park-']);

// The fallback label when a message id carries no program-event slug.
const SOURCE_LABELS = Object.freeze({
  'program-events': 'program update',
  'program-lane': 'program lane',
  'session-ask': 'session ask',
  'landing-rewake': 'landing update',
});

/** The one flag read; off makes the classifier skip the ledger lookup entirely. */
function sessionUpdatesEnabled() {
  return boolFlag(FLAG, true);
}

/** The PTY-write normalisation: unwrap a sole paste block, then CRLF (and bare CR) -> LF, then trim. */
function normalizeSubmissionText(text) {
  const raw = String(text == null ? '' : text);
  // The ledger stores what CTM WROTE into the PTY, which is never paste-wrapped, while Claude
  // Code stores the same write inside its paste envelope when it spans lines. Hash the BODY so the
  // join still hits; the ledger side is already unwrapped, so this is one-sided.
  const body = typeof soleBody === 'function' ? soleBody(raw) : null;
  return (body === null ? raw : body).replace(/\r\n?/g, '\n').trim();
}

/** sha256 hex of the normalised text — the index key. */
function submissionTextHash(text) {
  return crypto.createHash('sha256').update(normalizeSubmissionText(text), 'utf8').digest('hex');
}

function _safeJson(value) {
  if (value == null) return null;
  if (typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    /* expected: a malformed ledger/event payload is simply not an automated source */
    return null;
  }
}

/**
 * Consult an index if one is wired, for a stored user row's text.
 * Never throws into a page build; a missing/foreign index is simply no match.
 * @returns {{source: string, messageId: string, sender: string}|null}
 */
function automatedSubmissionHit(index, sessionId, text) {
  if (!index || typeof index.match !== 'function') return null;
  try {
    const hit = index.match(sessionId, text);
    return hit && typeof hit === 'object' ? hit : null;
  } catch {
    /* expected: match() already absorbs ledger faults; a page build must not throw either */
    return null;
  }
}

// (read time): the process-wide OPTIONAL index. Both page models ask for it through
// these two functions, so production wires ONE index per process over the handle it already
// reads with — the API server and each read-pool worker are separate processes — while tests
// inject a fake. An unwired process annotates nothing (null), never an error.
let _wiredIndex = null;

/** Wire (or clear, with null/false) the process-wide index. Not a per-request knob. */
function setAutomationIndex(index) {
  _wiredIndex = index && typeof index.match === 'function' ? index : null;
}

/**
 * `automatedSubmissionHit` against the wired index: the one call a page model makes.
 * @returns {{source: string, messageId: string, sender: string}|null}
 */
function wiredAutomationHit(sessionId, text) {
  return automatedSubmissionHit(_wiredIndex, sessionId, text);
}

// The frozen empty spread, so an unannotated row adds NO own property (every existing wire
// shape stays byte-identical when nothing is wired or nothing matches).
const NO_AUTOMATION = Object.freeze({});

/**
 * The `automation` spread for a stored row: `{ automation: {...} }` on an exact ledger hit,
 * otherwise the empty object. Only a user prompt can be text CTM typed, so every other kind
 * short-circuits before any hashing. Callers spread it unconditionally:
 * `{ ...row, ...automationField(sessionId, row) }`.
 * @returns {{automation?: {source: string, messageId: string, sender: string}}}
 */
function automationField(sessionId, row) {
  if (!row || row.kind !== 'user_prompt') return NO_AUTOMATION;
  const hit = wiredAutomationHit(sessionId, row.text);
  return hit ? { automation: hit } : NO_AUTOMATION;
}

/**
 * @param {object} deps
 * @param {() => object|null} deps.getDb  returns the (read-only-usable) sqlite handle
 * @param {() => object|null} [deps.getCoreDb]  the handle `program_events` lives on once the domain split
 *   has moved it out of the base file; absent -> the base handle (single file)
 * @returns {{ match(sessionId: string, text: string): ({source: string, messageId: string, sender: string}|null), invalidate(sessionId?: string): void }}
 */
function createAutomatedSubmissionIndex({ getDb, getCoreDb } = {}) {
  if (typeof getDb !== 'function') throw new TypeError('createAutomatedSubmissionIndex: getDb must be a function');
  const cache = new Map(); // sessionId -> { byHash: Map<hash, {source, messageId, sender}>, watermark: number }
  let warned = false;

  function warnOnce(err) {
    if (warned) return;
    warned = true;
    try {
      process.stderr.write(`[automated-submission-index] ledger read failed (no match): ${err && err.message ? err.message : err}\n`);
    } catch {
      /* expected: a closed stderr must not turn a diagnostic into an ingest failure */
    }
  }

  function handle() {
    const db = getDb();
    if (!db || typeof db.prepare !== 'function') throw new Error('no database handle');
    return db;
  }

  // `updated_at` moves on every submission transition; `created_at` covers a row whose
  // accepted text was written before the last status change.
  function watermarkOf(db, sessionId) {
    const row = db.prepare(
      `SELECT MAX(COALESCE(s.updated_at, s.created_at)) AS newest
         FROM ctm_remote_submissions s
         JOIN ctm_remote_submission_text t ON t.message_id = s.message_id
        WHERE s.session_id = ?`).get(sessionId);
    return Number(row && row.newest) || 0;
  }

  function senderFor(db, messageId, source) {
    const match = /^pe-(\d+)$/.exec(messageId);
    if (match) {
      try {
        const eventDb = (typeof getCoreDb === 'function' && getCoreDb()) || db;
        const event = eventDb.prepare('SELECT kind, payload_json FROM program_events WHERE id = ?').get(Number(match[1]));
        if (event) {
          const payload = _safeJson(event.payload_json);
          const slug = payload && payload.slug != null ? String(payload.slug).trim() : '';
          if (slug) return `lane ${slug}`;
          if (event.kind) return String(event.kind);
        }
      } catch (err) {
        warnOnce(err); // program_events may be absent on an older database
      }
    }
    return SOURCE_LABELS[source] || source;
  }

  function build(db, sessionId) {
    const rows = db.prepare(
      `SELECT s.message_id AS message_id, s.result_json AS result_json, t.text AS text
         FROM ctm_remote_submissions s
         JOIN ctm_remote_submission_text t ON t.message_id = s.message_id
        WHERE s.session_id = ?`).all(sessionId);
    const byHash = new Map();
    for (const row of rows) {
      const result = _safeJson(row.result_json);
      const storedSource = result && result.source != null ? String(result.source) : '';
      const messageId = String(row.message_id || '');
      // Stored source first; the id family is the fallback for rows whose source was
      // swept away (server/init/07.js re-stamps `unknown`). Anything else is not CTM's text.
      let source = AUTOMATED_SOURCES.includes(storedSource) ? storedSource : null;
      if (!source) {
        const prefix = AUTOMATED_ID_PREFIXES.find((candidate) => messageId.startsWith(candidate));
        if (prefix) source = prefix === 'pe-' ? 'program-events' : 'program-lane';
      }
      if (!source) continue;
      byHash.set(submissionTextHash(row.text), { source, messageId, sender: senderFor(db, messageId, source) });
    }
    return { byHash, watermark: watermarkOf(db, sessionId) };
  }

  function match(sessionId, text) {
    if (!sessionUpdatesEnabled()) return null;
    const sid = String(sessionId == null ? '' : sessionId).trim();
    if (!sid) return null;
    const hash = submissionTextHash(text);
    try {
      const db = handle();
      let entry = cache.get(sid);
      if (!entry) {
        entry = build(db, sid);
        cache.set(sid, entry);
      } else if (!entry.byHash.has(hash) && watermarkOf(db, sid) > entry.watermark) {
        // A miss is the only reason to re-read: the reader's session is the one whose
        // ledger may have grown since the last ingest pass.
        entry = build(db, sid);
        cache.set(sid, entry);
      }
      return entry.byHash.get(hash) || null;
    } catch (err) {
      warnOnce(err);
      return null;
    }
  }

  function invalidate(sessionId) {
    if (sessionId === undefined) cache.clear();
    else cache.delete(String(sessionId == null ? '' : sessionId).trim());
  }

  return { match, invalidate };
}

module.exports = {
  AUTOMATED_SOURCES,
  AUTOMATED_ID_PREFIXES,
  SOURCE_LABELS,
  FLAG,
  sessionUpdatesEnabled,
  normalizeSubmissionText,
  submissionTextHash,
  automatedSubmissionHit,
  setAutomationIndex,
  wiredAutomationHit,
  automationField,
  createAutomatedSubmissionIndex,
};

'use strict';

// The ADVISORY readability signal for cross-session messages.
//
// THE MEASUREMENT. A message of ≥20 tokens is "flagged" when ≥8% of its tokens are GLUED — a
// single word that mixes letters and digits or runs case into digits (`actual3d8`, `EM968`, `fakeNode`,
// `24queueEXPECT`). Harnesses differ widely in how often they write such messages, and the signal
// still has false positives — hence: this is
// ADVISORY. Nothing here refuses a message, changes a status code, clips a body or reorders a field.
// A message whose wording trips the signal is delivered byte-identical; the sender just gets one extra
// field back, and the owner's board counts it.
//
// WHY IT IS ITS OWN MODULE. The four doors (lane message and program report in
// lib/api/programs/parts/02-handle-post.js, session ask and reply in lib/api/session-asks.js) all want
// the same three things — the verdict, the response field, the board tally — and each of those doors is
// a split part with a symbol manifest, so the shared code lives here instead of in four copies. The
// counters are deliberately in-memory, exactly like lib/program/em-lane-work.js: the question is "is
// this session drifting NOW", a process-local bounded Map is the right weight for it, and the durable
// half of the audit trail is the one session diagnostic each flagged message writes when a recorder is
// injected.
//
// FLAG. `readabilityEnabled(env)` is `env.CTM_MESSAGE_READABILITY !== '0'` — ON in source, never in a
// plist or .env. With the flag off, both the response field AND the board counter are off: one
// flag turns the whole signal off.

/** tokenizer, verbatim. `+`, quotes and punctuation are separators; `_.:-` stay inside a token. */
const TOKEN_RE = /[A-Za-z0-9_./:-]+/g;
/** floor: below this many tokens the share is noise, so nothing is flagged. */
const READABILITY_MIN_TOKENS = 20;
/** flagging threshold, chosen from a sweep of observed traffic.*/
const READABILITY_FLAG_SHARE = 0.08;

/** The one sentence a flagged sender reads. Never prefixed, suffixed or re-wrapped by a caller.*/
const READABILITY_NOTE = 'Delivered as written. The receiver and the owner read this in plain English: write full sentences and spell out every short name (EM968, actual3d8) the first time.';

/** The characters trimmed off both ends of a candidate token before it is judged.*/
const EDGE_TRIM_RE = /^[.:,;\-/]+|[.:,;\-/]+$/g;
/** A git sha (7-40 lowercase hex): an id, never pidgin. */
const SHA_RE = /^[0-9a-f]{7,40}$/;
/** A ULID job id (01 + 14 base32-alphabet chars): the only false-positive class found for Claude. */
const ULID_RE = /^01[0-9a-z]{14}$/;
/** A prefixed id (`<prefix>_<rest>`): structure, not jargon. */
const PREFIXED_ID_RE = /^(ask|rul|lane|prg|att|g|job|b)[_-]/i;
/** A path-ish token keeps at least one of these separators, so it never reads as one glued word. */
const INNER_SEPARATOR_RE = /[ ._-]/;
/** The glue test itself: letters run into digits/uppercase, or a digit runs into ≥2 lowercase letters. */
const GLUE_MIX_RE = /[a-z][A-Z0-9]|[0-9][a-z]{2,}/;
/** A capitalized English word (`Renderer`) is a word, not a glued id. */
const CAPITALIZED_WORD_RE = /^[A-Z][a-z]+$/;

/** The in-memory counter's bound, the same weight lib/program/em-lane-work.js keeps. */
const MAX_FLAGGED_SESSIONS = 512;
/** The window the board reads.*/
const FLAG_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Is ONE raw token glued? Exact rule, in the documented order:
 * trimmed of `.:,;-/`; length ≥ 7; not a sha, a ULID or a prefixed id; no inner separator; mixes
 * letters and digits; not a capitalized word.
 * @param {string} raw
 * @returns {boolean}
 */
function isGluedToken(raw) {
  const token = String(raw === undefined || raw === null ? '' : raw).replace(EDGE_TRIM_RE, '');
  if (token.length < 7) return false;
  if (SHA_RE.test(token)) return false;
  if (ULID_RE.test(token)) return false;
  if (PREFIXED_ID_RE.test(token)) return false;
  if (INNER_SEPARATOR_RE.test(token)) return false;
  if (!GLUE_MIX_RE.test(token)) return false;
  if (CAPITALIZED_WORD_RE.test(token)) return false;
  return true;
}

/**
 * pure verdict for one message.
 * @param {string} text the message as it will be delivered (never trimmed, never rewritten)
 * @returns {{tokens:number, glued:number, glued_share:number, examples:string[], flagged:boolean}}
 */
function messageReadability(text) {
  const source = typeof text === 'string' ? text : (text === undefined || text === null ? '' : String(text));
  const tokens = source.match(TOKEN_RE) || [];
  const examples = [];
  let glued = 0;
  for (const token of tokens) {
    if (!isGluedToken(token)) continue;
    glued += 1;
    const trimmed = token.replace(EDGE_TRIM_RE, '');
    if (examples.length < 5 && !examples.includes(trimmed)) examples.push(trimmed);
  }
  const gluedShare = tokens.length ? glued / tokens.length : 0;
  return {
    tokens: tokens.length,
    glued,
    glued_share: gluedShare,
    examples,
    flagged: tokens.length >= READABILITY_MIN_TOKENS && gluedShare >= READABILITY_FLAG_SHARE,
  };
}

/**
 * The one flag: ON in source unless the value is exactly '0'.
 * @param {Record<string,string|undefined>} [env]
 * @returns {boolean}
 */
function readabilityEnabled(env = process.env) {
  return !env || env.CTM_MESSAGE_READABILITY !== '0';
}

/** sessionId -> { title, count, lastMs }. Bounded like em-lane-work's counter: LRU, oldest evicted. */
const flaggedCounters = new Map();

const _key = (sessionId) => (typeof sessionId === 'string' ? sessionId : String(sessionId === undefined || sessionId === null ? '' : sessionId));

/** Re-insert so Map order is least-recently-noted first, then evict past the bound. */
function _touch(id, entry) {
  flaggedCounters.delete(id);
  flaggedCounters.set(id, entry);
  while (flaggedCounters.size > MAX_FLAGGED_SESSIONS) {
    const oldest = flaggedCounters.keys().next().value;
    if (oldest === undefined) break;
    flaggedCounters.delete(oldest);
  }
  return entry;
}

/**
 * Record ONE flagged message from a session. Keyed by session id (the board reads by id); the title is
 * carried along only so the board can label the row, and an empty title falls back to the id.
 * @param {string} sessionId the author's CTM session id
 * @param {string} [title] the author's rendered title ('' is fine — the id is the fallback)
 * @param {number} [nowMs] injectable clock (defaults to Date.now())
 */
function noteFlaggedMessage(sessionId, title, nowMs = Date.now()) {
  const id = _key(sessionId);
  if (!id) return;
  const at = Number.isFinite(nowMs) ? nowMs : Date.now();
  const label = typeof title === 'string' && title.trim() ? title.trim() : id;
  const entry = flaggedCounters.get(id);
  if (entry) {
    entry.count += 1;
    entry.lastMs = at;
    entry.title = label;
  }
  _touch(id, entry || { title: label, count: 1, lastMs: at });
}

/**
 * board block: `{ [sessionTitle]: count }` over the last 24 h for the sessions given, or null
 * when none of them sent a flagged message. The caller passes the program's member session ids (the
 * board's `lanes[].ctm_session_id` plus the EM), so a program never sees another program's tallies.
 * @param {Iterable<string>} programSessionIds
 * @param {number} [nowMs]
 * @returns {null | Record<string, number>}
 */
function flaggedMessagesFor(programSessionIds, nowMs = Date.now()) {
  const at = Number.isFinite(nowMs) ? nowMs : Date.now();
  const ids = new Set();
  for (const value of programSessionIds || []) {
    const id = _key(value);
    if (id) ids.add(id);
  }
  const out = {};
  let found = false;
  for (const [id, entry] of flaggedCounters) {
    if (!ids.has(id)) continue;
    if (at - entry.lastMs > FLAG_WINDOW_MS) continue;
    out[entry.title] = (out[entry.title] || 0) + entry.count;
    found = true;
  }
  return found ? out : null;
}

/**
 * The response field one door adds, or null when there is nothing to say.
 *
 * Fail-open by construction: an unreadable text, a flag read that throws, a counter that
 * misbehaves or a diagnostic recorder that is down all answer null, so the caller's response is exactly
 * what it was before this module existed. The message itself is never touched — this function only
 * reads it.
 *
 * Side effects, in order: the in-memory tally (`noteFlaggedMessage`) and, when a recorder was injected,
 * ONE `message-readability` session diagnostic. Both happen only for a flagged message with the flag on.
 *
 * @param {string} text
 * @param {{door?:string, sessionId?:string, title?:string, env?:object, nowMs?:number,
 *   recordSessionDiagnostic?:Function|null}} [opts]
 * @returns {null | {glued_share:number, examples:string[], note:string}}
 */
function readabilityField(text, opts = {}) {
  try {
    const verdict = messageReadability(text);
    if (!verdict.flagged) return null;
    if (!readabilityEnabled(opts.env)) return null;
    noteFlaggedMessage(opts.sessionId, opts.title, opts.nowMs);
    const recorder = opts.recordSessionDiagnostic;
    if (typeof recorder === 'function' && _key(opts.sessionId)) {
      try {
        recorder(_key(opts.sessionId), 'message-readability', { door: opts.door, glued_share: verdict.glued_share });
      } catch {
        /* expected: the audit row is best-effort — a recorder that throws must never cost the door its 2xx */
      }
    }
    return { glued_share: verdict.glued_share, examples: verdict.examples, note: READABILITY_NOTE };
  } catch {
    // expected: the readability signal is advisory — any throw here must leave the response as it
    // was, which is the null branch every caller already handles
    return null;
  }
}

/** Test-only: drop every entry so no test leaks a tally into the next. */
function _resetForTests() {
  flaggedCounters.clear();
}

module.exports = {
  TOKEN_RE,
  READABILITY_MIN_TOKENS,
  READABILITY_FLAG_SHARE,
  READABILITY_NOTE,
  MAX_FLAGGED_SESSIONS,
  FLAG_WINDOW_MS,
  isGluedToken,
  messageReadability,
  readabilityEnabled,
  readabilityField,
  noteFlaggedMessage,
  flaggedMessagesFor,
  _resetForTests,
};

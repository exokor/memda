'use strict';

// The owner-question CORE. An EM asks its owner a question and keeps working; this is the durable record
// of that question, the dedupe rule, the close rule and the "Waiting on the owner" block a later
// module rides on every CTM delivery. No HTTP, no MCP — this module owns the record, not the routes
// or the tools.
//
// THE FOUR RULES THIS MODULE OWNS
//   * Record.  One row per question, keyed `oq_` + 16 lowercase hex, holding the asking session
//     (taken from the bearer by the route, never a caller-named field), the question text (20..1000
//     chars) and `how_to_answer` (<= 300 chars).
//   * Dedupe.  Opening a question whose NORMALIZED text (lower-cased, whitespace collapsed) equals
//     an OPEN question of the same session returns that row with `reused: true`; it never inserts a
//     second row.
//   * Close.   A row leaves `open` in exactly two ways — `answered` (the owner-evidence reader
//     finds the owner's own words in a HUMAN-provenance row at or after `asked_at_ms`) or `withdrawn`
//     (the asking session, with a 10..300 char reason). Machine updates, session asks, agent turns and
//     the passage of time never close a row.
//   * Clock.   `schedule_base_ms` starts at `asked_at_ms` and moves to an owner prompt's time; the
//     reminder ages are 30 min, 2 h, 6 h, 24 h, then every 24 h, with NO cap: a row reminds
//     until it is answered, withdrawn or dismissed. The delivery itself is a later module's; this
//     module only answers "what is due".
//
// WHY THE MATCH IS SHARED. `close(answered)` accepts the words on EXACTLY the rule a grant uses
// (lib/program/grants.js#matchOwnerWordsRow, pulled out of `attestOwnerWords` for this caller): a
// quote that lives only in a program update or an ask does not count, and words CTM itself typed are
// refused. The reader is injected (`ownerEvidence`) and a reader that is missing, null or throwing is
// FAIL CLOSED (`owner_words_unverified`) — an unreadable evidence source must never become an answer.
//
// NO CLOCK OF ITS OWN. `nowMs` is injected (default `Date.now`) so a test drives the whole life cycle
// without a timer.
//
// WRITES RIDE THE OWNER MUTATION (the grants shape, lib/program/grants.js#createGrants). The store
// (`db.js#programStoreMutate`, the ops in lib/storage/program-store.js) owns every INSERT/UPDATE — a
// primary refuses a request-zone write (lib/main-db-census.js#_guardRequestDbOp); this module holds
// only a read handle for its SELECTs. The writes are therefore ASYNC and every caller awaits them
// (`open`, `close`, `recordAnswer`, `noteOwnerPrompt`, `markReminded`).

const crypto = require('node:crypto');
const { normalizeQuoteText, matchOwnerWordsRow } = require('./grants');
// The rule-1 miss mapping, shared VERBATIM with the grant door so both doors name
// the same miss the same way. Pure leaf (it requires ./owner-words-match only) — no cycle back here.
const { mapOwnerWordsMiss } = require('./owner-words-reasons');
const { grantTargetSummary } = require('./events-render');
// The evidence key a dismissal is keyed by, plus the ONE normalizer
// (re-exported below) that key and this store's dedupe share. Pure, leaf-backed (`./owner-words-match`)
// so this top-level import creates no load-order cycle back into this file.
const { questionEvidenceKey, questionNormalized } = require('./owner-question-evidence');
// The one hint the server fills in when an ask carries options but
// no how_to_answer. Defined HERE (push-guard.js requires this module and re-exports it), so no cycle.
const OPTION_HOW_TO_ANSWER = 'Tap an option, or reply in your own words.';

const OWNER_QUESTION_TEXT_MIN = 20;
const OWNER_QUESTION_TEXT_MAX = 1000;
const HOW_TO_ANSWER_MAX = 300;
// The ONE question the owner answers
// whitespace-collapsed, no newline, ending in "?". It is the card headline and is never cut — the
// producer's QUESTION_TITLE_MAX (300) is ≥ this cap and ≥ HOW_TO_ANSWER_MAX.
const ASK_MIN = 12;
const ASK_MAX = 200;
// The OPTION LABELS an owner question
// may carry (the phone draws one button per label). At most four — AskUserQuestion's own ceiling — each
// trimmed to 1..80 characters and deduped in first-seen order.
const OPTION_LABEL_MAX = 80;
const OPTIONS_MAX = 4;
const WITHDRAW_REASON_MIN = 10;
const WITHDRAW_REASON_MAX = 300;
// The optional facts string an asker may attach to a question. It
// is part of the evidence key, so a changed facts string is a new card; a caller that passes none is
// byte-identical to before.
const FACTS_MAX = 2000;

// Every `close()` refusal carries `field` AND `rule` (a short sentence naming
// what to fix), never a bare `code` — a caller that only sees `invalid_request` cannot tell the EM
// which argument was wrong or why. The `code`/`reason` VALUES are unchanged (callers and tests key on
// them); `field`/`rule` ride alongside. The EM relays `rule` to the owner.
const CLOSE_RULE_OWNER_WORDS = "required for state 'answered': the owner's own words, non-empty";
const CLOSE_RULE_REASON = `required for state 'withdrawn': ${WITHDRAW_REASON_MIN}..${WITHDRAW_REASON_MAX} characters`;
const CLOSE_RULE_STATE = "state must be 'answered', 'withdrawn' or 'dismissed'";
// A `withdrawn` close is refused while the question's linked follow-up is still open
// the follow-up must be settled first, so the owner's reminder cannot be silently retired under an item
// that is still waiting on them.
// The ONE exception is a NO-ACTION
// withdraw — `no_owner_action: true` says a grant or ruling already covers the work (or it is done), so
// the follow-up simply stops needing the owner instead of being settled. The rule names the flag, since
// that is the fix the caller reads.
const CLOSE_RULE_FOLLOWUP_OPEN = 'the linked follow-up is still open: settle it (done/waived/started), or — when nobody needs to act (a grant or ruling already covers it, or the work is done) — pass no_owner_action true, before withdrawing its reminder';
// The flag is meaningful for ONE state only; anywhere else it is an argument error, not a silent
// upgrade of an `answered`/`dismissed` close.
const CLOSE_RULE_NO_OWNER_ACTION = "no_owner_action is only valid with state 'withdrawn'";
const CLOSE_RULE_QUESTION_ID = 'no open question matches this id for this caller';
// The question's owner is the program's CURRENT EM when the row names a program (the
// asker otherwise), so a program whose EM changed hands still has a closer — and a TL never owns an
// EM-filed question.
const CLOSE_RULE_CALLER = "only the session that asked the question, or the program's current EM, may close it";
const CLOSE_RULE_NOT_OPEN = 'the question is already closed (only an open question can be closed)';
// (an idle program should dismiss itself rather than ask): the ONE note a CTM-internal
// close carries when the ASKING LANE has ended — the question's premise is gone, so nobody needs to act.
// Inside the 10..300 char bound a `withdrawn` row needs; the nearest neighbour is followup-sweep's
// `coveredNote`. Both the ends of the question (the ended-lane pass, and a lane-ended auto-settle) reuse
// this one string, so the board reads the same reason wherever CTM dismissed itself.
const NO_ACTION_NOTE_LANE_ENDED = 'The lane that asked this ended; nobody needs to act.';
// The `reason` a refused `answered` carries, turned into the one sentence the EM can act on. A reason
// this map does not know falls back to the bare reason, never to no rule at all.
const CLOSE_RULE_UNVERIFIED = Object.freeze({
  // A rule-1 miss is NAMED before it reaches the caller. The matcher's own
  // `quote_not_found` is mapped by lib/program/owner-words-reasons.js (the grant door maps it the same
  // way), so no door answers the bare reason — and `hint` carries the exact sentence beside it.
  transcript_behind: "CTM has not imported this session's latest prompt yet — it re-checks these words automatically, so do not ask the owner to retype or click",
  quote_not_in_transcript: 'no owner-typed row in the last 2 hours carries these words verbatim — pass the owner\'s exact words',
  quote_empty: 'the words were empty after whitespace normalization',
  not_human: 'the carrying row is not the owner — only owner-typed rows count',
  programmatic_match: "CTM itself delivered these words, so they are not the owner's own",
  evidence_unavailable: 'the owner-evidence source could not be read',
  reader_missing: 'no owner-evidence reader is configured for this session',
});
// 30 min, 2 h, 6 h, 24 h, then every 24 h (see `remindAgeMs`). no per-row cap
// REMIND_MAX is exported only for lib/progress-ledger.js's own (unchanged) cadence.
const REMIND_AGES_MS = Object.freeze([30 * 60e3, 2 * 3600e3, 6 * 3600e3, 24 * 3600e3]);
const REMIND_MAX = 8;
const BLOCK_ITEMS_MAX = 5;
const DAY_MS = 24 * 3600e3;

// Default ON in source; read as a parameter so a caller can pass an explicit env (never a raw
// `process.env.CTM_*` read — lint/flag-read.config.json routes flags through lib/env-flags.js).
function ownerQuestionsEnabled(env = process.env) {
  return env.CTM_OWNER_QUESTIONS !== '0';
}

/** `oq_` + 16 lowercase hex (crypto.randomBytes(8)). */
function newOwnerQuestionId() {
  return `oq_${crypto.randomBytes(8).toString('hex')}`;
}

/** The dedupe key lives in owner-question-evidence.js (over the owner-words leaf) and is re-exported
 * below, so the store's dedupe and the evidence key use the ONE function and this module needs no
 * second copy — see that file's header. */
function str(value) {
  return value === undefined || value === null ? '' : String(value);
}

/**
 * Normalize the OPTION LABELS a question may carry. Absent/empty is fine (no
 * buttons). Otherwise: an array of at most OPTIONS_MAX, each entry trimmed to 1..OPTION_LABEL_MAX
 * characters, deduped in first-seen order. Anything else is `{ok:false}` — the caller answers
 * `invalid_request` naming the `options` field rather than opening a question whose buttons it cannot
 * draw.
 */
function normalizeOptions(value) {
  if (value === undefined || value === null) return { ok: true, options: [] };
  if (!Array.isArray(value) || value.length > OPTIONS_MAX) return { ok: false, options: [] };
  const options = [];
  for (const raw of value) {
    const label = str(raw).trim();
    if (!label || label.length > OPTION_LABEL_MAX) return { ok: false, options: [] };
    if (!options.includes(label)) options.push(label);
  }
  return { ok: true, options };
}

/** The stored `options_json` — a JSON array, or NULL when there are no options, so an
 * option-less question's row is byte-identical to a previous one. */
function optionsJsonValue(options) {
  return Array.isArray(options) && options.length ? JSON.stringify(options) : null;
}

/**
 * Validate the ONE question line a new owner
 * question must carry. Whitespace is collapsed first; the RAW input must carry no newline; the
 * collapsed ask must be ASK_MIN..ASK_MAX characters and end in "?". A missing/blank ask is
 * `ask_required`; anything else is `ask_invalid` with the reason (`newline` | `length` | `not_a_question`).
 * @param {unknown} raw
 * @returns {{ok:true, ask:string}|{ok:false, code:'ask_required'|'ask_invalid', field:'ask', reason:string}}
 */
function validateAsk(raw) {
  const rawStr = str(raw);
  if (rawStr.trim() === '') return { ok: false, code: 'ask_required', field: 'ask', reason: 'required' };
  if (rawStr.includes('\n')) return { ok: false, code: 'ask_invalid', field: 'ask', reason: 'newline' };
  const collapsed = rawStr.replace(/\s+/g, ' ').trim();
  if (collapsed.length < ASK_MIN || collapsed.length > ASK_MAX) {
    return { ok: false, code: 'ask_invalid', field: 'ask', reason: 'length' };
  }
  if (!collapsed.endsWith('?')) return { ok: false, code: 'ask_invalid', field: 'ask', reason: 'not_a_question' };
  return { ok: true, ask: collapsed };
}

/** The row's `options_json` back as `string` — an unreadable or absent value is no
 * options, never a throw. */
function rowOptions(value) {
  if (value === undefined || value === null) return [];
  try {
    const parsed = JSON.parse(String(value));
    return Array.isArray(parsed) ? parsed.map((entry) => String(entry)) : [];
  } catch {
    /* expected: a value this column never held (a hand-edited row) is no options, never a throw */
    return [];
  }
}

/**
 * `23h 7m` / `7m` / `2d 2h` — the age stamp (floor minutes). Under 48 h the hours form reads
 * best; from 48 h up the days form takes over, because "50h 0m" is a number nobody counts back. A
 * missing or unparseable stamp is "0m", never "NaNd NaNh" (a row whose age cannot be read is not an
 * age the owner can act on).
 */
function formatAge(ageMs) {
  const raw = Number(ageMs);
  const minutes = Number.isFinite(raw) ? Math.max(0, Math.floor(raw / 60_000)) : 0;
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `${Math.floor(minutes / (24 * 60))}d ${Math.floor((minutes % (24 * 60)) / 60)}h`;
}

// The Nth reminder (0-based) is due this long after `schedule_base_ms`.
function remindAgeMs(count) {
  const index = Math.max(0, Number(count) || 0);
  if (index < REMIND_AGES_MS.length) return REMIND_AGES_MS[index];
  return REMIND_AGES_MS[REMIND_AGES_MS.length - 1] + (index - REMIND_AGES_MS.length + 1) * DAY_MS;
}

// The wire row: exactly the fields a route or the block renders, and nothing else.
function toRow(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    asker_session_id: String(row.asker_session_id),
    program_id: row.program_id === undefined || row.program_id === null ? null : String(row.program_id),
    question: String(row.question_text),
    // The one-line ask ('' on a legacy row that predates the column).
    ask: String(row.ask_text || ''),
    // The answer the owner
    // DELIVERED into this session, recorded while the row stays `open` ('' + null until the owner sends
    // one; `state` never moves on a delivery — only the asker closes the row).
    answer: String(row.answer_text || ''),
    answered_at_ms: row.answered_at_ms === undefined || row.answered_at_ms === null ? null : Number(row.answered_at_ms),
    answered_via: String(row.answered_via || ''),
    how_to_answer: String(row.how_to_answer || ''),
    // The option buttons the phone draws, empty when the question carries none (so a
    // previous row and an option-less one render identically).
    options: rowOptions(row.options_json),
    state: String(row.state),
    asked_at_ms: Number(row.asked_at_ms),
    closed_at_ms: row.closed_at_ms === undefined || row.closed_at_ms === null ? null : Number(row.closed_at_ms),
    close_note: row.close_note === undefined || row.close_note === null ? null : String(row.close_note),
    remind_count: Number(row.remind_count || 0),
    // The linked follow-up ('' / null on a plain question) and WHY a closed row
    // closed — 'answered' | 'withdrawn' | 'owner_dismissed'. Readers that need the dismissed-vs-withdrawn
    // distinction check `close_kind`.
    followup_id: row.followup_id === undefined || row.followup_id === null ? null : String(row.followup_id),
    close_kind: row.close_kind === undefined || row.close_kind === null ? null : String(row.close_kind),
  };
}

/**
 * The owner-question store.
 *
 * WRITES GO THROUGH THE OWNER MUTATION, READS THROUGH THE HANDLE (the grants rule,
 * lib/program/grants.js#createGrants): `store(op, args)` is db.js's single `programStoreMutate`
 * surface (the ops live in lib/storage/program-store.js), so the serving process holds no write
 * handle — a primary refuses a request-zone write (lib/main-db-census.js#_guardRequestDbOp). The
 * write methods (`open`, `close`, `recordAnswer`, `noteOwnerPrompt`, `markReminded`) therefore answer
 * a promise when the store is the production owner mutation and a caller MUST await them; every read
 * (`listOpen`, `listAllOpen`, the one-time `openSummary`/`openCount` map build, `dueReminders`, the row
 * read before a close) is a plain SELECT on `db()`.
 * @param {object} deps
 * @param {Function|object} deps.store the program store's single owner mutation: store(op, args)
 * @param {object|Function} deps.db the core READ handle the owner_questions table lives on
 * @param {() => number} [deps.nowMs] the clock
 * @param {Function|null} [deps.ownerEvidence] `(sessionId, sinceIso, programId) => evidence`
 *   The reader lib/api/session-asks.js#productionOwnerEvidence
 * @param {Function|null} [deps.listPendingGrants] `({emSessionId}) => rows` (lib/program/grants.js)
 */
function createOwnerQuestions(deps = {}) {
  const store = typeof deps.store === 'function' ? deps.store : (deps.store && deps.store.mutate);
  if (typeof store !== 'function') throw new TypeError('program/owner-questions: deps.store (op, args) is required');
  if (deps.db === undefined || deps.db === null) throw new TypeError('program/owner-questions: deps.db is required');
  const { nowMs = Date.now, ownerEvidence = null, listPendingGrants = null } = deps;
  // The follow-up record a linked question speaks to. OPTIONAL — a caller that
  // wires none keeps today's behaviour exactly (a plain question with no follow-up link). The core module
  // owns every line of its behaviour (lib/program/followups.js#onOwnerQuestionClosed).
  const followups = deps.followups && typeof deps.followups === 'object' ? deps.followups : null;

  // The owner-ask outbox's dirty
  // hook. OPTIONAL — a caller that does not wire it keeps today's behaviour exactly. Fired only when
  // a row's state actually moved (open: a NEW row; close: `changed:true`), never on a dedupe hit.
  const onChange = typeof deps.onChange === 'function' ? deps.onChange : null;
  // The close-BACK hook.
  // OPTIONAL — a caller that wires none keeps today's behaviour exactly. It fires AFTER a row's close is
  // durably written (never on a refusal, never on a dedupe hit), so a producer that opened this question
  // for something else can act on the owner's decision (the EM's refusal door routes a verified owner
  // "allow" back to the lane call it settles — lib/program/lane-denial-door.js#onOwnerQuestionClosed).
  const onClosed = typeof deps.onClosed === 'function' ? deps.onClosed : null;
  function _notifyOwnerAskChange(reason) {
    if (!onChange) return;
    try {
      onChange(reason);
    } catch (error) {
      // REPORT: the owner-ask view is a convenience; a fault there must never fail a question write.
      console.error('[owner-questions] owner-ask change hook failed:', (error && error.message) || error);
    }
  }

  const handle = () => {
    try {
      return typeof deps.db === 'function' ? deps.db() : deps.db;
    } catch {
      /* expected: a caller with no db module configured has nothing to read (the route answers 503) */
      return null;
    }
  };
  // One write. A store that is simply not wired answers `null` — the same "nothing to write to" state
  // the missing-handle path used to report; every other failure is the store's own and travels
  // unchanged (RETHROW).
  async function write(op, args) {
    try {
      return await store(op, args);
    } catch (error) {
      if (error && error.code === 'store_unavailable') {
        /* expected: no program store configured (a caller that configured only a read handle) */
        return null;
      }
      throw error; // RETHROW: a store failure is not an owner-question refusal
    }
  }
  const readRows = (sql, ...params) => {
    const db = handle();
    if (!db || typeof db.prepare !== 'function') return [];
    try {
      return db.prepare(sql).all(...params) || [];
    } catch {
      /* expected: no owner_questions table yet (a database that never opened a question) */
      return [];
    }
  };

  // ONE in-memory map serves every hot-path reader — the status overlay's count and the sidebar
  // chip's `? N` summary — so neither turns a broadcast into a SQLite read. It is
  // built ONCE (warm, off the request path — see the boot warm below) and kept in step by open/close
  // `openCount` is DERIVED from it, so the count and the rows can never disagree. Each list is
  // oldest-first (the order `listOpen` uses), and the rows carry exactly the fields the chip renders
  // ({id, question, asked_at_ms}) plus the `options` (the dialog's own labels — lib/owner-asks.js
  // #questionAsks reads them off this map).
  let summaries = null;
  // Each summary row also carries the delivered answer (`answerText`/`answeredAt`/
  // `answeredVia`) so the ask card can render "Sent to <session>: <answer>" from the read alone.
  function _summaryRow(row) {
    return {
      id: String(row.id),
      question: String(row.question_text),
      ask: String(row.ask_text || ''),
      how_to_answer: String(row.how_to_answer || ''),
      options: rowOptions(row.options_json),
      asked_at_ms: Number(row.asked_at_ms),
      answerText: String(row.answer_text || ''),
      answeredAt: row.answered_at_ms === undefined || row.answered_at_ms === null ? null : Number(row.answered_at_ms),
      answeredVia: String(row.answered_via || ''),
      // The evidence key this card is dismissed by.
      // A legacy row carries '' → computed here on read, from the same inputs the store hashed.
      evidenceKey: row.evidence_key ? String(row.evidence_key) : questionEvidenceKey({
        question: row.question_text, ask: row.ask_text, options: rowOptions(row.options_json), facts: row.facts_text,
      }),
    };
  }
  // THE build — the ONE statement this module issues, run at most once per instance (see `warm`).
  function buildSummaryMap() {
    summaries = new Map();
    for (const row of readRows(
      "SELECT asker_session_id, id, question_text, ask_text, how_to_answer, options_json, evidence_key, facts_text, asked_at_ms, answer_text, answered_at_ms, answered_via FROM owner_questions WHERE state = 'open' ORDER BY asked_at_ms ASC, rowid ASC",
    )) {
      const key = String(row.asker_session_id);
      const list = summaries.get(key) || [];
      list.push(_summaryRow(row));
      summaries.set(key, list);
    }
    return summaries;
  }
  // A reader here NEVER issues the SELECT once the map is warm. The defensive `if (!summaries)` covers
  // a caller that never warmed (a unit test) — it is NOT the request path in production: the store
  // warms itself at construction (see the boot warm at the bottom of createOwnerQuestions), which runs
  // off the WebSocket/HTTP request zone, so the status overlay's count on /ws/message never runs the
  // SELECT inside `runInRequestZone({method:'WS', pathname:'/ws/message'})` (lib/main-db-census.js).
  function summaryMap() {
    if (!summaries) buildSummaryMap();
    return summaries;
  }
  /**
   * Build the map ONCE, through the injected outside-request-zone runner (production:
   * lib/main-db-census.js#runOutsideRequestZone) so a first call that lands inside a request zone
   * cannot record the SELECT as a request-zone violation. Idempotent: a second call is a Map lookup
   * (the build only runs while `summaries` is unset).
   */
  function warm() {
    if (summaries) return;
    const run = typeof deps.outsideRequestZone === 'function' ? deps.outsideRequestZone : (fn) => fn();
    run(() => summaryMap());
  }
  // A row arrives OPEN (a resolved ownerQuestionOpen op result); it is spliced in oldest-first so the
  // map matches what a rebuild would have produced.
  function addSummary(sessionId, row) {
    const map = summaryMap();
    const key = String(sessionId);
    const list = map.get(key) || [];
    list.push(_summaryRow(row));
    list.sort((a, b) => a.asked_at_ms - b.asked_at_ms);
    map.set(key, list);
  }
  // A delivery replaces the stored answer IN PLACE on the already-open summary row, so
  // the next ask frame (the dirty hook below re-collects) carries it too — no rebuild, no second row.
  function setSummaryAnswer(sessionId, id, { answerText = '', answeredAt = null, answeredVia = '' } = {}) {
    const list = summaryMap().get(str(sessionId).trim());
    if (!list) return;
    const row = list.find((entry) => String(entry.id) === String(id));
    if (!row) return;
    row.answerText = str(answerText);
    row.answeredAt = answeredAt === undefined ? null : answeredAt;
    row.answeredVia = str(answeredVia);
  }
  function dropSummary(sessionId, id) {
    const map = summaryMap();
    const key = String(sessionId);
    const list = map.get(key);
    if (!list) return;
    const next = list.filter((row) => String(row.id) !== String(id));
    if (next.length) map.set(key, next);
    else map.delete(key);
  }
  /** The open questions of one session, oldest first — never a query after the first build. */
  function openSummary(sessionId) {
    const list = summaryMap().get(str(sessionId).trim());
    return list ? list.slice() : [];
  }
  function openCount(sessionId) {
    const list = summaryMap().get(str(sessionId).trim());
    return list ? list.length : 0;
  }

  function readRow(id) {
    const rows = readRows('SELECT * FROM owner_questions WHERE id = ? LIMIT 1', String(id));
    return rows.length ? rows[0] : null;
  }

  function listOpen(sessionId) {
    const id = str(sessionId).trim();
    if (!id) return [];
    return readRows(
      "SELECT * FROM owner_questions WHERE asker_session_id = ? AND state = 'open' ORDER BY asked_at_ms ASC, rowid ASC",
      id,
    ).map(toRow);
  }

  function listAllOpen() {
    return readRows(
      "SELECT * FROM owner_questions WHERE state = 'open' ORDER BY asked_at_ms ASC, rowid ASC",
    ).map(toRow);
  }

  /**
   * The whole write — the dedupe included — is ONE owner-mutation op
   * (`ownerQuestionOpen`), so a re-ask of the same normalized text returns the row already open
   * (`reused: true`) without a second insert, and the dedupe cannot race the insert.
   * ASYNC: the production store is db.js's `programStoreMutate` (a promise) — await it.
   */
  async function open({ askerSessionId, programId = null, question, ask, howToAnswer = '', options = [], followupId = null, facts = '', deadlineMs = null } = {}) {
    const sessionId = str(askerSessionId).trim();
    if (!sessionId) return { ok: false, code: 'invalid_request', field: 'asker_session_id' };
    const text = str(question).trim();
    if (text.length < OWNER_QUESTION_TEXT_MIN || text.length > OWNER_QUESTION_TEXT_MAX) {
      return { ok: false, code: 'invalid_request', field: 'question' };
    }
    // Every new open carries the ONE question the owner answers (12..200, no newline, ends "?").
    // A missing ask is `ask_required`; a malformed one is `ask_invalid` with its reason.
    const askCheck = validateAsk(ask);
    if (!askCheck.ok) return { ok: false, code: askCheck.code, field: 'ask', reason: askCheck.reason };
    // The option labels the phone draws as buttons. Validated here (≤ 4, 1..80 chars
    // deduped) so a caller cannot store a list the card cannot render; absent/[] stays NULL.
    const parsedOptions = normalizeOptions(options);
    if (!parsedOptions.ok) return { ok: false, code: 'invalid_request', field: 'options' };
    // The optional facts string (≤ 2000 chars) and deadline.
    // Absent/blank stays '' / NULL, so a caller that passes neither is byte-identical to before.
    const factsText = str(facts).trim();
    if (factsText.length > FACTS_MAX) return { ok: false, code: 'invalid_request', field: 'facts' };
    const deadline = deadlineMs === undefined || deadlineMs === null || deadlineMs === '' ? null : Number(deadlineMs);
    if (deadline !== null && !Number.isFinite(deadline)) return { ok: false, code: 'invalid_request', field: 'deadline_ms' };
    // How_to_answer is required (1..300) on new opens. Measured: every caller already supplies it
    // when options are given without it, the server fills the one hint that names the buttons.
    let how = str(howToAnswer).trim();
    if (!how && parsedOptions.options.length) how = OPTION_HOW_TO_ANSWER;
    if (how.length < 1 || how.length > HOW_TO_ANSWER_MAX) {
      return { ok: false, code: 'invalid_request', field: 'how_to_answer' };
    }
    const at = Number(nowMs());
    summaryMap(); // materialize BEFORE the insert, or the lazy build would count the row just written
    const result = await write('ownerQuestionOpen', {
      id: newOwnerQuestionId(),
      askerSessionId: sessionId,
      // An empty program id is NULL, never the string 'null' (the row's own rule).
      programId: programId === undefined || programId === null || str(programId).trim() === '' ? null : str(programId),
      questionText: text,
      questionNorm: questionNormalized(text),
      askText: askCheck.ask,
      howToAnswer: how,
      optionsJson: optionsJsonValue(parsedOptions.options),
      // The follow-up this question is the owner reminder for. Absent stays NULL
      // (a plain question); the ensure-only column is written by the store op.
      followupId: followupId === undefined || followupId === null || str(followupId).trim() === '' ? null : str(followupId).trim(),
      // The facts and deadline ride the row (the store computes/holds the key).
      factsText,
      deadlineMs: deadline,
      askedAtMs: at,
      scheduleBaseMs: at,
    });
    if (!result) return { ok: false, code: 'invalid_request', field: 'store_unavailable' };
    // `result.question` is the raw op row (question_text/asked_at_ms), the same shape a rebuild reads.
    // A SUPPRESSED re-ask (the owner already dismissed this evidence) inserts nothing and adds no
    // summary row — the card stays gone. It is NOT a change, so the dirty hook is silent too.
    if (!result.reused) addSummary(sessionId, result.question);
    // Only a NEW row is a change — a dedupe hit asks the owner nothing new.
    if (!result.reused) _notifyOwnerAskChange('question');
    return {
      ok: true, question: toRow(result.question), reused: Boolean(result.reused),
      ...(result.suppressed ? { suppressed: result.suppressed } : {}),
    };
  }

  /**
   * Record the answer the owner DELIVERED into the asker session. The row stays
   * `open` — this is not a close (the asker closes it) — and a second send REPLACES the stored answer.
   * The write is one guarded op (`ownerQuestionRecordAnswer`, still-unclosed rows only), so a row the
   * asker already closed is `changed:false`. `sessionId` is the session the text went to: a row belonging to
   * another asker is refused (`wrong_session`) rather than given a "Sent to …" it never received.
   * ASYNC: an owner-mutation write — await it.
   * @returns {Promise<{ok:boolean, changed:boolean, code?:string, question?:object}>}
   */
  async function recordAnswer({ id, sessionId = '', answerText = '', answeredVia = '', answeredAtMs } = {}) {
    const rowId = str(id).trim();
    if (!rowId) return { ok: false, changed: false, code: 'invalid_request' };
    const at = Number(answeredAtMs);
    const result = await write('ownerQuestionRecordAnswer', {
      id: rowId,
      askerSessionId: str(sessionId),
      answerText: str(answerText),
      answeredVia: str(answeredVia),
      answeredAtMs: Number.isFinite(at) ? at : Number(nowMs()),
    });
    if (!result) return { ok: false, changed: false, code: 'store_unavailable' };
    if (!result.changed) return { ok: false, changed: false, code: result.code || 'not_open' };
    const row = result.question;
    setSummaryAnswer(row.asker_session_id, rowId, {
      answerText: row.answer_text,
      answeredAt: row.answered_at_ms === undefined || row.answered_at_ms === null ? null : Number(row.answered_at_ms),
      answeredVia: row.answered_via,
    });
    _notifyOwnerAskChange('question'); // the ask's card content changed (still open) -> republish
    return { ok: true, changed: true, question: toRow(row) };
  }

  /** Whether an owner-question row is still `open` (one spelling of the state for the close/verdict paths). */
  function rowIsOpen(row) {
    return String(row && row.state) === 'open';
  }

  /**
   * The PRE-WRITE verdict for a queue-send that names this question.
   * Read BEFORE any PTY write, so a repeat or a settled row never pastes again
   * * not `open` -> { verdict:'settled', row }
   * * `answer_text` already equal -> { verdict:'duplicate', row }
   * * otherwise / unknown row -> { verdict:'deliver' }
   * NEVER throws: a store/read fault answers `deliver`, which is today's behaviour (the send stands).
   * @returns {Promise<{verdict:'deliver'|'duplicate'|'settled', row?:object}>}
   */
  async function deliveryVerdict({ id, text } = {}) {
    try {
      const rowId = str(id).trim();
      if (!rowId) return { verdict: 'deliver' };
      const row = readRow(rowId);
      if (!row) return { verdict: 'deliver' };
      if (!rowIsOpen(row)) return { verdict: 'settled', row };
      const recorded = str(row.answer_text);
      if (recorded && normalizeQuoteText(recorded) === normalizeQuoteText(str(text))) {
        return { verdict: 'duplicate', row };
      }
      return { verdict: 'deliver', row };
    } catch (error) {
      // REPORT: a store fault must never turn a would-be delivery into a refusal — the send stands.
      console.error('[owner-questions] delivery verdict read failed:', (error && error.message) || error);
      return { verdict: 'deliver' };
    }
  }

  /**
   * The post-delivery record. Records the delivered answer (today's
   * `recordAnswer`, so a second send REPLACES it and the row stays `open`) and, when the text is EXACTLY
   * one of the question's own option labels, closes the row `answered` through `closeRow` — the
   * option-button answer needs no transcript re-verification because CTM itself delivered it. A
   * free-text delivery is recorded and the row stays `open` (the asker closes it).
   * ASYNC: an owner-mutation write — await it.
   * @returns {Promise<{ok:boolean, changed:boolean, settled:boolean, code?:string, question?:object}>}
   */
  async function recordDelivery({ id, sessionId = '', answerText = '', answeredVia = '', answeredAtMs } = {}) {
    const recorded = await recordAnswer({ id, sessionId, answerText, answeredVia, answeredAtMs });
    if (!recorded.ok || !recorded.changed) {
      return { ok: recorded.ok, changed: false, settled: false, code: recorded.code, question: recorded.question };
    }
    const row = readRow(recorded.question && recorded.question.id);
    const text = str(answerText).trim();
    const via = str(answeredVia).trim();
    // An EXACT option-label match is the asker's own closed set — CTM delivered it, so it settles.
    if (row && text && rowOptions(row.options_json).includes(text)) {
      const closed = await closeRow(row, 'answered', `Answered from the card (${via}): ${text}`, 'answered');
      if (closed.ok) return { ok: true, changed: true, settled: true, question: closed.question };
      // RETHROW-free: the close raced another writer; the answer is still recorded (the row moved on).
      return { ok: true, changed: true, settled: false, code: closed.code, question: recorded.question };
    }
    return { ok: true, changed: true, settled: false, question: recorded.question };
  }

  /**
   * The owner's Dismiss of a question card. Closes the row `withdrawn` /
   * `close_kind='owner_dismissed'` through `closeRow`, on the owning machine (the decide route calls
   * this). IDEMPOTENT: a row already closed answers `{ok:true, changed:false}` and writes nothing.
   * NEVER throws — a store fault answers `{ok:false, changed:false}`, which the decide route reports and
   * then hides as today, so a Dismiss can never fail because the row write did.
   * @returns {Promise<{ok:boolean, changed:boolean, code?:string, question?:object}>}
   */
  async function ownerDismiss({ id } = {}) {
    try {
      const rowId = str(id).trim();
      if (!rowId) return { ok: false, changed: false, code: 'invalid_request' };
      const row = readRow(rowId);
      if (!row) return { ok: false, changed: false, code: 'not_found' };
      if (!rowIsOpen(row)) return { ok: true, changed: false, question: toRow(row) };
      const closed = await closeRow(row, 'withdrawn', 'Dismissed by the owner from the card', 'owner_dismissed');
      if (closed.ok) return { ok: true, changed: true, question: closed.question };
      // A close that raced another writer: the row is already gone, so the Dismiss is satisfied.
      return { ok: true, changed: false, code: closed.code, question: toRow(row) };
    } catch (error) {
      // REPORT: the hide the route performs next must still run — a row-write fault is not a failed dismiss.
      console.error('[owner-questions] owner dismiss failed:', (error && error.message) || error);
      return { ok: false, changed: false, code: 'store_unavailable' };
    }
  }

  /** The linked follow-up of an owner-question row, or null. Never throws. */
  async function _linkedFollowup(row) {
    const fid = row && row.followup_id ? String(row.followup_id) : null;
    if (!fid || !followups || typeof followups.get !== 'function') return null;
    try {
      return await followups.get({ id: fid });
    } catch (error) {
      // REPORT: an unreadable link must not block the close — the guard simply cannot see a follow-up.
      console.error('[owner-questions] could not read the linked follow-up:', (error && error.message) || error);
      return null;
    }
  }

  /** Tell the linked follow-up a close happened. REPORT-only — never undoes the close. */
  async function _notifyFollowupClosed(row, closeKind) {
    const fid = row && row.followup_id ? String(row.followup_id) : null;
    if (!fid || !followups || typeof followups.onOwnerQuestionClosed !== 'function') return;
    try {
      await followups.onOwnerQuestionClosed({
        questionId: String(row.id), followupId: fid, closeKind, at: Number(nowMs()),
      });
    } catch (error) {
      console.error('[owner-questions] could not update the linked follow-up on close:', (error && error.message) || error);
    }
  }

  /**
   * The one guarded move: the op reports `changed: false` for a row that is no longer open.
   * The stored `state` stays in the v70 CHECK set ('answered' | 'withdrawn'); `closeKind` carries
   * WHY (`'answered' | 'withdrawn' | 'owner_dismissed'`) into the ensure-only `close_kind` column.
   */
  async function closeRow(row, state, note, closeKind) {
    summaryMap(); // materialize BEFORE the update, so the removal is applied to a pre-close list
    const result = await write('ownerQuestionClose', {
      id: String(row.id), state, closedAtMs: Number(nowMs()), closeNote: note,
      closeKind: closeKind === undefined || closeKind === null ? state : String(closeKind),
    });
    if (!result) {
      return { ok: false, code: 'not_found', field: 'question_id', rule: CLOSE_RULE_QUESTION_ID };
    }
    if (!result.changed) {
      return { ok: false, code: 'not_open', field: 'question_id', rule: CLOSE_RULE_NOT_OPEN };
    }
    dropSummary(row.asker_session_id, row.id);
    _notifyOwnerAskChange('question'); // The row left `open`, so the ask is gone
    // The linked follow-up hears about the close (`answered` unblocks, `owner_dismissed` dismisses).
    await _notifyFollowupClosed(row, result.question && result.question.close_kind ? result.question.close_kind : closeKind);
    // The close-BACK hook, on the DURABLE close only — the row is settled above, so a fault
    // here must never change the answer the owner's click gets. The payload carries exactly what a
    // producer needs: which row, how it closed, and the closing text (the owner's own words on `answered`).
    await _notifyClosed(row, result.question && result.question.close_kind ? result.question.close_kind : closeKind, note);
    return { ok: true, question: toRow(result.question) };
  }

  /** Tell the close-back producer (`deps.onClosed`) about a durable close. REPORT-only. */
  async function _notifyClosed(row, closeKind, note) {
    if (!onClosed) return;
    try {
      await onClosed({ questionId: String(row.id), state: String(row.state || ''), closeKind, note: String(note === undefined || note === null ? '' : note) });
    } catch (error) {
      // REPORT: the close is already written — a faulty hook must never turn it into a refusal.
      console.error('[owner-questions] close-back hook failed:', (error && error.message) || error);
    }
  }

  /**
   * The session that OWNS an owner question. When the row names a program, that is the
   * program's CURRENT `programs.em_ctm_session_id` — so a question relayed from a lane's report (the
   * asker is already the EM) and a program whose EM changed hands both have a closer. Otherwise, and
   * whenever the program or the handle cannot be read, it is the asker. Never throws.
   */
  function ownerSessionOf(row) {
    const asker = str(row && row.asker_session_id).trim();
    const programId = row && row.program_id !== undefined && row.program_id !== null ? String(row.program_id).trim() : '';
    if (!programId) return asker;
    const db = handle();
    if (!db || typeof db.prepare !== 'function') return asker;
    try {
      // No `state` filter: an ended program still names the EM it had (programs.em_ctm_session_id is
      // never cleared), so a question filed by that EM is never orphaned.
      const program = db.prepare('SELECT em_ctm_session_id FROM programs WHERE id = ? LIMIT 1').get(programId);
      const em = program && program.em_ctm_session_id ? String(program.em_ctm_session_id).trim() : '';
      return em || asker;
    } catch (error) {
      // REPORT: an unreadable program table must not lock a question open — the asker can still close it.
      console.error('[owner-questions] could not read the program EM:', (error && error.message) || error);
      return asker;
    }
  }

  /**
   * The no-action close itself. The row goes `withdrawn` + `close_kind='no_owner_action'`
   * and, when a linked follow-up is still `open`, that follow-up's `needs_owner` drops to 0 — it STAYS
   * OPEN as the caller's own item, which is what keeps the intent whole. REPORT-only on the follow-up
   * write: the question is already closed, so a fault there must never turn the close into a refusal.
   */
  async function closeNoOwnerAction(row, why) {
    const closed = await closeRow(row, 'withdrawn', why, 'no_owner_action');
    if (!closed.ok) return closed;
    const linked = await _linkedFollowup(row);
    if (!linked || String(linked.state) !== 'open') return closed;
    const fid = row && row.followup_id ? String(row.followup_id) : String(linked.id);
    try {
      await write('programFollowupUpdate', { id: fid, patch: { needsOwner: false } });
    } catch (error) {
      console.error('[owner-questions] could not drop the linked follow-up\'s owner flag:', (error && error.message) || error);
    }
    return closed;
  }

  /**
   * CTM's OWN close of a question it decided nobody needs to act on (a usable grant
   * covers the push). The caller is CTM, not a session, so the caller check does not run — but the row
   * must still match, and the note carries the same 10..300 char bound a `withdrawn` row needs, so the
   * board shows WHY it closed. The linked follow-up is NOT touched here: the sweep owns both writes.
   */
  async function withdrawCovered({ id, note } = {}) {
    const row = readRow(str(id).trim());
    if (!row) return { ok: false, code: 'not_found', field: 'question_id', rule: CLOSE_RULE_QUESTION_ID };
    const why = str(note).trim();
    if (why.length < WITHDRAW_REASON_MIN || why.length > WITHDRAW_REASON_MAX) {
      return { ok: false, code: 'invalid_request', field: 'note', rule: CLOSE_RULE_REASON };
    }
    return closeRow(row, 'withdrawn', why, 'no_owner_action');
  }

  /**
   * CTM's OWN close of a question whose ASKING LANE has ended — there is nothing
   * left to act on, so the owner must never be reminded about it again. Like `withdrawCovered`, the caller
   * is CTM, not a session, so the caller check does not run — but (unlike `withdrawCovered`) the linked
   * follow-up is dropped to `needs_owner = 0` through the SAME path (`closeNoOwnerAction`), so the item
   * stays open as the EM's own while the owner is taken out of the loop. The note carries the same
   * 10..300 char bound a `withdrawn` row needs.
   * @returns {Promise<{ok:boolean, code?:string, field?:string, rule?:string, question?:object}>}
   */
  async function withdrawForEndedLane({ id, note } = {}) {
    const row = readRow(str(id).trim());
    if (!row) return { ok: false, code: 'not_found', field: 'question_id', rule: CLOSE_RULE_QUESTION_ID };
    const why = str(note).trim();
    if (why.length < WITHDRAW_REASON_MIN || why.length > WITHDRAW_REASON_MAX) {
      return { ok: false, code: 'invalid_request', field: 'note', rule: CLOSE_RULE_REASON };
    }
    return closeNoOwnerAction(row, why);
  }

  /**
   * The owner-words check, extracted so `answered` and the `dismissed` verify IDENTICALLY.
   * `null` = verified; otherwise the refusal object to hand straight back to the caller.
   */
  async function verifyOwnerWords(row, words) {
    // An EMPTY owner_words is refused; a ONE-CHARACTER quote (e.g. the owner's whole answer "A")
    // is allowed — but `matchOwnerWordsRow` matches by SUBSTRING, so "A" would be "found" inside almost
    // any owner-typed row. Keep the protection on the ROWS: for a one-character quote, count only rows
    // whose whole normalized text EQUALS it (the owner's entire message was that character). The shared
    // matcher and its other callers (grants, trial-route, delegate-override-basis, owner-merge-authority)
    // are untouched; a quote of 2+ characters keeps today's substring behaviour exactly.
    //
    // The mirror one-character
    // filter on the CTM SUBMISSION ledger is GONE. The CTM-delivery rule
    // (`submissionIsCtmDelivery`) already refuses to let CTM's own notice disqualify the owner's
    // one-character row: the notice is a `[program …]`/`<session-ask …>`/`[CTM] ` delivery, so it
    // cannot have produced a `human` row. `submissionEqualsQuote` is now redundant for producers, so
    // the entry list passes through unchanged and the shared matcher owns the whole rule.
    const quoteNorm = normalizeQuoteText(words);
    if (typeof ownerEvidence !== 'function') {
      /* expected: no evidence reader configured — fail closed, never a free close */
      return { ok: false, code: 'owner_words_unverified', reason: 'reader_missing', field: 'owner_words', rule: CLOSE_RULE_UNVERIFIED.reader_missing };
    }
    let evidence = null;
    try {
      evidence = await ownerEvidence(
        String(row.asker_session_id),
        new Date(Number(row.asked_at_ms)).toISOString(),
        row.program_id === undefined ? null : row.program_id,
      );
    } catch (error) {
      // REPORT: an unreadable evidence source must never become an answer — the row stays open and
      // the EM is told the words did not count.
      console.error('[owner-questions] owner evidence read failed:', (error && error.message) || error);
      return { ok: false, code: 'owner_words_unverified', reason: 'evidence_unavailable', field: 'owner_words', rule: CLOSE_RULE_UNVERIFIED.evidence_unavailable };
    }
    if (!evidence) {
      return { ok: false, code: 'owner_words_unverified', reason: 'evidence_unavailable', field: 'owner_words', rule: CLOSE_RULE_UNVERIFIED.evidence_unavailable };
    }
    const allRows = Array.isArray(evidence.transcriptRows) ? evidence.transcriptRows : [];
    const oneChar = quoteNorm.length === 1;
    const transcriptRows = oneChar
      ? allRows.filter((entry) => entry && typeof entry === 'object' && normalizeQuoteText(entry.text) === quoteNorm)
      : allRows;
    // The submission ledger passes through untouched — the CTM-delivery rule in the shared
    // matcher is what keeps a program notice from disqualifying the owner's row (see the header above).
    const submissions = Array.isArray(evidence.programmaticSubmissions) ? evidence.programmaticSubmissions : [];
    const match = matchOwnerWordsRow({
      transcriptRows,
      programmaticSubmissions: submissions,
      quoteNorm,
    });
    if (match.ok) return null;
    // The SAME rule-1 mapping the grant door uses, through this door's own
    // freshness-carrying evidence read. The window start is the ask's own `asked_at_ms` — the clock
    // judges the words against — and the pure matcher's bare reason never leaves this function.
    const miss = mapOwnerWordsMiss({
      reason: match.reason, quote: words, evidence, windowStart: new Date(Number(row.asked_at_ms)).toISOString(),
    });
    return {
      ok: false, code: 'owner_words_unverified', reason: miss.reason, field: 'owner_words',
      rule: CLOSE_RULE_UNVERIFIED[miss.reason] || `the owner's own words did not verify (${miss.reason})`,
      // Only a mapped rule-1 miss carries these three; a rule-2/3 miss keeps its earlier
      // shape exactly (`reason` + `field` + `rule`), so nothing downstream has to learn a new key.
      ...(miss.will_recheck === undefined ? {} : { will_recheck: miss.will_recheck }),
      ...(miss.detail ? { detail: miss.detail } : {}),
      ...(miss.hint ? { hint: miss.hint } : {}),
    };
  }

  /**
   * `answered` and the `dismissed` need the owner's OWN words, checked through the injected
   * evidence reader under the shared grants rule; `withdrawn` needs the asking session and a 10..300
   * char reason, and is refused `followup_open` while the linked follow-up is still open.
   *
   * A refused `answered` keeps the code `owner_words_unverified` and carries a `reason` naming WHY,
   * so the EM can tell the owner what to fix instead of guessing — one of `transcript_behind` |
   * `quote_not_in_transcript` | `quote_empty` (the three the bare `quote_not_found` becomes)
   * | `not_human` | `programmatic_match` | `evidence_unavailable` | `reader_missing`.
   *
   * EVERY refusal also carries `field` (which argument to fix) and `rule` (one
   * sentence naming why), so `invalid_request` is never bare.
   */
  async function close({ callerSessionId, id, state, ownerWords = '', reason = '', noOwnerAction = false } = {}) {
    const caller = str(callerSessionId).trim();
    const row = readRow(str(id).trim());
    if (!row) return { ok: false, code: 'not_found', field: 'question_id', rule: CLOSE_RULE_QUESTION_ID };
    if (caller !== String(row.asker_session_id) && caller !== ownerSessionOf(row)) {
      return { ok: false, code: 'not_asker', field: 'caller_session_id', rule: CLOSE_RULE_CALLER };
    }
    if (!rowIsOpen(row)) {
      // An asker re-closing an ALREADY-ANSWERED row is idempotent success
      // (Option answers settle at delivery, so the asker's normal close would otherwise fail). Any
      // other close on a non-open row keeps `not_open`, but now NAMES the terminal state/kind, so an
      // asker learns the owner dismissed it instead of a bare "already closed".
      if (String(state) === 'answered' && String(row.state) === 'answered') {
        return { ok: true, alreadyClosed: true, question: toRow(row) };
      }
      return {
        ok: false, code: 'not_open', field: 'state', rule: CLOSE_RULE_NOT_OPEN,
        state: String(row.state),
        closeKind: row.close_kind === undefined || row.close_kind === null ? String(row.state) : String(row.close_kind),
      };
    }
    // The no-action flag rides `withdrawn` only. Any other state is an argument error, so a
    // caller that meant "the owner answered, and nobody must act" is told rather than silently obeyed.
    if (noOwnerAction === true && state !== 'withdrawn') {
      return { ok: false, code: 'invalid_request', field: 'no_owner_action', rule: CLOSE_RULE_NO_OWNER_ACTION };
    }
    // The owner says stop. Stored as `withdrawn` + `close_kind='owner_dismissed'` (the v70 CHECK
    // needs no rebuild), and the linked follow-up moves to `dismissed` (settled_by 'owner').
    if (state === 'dismissed') {
      const words = str(ownerWords).trim();
      if (!words) {
        return { ok: false, code: 'invalid_request', field: 'owner_words', rule: CLOSE_RULE_OWNER_WORDS };
      }
      const miss = await verifyOwnerWords(row, words);
      if (miss) return miss;
      return closeRow(row, 'withdrawn', words, 'owner_dismissed');
    }
    if (state === 'answered') {
      const words = str(ownerWords).trim();
      if (!words) {
        return { ok: false, code: 'invalid_request', field: 'owner_words', rule: CLOSE_RULE_OWNER_WORDS };
      }
      // Words CTM itself DELIVERED from a card count as the owner's own, so
      // they close WITHOUT the transcript reader (which lags the delivery by minutes — an
      // incident). Only a delivery this store recorded, from a card surface, qualifies; every other
      // word still goes through `verifyOwnerWords` unchanged.
      const delivered = normalizeQuoteText(row.answer_text);
      const quoted = normalizeQuoteText(words);
      const via = str(row.answered_via).trim();
      if (delivered && quoted && (via === 'desktop' || via === 'phone') && (delivered === quoted || delivered.includes(quoted))) {
        const closed = await closeRow(row, 'answered', words, 'answered');
        if (closed.ok) return { ...closed, evidence: 'ctm_delivery' };
        return closed;
      }
      const miss = await verifyOwnerWords(row, words);
      if (miss) return miss;
      return closeRow(row, 'answered', words, 'answered');
    }
    if (state === 'withdrawn') {
      // The NO-ACTION withdraw. It needs no follow-up to be settled first — it drops the
      // linked follow-up's owner flag instead, so the item stays open (the intent: the work is not
      // lost) while the owner stops being asked about it. `close_kind` records WHY it closed, so the
      // board and an audit can tell it from a session's own withdraw. Same 10..300 char reason bound.
      if (noOwnerAction === true) {
        const whyNoAction = str(reason).trim();
        if (whyNoAction.length < WITHDRAW_REASON_MIN || whyNoAction.length > WITHDRAW_REASON_MAX) {
          return { ok: false, code: 'invalid_request', field: 'reason', rule: CLOSE_RULE_REASON };
        }
        return closeNoOwnerAction(row, whyNoAction);
      }
      // An EM withdrawing the question must have settled the follow-up it filed first — otherwise
      // the item would keep waiting with its owner reminder silently retired.
      const linked = await _linkedFollowup(row);
      if (linked && String(linked.state) === 'open') {
        return { ok: false, code: 'followup_open', field: 'state', rule: CLOSE_RULE_FOLLOWUP_OPEN };
      }
      const why = str(reason).trim();
      if (why.length < WITHDRAW_REASON_MIN || why.length > WITHDRAW_REASON_MAX) {
        return { ok: false, code: 'invalid_request', field: 'reason', rule: CLOSE_RULE_REASON };
      }
      return closeRow(row, 'withdrawn', why, 'withdrawn');
    }
    return { ok: false, code: 'invalid_request', field: 'state', rule: CLOSE_RULE_STATE };
  }

  /**
   * An owner-typed prompt restarts this session's reminder clock from that prompt's time.
   * ASYNC (an owner-mutation write): answers the number of re-keyed open rows.
   */
  async function noteOwnerPrompt(sessionId, atMs) {
    const id = str(sessionId).trim();
    const at = Number(atMs);
    if (!id || !Number.isFinite(at)) return 0;
    const result = await write('ownerQuestionNotePrompt', { askerSessionId: id, scheduleBaseMs: at });
    return Number(result && result.changes) || 0;
  }

  /** Every open row whose next reminder age has passed, oldest-scheduled first. */
  function dueReminders(atMs) {
    const at = Number(atMs);
    if (!Number.isFinite(at)) return [];
    const rows = readRows(
      "SELECT * FROM owner_questions WHERE state = 'open' ORDER BY schedule_base_ms ASC, asked_at_ms ASC, rowid ASC",
    );
    const due = [];
    for (const row of rows) {
      // NO cap. An owner question reminds until it is answered, withdrawn or dismissed
      // so the old `count >=
      // REMIND_MAX` skip is gone. `remindAgeMs` stays daily-forever after the first four ages, and
      // REMIND_MAX is still exported for lib/progress-ledger.js's own cadence.
      const count = Number(row.remind_count || 0);
      const base = Number(row.schedule_base_ms);
      if (!Number.isFinite(base)) continue;
      if (at - base < remindAgeMs(count)) continue;
      due.push({ row: toRow(row), ageMs: at - Number(row.asked_at_ms) });
    }
    return due;
  }

  /** Book one reminder on one row (the count is the age index). ASYNC: an owner-mutation write. */
  async function markReminded(id, atMs) {
    const result = await write('ownerQuestionMarkReminded', { id: str(id), remindedAtMs: Number(atMs) });
    return Number(result && result.changes) || 0;
  }

  // BOOT WARM (the
  // lib/program/pending-grant-summary.js precedent). The store is built by
  // lib/api/programs/parts/03-register.js#configure at boot — off every request zone — so building the
  // ONE map here means the FIRST read of it (the status overlay's `openCount` on /ws/message, via
  // server/init/07.js#ownerQuestionOpenCount) finds it warm and issues no SELECT inside
  // `runInRequestZone({method:'WS', pathname:'/ws/message'})`. Deferred one turn so a caller that
  // configures before the core handle is open (a test, or a boot ordering change) does not cache an
  // empty map; a closed/absent handle skips the build and leaves the map unbuilt for a later warm.
  setImmediate(() => {
    try {
      const h = handle();
      if (h && h.open !== false) warm();
    } catch (error) {
      // REPORT: a failed warm leaves the map unbuilt (a later reader builds it); never a boot fault.
      console.error('[owner-questions] summary warm failed:', (error && error.message) || error);
    }
  });

  /**
   * The DEADLINE RE-RAISE. For every OWNER-DISMISSED row
   * whose `deadline_ms` has arrived and that the owner dismissed before it (`closed_at_ms < deadline_ms`)
   * and that has no successor yet (`reraised_from` is the guard), open exactly ONE successor row — same
   * text/ask/options/facts, `reraised_from` naming the dismissed row, and an evidence key salted with
   * `deadline:<ms>` so the same-key suppression never eats it. A closed row is NEVER re-opened in
   * place. Idempotent: a second tick sees the successor and creates nothing.
   * ASYNC: written through the SAME `ownerQuestionOpen` op (no new op name, so no relay registration).
   * @returns {Promise<number>} how many successor rows were created
   */
  async function reraiseDue(atMs) {
    const at = Number(atMs);
    if (!Number.isFinite(at)) return 0;
    const due = readRows(
      `SELECT * FROM owner_questions
        WHERE close_kind = 'owner_dismissed' AND deadline_ms IS NOT NULL AND deadline_ms <= ?
          AND closed_at_ms IS NOT NULL AND closed_at_ms < deadline_ms
        ORDER BY rowid ASC`,
      at,
    );
    let created = 0;
    for (const row of due) {
      if (readRows('SELECT id FROM owner_questions WHERE reraised_from = ? LIMIT 1', String(row.id)).length) continue;
      const evidenceKey = questionEvidenceKey(
        { question: row.question_text, ask: row.ask_text, options: rowOptions(row.options_json), facts: row.facts_text },
        `deadline:${row.deadline_ms}`,
      );
      const result = await write('ownerQuestionOpen', {
        id: newOwnerQuestionId(),
        askerSessionId: row.asker_session_id,
        programId: row.program_id,
        questionText: row.question_text,
        questionNorm: row.question_norm,
        askText: row.ask_text,
        howToAnswer: row.how_to_answer,
        optionsJson: row.options_json,
        followupId: row.followup_id,
        evidenceKey,
        factsText: row.facts_text,
        deadlineMs: row.deadline_ms,
        reraisedFrom: String(row.id),
        askedAtMs: at,
        scheduleBaseMs: at,
      });
      // A suppressed/reused answer (an open successor already exists) is not a creation.
      if (result && !result.reused) {
        addSummary(row.asker_session_id, result.question);
        _notifyOwnerAskChange('question');
        created += 1;
      }
    }
    return created;
  }

  return {
    // `openSummary` is the sidebar chip's in-memory read; `openCount` is derived from
    // the same map, so the two hot-path readers can never disagree.
    open, close, listOpen, listAllOpen, openCount, openSummary, noteOwnerPrompt, dueReminders, markReminded,
    // The off-request-path build (idempotent) — exposed for the boot warm's callers and unit tests.
    warm,
    // The deadline re-raise the reminder tick drives.
    reraiseDue,
    // The delivered answer, recorded while the row stays open (the queue-send route
    // calls this on a delivered send that names the ask).
    recordAnswer,
    // The queue-send route's pre-write verdict and post-delivery
    // record, and the decide route's owner Dismiss.
    deliveryVerdict, recordDelivery, ownerDismiss,
    // reads the pending grants through the SAME grants surface the card route uses.
    pendingGrants: (sessionId) => (typeof listPendingGrants === 'function' ? (listPendingGrants({ emSessionId: str(sessionId) }) || []) : []),
    // `ownerSessionOf` is the closer rule as a read; `withdrawCovered` is CTM's own
    // no-action close, which the follow-up sweep calls when a usable grant already covers the push.
    // `withdrawForEndedLane` is CTM's own close when the ASKING LANE has ended
    // it also drops the linked follow-up's owner flag.
    ownerSessionOf, withdrawCovered, withdrawForEndedLane,
  };
}

// the block label per grant action (the grant line's own vocabulary, lib/program/events-render.js).
const GRANT_ACTION_LABEL = Object.freeze({
  git_push: 'push', npm_publish: 'publish', restart_primary: 'restart', other: 'other',
});

/** One item line per open question (oldest first) — the exact shape. */
function questionItemLine(row, nowMs) {
  const age = formatAge(nowMs - Number(row && row.asked_at_ms));
  const how = str(row && row.how_to_answer);
  const tail = how ? ` To answer: ${how}.` : '';
  return `${str(row && row.id)} · asked ${age} ago — ${str(row && row.question)}${tail}`;
}

/** One item line per pending grant — the exact shape. */
function grantItemLine(grant, nowMs) {
  const at = Date.parse(str(grant && grant.created_at));
  const age = Number.isFinite(at) ? formatAge(nowMs - at) : '0m';
  const action = str(grant && grant.action);
  const label = GRANT_ACTION_LABEL[action] || 'other';
  return `${str(grant && grant.id)} · ${label} grant pending ${age} — ${grantTargetSummary(action, grant && grant.target)}. To answer: the grant card in CTM.`;
}

/**
 * The "Waiting on the owner" block a
 * later module puts in every CTM delivery to a session with open questions or pending grants it asked for.
 * PURE. Items are oldest first, at most BLOCK_ITEMS_MAX then `+N more`; the last line tells the agent
 * to restate them. `''` when there is nothing to say, so a delivery without one is byte-identical to
 * today.
 * @param {{questions?:Array, pendingGrants?:Array, nowMs?:number}} input
 * @returns {string}
 */
function ownerQuestionBlock({ questions, pendingGrants = [], nowMs = Date.now() } = {}) {
  const at = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const items = [];
  for (const row of Array.isArray(questions) ? questions : []) {
    // Callers hand in `listOpen` rows (all open); a stray closed row is skipped rather than rendered.
    if (!row || String(row.state || 'open') !== 'open') continue;
    items.push({ sortMs: Number(row.asked_at_ms), line: questionItemLine(row, at) });
  }
  for (const grant of Array.isArray(pendingGrants) ? pendingGrants : []) {
    const created = Date.parse(str(grant && grant.created_at));
    items.push({ sortMs: Number.isFinite(created) ? created : 0, line: grantItemLine(grant, at) });
  }
  if (!items.length) return '';
  items.sort((a, b) => (Number.isFinite(a.sortMs) ? a.sortMs : 0) - (Number.isFinite(b.sortMs) ? b.sortMs : 0));
  const oldest = Number.isFinite(items[0].sortMs) ? items[0].sortMs : at;
  const lines = [`Waiting on the owner (${items.length}, oldest ${formatAge(at - oldest)}):`];
  items.slice(0, BLOCK_ITEMS_MAX).forEach((item, index) => lines.push(`${index + 1}. ${item.line}`));
  if (items.length > BLOCK_ITEMS_MAX) lines.push(`+${items.length - BLOCK_ITEMS_MAX} more`);
  // The ONE sentence that tells a session what to do with the block. It names both
  // exits, because the incident this change fixes was a session restating a question a grant already
  // covered — the no-action exit has to be as legible as the answered one.
  lines.push("Restate these to the owner at the end of this turn. When the owner answers, close it with memda_owner_question_close state 'answered'. If one needs no owner action (a grant or ruling already covers it, or the work is done), close it with state 'withdrawn', no_owner_action true and the reason, and do not mention it to the owner. Never ask the owner to dismiss a question: if it no longer applies, withdraw it yourself.");
  return lines.join('\n');
}

module.exports = {
  OPTION_HOW_TO_ANSWER,
  OWNER_QUESTION_TEXT_MIN,
  OWNER_QUESTION_TEXT_MAX,
  HOW_TO_ANSWER_MAX,
  ASK_MIN,
  ASK_MAX,
  validateAsk,
  OPTION_LABEL_MAX,
  OPTIONS_MAX,
  normalizeOptions,
  WITHDRAW_REASON_MIN,
  WITHDRAW_REASON_MAX,
  FACTS_MAX,
  REMIND_AGES_MS,
  REMIND_MAX,
  BLOCK_ITEMS_MAX,
  // The ONE note a CTM-internal "the asking lane ended" close carries.
  NO_ACTION_NOTE_LANE_ENDED,
  ownerQuestionsEnabled,
  newOwnerQuestionId,
  questionNormalized,
  formatAge,
  remindAgeMs,
  ownerQuestionBlock,
  createOwnerQuestions,
};

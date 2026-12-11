'use strict';

// The ONE
// primitive every title writer and every title surface shares — the source ranks, the SQL rank
// fragment, the pure write predicate and the pure resolver. PURE: this module opens no
// database and requires nothing that does (it only borrows two already-pure helpers from
// lib/program/membership.js, whose own requires are store-read/pool-flag/env-flags — no db.js).
//
// WHY ONE MODULE. Today "who wins" is encoded in ~20 places that disagree at the edges: three
// server `pickDisplayTitle` copies, ten client re-derivations, and a writer that leaves tier-2
// protection out of the UPDATE. The vocabulary is fixed here; the write rule is an
// in-statement SQL comparison (never a JS read-then-write race); one function is the only
// thing that turns a row into what the owner sees. This module only defines it.

const { programWorkerTitlePrefix, prefixProgramWorkerTitle } = require('../program/membership');

// The fixed rank of every stored title source. `''` and `repair` are rank 0 (no title / a repair
// clear). A legacy row with `user_renamed = 1` ranks 50 whatever its `title_source` holds.
const TITLE_SOURCES = Object.freeze({
  user: 50,
  program: 40,
  provider_title: 30,
  ai_title: 20,
  default: 10,
  repair: 0,
  '': 0,
});

// The closed status vocabulary. `title_status` is provenance, never inferred from the text.
const TITLE_STATUSES = Object.freeze(['', 'user_renamed', 'program_named', 'imported', 'generated',
  'regenerated', 'needs_generation', 'failed', 'skipped', 'repaired']);

const AI_TITLE_MAX_CHARS = 60;          // parser hard cap (the prompt asks ≤50)
const AI_TITLE_MAX_GENERATIONS = 6;     // ≤6 lifetime CTM AI titles per session
const AI_TITLE_MIN_REWRITE_MS = 20 * 60 * 1000; // ≥20 min between drift rewrites

// A title that is just a session id is not a name. The ONE recogniser — hoisted here
// from lib/session-title-mirror.js so lib/session-title/generator.js can reach it without pulling
// the mirror's agent-capabilities require into a worker-safe module. The mirror re-exports it, so
// `require('../session-title-mirror').isUuidLike` keeps working for every existing caller.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** @returns {boolean} true when `name` is a bare uuid (a provider/session id, not a title). */
function isUuidLike(name) {
  return UUID_RE.test(String(name || '').trim());
}

// A stored title that is just a harness/provider envelope — `<recommended_plugins>`,
// or the underscore-stripped `<recommendedplugins>` the old title writer produced — is not a title, so
// a rank ≤ 20 row falls through to the fallback chain exactly as if it had no title at all. This is
// the ONE structural rule that replaced the deleted read-side text inference; a rank > 20 title is
// never second-guessed (store provenance with the value, never infer it).
const ENVELOPE_TITLE_RE = /^<[a-z_-]+>$/;

/** True when `value` is a bare harness envelope (`<tag>`), never a title. Trimmed; non-strings are ''. */
function isEnvelopeTitle(value) {
  return ENVELOPE_TITLE_RE.test(String(value == null ? '' : value).trim());
}

/** True when `value` is the SQL `= 1` spelling of a truthy flag (0/1, false/true, '0'/'1'). */
function _isOne(value) {
  return value === 1 || value === true || value === '1';
}

/** The row's `title_source`, accepting the snake_case db row and the camelCase payload shape. */
function _sourceValue(row) {
  const value = row.title_source !== undefined ? row.title_source : row.titleSource;
  return typeof value === 'string' ? value : '';
}

/** The row's user-renamed flag from either field spelling. */
function _userRenamed(row) {
  return row.user_renamed !== undefined ? row.user_renamed : row.userRenamed;
}

/** The stored provenance word a `titleView.source` carries: `user` wins over the stored source. */
function _sourceWord(row) {
  if (_isOne(_userRenamed(row))) return 'user';
  return _sourceValue(row);
}

/**
 * The rank of a row-like `{title_source|titleSource, user_renamed|userRenamed}`.
 * A legacy `user_renamed = 1` ranks 50; otherwise the stored source decides; an unknown source is 0.
 * @returns {number}
 */
function titleRank(row) {
  const r = row && typeof row === 'object' ? row : {};
  if (_isOne(_userRenamed(r))) return TITLE_SOURCES.user;
  const source = _sourceValue(r);
  return Object.prototype.hasOwnProperty.call(TITLE_SOURCES, source) ? TITLE_SOURCES[source] : 0;
}

/**
 * The SQL CASE yielding the rank of the row aliased `alias` (default `ctm_sessions`), so every
 * writer compares ranks INSIDE its UPDATE (never a JS read-then-write race).
 *
 * Two rank-50 arms: the legacy `user_renamed = 1` flag, and a stored `title_source = 'user'` (a row
 * written with a stored source but no user_renamed flag). `titleRank` scores
 * both the same way, so the SQL and the JS agree even on a row where the two fields disagree.
 * @param {string} [alias]
 * @returns {string}
 */
function titleRankSql(alias = 'ctm_sessions') {
  return `CASE WHEN COALESCE(${alias}.user_renamed,0)=1 THEN 50`
    + ` WHEN ${alias}.title_source='user' THEN 50`
    + ` WHEN ${alias}.title_source='program' THEN 40 WHEN ${alias}.title_source='provider_title' THEN 30`
    + ` WHEN ${alias}.title_source='ai_title' THEN 20 WHEN ${alias}.title_source='default' THEN 10 ELSE 0 END`;
}

/**
 * The SQL CASE for an INCOMING source bound as parameter `?` — the same arms as `titleRankSql`,
 * reading the bound source instead of a row alias.
 */
const INCOMING_RANK_SQL = `CASE ? WHEN 'user' THEN 50 WHEN 'program' THEN 40 WHEN 'provider_title' THEN 30`
  + ` WHEN 'ai_title' THEN 20 WHEN 'default' THEN 10 ELSE 0 END`;

/**
 * In JS — for tests and pre-filters ONLY, never as the write guard (the guard is the UPDATE's own
 * `INCOMING_RANK_SQL >= titleRankSql()`).
 *
 * NOTE the repair exception: a repair clear ranks 0, so the plain rule below refuses it against
 * any stored title; the writer applies a repair clear only where `rank(stored) <= 20`. That exception
 * lives in the writer, not here.
 *
 * @param {object} storedRow the row as stored
 * @param {string} incomingSource the source of the write being attempted
 * @returns {boolean} rank(incoming) >= rank(stored)
 */
function canWrite(storedRow, incomingSource) {
  const incoming = Object.prototype.hasOwnProperty.call(TITLE_SOURCES, incomingSource)
    ? TITLE_SOURCES[incomingSource] : 0;
  return incoming >= titleRank(storedRow);
}

/**
 * Drift checkpoint rule: is this stored AI title due for a re-title?
 *  - the stored source is exactly `ai_title`, and
 *  - `user_msg_count >= max(2 * title_ai_msg_count, title_ai_msg_count + 4)` (checkpoints 1→5→10→20…), and
 *  - fewer than `AI_TITLE_MAX_GENERATIONS` CTM AI titles so far, and
 *  - the last write was at least `AI_TITLE_MIN_REWRITE_MS` ago (a missing/invalid timestamp counts as
 *    old enough).
 * @param {{titleSource:string, userMsgCount:number, titleAiMsgCount:number, titleAiGenerations:number, titleUpdatedAt:string}} row
 * @param {number} [now]
 * @returns {boolean}
 */
function dueForDriftRetitle(row, now = Date.now()) {
  const r = row && typeof row === 'object' ? row : {};
  if (r.titleSource !== 'ai_title') return false;
  const userMsgCount = Number(r.userMsgCount) || 0;
  const aiMsgCount = Number(r.titleAiMsgCount) || 0;
  const generations = Number(r.titleAiGenerations) || 0;
  if (!(userMsgCount >= Math.max(2 * aiMsgCount, aiMsgCount + 4))) return false;
  if (!(generations < AI_TITLE_MAX_GENERATIONS)) return false;
  const at = Date.parse(r.titleUpdatedAt);
  if (Number.isFinite(at) && (now - at) < AI_TITLE_MIN_REWRITE_MS) return false;
  return true;
}

/** First non-empty string of the row's fallback chain (rename_name → first_message → …). */
function _firstNonEmpty(values) {
  for (const value of values) {
    if (typeof value === 'string' && value !== '') return value;
  }
  return '';
}

/** `value` trimmed to `max` characters (never longer, never padded). */
function _trimTo(value, max) {
  const text = String(value == null ? '' : value);
  return text.length > max ? text.slice(0, max) : text;
}

/** `<prefix>` removed ONCE from the front of `title` when present (never doubled). */
function _stripPrefixOnce(title, prefix) {
  const text = String(title == null ? '' : title);
  return prefix && text.startsWith(prefix) ? text.slice(prefix.length) : text;
}

/**
 * The prefix for a membership whose ROLE is `worker`, else ''. `programWorkerTitlePrefix` is the
 * one owner of the `<lane>: ` string and names the prefix a program's workers carry; it keys on the TL
 * context's role, so a worker session's own membership (`role: 'worker'`) is presented in the TL shape
 * the helper expects.
 */
function _workerPrefix(membership) {
  if (!membership || typeof membership !== 'object' || membership.role !== 'worker') return '';
  return programWorkerTitlePrefix({ role: 'tl', laneSlug: membership.laneSlug, programKey: membership.programKey });
}

/**
 * The only function that turns a row into what the owner sees.
 *
 * Display order: stored title when `rank > 0` → `rename_name` → first human message →
 * `last_user_content` → `first_assistant_text` → `''`. Provenance is read from the stored source, never
 * inferred from the text.
 *
 * @param {object} row the snake_case db row or the camelCase payload shape
 * @param {{role?:string, laneSlug?:string, programKey?:string}|null} [membership]
 * @returns {{text:string, base:string, prefix:string, source:string, rank:number, fallback:string}}
 *   `base`   = stored title (prefix stripped once) when `rank > 0`, else the fallback chain
 *   `prefix` = `programWorkerTitlePrefix` for a `worker` membership, else ''
 *   `text`   = `prefixProgramWorkerTitle(base, …)` when a prefix applies, else `base`
 *   `fallback` = the first human message, trimmed to 120 chars
 */
/**
 * The membership a payload ROW already implies, read from the row's OWN fields —
 * never a second membership read. A worker row (`agentRole`/`agent_role` = 'worker') inside a program
 * carries its lane's prefix; the program stamp is `row.program`
 * (lib/program/payload-program.js), whose `lane` is the lane slug the TL and its workers share. Every
 * other row (a TL, an EM, a non-member) has no prefix.
 * @param {object} row
 * @returns {{role:string, laneSlug:string}|null}
 */
function membershipForRow(row) {
  const r = row && typeof row === 'object' ? row : {};
  const role = r.agentRole !== undefined ? r.agentRole : r.agent_role;
  if (String(role == null ? '' : role) !== 'worker') return null;
  const program = r.program;
  const laneSlug = program && typeof program === 'object'
    ? String(program.lane == null ? '' : program.lane).trim() : '';
  return laneSlug ? { role: 'worker', laneSlug } : null;
}

function resolveTitleView(row, membership = null) {
  const r = row && typeof row === 'object' ? row : {};
  const rank = titleRank(r);
  const source = _sourceWord(r);
  const storedTitle = typeof r.title === 'string' ? r.title : '';
  const renameName = r.rename_name !== undefined ? r.rename_name : r.renameName;
  const firstMessage = r.first_message !== undefined ? r.first_message : r.firstMessage;
  const lastUserContent = r.last_user_content !== undefined ? r.last_user_content : r.lastUserContent;
  const firstAssistantText = r.first_assistant_text !== undefined ? r.first_assistant_text : r.firstAssistantText;

  const prefix = _workerPrefix(membership);
  const storedUsable = storedTitle !== '' && !(rank <= TITLE_SOURCES.ai_title && isEnvelopeTitle(storedTitle));
  const base = rank > 0 && storedUsable
    ? _stripPrefixOnce(storedTitle, prefix)
    : _firstNonEmpty([renameName, firstMessage, lastUserContent, firstAssistantText]);
  const text = prefix ? prefixProgramWorkerTitle(base, { role: 'tl', laneSlug: membership.laneSlug }) : base;

  return {
    text,
    base,
    prefix,
    source,
    rank,
    fallback: _trimTo(firstMessage, 120),
  };
}

/**
 * At a PAYLOAD site. The title view for a row whose stored title already arrived resolved as
 * `titlePayload.titleView` — a DB read (`db/parts/28-get-session-4.js#getSessionDisplayTitleInfo`)
 * whose own row is a `ctm_sessions` join and so carries NO program stamp, which is why that view has
 * `prefix: ''` and a `base` that still holds the `<lane>: ` prefix the writer stamped at delegation.
 *
 * When the row ITSELF names a membership (`membershipForRow(row)`), the view is
 * RE-resolved from the stored inputs WITH that membership, so `base` is the unprefixed stored title and
 * `prefix` is `<lane>: ` (idempotent: an already-prefixed stored title is stripped once, then re-prefixed).
 * Without a membership the payload's own view is returned unchanged, so a non-member row is byte-identical
 * to before. ONE helper so the desktop payload (`server/parts/44-session-payload.js#_titleFieldsFor`) and
 * the standup card (`lib/session-standup.js#classifySessionStandup`) cannot drift.
 *
 * @param {object} row the snake_case db row or the camelCase payload shape (read for `membershipForRow` and
 *   the `title`/`title_source` inputs)
 * @param {{titleView?:object, title?:string, titleSource?:string, title_source?:string}} [titlePayload] the
 *   already-resolved payload (the desktop `titlePayload`, or the card's own session object)
 * @param {{role?:string, laneSlug?:string, programKey?:string}|null} [membership] defaults to the row's own
 * @returns {{text:string, base:string, prefix:string, source:string, rank:number, fallback:string}}
 */
function resolvePayloadTitleView(row, titlePayload, membership = membershipForRow(row)) {
  const r = row && typeof row === 'object' ? row : {};
  const t = titlePayload && typeof titlePayload === 'object' ? titlePayload : {};
  if (!membership && t.titleView) return t.titleView;
  const titleSource = t.titleSource || t.title_source || r.title_source || r.titleSource || '';
  return resolveTitleView({ title: t.title || r.title || r.label || '', title_source: titleSource }, membership);
}

module.exports = {
  TITLE_SOURCES,
  TITLE_STATUSES,
  AI_TITLE_MAX_CHARS,
  AI_TITLE_MAX_GENERATIONS,
  AI_TITLE_MIN_REWRITE_MS,
  ENVELOPE_TITLE_RE,
  isUuidLike,
  isEnvelopeTitle,
  membershipForRow,
  titleRank,
  titleRankSql,
  INCOMING_RANK_SQL,
  canWrite,
  dueForDriftRetitle,
  resolveTitleView,
  resolvePayloadTitleView,
};

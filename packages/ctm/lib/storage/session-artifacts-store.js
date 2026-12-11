'use strict';

// The thin store over `session_artifacts` (DDL: lib/migrations/v107-session-artifacts.js).
//
// The store owns the two write rules the ledger needs and nothing else:
//   * a per-turn UPSERT that never loses the strongest action seen and never keeps more than three
//     turns of context;
//   * a purge that only removes a row when the turn being purged is its ONLY toucher.
// Reads are a recency listing and a BM25 search. No caller ever issues raw SQL against the table.
//
// The automatic backfill adds ONE option to the write rules: `mode: 'fill'` (the automatic backfill) inserts only keys
// the session does not already have and never increments `touch_count`, so re-applying a backfill is a
// byte-level no-op and a live-ingested row is never double counted.

const { ensureSessionArtifactsSchema } = require('../migrations/v107-session-artifacts');
const envFlags = require('../env-flags');
// The ONE origin predicate (owner-prompt-surface-lint): a turn's context excerpt uses the owner's own
// prompt, so a stored CTM delivery / peer relay never reads back as the prompt this session was about.
const { isOwnerPrompt } = require('../../public/js/core/message-origin');

const ACTION_STRENGTH = Object.freeze({ created: 3, edited: 2, referenced: 1 });
const MAX_LABELS = 8;
const CONTEXT_TURNS = 3;
const EXCERPT_CHARS = 240;

/** The ingest write gate (default ON): `CTM_SESSION_ARTIFACTS=0` disables it. */
function sessionArtifactsEnabled() {
  return envFlags.boolFlag('CTM_SESSION_ARTIFACTS', true);
}

function _strongerAction(a, b) {
  const left = ACTION_STRENGTH[String(a)] || 0;
  const right = ACTION_STRENGTH[String(b)] || 0;
  return left >= right ? a : b;
}

function _parseLabels(json) {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
  } catch { /* expected: a malformed labels_json reads as no labels rather than throwing */ return []; }
}

function _mergeLabels(existing, incoming) {
  const out = [];
  for (const value of [...existing, ...(Array.isArray(incoming) ? incoming : [])]) {
    const label = String(value);
    if (!out.includes(label)) out.push(label);
    if (out.length >= MAX_LABELS) break;
  }
  return out;
}

function _turnLine(promptText, finalText) {
  const prompt = String(promptText == null ? '' : promptText).slice(0, EXCERPT_CHARS);
  const final = String(finalText == null ? '' : finalText).slice(0, EXCERPT_CHARS);
  return `${prompt} | ${final}`;
}

// Keep the NEWEST three turns. A repeat call for the SAME turn (its tool calls landed in an earlier
// batch than its final) REPLACES the last line instead of appending a duplicate.
function _mergeContext(existingContext, lastTurnId, turnId, line) {
  const lines = String(existingContext || '') ? String(existingContext).split('\n') : [];
  if (lines.length && lastTurnId === turnId) lines[lines.length - 1] = line;
  else lines.push(line);
  return lines.slice(-CONTEXT_TURNS).join('\n');
}

/**
 * ONE row per key per turn. A turn routinely names the same artifact many times (every tool call in a
 * loop hits it), and counting each naming separately would make `touch_count` a ref count rather than
 * a TOUCHER count -- which would break the purge rule (`touch_count=1`) by leaving a single-turn
 * artifact behind. Collapsing here keeps the strongest action and merges the labels.
 * @returns {Array<object>} one ref per distinct key
 */
function _collapseByKey(list) {
  const byKey = new Map();
  for (const ref of list) {
    const prior = byKey.get(ref.key);
    if (!prior) {
      byKey.set(ref.key, { ...ref, labels: Array.isArray(ref.labels) ? [...ref.labels] : [] });
      continue;
    }
    prior.action = _strongerAction(prior.action, ref.action);
    prior.labels = _mergeLabels(prior.labels, ref.labels);
    if (!prior.url && ref.url) prior.url = ref.url;
    if ((!prior.kind || prior.kind === 'url') && ref.kind) prior.kind = ref.kind;
  }
  return [...byKey.values()];
}

/** Statements per round trip. A 2,000-key ingest becomes ~20 writes instead of 2,000. */
const WRITE_CHUNK = 100;

/** The stored state of every key in `keys`, keyed by artifact_key, in chunks of WRITE_CHUNK. */
function _readStored(db, session, keys) {
  const stored = new Map();
  for (let start = 0; start < keys.length; start += WRITE_CHUNK) {
    const chunk = keys.slice(start, start + WRITE_CHUNK);
    const rows = db.prepare(
      `SELECT artifact_key, kind, url, action, labels_json, context, first_seen_ms, last_turn_id
         FROM session_artifacts WHERE session_id=? AND artifact_key IN (${chunk.map(() => '?').join(',')})`,
    ).all(session, ...chunk);
    for (const row of rows) stored.set(row.artifact_key, row);
  }
  return stored;
}

/**
 * Fold one turn's refs into the pending-row map, in turn order, so that a batch of turns resolves to
 * exactly the rows one sequential upsert per turn would have produced: the strongest action wins, the
 * labels merge in the order the turns named them (capped), and the context window keeps the newest
 * three turns. `touches` counts the turns in THIS batch that named the key; the stored `touch_count`
 * is added on top by the upsert, so the column stays a TOUCHER count.
 */
function _foldTurn(plan, stored, refs, turn, at, line) {
  for (const ref of refs) {
    let entry = plan.get(ref.key);
    if (!entry) {
      const prior = stored.get(ref.key);
      entry = {
        key: ref.key, kind: 'url', url: '', action: 'referenced', labels: [], context: '',
        firstSeenMs: at, lastSeenMs: at, lastTurnId: '', touches: 0,
      };
      if (prior) {
        entry.kind = String(prior.kind || 'url');
        entry.url = String(prior.url || '');
        entry.action = String(prior.action || 'referenced');
        entry.labels = _parseLabels(prior.labels_json);
        entry.context = String(prior.context || '');
        entry.firstSeenMs = Number(prior.first_seen_ms) || at;
        entry.lastTurnId = String(prior.last_turn_id || '');
      }
      plan.set(ref.key, entry);
    }
    entry.kind = String(ref.kind || 'url');
    if (ref.url) entry.url = String(ref.url);
    entry.action = _strongerAction(entry.action, ref.action);
    entry.labels = _mergeLabels(entry.labels, ref.labels);
    entry.context = _mergeContext(entry.context, entry.lastTurnId, turn, line);
    entry.lastSeenMs = at;
    entry.lastTurnId = turn;
    entry.touches += 1;
  }
}

/** Write the folded rows, one multi-row upsert per chunk. Returns how many rows were written. */
function _flushPlan(db, session, plan, mode = 'merge') {
  const rows = [...plan.values()];
  // Fill mode: the automatic backfill only FILLS a session's gaps. A row the live ingest lane
  // already owns keeps its own context/timestamps/touch_count untouched (DO NOTHING), so re-applying
  // the backfill can never double-count a toucher -- and a byte-capped (truncated) read can never
  // rewrite or drop rows the live lane wrote for the part of the transcript it did not read.
  const fill = mode === 'fill';
  let written = 0;
  for (let start = 0; start < rows.length; start += WRITE_CHUNK) {
    const chunk = rows.slice(start, start + WRITE_CHUNK);
    const params = [];
    for (const row of chunk) {
      params.push(session, row.key, row.kind, row.url, row.action, JSON.stringify(row.labels), row.context,
        row.firstSeenMs, row.lastSeenMs, row.touches, row.lastTurnId);
    }
    const tail = fill
      ? 'ON CONFLICT(session_id, artifact_key) DO NOTHING'
      : `ON CONFLICT(session_id, artifact_key) DO UPDATE SET
        kind=excluded.kind,
        url=CASE WHEN excluded.url <> '' THEN excluded.url ELSE session_artifacts.url END,
        action=excluded.action,
        labels_json=excluded.labels_json,
        context=excluded.context,
        last_seen_ms=excluded.last_seen_ms,
        touch_count=session_artifacts.touch_count + excluded.touch_count,
        last_turn_id=excluded.last_turn_id`;
    const result = db.prepare(`INSERT INTO session_artifacts
      (session_id, artifact_key, kind, url, action, labels_json, context, first_seen_ms, last_seen_ms, touch_count, last_turn_id)
      VALUES ${chunk.map(() => '(?,?,?,?,?,?,?,?,?,?,?)').join(',')}
      ${tail}`).run(...params);
    written += Number(result.changes || 0);
  }
  return written;
}

/**
 * Write a batch of turns, in order, inside ONE transaction of its own.
 *
 * One statement per turn (the obvious shape) costs a round trip per ref: a 2,000-tool-call ingest
 * spent most of the ledger's time in per-statement overhead rather than in SQLite work, so the batch
 * is folded in memory first and written as chunked multi-row upserts.
 *
 * @param {object} db
 * @param {string} session the resolved session id
 * @param {Array<{turn:string, atMs:number, line:string, refs:Array<object>}>} turns in turn order
 * @param {'merge'|'fill'} [mode] 'fill' inserts only keys the session does not already have
 * @returns {number} rows written
 */
function _writeTurns(db, session, turns, mode = 'merge') {
  const keys = [];
  const seen = new Set();
  for (const turn of turns) {
    for (const ref of turn.refs) {
      if (!seen.has(ref.key)) { seen.add(ref.key); keys.push(ref.key); }
    }
  }
  if (!keys.length) return 0;
  // 'fill' never rewrites an existing row, so the stored-state read it would only feed is skipped.
  const stored = mode === 'fill' ? new Map() : _readStored(db, session, keys);
  const plan = new Map();
  for (const turn of turns) _foldTurn(plan, stored, turn.refs, turn.turn, turn.atMs, turn.line);
  return _flushPlan(db, session, plan, mode);
}

/**
 * Upsert one turn's artifact references.
 * @param {object} db
 * @param {object} args
 * @param {string} args.sessionId
 * @param {string} [args.turnId]
 * @param {number} args.atMs
 * @param {Array<{key:string,kind:string,url:string,action:string,labels:string[]}>} args.refs
 * @param {string} [args.promptText]
 * @param {string} [args.finalText]
 * @param {'merge'|'fill'} [args.mode] 'fill' inserts only missing keys and never grows touch_count
 * @returns {{upserted: number}}
 */
function recordArtifactRefs(db, { sessionId, turnId, atMs, refs, promptText, finalText, mode } = {}) {
  if (!db) throw new TypeError('db is required');
  const session = String(sessionId || '').trim();
  if (!session) throw new TypeError('sessionId is required');
  const list = Array.isArray(refs) ? refs.filter((ref) => ref && typeof ref.key === 'string' && ref.key) : [];
  if (!list.length) return { upserted: 0 };
  ensureSessionArtifactsSchema(db);
  const turn = String(turnId || '');
  const at = Number.isFinite(Number(atMs)) ? Number(atMs) : Date.now();
  const turns = [{ turn, atMs: at, line: _turnLine(promptText, finalText), refs: _collapseByKey(list) }];
  return { upserted: db.transaction(() => _writeTurns(db, session, turns, mode))() };
}

/**
 * The session's artifacts, created/edited first, then most recently seen.
 * @returns {Array<object>}
 */
function listSessionArtifacts(db, { sessionId, limit = 20 } = {}) {
  if (!db) throw new TypeError('db is required');
  ensureSessionArtifactsSchema(db);
  const cap = Math.max(1, Math.min(500, Number(limit) || 20));
  return db.prepare(`
    SELECT session_id, artifact_key, kind, url, action, labels_json, context,
           first_seen_ms, last_seen_ms, touch_count, last_turn_id
      FROM session_artifacts
     WHERE session_id=?
     ORDER BY CASE action WHEN 'referenced' THEN 1 ELSE 0 END, last_seen_ms DESC, artifact_key ASC
     LIMIT ?
  `).all(String(sessionId || ''), cap);
}

function _ftsTerms(query) {
  return String(query || '')
    .match(/[A-Za-z0-9_./:-]+/g)
    ?.map((term) => term.replace(/^[-:.\\/]+|[-:.\\/]+$/g, ''))
    .filter((term) => term.length > 1)
    .slice(0, 12) || [];
}

// The AND query first (precise); fall back to the OR query (recall). Mirrors the term quoting of
// packages/agent/memory/ctm-session-context.js buildFtsQueries.
function _ftsQueryVariants(query) {
  const terms = _ftsTerms(query);
  if (!terms.length) return [];
  const quoted = terms.map((term) => `"${term.replace(/"/g, '""')}"`);
  const andQuery = quoted.join(' AND ');
  const orQuery = quoted.join(' OR ');
  return andQuery === orQuery ? [andQuery] : [andQuery, orQuery];
}

/**
 * BM25 search across artifacts; `sessionIds` narrows the search when given.
 * @returns {Array<object>} rows plus a `rank` (bm25) column
 */
function searchArtifacts(db, { query, limit = 10, sessionIds } = {}) {
  if (!db) throw new TypeError('db is required');
  ensureSessionArtifactsSchema(db);
  const variants = _ftsQueryVariants(query);
  if (!variants.length) return [];
  const cap = Math.max(1, Math.min(100, Number(limit) || 10));
  const ids = Array.isArray(sessionIds) ? sessionIds.map(String).filter(Boolean) : [];
  const idFilter = ids.length ? ` AND a.session_id IN (${ids.map(() => '?').join(',')})` : '';
  const stmt = db.prepare(`
    SELECT a.session_id, a.artifact_key, a.kind, a.url, a.action, a.labels_json, a.context,
           a.first_seen_ms, a.last_seen_ms, a.touch_count, a.last_turn_id,
           bm25(session_artifacts_fts) AS rank
      FROM session_artifacts_fts f
      JOIN session_artifacts a ON a.rowid = f.rowid
     WHERE session_artifacts_fts MATCH ?${idFilter}
     ORDER BY rank ASC
     LIMIT ?
  `);
  for (const variant of variants) {
    const rows = stmt.all(variant, ...ids, cap);
    if (rows.length) return rows;
  }
  return [];
}

/**
 * Purge hook: remove rows this turn created and nothing else touched (`touch_count` 1). A row any
 * other turn also touched is left for that turn's own purge.
 * @returns {{deleted: number}}
 */
function deleteArtifactRefsForTurn(db, { sessionId, turnId } = {}) {
  if (!db) throw new TypeError('db is required');
  ensureSessionArtifactsSchema(db);
  const result = db.prepare(
    'DELETE FROM session_artifacts WHERE session_id=? AND last_turn_id=? AND touch_count=1',
  ).run(String(sessionId || ''), String(turnId || ''));
  return { deleted: Number(result.changes || 0) };
}

/**
 * Record the refs an ingest parse harvested from tool rows the ingest lane DROPPED.
 *
 * `items` is the admitted row list the same walk produced (each carries `turnId` and, when the parser
 * stamped it, `rowOrdinal`); `refs` carry the `rowOrdinal` of the dropped row they came from. A ref
 * belongs to the turn of the nearest kept row at or before it in file order — the same ownership rule
 * the walk applies to kept rows — and a ref with no preceding kept row is skipped: this window's items
 * do not own it, and inventing an owner would be worse than omitting it.
 *
 * The owning row's text rides along as the turn's context excerpt so a session whose artifacts were
 * only ever named by tool calls still shows WHAT the turn was about.
 *
 * `mode: 'fill'` inserts only the keys the session does not already have and never grows
 * `touch_count` — see `_flushPlan`.
 */
function recordToolRowRefs(db, { sessionId, items, refs, atMs = 0, mode } = {}) {
  if (!db) throw new TypeError('db is required');
  const list = Array.isArray(refs) ? refs : [];
  if (!list.length) return { upserted: 0 };
  const owners = (Array.isArray(items) ? items : [])
    .filter((item) => item && Number.isFinite(Number(item.rowOrdinal)) && item.turnId)
    .map((item) => ({ ordinal: Number(item.rowOrdinal), turnId: String(item.turnId), text: String(item.text || ''),
      kind: String(item.kind || ''), provenance: String(item.provenance || '') }))
    .sort((a, b) => a.ordinal - b.ordinal);
  const byTurn = new Map();
  // Both sides are walked ONCE in ordinal order (a monotonic cursor over `owners`), so a session with
  // thousands of refs and thousands of kept rows stays linear instead of quadratic.
  const ordered = list
    .filter((ref) => Number.isFinite(Number(ref && ref.rowOrdinal)))
    .sort((a, b) => Number(a.rowOrdinal) - Number(b.rowOrdinal));
  let ownerIndex = -1;
  for (const ref of ordered) {
    const ordinal = Number(ref.rowOrdinal);
    while (ownerIndex + 1 < owners.length && owners[ownerIndex + 1].ordinal <= ordinal) ownerIndex += 1;
    if (ownerIndex < 0) continue;
    const owner = owners[ownerIndex];
    const entry = byTurn.get(owner.turnId) || { atMs: Number(ref.atMs) || Number(atMs) || Date.now(), refs: [], prompt: '', final: '' };
    if (isOwnerPrompt({ kind: owner.kind, provenance: owner.provenance, text: owner.text })) entry.prompt = owner.text;
    else entry.final = owner.text;
    entry.refs.push(ref);
    byTurn.set(owner.turnId, entry);
  }
  ensureSessionArtifactsSchema(db);
  const session = String(sessionId || '').trim();
  if (!session) throw new TypeError('sessionId is required');
  const turns = [...byTurn.entries()].map(([turnId, entry]) => ({
    turn: String(turnId || ''),
    atMs: Number.isFinite(Number(entry.atMs)) ? Number(entry.atMs) : Date.now(),
    line: _turnLine(entry.prompt, entry.final),
    refs: _collapseByKey(entry.refs),
  }));
  return { upserted: db.transaction(() => _writeTurns(db, session, turns, mode))() };
}

/**
 * Purge the ledger for a prompt family: every one of `turnIds` is a turn the family removes, so a row
 * whose LAST toucher is one of them and which nothing else ever touched is dropped here. A row another
 * turn also touched survives — that other turn still names the artifact and owns the surviving
 * reference. The per-turn rule itself stays `deleteArtifactRefsForTurn`; this is only the loop, kept
 * here so the purge call site carries one line instead of a loop over the store's own table.
 *
 * The whole sweep runs inside ONE transaction, so the caller's own transaction (when it has one) sees
 * an all-or-nothing result rather than one commit per turn.
 */
function deleteArtifactRefsForPurgedTurns(db, { sessionId, turnIds } = {}) {
  if (!db) throw new TypeError('db is required');
  const turns = Array.isArray(turnIds) ? turnIds.map((id) => String(id || '')).filter(Boolean) : [];
  if (!turns.length) return { deleted: 0 };
  ensureSessionArtifactsSchema(db);
  const run = db.transaction(() => {
    let deleted = 0;
    for (const turnId of new Set(turns)) deleted += deleteArtifactRefsForTurn(db, { sessionId, turnId }).deleted;
    return deleted;
  });
  return { deleted: run() };
}

/** The backfill recomputes a session from scratch, so it needs a whole-session delete first. */
function deleteSessionArtifacts(db, sessionId) {
  if (!db) throw new TypeError('db is required');
  ensureSessionArtifactsSchema(db);
  const result = db.prepare('DELETE FROM session_artifacts WHERE session_id=?').run(String(sessionId || ''));
  return { deleted: Number(result.changes || 0) };
}

module.exports = {
  ACTION_STRENGTH,
  MAX_LABELS,
  CONTEXT_TURNS,
  EXCERPT_CHARS,
  sessionArtifactsEnabled,
  recordArtifactRefs,
  recordToolRowRefs,
  listSessionArtifacts,
  searchArtifacts,
  deleteArtifactRefsForPurgedTurns,
  deleteArtifactRefsForTurn,
  deleteSessionArtifacts,
};

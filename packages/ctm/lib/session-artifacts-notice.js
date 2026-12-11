'use strict';

// The compact SessionStart carry. A compaction replaces the transcript with a summary, so the
// ids of the cloud documents, tickets, PRs and files this session created or edited are exactly what
// a resumed session loses. SessionStart fires again with `source: "compact"` right after the
// compaction, and Claude Code adds a SessionStart hook's `hookSpecificOutput.additionalContext` to
// the model's context — so this module renders the session's OWN artifact ledger
// (lib/storage/session-artifacts-store.js) as one notice and appends it to the hook's notice array.
// The wrapper (bin/claude-hook.js#formatHookOutput) is the side that joins `notices[].text` onto the
// wire, which is why nothing here touches the transport.
//
// The RENDERER is pure: rows in, text out — no clock, no db, no env. The composer is the only part
// that reads (the carry flag and the ledger), and every failure degrades to "no notice", never to a
// failed hook: a compact hook must still answer.

const envFlags = require('./env-flags');
const { listSessionArtifacts } = require('./storage/session-artifacts-store');

// The whole notice (header + lines) stays well inside Claude Code's 10,000-char hook-output cap.
const NOTICE_MAX_CHARS = 3000;
const ROW_LIMIT = 20;
const EXCERPT_CHARS = 80;
const HEADER = 'Artifacts this session created or edited (from the transcript, not the summary):';

/** The carry gate (default ON): `CTM_SESSION_ARTIFACT_CARRY=0` keeps the compact hook byte-identical. */
function sessionArtifactCarryEnabled() {
  return envFlags.boolFlag('CTM_SESSION_ARTIFACT_CARRY', true);
}

/** Collapse whitespace so one ledger row can never break the one-line-per-artifact structure. */
function _oneLine(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

/** The row's label-like strings; a malformed labels_json reads as no labels, never a throw. */
function _labels(row) {
  try {
    const parsed = JSON.parse(String((row && row.labels_json) || '[]'));
    return Array.isArray(parsed) ? parsed.map(_oneLine).filter(Boolean) : [];
  } catch {
    /* expected: a malformed labels_json renders as no label — the artifact_key is shown instead */
    return [];
  }
}

/** The UTC calendar day of a millisecond stamp, `YYYY-MM-DD`; an unreadable stamp renders `unknown`. */
function _day(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value)) return 'unknown';
  return new Date(value).toISOString().slice(0, 10);
}

/** The first EXCERPT_CHARS of the newest context line ("prompt excerpt | final excerpt", newest last). */
function _newestContextLine(context) {
  const text = String(context == null ? '' : context);
  if (!text) return '';
  const lines = text.split('\n');
  return _oneLine(lines[lines.length - 1]).slice(0, EXCERPT_CHARS);
}

/** One ledger row as the notice line body (the caller adds the `- ` prefix). */
function _formatRow(row) {
  const action = _oneLine(row.action) || 'referenced';
  const key = _oneLine(row.artifact_key);
  const label = _labels(row)[0] || key;
  const locator = _oneLine(row.url) || key;
  return `${action} · ${label} · ${locator} · last ${_day(row.last_seen_ms)} · "${_newestContextLine(row.context)}"`;
}

/**
 * created/edited first (newest first), then `referenced` (newest first). The store already orders
 * this way; the renderer re-sorts so it stays correct for ANY caller and any tie (artifact_key asc).
 */
function _rank(action) {
  return String(action) === 'referenced' ? 1 : 0;
}

function _compare(a, b) {
  const byRank = _rank(a.action) - _rank(b.action);
  if (byRank) return byRank;
  const left = Number(a.last_seen_ms) || 0;
  const right = Number(b.last_seen_ms) || 0;
  if (left !== right) return right - left;
  return String(a.artifact_key || '').localeCompare(String(b.artifact_key || ''));
}

function _moreLine(count) {
  return `(+${count} more: memda_search_sessions lists them)`;
}

/**
 * The artifact notice for `rows`, or '' when there is nothing to carry. PURE.
 * Lines are added newest-first while the whole text (header + lines + the trailing "+N more" line)
 * stays within `maxChars`; rows that did not fit are counted in that trailing line.
 * @param {Array<object>} rows ledger rows (session_artifacts shape)
 * @param {{maxChars?: number}} [options]
 * @returns {string}
 */
function renderSessionArtifactsNotice(rows, { maxChars = NOTICE_MAX_CHARS } = {}) {
  const list = Array.isArray(rows) ? rows.filter((row) => row && typeof row === 'object') : [];
  if (!list.length) return '';
  const cap = Math.max(1, Number.isFinite(Number(maxChars)) ? Number(maxChars) : NOTICE_MAX_CHARS);
  const sorted = list.slice().sort(_compare);
  const lines = [];
  let used = HEADER.length;
  for (let index = 0; index < sorted.length; index += 1) {
    const line = `- ${_formatRow(sorted[index])}`;
    // When this row is added and rows remain, the trailing "+N more" line is rendered too — so its
    // length is reserved BEFORE the row is allowed in. The reserved count is exactly the count the
    // trailing line will carry (the rows left after this one), so the total never exceeds `cap`.
    const leftover = sorted.length - (index + 1);
    const tail = leftover > 0 ? _moreLine(leftover).length + 1 : 0;
    if (used + line.length + 1 + tail > cap) break;
    lines.push(line);
    used += line.length + 1;
  }
  const cut = sorted.length - lines.length;
  if (cut > 0) lines.push(_moreLine(cut));
  return [HEADER, ...lines].join('\n');
}

/** The ledger handle: a raw sqlite handle, or the CTM db module's flip-aware `dbFor()`/`getDb()`. */
function _ledgerHandle(db) {
  if (!db) return null;
  if (typeof db.prepare === 'function') return db;
  if (typeof db.dbFor === 'function') {
    try {
      return db.dbFor('session_artifacts');
    } catch {
      /* expected: an unclassified table resolves through the base handle below (the firehose DB, which holds it) */
    }
  }
  if (typeof db.getDb === 'function') {
    try {
      return db.getDb();
    } catch {
      /* expected: no open base handle means no ledger to read — and no notice */
      return null;
    }
  }
  return null;
}

/**
 * The session's ledger rows, or []. A missing table is "no rows" and is NOT created here: the ledger
 * is ensure-only DDL, created by its own writer on the first recorded artifact, so this read stays a
 * read even on a machine that never recorded one.
 */
function _readLedgerRows(dbModule, sessionId) {
  const db = _ledgerHandle(dbModule);
  if (!db) return [];
  const present = db.prepare(
    "SELECT 1 AS present FROM sqlite_master WHERE type IN ('table','view') AND name='session_artifacts' LIMIT 1",
  ).get();
  if (!present) return [];
  return listSessionArtifacts(db, { sessionId, limit: ROW_LIMIT });
}

/**
 * `body` plus this session's artifact notice, or `body` unchanged.
 *
 * Fires only for the CTM `start` route's `SessionStart` event with `source === 'compact'` (a
 * startup/resume/clear SessionStart carries nothing — the transcript is intact), and only while
 * CTM_SESSION_ARTIFACT_CARRY is on. The notice rides the SAME `notices` array the other hook notices
 * use, so the wrapper renders it with no new transport.
 *
 * @param {object} payload the observed hook payload (its `ctm_id` is the CTM session id, as on the
 *   other start-route paths)
 * @param {object|undefined} body the composed hook response body
 * @param {object|null} dbModule the ingress CTM db module (read through its flip-aware handle)
 * @returns {object|undefined}
 */
function composeSessionArtifactsNotice(payload, body, dbModule) {
  if (!sessionArtifactCarryEnabled()) return body;
  if (!payload || payload.hook_event_name !== 'SessionStart' || payload.source !== 'compact') return body;
  const sessionId = typeof payload.ctm_id === 'string' ? payload.ctm_id.trim() : '';
  if (!sessionId) return body;
  let rows;
  try {
    rows = _readLedgerRows(dbModule, sessionId);
  } catch {
    // REPORT: an unreadable ledger is a missing notice, never a failed compact hook.
    console.error('[session-artifacts] compact carry read failed (reason=ledger_read_failed)');
    return body;
  }
  const text = renderSessionArtifactsNotice(rows);
  if (!text) return body;
  const notices = body && Array.isArray(body.notices) ? body.notices.slice() : [];
  notices.push({ receipt_id: null, text });
  return { ...(body || {}), notices };
}

module.exports = {
  NOTICE_MAX_CHARS,
  ROW_LIMIT,
  EXCERPT_CHARS,
  HEADER,
  sessionArtifactCarryEnabled,
  renderSessionArtifactsNotice,
  composeSessionArtifactsNotice,
};

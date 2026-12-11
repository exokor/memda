'use strict';

/*
 * A read-only reader over macOS Messages' chat.db.
 * This module never mutates the
 * database and never opens it as anything other than SQLITE_OPEN_READONLY (see
 * openChatDb below): chat.db belongs to Messages.app (imagent), and a
 * stray write (or a WAL checkpoint from a writable open) risks corrupting the user's
 * own message history.
 */

const path = require('node:path');
const os = require('node:os');

const DEFAULT_DB_PATH = path.join(os.homedir(), 'Library', 'Messages', 'chat.db');
const APPLE_EPOCH_OFFSET_S = 978307200;
const BATCH_ROWS = 2000;

const { decodeAttributedBodyText } = require('./typedstream-text');

// Column-probing cache, keyed by db instance (chat.db schema
// varies by macOS version -- older Messages databases lack date_edited /
// date_retracted / thread_originator_guid / is_empty).
const tableInfoCache = new WeakMap();

/**
 * statSync + accessSync(R_OK) only -- NEVER opens sqlite.
 * @returns {{ok:true,path:string,sizeBytes:number} | {ok:false,path:string,code:'not_darwin'|'missing'|'eperm'|'unreadable',detail?:string}}
 */
function probeChatDb({ dbPath = DEFAULT_DB_PATH, platform = process.platform, fs = require('fs') } = {}) {
  if (platform !== 'darwin') {
    return { ok: false, path: dbPath, code: 'not_darwin' };
  }
  let stat;
  try {
    stat = fs.statSync(dbPath);
  } catch (err) {
    // HANDLE: probe is meant to classify the failure for the caller, not throw.
    if (err.code === 'ENOENT') return { ok: false, path: dbPath, code: 'missing' };
    if (err.code === 'EPERM' || err.code === 'EACCES') return { ok: false, path: dbPath, code: 'eperm', detail: err.message };
    return { ok: false, path: dbPath, code: 'unreadable', detail: err.message };
  }
  try {
    fs.accessSync(dbPath, fs.constants.R_OK);
  } catch (err) {
    // HANDLE: same classification contract as the statSync branch above.
    if (err.code === 'EPERM' || err.code === 'EACCES') return { ok: false, path: dbPath, code: 'eperm', detail: err.message };
    return { ok: false, path: dbPath, code: 'unreadable', detail: err.message };
  }
  return { ok: true, path: dbPath, sizeBytes: stat.size };
}

/**
 * @returns {object} better-sqlite3 Database. Throws; preserves err.code.
 */
function openChatDb({ dbPath = DEFAULT_DB_PATH, Database = require('better-sqlite3') } = {}) {
  return new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 5000 });
}

function appleDateToIso(d) {
  if (d === null || d === undefined || d === 0) return null;
  const s = d > 1e12 ? d / 1e9 : d;
  return new Date((s + APPLE_EPOCH_OFFSET_S) * 1000).toISOString();
}

function messageTableColumns(db) {
  let cached = tableInfoCache.get(db);
  if (cached) return cached;
  const rows = db.prepare('PRAGMA table_info(message)').all();
  cached = new Set(rows.map(r => r.name));
  tableInfoCache.set(db, cached);
  return cached;
}

/**
 * Column-probing SELECT. Substitutes literal 0/NULL when a column is absent
 * from this chat.db's schema version.
 */
function selectMessagesAfter(db, { afterRowid, limit = BATCH_ROWS, services }) {
  const columns = messageTableColumns(db);

  const dateEditedExpr = columns.has('date_edited') ? 'm.date_edited AS date_edited' : '0 AS date_edited';
  const isEmptyExpr = columns.has('is_empty') ? 'm.is_empty AS is_empty' : '0 AS is_empty';
  const dateRetractedExpr = columns.has('date_retracted') ? 'COALESCE(m.date_retracted, 0) AS date_retracted' : '0 AS date_retracted';
  const replyToGuidExpr = columns.has('thread_originator_guid')
    ? 'm.thread_originator_guid AS reply_to_guid'
    : 'NULL AS reply_to_guid';

  const dateEditedFilter = columns.has('date_edited') && columns.has('is_empty')
    ? 'AND NOT (m.date_edited > 0 AND m.is_empty = 1)'
    : '';
  const dateRetractedFilter = columns.has('date_retracted')
    ? 'AND COALESCE(m.date_retracted, 0) = 0'
    : '';

  const serviceList = Array.isArray(services) ? services : [];
  const servicePlaceholders = serviceList.map(() => '?').join(', ');
  const serviceFilter = serviceList.length > 0 ? `AND m.service IN (${servicePlaceholders})` : '';

  const sql = `
    SELECT m.ROWID AS rowid, m.guid, m.text, m.attributedBody AS attributed_body, m.date, m.is_from_me, m.service,
           ${dateEditedExpr}, ${isEmptyExpr}, ${dateRetractedExpr},
           ${replyToGuidExpr}, m.cache_has_attachments AS has_attachments,
           h.id AS handle_id, h.service AS handle_service,
           c.ROWID AS chat_rowid, c.guid AS chat_guid, c.chat_identifier, c.display_name, c.is_filtered,
           (SELECT COUNT(*) FROM chat_handle_join j WHERE j.chat_id = c.ROWID) AS participant_count,
           (SELECT GROUP_CONCAT(h2.id, char(31)) FROM chat_handle_join j2 JOIN handle h2 ON h2.ROWID = j2.handle_id
              WHERE j2.chat_id = c.ROWID) AS participant_ids
    FROM message m
    LEFT JOIN handle h ON h.ROWID = m.handle_id
    LEFT JOIN chat_message_join cm ON cm.message_id = m.ROWID
    LEFT JOIN chat c ON c.ROWID = cm.chat_id
    WHERE m.ROWID > ? AND m.item_type = 0 AND m.associated_message_type = 0
      ${dateEditedFilter}
      ${dateRetractedFilter}
      AND (c.ROWID IS NULL OR c.is_filtered <> 2)
      ${serviceFilter}
    ORDER BY m.ROWID ASC LIMIT ?
  `;

  const params = [afterRowid, ...serviceList, limit];
  return db.prepare(sql).all(...params);
}

/**
 * Mutation re-scan. Unlike
 * selectMessagesAfter, this has no ROWID cursor: it is re-run every tick over a
 * trailing window (`editedAfterAppleNs`, adapter.reconcile()'s job to compute)
 * because an edit/unsend can land on a row whose ROWID was already consumed by
 * poll() ticks ago. Column-probing mirrors selectMessagesAfter: an older schema
 * without `date_edited` has nothing to re-scan.
 */
function selectEditedSince(db, { editedAfterAppleNs, services } = {}) {
  const columns = messageTableColumns(db);
  if (!columns.has('date_edited')) return [];

  const isEmptyExpr = columns.has('is_empty') ? 'm.is_empty AS is_empty' : '0 AS is_empty';
  const dateRetractedExpr = columns.has('date_retracted') ? 'COALESCE(m.date_retracted, 0) AS date_retracted' : '0 AS date_retracted';
  const replyToGuidExpr = columns.has('thread_originator_guid')
    ? 'm.thread_originator_guid AS reply_to_guid'
    : 'NULL AS reply_to_guid';
  const summaryInfoExpr = columns.has('message_summary_info')
    ? 'm.message_summary_info AS summary_info'
    : 'NULL AS summary_info';

  const serviceList = Array.isArray(services) ? services : [];
  const servicePlaceholders = serviceList.map(() => '?').join(', ');
  const serviceFilter = serviceList.length > 0 ? `AND m.service IN (${servicePlaceholders})` : '';

  const sql = `
    SELECT m.ROWID AS rowid, m.guid, m.text, m.attributedBody AS attributed_body, m.date, m.is_from_me, m.service,
           m.date_edited AS date_edited, ${isEmptyExpr}, ${dateRetractedExpr},
           ${replyToGuidExpr}, m.cache_has_attachments AS has_attachments, ${summaryInfoExpr},
           h.id AS handle_id, h.service AS handle_service,
           c.ROWID AS chat_rowid, c.guid AS chat_guid, c.chat_identifier, c.display_name, c.is_filtered
    FROM message m
    LEFT JOIN handle h ON h.ROWID = m.handle_id
    LEFT JOIN chat_message_join cm ON cm.message_id = m.ROWID
    LEFT JOIN chat c ON c.ROWID = cm.chat_id
    WHERE m.item_type = 0 AND m.associated_message_type = 0
      AND m.date_edited > 0 AND m.date_edited > ?
      ${serviceFilter}
    ORDER BY m.ROWID ASC LIMIT 500
  `;

  const params = [editedAfterAppleNs, ...serviceList];
  return db.prepare(sql).all(...params);
}

const STRIP_RE = /[￼�]/g;

/** @returns {{text:string|null, decode:'text'|'typedstream'|'none'}} */
function resolveText(row) {
  if (row.text && row.text.trim()) {
    return { text: row.text.replace(STRIP_RE, '').trim(), decode: 'text' };
  }
  const decoded = decodeAttributedBodyText(row.attributed_body);
  if (decoded !== null) {
    return { text: decoded, decode: 'typedstream' };
  }
  return { text: null, decode: 'none' };
}

const SHORT_CODE_RE = /^\d{3,8}$/;
const OTP_LINE_RE = /^@\S+ #\S+$/;

function isOtpOrShortCode(row, text) {
  if (SHORT_CODE_RE.test(row.handle_id || '')) return true;
  const lastLine = String(text || '').split('\n').pop().trim();
  return OTP_LINE_RE.test(lastLine);
}

/** @returns {{label:string, isGroup:boolean, participants:string[]}} */
function chatLabel(row) {
  const participants = (row.participant_ids || '').split('\x1f').filter(Boolean);
  const isGroup = (row.participant_count || 0) > 1;
  let label;
  if (row.display_name && row.display_name.trim()) {
    label = row.display_name;
  } else if (participants.length) {
    label = participants.join(', ');
  } else {
    label = row.chat_identifier || row.handle_id || 'unknown';
  }
  return { label, isGroup, participants };
}

module.exports = {
  DEFAULT_DB_PATH,
  BATCH_ROWS,
  APPLE_EPOCH_OFFSET_S,
  probeChatDb,
  openChatDb,
  appleDateToIso,
  selectMessagesAfter,
  selectEditedSince,
  resolveText,
  isOtpOrShortCode,
  chatLabel,
};

'use strict';

const path = require('node:path');
const {
  ensureMemdaHistoryCutoverV2, getMemdaHistoryCutoverV2, sourceSwitchAllowed,
} = require('./memda-history-cutover-v2');
const { resolveMemdaTranscriptSource } = require('./memda-transcript');

// One-shot repair: a
// cutover row whose recorded/verified source is NOT the session's authority file (a row can
// verify a small legacy file while its 'migrating' generation keeps re-touching a much larger
// live file under the same sourceId) can
// never converge. Reset the row to a clean 'legacy' slate so the authority file starts a fresh
// generation from byte 0 (parser_version untouched — a source-identity fix, not a parser
// upgrade). Split out of memda-history-cutover-v2.js so that module's file-size ceiling did
// not have to grow for this WP.
//
// The DECISION of whether a row needs repair requires reading the authority file — see
// migrateMemdaHistorySessionV2's one-shot check (checkMemdaHistorySourcePrefixStabilityV2
// against verified_source_fingerprint/verified_source_size). This function is deliberately
// DB-only: `authorityPath`, if given, is used only for a cheap idempotency short-circuit (a row
// already recorded as tracking that exact path has nothing to repair).
function _required(value, name) {
  const clean = String(value || '').trim();
  if (!clean) throw new TypeError(`${name} is required`);
  return clean;
}

function _nonNegative(value, name) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new TypeError(`${name} must be a non-negative safe integer`);
  return n;
}

function repairMemdaHistoryCutoverSourceAuthority(db, options = {}) {
  ensureMemdaHistoryCutoverV2(db);
  const sessionId = _required(options.sessionId, 'sessionId');
  const sourceId = _required(options.sourceId || `memda:${sessionId}`, 'sourceId');
  const authorityPath = String(options.authorityPath || '').trim();
  const nowMs = _nonNegative(options.nowMs ?? Date.now(), 'nowMs');
  return db.transaction(() => {
    const row = db.prepare(
      'SELECT * FROM conversation_session_cutover_v2 WHERE session_id=?',
    ).get(sessionId);
    if (!row) return { repaired: false, reason: 'row_missing' };
    if (row.source_id !== sourceId) return { repaired: false, reason: 'source_id_mismatch' };
    if (authorityPath && row.source_path === authorityPath) {
      return { repaired: false, reason: 'already_authoritative' };
    }
    db.prepare(`
      UPDATE conversation_session_cutover_v2
         SET state='legacy',
             import_source_fingerprint='', import_source_size=0, import_byte_offset=0,
             import_checkpoint_json='{}',
             verified_source_fingerprint='', verified_source_size=0,
             verified_parser_version=0, verified_visible_count=0, verified_visible_digest='',
             attempt_count=0, next_retry_at_ms=0, last_error_code='',
             lease_owner='', lease_expires_at_ms=0,
             activated_at_ms=NULL,
             source_path='',
             updated_at_ms=?
       WHERE session_id=?
    `).run(nowMs, sessionId);
    db.prepare('DELETE FROM conversation_import_stage_v2 WHERE session_id=?').run(sessionId);
    return {
      repaired: true,
      sessionId,
      sourceId,
      priorState: row.state,
      priorVerifiedSourceFingerprint: row.verified_source_fingerprint,
      priorSourcePath: row.source_path,
    };
  })();
}

// One-shot per-session-per-process wrapper: the FIRST pass for a session whose VERIFIED proof
// does not describe filePath (the session's authority file) repairs it. Bounded by
// _repairCheckedSessions so a healthy row is never re-checked on every pass just to prove
// there is nothing to repair. `checkPrefixStability` (checkMemdaHistorySourcePrefixStabilityV2)
// and `realpath` are injected to avoid a require cycle with memda-history-migrator-v2.js.
//
// The mismatch test uses prefix stability, NOT a fresh fingerprint comparison: a fresh
// fingerprint's hashed prefix window widens with the file's LIVE size, so it would almost
// always differ from an OLDER (smaller-window) verified_source_fingerprint even for a file
// that has simply grown — exactly the false positive this check exists to prevent. Checked against
// the row's OWN captured verified_source_size, prefix stability reports "stable" for ordinary
// growth and only "rewritten"/"truncated" when the verified bytes belong to a different file.
const _repairCheckedSessions = new Set();

async function checkAndRepairMemdaHistoryCutoverSourceAuthority(db, options = {}) {
  const {
    sessionId, sourceId, filePath, priorCutover, nowMs, checkPrefixStability, realpath,
  } = options;
  if (!priorCutover || _repairCheckedSessions.has(sessionId)) return priorCutover;
  _repairCheckedSessions.add(sessionId);
  let verifiedMismatch = false;
  if (priorCutover.verifiedSourceFingerprint) {
    const stability = await checkPrefixStability(filePath, {
      size: priorCutover.verifiedSourceSize,
      fingerprint: priorCutover.verifiedSourceFingerprint,
    });
    verifiedMismatch = !stability.stable;
  }
  if (!verifiedMismatch) return priorCutover;
  const authorityPath = await realpath(filePath);
  const repairResult = repairMemdaHistoryCutoverSourceAuthority(db, {
    sessionId, sourceId, authorityPath, nowMs,
  });
  if (!repairResult.repaired) return priorCutover;
  console.error(
    `[memda-history-cutover-repair] session ${sessionId}: repaired cutover row (state `
    + `${repairResult.priorState} -> legacy) whose verified proof did not match the `
    + 'authority file; starting a fresh generation.',
  );
  return getMemdaHistoryCutoverV2(db, sessionId);
}

// The repoint CLI's engine. Given a DB (and optionally a
// separate `agentDb` for `agent_sessions.jsonl_path` lookups, when they live in a domain-split
// core.db), plans -- and, with dryRun:false, applies -- re-pointing every 'memda:'-sourceId
// cutover row at the resolver's authority file, refusing any switch sourceSwitchAllowed
// would refuse. Idempotent: a row whose source_path already equals the resolver's answer is
// skipped, so a second dry-run pass after an apply plans nothing.
function _defaultResolverFactory(db, agentDb) {
  const lookupDb = agentDb || db;
  return (sessionId) => {
    let jsonlPath = '';
    try {
      const columns = new Set(lookupDb.prepare('PRAGMA table_info(agent_sessions)').all().map((row) => row.name));
      const idColumn = columns.has('ctm_session_id') ? 'ctm_session_id' : 'agent_session_id';
      const row = lookupDb.prepare(
        `SELECT jsonl_path FROM agent_sessions WHERE ${idColumn}=? AND COALESCE(jsonl_path,'')!='' LIMIT 1`,
      ).get(sessionId);
      jsonlPath = String(row?.jsonl_path || '');
    } catch { jsonlPath = ''; /* expected: agent_sessions may not exist on this db handle */ }
    const chatSessionId = jsonlPath ? path.basename(jsonlPath).replace(/\.jsonl$/, '') : '';
    return resolveMemdaTranscriptSource({ id: sessionId, chatSessionId }, {});
  };
}

async function repointSource(options = {}) {
  const {
    db, sessionId = null, dryRun = true, resolver, agentDb = null, log = () => {},
  } = options;
  if (!db) throw new TypeError('db is required');
  ensureMemdaHistoryCutoverV2(db);
  const nowMs = Number.isSafeInteger(options.nowMs) ? options.nowMs : Date.now();
  const resolve = resolver || _defaultResolverFactory(db, agentDb);
  const rows = sessionId
    ? [db.prepare('SELECT * FROM conversation_session_cutover_v2 WHERE session_id=?').get(sessionId)].filter(Boolean)
    : db.prepare("SELECT * FROM conversation_session_cutover_v2 WHERE source_id LIKE 'memda:%'").all();
  const planned = [];
  const refused = [];
  let applied = 0;
  for (const row of rows) {
    let candidate = null;
    try { candidate = await resolve(row.session_id); } catch { candidate = null; /* expected: an unresolvable session has nothing to plan */ }
    if (!candidate || !candidate.path || candidate.path === row.source_path) continue;
    const switchCheck = sourceSwitchAllowed(row, candidate);
    if (!switchCheck.ok) { refused.push({ sessionId: row.session_id, reason: switchCheck.reason }); continue; }
    planned.push({
      sessionId: row.session_id,
      from: row.source_path,
      to: candidate.path,
      fromRows: Number(row.verified_visible_count || 0),
      toRows: Number(candidate.userRows || 0),
    });
    if (dryRun) continue;
    db.transaction(() => {
      // repairMemdaHistoryCutoverSourceAuthority resets source_path to '' (a fresh generation
      // re-imports from byte 0) -- repointSource then points it at the resolved authority in the
      // SAME transaction so a later dry-run's idempotency check (candidate.path === source_path)
      // holds. The row stays 'legacy': the next migrator pass drives verification/activation.
      repairMemdaHistoryCutoverSourceAuthority(db, {
        sessionId: row.session_id, sourceId: row.source_id, authorityPath: candidate.path, nowMs,
      });
      db.prepare('UPDATE conversation_session_cutover_v2 SET source_path=?, updated_at_ms=? WHERE session_id=?')
        .run(candidate.path, nowMs, row.session_id);
    })();
    applied += 1;
    log(`[memda-history-cutover-repair] session ${row.session_id} repointed ${row.source_path || '(empty)'} -> ${candidate.path} (rows ${row.verified_visible_count}->${candidate.userRows})`);
  }
  return { planned, refused, applied };
}

module.exports = {
  repairMemdaHistoryCutoverSourceAuthority,
  checkAndRepairMemdaHistoryCutoverSourceAuthority,
  repointSource,
};

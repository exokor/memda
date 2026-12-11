'use strict';

const { readLaunchGenerationRow } = require('./coding-session-generation-store');
const CERTIFICATE_KEYS = Object.freeze(['sessionId', 'generation', 'rootId', 'parentId',
  'sourceKind', 'evidenceSha256']);

function invalid(code) {
  return Object.assign(new Error(code), { code });
}

function certificate(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Reflect.ownKeys(input).length !== CERTIFICATE_KEYS.length
      || CERTIFICATE_KEYS.some((key) => !Object.hasOwn(input, key))) throw invalid('queue_origin_unproven');
  const row = Object.fromEntries(CERTIFICATE_KEYS.map((key) => [key, input[key]]));
  for (const key of ['sessionId', 'rootId']) {
    if (typeof row[key] !== 'string' || !row[key] || row[key].length > 256 || /[\x00-\x1f\x7f]/.test(row[key])) {
      throw invalid('queue_origin_unproven');
    }
  }
  if (typeof row.parentId !== 'string' || row.parentId.length > 256
      || !Number.isSafeInteger(row.generation) || row.generation < 0
      || !['automatic', 'delegated', 'retained'].includes(row.sourceKind)
      || !/^[a-f0-9]{64}$/.test(row.evidenceSha256)) throw invalid('queue_origin_unproven');
  return row;
}

// Owner-only cutover input: byte-preserved snapshots read by the server from its configured
// canonical resolver files. Never a public/import setter or a list of invented root certificates.
function retainedRoots(input) {
  if (!input || Array.isArray(input) || !Array.isArray(input.snapshots)
      || Reflect.ownKeys(input).some(key => key !== 'snapshots')) throw invalid('queue_origin_evidence_invalid');
  const resolver = require('../fleet-resolver-record');
  const crypto = require('node:crypto');
  const roots = [], residual = [], seen = new Set();
  for (const snapshot of input.snapshots) {
    if (!snapshot || typeof snapshot.raw !== 'string' || typeof snapshot.canonicalCommonDir !== 'string'
        || !snapshot.canonicalCommonDir || seen.has(snapshot.canonicalCommonDir)) throw invalid('queue_origin_evidence_invalid');
    seen.add(snapshot.canonicalCommonDir);
    const sha = crypto.createHash('sha256').update(snapshot.raw).digest('hex');
    if (sha !== snapshot.sha256) throw invalid('queue_origin_evidence_invalid');
    let parsed;
    try { parsed = JSON.parse(snapshot.raw); } catch {
      residual.push({ code: 'UNCERTIFIED_HISTORY', reason: 'corrupt_snapshot', evidenceSha256: sha });
      continue;
    }
    if (parsed?.contract !== resolver.CONTRACT || !Array.isArray(parsed.history)
        || parsed.history.length > resolver.HISTORY_LIMIT
        || (parsed.current !== null && (!parsed.current || typeof parsed.current !== 'object'))) {
      residual.push({ code: 'UNCERTIFIED_HISTORY', reason: 'invalid_snapshot', evidenceSha256: sha });
      continue;
    }
    const records = [parsed.current, ...parsed.history].filter(Boolean);
    const counts = new Map();
    for (const record of records) counts.set(record.sessionId, (counts.get(record.sessionId) || 0) + 1);
    for (const record of records) {
      if (resolver.claimedBySession(record)) continue;
      const id = record.sessionId;
      if (typeof id !== 'string' || !id || counts.get(id) !== 1 || typeof record.key !== 'string' || !record.key) {
        residual.push({ sessionId: typeof id === 'string' ? id : '', code: 'UNCERTIFIED_HISTORY', reason: 'invalid_or_duplicate_record' });
        continue;
      }
      roots.push(certificate({ sessionId: id, rootId: id, parentId: '', generation: 0,
        sourceKind: 'retained', evidenceSha256: sha }));
    }
    residual.push({ code: 'UNCERTIFIED_HISTORY', reason: 'history_outside_retained_window', evidenceSha256: sha });
  }
  const counts = new Map();
  for (const root of roots) counts.set(root.sessionId, (counts.get(root.sessionId) || 0) + 1);
  const unique = roots.filter(root => counts.get(root.sessionId) === 1);
  for (const [sessionId, count] of counts) if (count > 1) {
    residual.push({ sessionId, code: 'UNCERTIFIED_HISTORY', reason: 'ambiguous_retained_root' });
  }
  return { roots: unique, residual };
}

function createSessionQueueOriginStore({ getCoreDb, getOwnerInstanceId }) {
  const onHandle = (db, id) => db.prepare('SELECT * FROM session_queue_origin WHERE ctm_session_id=?').get(id) || null;
  const get = (id) => onHandle(getCoreDb(), String(id || ''));

  function insertOnHandle(db, input, { workerRow = null, retained = false } = {}) {
    const c = certificate(input);
    const owner = String(getOwnerInstanceId() || '');
    if (!owner) throw invalid('queue_origin_owner_unproven');
    const session = db.prepare('SELECT current_owner_instance_id FROM ctm_sessions WHERE id=?').get(c.sessionId);
    if (!session || session.current_owner_instance_id !== owner) throw invalid('queue_origin_owner_unproven');
    if ((c.sourceKind === 'retained') !== retained || (retained && c.generation !== 0)) throw invalid('queue_origin_unproven');
    if (!retained) {
      const reserved = readLaunchGenerationRow(db, null, c.sessionId);
      if (!reserved || c.generation < 1 || reserved.generation !== c.generation
          || reserved.lastReservedGeneration !== c.generation || reserved.retiredThroughGeneration >= c.generation) {
        throw invalid('queue_origin_generation_invalid');
      }
    }
    if (c.parentId) {
      const parent = onHandle(db, c.parentId);
      if (!parent || parent.owner_instance_id !== owner || parent.root_ctm_session_id !== c.rootId || (workerRow
          && (workerRow.ctm_session_id !== c.sessionId || workerRow.parent_ctm_session_id !== c.parentId))) {
        throw invalid('queue_origin_parent_invalid');
      }
      if (!retained && !workerRow) throw invalid('queue_origin_parent_invalid');
    } else if (c.rootId !== c.sessionId || c.sourceKind === 'delegated') throw invalid('queue_origin_parent_invalid');
    const wanted = { ctm_session_id: c.sessionId, root_ctm_session_id: c.rootId,
      parent_ctm_session_id: c.parentId, birth_generation: c.generation,
      owner_instance_id: owner, source_kind: c.sourceKind, evidence_sha256: c.evidenceSha256 };
    const existing = onHandle(db, c.sessionId);
    if (existing) {
      if (Object.keys(wanted).some((key) => existing[key] !== wanted[key])) throw invalid('queue_origin_conflict');
      return existing;
    }
    db.prepare(`INSERT INTO session_queue_origin
      (ctm_session_id,root_ctm_session_id,parent_ctm_session_id,birth_generation,owner_instance_id,source_kind,evidence_sha256,created_at)
      VALUES (@ctm_session_id,@root_ctm_session_id,@parent_ctm_session_id,@birth_generation,@owner_instance_id,@source_kind,@evidence_sha256,@created_at)`)
      .run({ ...wanted, created_at: new Date().toISOString() });
    return onHandle(db, c.sessionId);
  }

  function backfill(input) {
    const { roots, residual } = retainedRoots(input);
    const db = getCoreDb();
    const highWater = db.prepare('SELECT COALESCE(MAX(rowid),0) AS n FROM worker_sessions').get().n;
    const result = { certified: [], residual };
    const pending = roots.map((input) => certificate(input));
    const visited = new Set();
    while (pending.length) {
      const c = pending.shift();
      if (visited.has(c.sessionId)) {
        result.residual.push({ sessionId: c.sessionId, code: 'duplicate_or_cycle' });
        continue;
      }
      visited.add(c.sessionId);
      if (!db.prepare('SELECT 1 FROM ctm_sessions WHERE id=?').get(c.sessionId)) {
        result.residual.push({ sessionId: c.sessionId, code: 'session_missing' });
        continue;
      }
      try {
        db.transaction(() => insertOnHandle(db, c, { retained: true }))();
        result.certified.push(c.sessionId);
      } catch (error) {
        result.residual.push({ sessionId: c.sessionId, code: error.code || 'origin_invalid' });
        continue;
      }
      let after = 0;
      for (;;) {
        const children = db.prepare(`SELECT rowid AS cursor, ctm_session_id FROM worker_sessions
          WHERE parent_ctm_session_id=? AND rowid>? AND rowid<=? ORDER BY rowid LIMIT 64`)
          .all(c.sessionId, after, highWater);
        if (!children.length) break;
        for (const child of children) pending.push({ ...c, sessionId: child.ctm_session_id,
          parentId: c.sessionId, sourceKind: 'retained', generation: 0 });
        after = children.at(-1).cursor;
      }
    }
    return result;
  }

  return { get, insertOnHandle, backfill };
}

module.exports = { createSessionQueueOriginStore };

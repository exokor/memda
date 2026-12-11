'use strict';

// session_lead_model (migration v54): the lead model the
// user chose EXPLICITLY for a Claude lead session, one row per session, replayed as `--model` by CTM
// on a resume because neither CLI keeps a chosen model on a plain resume. Written only by the two
// explicit-choice writers (a `/model` PostModelSwitch the user typed, and a committed CTM
// lead-model transition to a native Claude target) — never from an observation.
// `process_generation` is the launch-generation fence: a stale writer (a lower generation than the
// row) is refused by the upsert's WHERE and by remove({ processGeneration }).
// `insertIfAbsent` is the THIRD
// and weakest writer: it rebuilds a projection that was never built for a cohort whose choice
// predates the hook writer, so it writes only when NO row exists, at generation 0, and loses to
// every later `set` at the same or a higher generation.
// The injected getters select the core-domain handle and the table-exists probe.
//
// The same store also owns
// `lead_model_pin_scans`, the durable no-echo scan offset (one row per session, with the file
// identity it was measured against) so a restore of an unchanged transcript reads nothing instead
// of re-scanning it. That table has NO ladder step — the ladder is closed at v64 — so it is
// ensure-only and created by THIS store on the first write on a given handle, exactly like
// lib/storage/session-edit-paths-store.js and lib/storage/turn-routes-store.js.
const { ensureLeadModelPinScans } = require('../migrations/v75-lead-model-pin-scans');

function createSessionLeadModelStore({ getCoreDb, tableExists, flushWal = () => {} }) {
  if (typeof getCoreDb !== 'function' || typeof tableExists !== 'function') throw new TypeError('getCoreDb and tableExists are required');
  // Once per handle object: a scan is recorded at most once per restore, and a re-opened /
  // re-routed handle is ensured again (the ensure itself is IF NOT EXISTS, so a re-run is free).
  const ensuredScan = new WeakSet();
  function ensureScanTable(db) {
    if (ensuredScan.has(db)) return;
    ensureLeadModelPinScans(db);
    ensuredScan.add(db);
  }
  function get(ctmSessionId) {
    const id = String(ctmSessionId || '').trim();
    if (!id || !tableExists('session_lead_model')) return null;
    const row = getCoreDb().prepare(
      'SELECT ctm_session_id, agent, model, source, evidence_id, process_generation, updated_at FROM session_lead_model WHERE ctm_session_id = ?'
    ).get(id);
    return row ? {
      ctmSessionId: row.ctm_session_id,
      agent: row.agent,
      model: row.model,
      source: row.source,
      evidenceId: row.evidence_id,
      processGeneration: row.process_generation,
      updatedAt: row.updated_at,
    } : null;
  }
  function set(ctmSessionId, agent, model, { source, evidenceId = null, processGeneration } = {}) {
    const id = String(ctmSessionId || '').trim();
    const value = String(model || '').trim();
    if (!id || !value || !tableExists('session_lead_model')) return 0;
    // The generation fence is a refusal, not an error: a writer from an older process generation
    // must not be able to move a newer pin. A non-integer generation writes nothing at all.
    if (!Number.isSafeInteger(processGeneration) || processGeneration < 0) return 0;
    // A CHECK violation (agent != 'claude', unknown source, model > 200 chars) is DELIBERATELY not
    // caught: it is a programming error in the caller, not a race, and must surface.
    const changes = getCoreDb().prepare(
      `INSERT INTO session_lead_model (ctm_session_id, agent, model, source, evidence_id, process_generation, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(ctm_session_id) DO UPDATE SET agent = excluded.agent, model = excluded.model, source = excluded.source,
         evidence_id = excluded.evidence_id, process_generation = excluded.process_generation, updated_at = excluded.updated_at
       WHERE excluded.process_generation >= session_lead_model.process_generation`
    ).run(id, String(agent || ''), value, String(source || ''), evidenceId === null || evidenceId === undefined ? null : String(evidenceId), processGeneration, new Date().toISOString()).changes || 0;
    if (changes) flushWal();
    return changes;
  }
  // The weakest writer. `ON CONFLICT DO NOTHING` (never `DO UPDATE`) is the whole contract —
  // an existing row is the user's newer evidence and is left exactly as it is, whatever its
  // generation and whatever this one would have written. Same guards and same CHECK surface as
  // `set`, so a caller bug (a bad agent, source or model length) still surfaces instead of silently
  // writing nothing.
  function insertIfAbsent(ctmSessionId, agent, model, { source, evidenceId = null, processGeneration } = {}) {
    const id = String(ctmSessionId || '').trim();
    const value = String(model || '').trim();
    if (!id || !value || !tableExists('session_lead_model')) return 0;
    if (!Number.isSafeInteger(processGeneration) || processGeneration < 0) return 0;
    const changes = getCoreDb().prepare(
      `INSERT INTO session_lead_model (ctm_session_id, agent, model, source, evidence_id, process_generation, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(ctm_session_id) DO NOTHING`
    ).run(id, String(agent || ''), value, String(source || ''), evidenceId === null || evidenceId === undefined ? null : String(evidenceId), processGeneration, new Date().toISOString()).changes || 0;
    if (changes) flushWal();
    return changes;
  }
  function remove(ctmSessionId, { processGeneration } = {}) {
    const id = String(ctmSessionId || '').trim();
    if (!id || !tableExists('session_lead_model')) return 0;
    const fenced = Number.isSafeInteger(processGeneration) && processGeneration >= 0;
    const changes = (fenced
      ? getCoreDb().prepare('DELETE FROM session_lead_model WHERE ctm_session_id = ? AND process_generation <= ?').run(id, processGeneration)
      : getCoreDb().prepare('DELETE FROM session_lead_model WHERE ctm_session_id = ?').run(id)).changes || 0;
    if (changes) flushWal();
    return changes;
  }
  // The recorded scan offset for one session, or null (no row, no table, or no id).
  // A read never writes: a database that has never recorded a scan has no table and reads null —
  // the restore then scans from 0, which is exactly today's behaviour.
  function getScan(ctmSessionId) {
    const id = String(ctmSessionId || '').trim();
    if (!id || !tableExists('lead_model_pin_scans')) return null;
    const row = getCoreDb().prepare(
      'SELECT scanned_to_bytes, file_dev, file_ino FROM lead_model_pin_scans WHERE ctm_session_id = ?'
    ).get(id);
    return row ? { scannedToBytes: row.scanned_to_bytes, dev: row.file_dev, ino: row.file_ino } : null;
  }
  // `{ ctmSessionId, scannedToBytes, dev, ino }` — one upsert per no-echo scan.
  // The offset is a LINE BOUNDARY and `dev`/`ino` are the identity it was measured against; a
  // non-integer in any of them is a caller bug, not a race, so it writes nothing rather than
  // storing an offset no later scan could trust. (Deliberately silent, not a throw: the caller is
  // a best-effort restore path whose only contract is "never block the launch".)
  function recordScan({ ctmSessionId, scannedToBytes, dev, ino } = {}) {
    const id = String(ctmSessionId || '').trim();
    if (!id) return 0;
    if (!Number.isSafeInteger(scannedToBytes) || !Number.isSafeInteger(dev) || !Number.isSafeInteger(ino)) return 0;
    const db = getCoreDb();
    if (!db || typeof db.prepare !== 'function') return 0;
    ensureScanTable(db);
    const changes = db.prepare(
      `INSERT INTO lead_model_pin_scans (ctm_session_id, scanned_to_bytes, file_dev, file_ino, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(ctm_session_id) DO UPDATE SET scanned_to_bytes = excluded.scanned_to_bytes,
         file_dev = excluded.file_dev, file_ino = excluded.file_ino, updated_at = excluded.updated_at`
    ).run(id, scannedToBytes, dev, ino, Date.now()).changes || 0;
    if (changes) flushWal();
    return changes;
  }
  return { get, set, insertIfAbsent, remove, getScan, recordScan };
}

module.exports = { createSessionLeadModelStore };

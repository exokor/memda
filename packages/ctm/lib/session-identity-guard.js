'use strict';

// A session's identity rows
// (agent_sessions / ctm_sessions) may be deleted automatically only for a TRUE GHOST. A
// missing transcript file is not enough: vendor retention deletes transcripts while the
// conversation is still stored in the CTM database, archived or in the trash.
//
// The guard is synchronous (it runs inside SQLite transactions and read-pool ops), reads
// no process.env, and fails CLOSED: any unexpected error yields ghost:false.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getDataDir } = require('./data-dir');

function _tableExists(db, table) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
}

const SKIPPED_CAP = 50;
const TEXT_TABLE = 'conversation_text_items_v2';

function _storedText(textDb, ids) {
  if (!ids.length) return false;
  const marks = ids.map(() => '?').join(',');
  return Boolean(textDb.prepare(`SELECT 1 FROM ${TEXT_TABLE} WHERE session_id IN (${marks}) LIMIT 1`).get(...ids));
}

function _manifestRow(textDb, jsonlPath) {
  if (!jsonlPath || !_tableExists(textDb, 'source_archive_manifest')) return false;
  return Boolean(textDb.prepare('SELECT 1 FROM source_archive_manifest WHERE source_path = ? LIMIT 1').get(jsonlPath));
}

function _readdirOrEmpty(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return [];
    throw err;
  }
}

// Set of original-file basenames listed by every <trashRoot>/<dir>/manifest.json. Build once per batch.
function loadTrashIndex(trashRoot) {
  const names = new Set();
  for (const dirent of _readdirOrEmpty(trashRoot)) {
    if (!dirent.isDirectory()) continue;
    let text;
    try {
      text = fs.readFileSync(path.join(trashRoot, dirent.name, 'manifest.json'), 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }
    let manifest;
    try {
      manifest = JSON.parse(text);
    } catch { continue; /* expected: corrupt manifest in one trash dir names no file */ }
    for (const entry of (manifest && manifest.entries) || []) {
      if (entry && entry.originalPath) names.add(path.basename(String(entry.originalPath)));
    }
  }
  return names;
}

// Same directory server.js uses: SESSION_TRANSCRIPT_TRASH_ROOT = path.join(CONFIG_DIR, 'transcript-trash'),
// where CONFIG_DIR (lib/server-config.js) = getDataDir().
function defaultTrashRoot(dataDir = getDataDir()) {
  return path.join(dataDir, 'transcript-trash');
}

function _guardError(err) {
  return { ghost: false, reasons: [`guard_error:${(err && (err.code || err.name)) || 'unknown'}`] };
}

// Evidence is evaluated cheapest-first and stops at the first hit, so `reasons` has one entry.
// A missing conversation text store cannot prove absence of stored text: fail closed.
function isTrueGhost(db, { agentSessionId, ctmSessionId, jsonlPath } = {}, opts = {}) {
  const textDb = opts.textDb || db;
  const dataDir = opts.dataDir || getDataDir();
  const ids = [...new Set([ctmSessionId, agentSessionId].map((v) => String(v || '')).filter(Boolean))];
  const p = String(jsonlPath || '');
  try {
    if (!_tableExists(textDb, TEXT_TABLE)) return { ghost: false, reasons: ['guard_error:no_text_store'] };
    if (_storedText(textDb, ids)) return { ghost: false, reasons: ['stored_text'] };
    if (_manifestRow(textDb, p)) return { ghost: false, reasons: ['manifest_row'] };
    if (p) {
      const index = opts.trashIndex || loadTrashIndex(opts.trashRoot || defaultTrashRoot(dataDir));
      if (index.has(path.basename(p))) return { ghost: false, reasons: ['trash'] };
    }
  } catch (err) {
    return _guardError(err);
  }
  return { ghost: true, reasons: [] };
}

// Verdict for an agent_sessions row identified by (ctm, agent). The row's own jsonl_path wins over
// `fallbackPath`. With `unlessFileExists` a row whose transcript still exists is reported as ghost
// (the caller only re-homes it, nothing is lost).
function agentRowGhostVerdict(db, ctmSessionId, agentSessionId, fallbackPath = '', opts = {}) {
  let jsonlPath = String(fallbackPath || '');
  try {
    const row = db.prepare('SELECT jsonl_path FROM agent_sessions WHERE agent_session_id = ?').get(agentSessionId);
    if (row && row.jsonl_path) jsonlPath = row.jsonl_path;
  } catch (err) {
    return { ghost: false, reasons: [`guard_error:${(err && (err.code || err.name)) || 'unknown'}`] };
  }
  if (opts.unlessFileExists && jsonlPath && fs.existsSync(jsonlPath)) return { ghost: true, reasons: [] };
  return isTrueGhost(db, { ctmSessionId, agentSessionId, jsonlPath }, opts);
}

function _batchOpts(textDb, opts = {}) {
  if (opts.trashIndex) return { ...opts, textDb };
  try {
    return { ...opts, textDb, trashIndex: loadTrashIndex(opts.trashRoot || defaultTrashRoot(opts.dataDir)) };
  } catch { return { ...opts, textDb }; /* expected: the per-call guard reports guard_error and keeps the row */ }
}

function _recordSkip(out, id, reasons) {
  out.ghostsSkipped = (out.ghostsSkipped || 0) + 1;
  if (out.skipped.length < SKIPPED_CAP) out.skipped.push({ id, reasons });
}

// Orphan ctm_sessions (no agent row, no startup task): delete only true ghosts. No transaction of its
// own; the caller's transaction covers it. `out` gets ownersDeleted / skipped / ghostsSkipped.
function reapOrphanOwners(d, textDb, out, opts = {}) {
  const gopts = _batchOpts(textDb, opts);
  const orphans = d.prepare(`
    SELECT id FROM ctm_sessions
    WHERE NOT EXISTS (SELECT 1 FROM agent_sessions WHERE agent_sessions.ctm_session_id = ctm_sessions.id)
      AND NOT EXISTS (SELECT 1 FROM startup_tasks WHERE startup_tasks.ctm_session_id = ctm_sessions.id)
  `).all();
  for (const { id } of orphans) {
    const verdict = isTrueGhost(d, { ctmSessionId: id, agentSessionId: '', jsonlPath: '' }, gopts);
    if (!verdict.ghost) { _recordSkip(out, id, verdict.reasons); continue; }
    out.ownersDeleted = (out.ownersDeleted || 0) + (d.prepare('DELETE FROM ctm_sessions WHERE id = ?').run(id).changes || 0);
  }
  return out;
}

// Stub agent rows (no jsonl_path/provider) whose .bak orphan was found: delete only true ghosts, then
// sweep orphan owners. Runs inside the caller's transaction. Returns the number of stub rows deleted.
function reapStubAgentRows(d, textDb, stubIds, out, opts = {}) {
  const gopts = _batchOpts(textDb, opts);
  let deleted = 0;
  const rows = d.prepare(`
    SELECT agent_session_id, ctm_session_id FROM agent_sessions
    WHERE COALESCE(jsonl_path, '') = '' AND COALESCE(provider, '') = '' AND COALESCE(model_provider, '') = ''
  `).all();
  for (const row of rows) {
    if (!stubIds.has(String(row.agent_session_id || ''))) continue;
    const verdict = isTrueGhost(d, { ctmSessionId: row.ctm_session_id, agentSessionId: row.agent_session_id, jsonlPath: '' }, gopts);
    if (!verdict.ghost) { _recordSkip(out, row.agent_session_id, verdict.reasons); continue; }
    deleted += d.prepare('DELETE FROM agent_sessions WHERE agent_session_id = ?').run(row.agent_session_id).changes || 0;
  }
  if (deleted) reapOrphanOwners(d, textDb, out, { ...opts, trashIndex: gopts.trashIndex });
  return deleted;
}

// Reap of ghost identity rows. Every id is re-checked with isTrueGhost INSIDE the
// transaction; only true ghosts are deleted, the rest are returned in `skipped` (capped, with the
// full count in `ghostsSkipped`).
function reapGhostRows(d, textDb, { legacyIds = [], agentIds = [] } = {}, opts = {}) {
  const out = { legacyDeleted: 0, agentsDeleted: 0, ownersDeleted: 0, skipped: [], ghostsSkipped: 0 };
  const gopts = _batchOpts(textDb, opts);
  const ghostOrSkip = (id, ident) => {
    const verdict = isTrueGhost(d, ident, gopts);
    if (!verdict.ghost) _recordSkip(out, id, verdict.reasons);
    return verdict.ghost;
  };
  d.transaction(() => {
    const readLegacy = legacyIds.length ? d.prepare('SELECT jsonl_path FROM sessions WHERE id = ?') : null;
    for (const id of legacyIds) {
      const row = readLegacy.get(id);
      if (row && ghostOrSkip(id, { ctmSessionId: id, agentSessionId: '', jsonlPath: row.jsonl_path })) {
        out.legacyDeleted += d.prepare('DELETE FROM sessions WHERE id = ?').run(id).changes || 0;
      }
    }
    if (!agentIds.length) return;
    const readAgent = d.prepare('SELECT jsonl_path, ctm_session_id FROM agent_sessions WHERE agent_session_id = ?');
    for (const id of agentIds) {
      const row = readAgent.get(id);
      if (row && ghostOrSkip(id, { ctmSessionId: row.ctm_session_id, agentSessionId: id, jsonlPath: row.jsonl_path })) {
        out.agentsDeleted += d.prepare('DELETE FROM agent_sessions WHERE agent_session_id = ?').run(id).changes || 0;
      }
    }
    reapOrphanOwners(d, textDb, out, { trashIndex: gopts.trashIndex });
  })();
  return out;
}

module.exports = {
  isTrueGhost, agentRowGhostVerdict, reapGhostRows, reapOrphanOwners, reapStubAgentRows, loadTrashIndex, defaultTrashRoot,
};

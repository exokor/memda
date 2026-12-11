'use strict';

// The session-metadata-sync
// job's DB selection, logical resolution, Codex fallback discovery and effective
// compact-bak size calculation — run on the read-pool WORKER instead of the main loop.
//
// Why: the old job body selected eligible agent_sessions rows on main, asked the read pool
// for a PHYSICAL `statFiles` result, and for a Codex row whose stored logical `.jsonl` was
// absent fell back to `findCodexSessionFilesByFilename` SYNCHRONOUSLY on main. Discovery
// returns a LOGICAL `.jsonl` path, which the raw physical stat then rejected — so every
// eligible tick re-proposed the same row with `updated:0`, and the cold archive header
// verification cold-decoded a whole archive. A synthetic probe reproduced a large synchronous
// synchronous write and `updated:0` twice. This module moves the whole decision OFF main.
//
// Contract:
//   readSessionMetadataBatch({ db, liveIds, coldOffset, coldLimit, homeDir, assertLive })
//     -> { updates, checked, live, cold, nextColdOffset, missing, errors }
// Read-only: this function never writes the database.

const transcriptSource = require('./transcript-source');
const claudeDesktopSessions = require('./claude-desktop-sessions');
const { compactBakPathFor, effectiveAgentFileSize } = require('./transcript-cursor');
const { normalizeAgentType } = require('./agent-capabilities');

// Existing CTM ceiling on one statFiles batch — reused so the SELECT and the stat work stay
// inside the same declared op capacity.
const MAX_BATCH_ROWS = 5000;

const BASE_COLUMNS = ['agent_session_id', 'jsonl_path', 'file_size', 'modified_at'];

function normalizeLiveIds(liveIds) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(liveIds) ? liveIds : []) {
    const id = String(raw == null ? '' : raw).trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

// The projection is built from the columns the schema ACTUALLY has, so a legacy install lacking
// `provider` (or the compact_bak_size contract) never throws "no such column". ONE PRAGMA read,
// and a PRAGMA failure PROPAGATES (it is a DB problem, not a per-row source problem): swallowing
// it here would silently degrade the projection and let the batch "succeed" against a DB it could
// not even introspect.
function buildProjection(db) {
  const columns = new Set(
    db.prepare('PRAGMA table_info(agent_sessions)').all().map((col) => col.name)
  );
  const cols = BASE_COLUMNS.slice();
  const hasCompactBak = columns.has('compact_bak_size');
  const hasProvider = columns.has('provider');
  if (hasCompactBak) cols.push('compact_bak_size');
  if (hasProvider) cols.push('provider');
  return { cols, hasCompactBak, hasProvider };
}

function normalizeProviderSelector(row, providerColumnPresent) {
  const raw = providerColumnPresent ? row.provider : '';
  return normalizeAgentType(raw || '') || '';
}

// A stable, non-leaking error code: the caller's own identifier when the error object carries one,
// otherwise a fixed constant — never `err.message` (which can embed a private transcript path).
function rowErrorCode(err) {
  const code = err && typeof err.code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(err.code) ? err.code : '';
  return (code || 'METADATA_SOURCE_UNREADABLE').slice(0, 64);
}

// The synthetic stat carries the {size, mtime} the caller reads (mtime is a Date so
// `.toISOString()` matches the live-stat path). Rounding MATCHES Node's native fs.Stats date
// convention: the stat object's mtime Date is the millisecond-rounded value (the same convention
// lib/transcript-source.js:441 applies in `_dateFromMs`). Reconstructing without the round would
// produce a timestamp one millisecond off from what the native stat — and every other writer —
// records, which is exactly the drift this must avoid. Keep the rounding; it is the existing
// transcript-source date convention, not an optimization to "simplify" away.
function statLike(resolved, filePath) {
  return {
    filePath,
    stat: {
      size: Number(resolved.size) || 0,
      mtime: new Date(Math.round(Number(resolved.mtimeMs) || 0)),
    },
  };
}

// Logical stat: the ONE transcript resolver decides plain / archived / trashed / missing and
// reports LOGICAL (uncompressed) sizes — never the `.zst` compressed extent. `db` is the
// worker's routed read handle, so manifest archives resolve too. A Claude Desktop virtual
// entry has no file on disk, so it is mapped to its physical source via sourcePathForStat.
async function resolveLogicalInfo(logicalPath, db) {
  if (!logicalPath) return { filePath: logicalPath, stat: null, missing: true, virtual: false };
  const parsed = claudeDesktopSessions.parseVirtualSessionPath(logicalPath);
  const statPath = parsed ? parsed.sourcePath : logicalPath;
  const resolved = await transcriptSource.statTranscript(statPath, { db });
  if (!resolved || !resolved.exists) {
    return { filePath: logicalPath, stat: null, missing: true, virtual: !!parsed };
  }
  return { ...statLike(resolved, logicalPath), virtual: !!parsed };
}

// The bak component is stat'd (logically) ONLY when the existing compact_bak_size contract
// asks for it (row.compact_bak_size > 0) — never as a speculative extra read. A malformed /
// unreadable bak THROWS so the caller reports a row error; it must never silently become size 0,
// which would corrupt the stored effective file_size for the pair.
async function bakSizeFor(row, logicalPath, db, hasCompactBak) {
  if (!hasCompactBak) return 0;
  if (!(Number(row.compact_bak_size) > 0)) return 0;
  // Map the Desktop-virtual → physical source FIRST, then append `.bak`. Reversing the order is
  // wrong: `compactBakPathFor(virtualPath)` appends `.bak` AFTER the virtual session marker, and
  // `sourcePathForStat` then strips everything from the marker on — so it would stat the LIVE file
  // a second time instead of the bak.
  const bakPath = compactBakPathFor(claudeDesktopSessions.sourcePathForStat(logicalPath));
  if (!bakPath) return 0;
  const resolved = await transcriptSource.statTranscript(bakPath, { db });
  return resolved && resolved.exists ? Math.max(0, Number(resolved.size) || 0) : 0;
}

/**
 * The read-pool worker's `sessionMetadataBatch` op body. Reads only; never writes.
 * @param {Object} input
 * @param {Object} input.db read-only routed handle (payload.dbPath's `_readonlyRoutedDb`)
 * @param {string[]} input.liveIds live in-memory agent session ids
 * @param {number} [input.coldOffset]
 * @param {number} [input.coldLimit]
 * @param {string} [input.homeDir]
 * @param {Function} [input.assertLive] cancellation probe, called before each row/fallback
 */
async function readSessionMetadataBatch({ db, liveIds, coldOffset = 0, coldLimit = 0, homeDir, assertLive = () => {} } = {}) {
  const checkLive = typeof assertLive === 'function' ? assertLive : () => {};
  const hotIds = normalizeLiveIds(liveIds);
  const offset = Math.max(0, Math.trunc(Number(coldOffset) || 0));
  // The cold page is CLAMPED to the per-request ceiling (not rejected): a configured page larger
  // than the cap simply consumes a whole request's capacity, and the first hot chunk is then empty.
  // Every returned id still comes from a real row, so nothing is silently dropped.
  const limit = Math.min(MAX_BATCH_ROWS, Math.max(0, Math.trunc(Number(coldLimit) || 0)));

  // The hot list must arrive pre-partitioned by the caller (the job partitions at MAX_BATCH_ROWS);
  // a raw over-cap request is rejected, never truncated.
  if (hotIds.length > MAX_BATCH_ROWS) {
    const error = new Error(`sessionMetadataBatch live ids exceed ${MAX_BATCH_ROWS}`);
    error.code = 'CTM_SESSION_METADATA_BATCH_TOO_LARGE';
    throw error;
  }

  // Cancellation is honoured BEFORE any SQL at all — including the PRAGMA introspection below. A
  // cancelled op rejects outright; it never runs a statement.
  checkLive();

  const { cols, hasCompactBak, hasProvider } = buildProjection(db);
  const whereClause = hasProvider
    ? "(jsonl_path != '' OR provider = 'codex')"
    : "jsonl_path != ''";

  const errors = [];
  const missing = [];
  let hotRows = [];
  let coldRows = [];

  // A whole-query / schema failure is NOT a per-row source problem: the batch must REJECT so the
  // caller skips the tick and retains the cold cursor (no silent success with an empty page).
  if (hotIds.length) {
    const placeholders = hotIds.map(() => '?').join(',');
    hotRows = db.prepare(
      `SELECT ${cols.join(', ')} FROM agent_sessions WHERE agent_session_id IN (${placeholders}) AND ${whereClause}`
    ).all(...hotIds);
  }

  if (limit > 0) {
    coldRows = db.prepare(
      `SELECT ${cols.join(', ')} FROM agent_sessions WHERE ${whereClause} ORDER BY agent_session_id LIMIT ? OFFSET ?`
    ).all(limit, offset);
  }

  // Dedupe (a live session can also fall in the cold page), one row per session id.
  const byId = new Map();
  for (const row of hotRows) {
    const id = row && row.agent_session_id != null ? String(row.agent_session_id) : '';
    if (id && !byId.has(id)) byId.set(id, row);
  }
  for (const row of coldRows) {
    const id = row && row.agent_session_id != null ? String(row.agent_session_id) : '';
    if (id && !byId.has(id)) byId.set(id, row);
  }
  const batch = [...byId.values()];

  // Bound the ACTUAL deduped batch, before any source IO. Hot (<=5000) plus a cold page can exceed
  // the per-request ceiling when they overlap only partially; the caller reserves cold capacity so a
  // legitimate request never trips this, but a raw over-cap request is REJECTED, never truncated.
  if (batch.length > MAX_BATCH_ROWS) {
    const error = new Error(`sessionMetadataBatch deduped batch exceeds ${MAX_BATCH_ROWS}`);
    error.code = 'CTM_SESSION_METADATA_BATCH_TOO_LARGE';
    throw error;
  }

  const updates = [];
  for (const row of batch) {
    checkLive();
    const id = row && row.agent_session_id != null ? String(row.agent_session_id) : '';
    if (!id) continue;
    const provider = normalizeProviderSelector(row, hasProvider);
    const logicalPath = String(row.jsonl_path || '');
    try {
      let info = await resolveLogicalInfo(logicalPath, db);
      if (info.missing && provider === 'codex') {
        // Existing discovery can run inside the worker; discovery returns a LOGICAL path, so
        // re-stat that path with the logical resolver rather than trusting a physical stat. A
        // discovery THROW is a row error, not "missing" — it must not erase identity silently.
        checkLive();
        const { findCodexSessionFilesByFilename } = require('./session-history');
        const candidates = findCodexSessionFilesByFilename(id, null, homeDir) || [];
        for (const candidate of candidates) {
          checkLive();
          const candidateInfo = await resolveLogicalInfo(candidate, db);
          if (!candidateInfo.missing) { info = candidateInfo; break; }
        }
      }
      if (info.missing || !info.stat) { missing.push(id); continue; }
      const bakSize = await bakSizeFor(row, info.filePath, db, hasCompactBak);
      const effectiveSize = effectiveAgentFileSize(row, info.stat.size, () => bakSize);
      const modifiedAt = info.stat.mtime.toISOString();
      // Drift detection: propose a write only when the stored row actually differs, so a stable
      // second run proposes no duplicate mutation. The `fileSize` written is the
      // effective (jsonl + bak) size for a compact pair — never jsonl-only.
      if (row.jsonl_path === info.filePath && Number(row.file_size) === effectiveSize && row.modified_at === modifiedAt) {
        continue;
      }
      updates.push({ agentSessionId: id, jsonlPath: info.filePath, fileSize: effectiveSize, modifiedAt });
    } catch (err) {
      // A malformed/unreadable source is an ERROR, distinct from a missing one — never a
      // zero-size update and never an erased identity. The code is a FIXED identifier: never the
      // raw message (which could carry a private path).
      errors.push({ agentSessionId: id, code: rowErrorCode(err) });
    }
  }

  checkLive(); // and again after the async work, before returning

  return {
    updates,
    checked: batch.length,
    live: hotIds.length,
    cold: coldRows.length,
    nextColdOffset: limit > 0 ? (coldRows.length < limit ? 0 : offset + limit) : offset,
    missing,
    errors,
  };
}

module.exports = { readSessionMetadataBatch, MAX_BATCH_ROWS };

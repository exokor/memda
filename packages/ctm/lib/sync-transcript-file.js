'use strict';

// NO CODE SHIPS A TRANSCRIPT FILE, A TRANSCRIPT CHUNK OR A TRANSCRIPT MANIFEST BETWEEN MACHINES.
//
// Design rule: a session's transcript file must never be copied over another session's.
//
// Historical note (why this module is now almost empty). It used to hold the `transcript_file` /
// `transcript_manifest` / `transcriptChunk` sync machinery: a producer that shipped a stopped
// session's provider transcript to a peer, the pure chunk planners, the receiver that landed a real
// file under the provider's projects dir and created `ctm_sessions` + `agent_sessions` rows on the
// peer, and the chunk transport (the `transcriptWants` / `transcriptChunk` requests). All of that is
// retired: the producer and the planners are GONE, and nothing here enqueues or lands a file
// any more. The consumer `case` labels still answer
// `{ materialized: false, retired: 'transcript_copy_removed' }` in `db/parts/27-set-session.js`, so
// a not-yet-upgraded peer's outbox still drains, but nothing is written.
//
// What survives: the TWO path helpers that still have a live caller —
//   * `resolvePeerCwd`  — lib/program/continue-locally.js and lib/api/programs/parts/02-handle-post.js
//     resolve an origin workspace path to THIS host's path for the same logical workspace binding.
//   * `transcriptTargetPath` — the deterministic on-disk path a provider transcript would occupy.
//
// Plus the brief item 7 cleanups, which are the LAST code that has anything to do with the retired
// copy: `retireTranscriptCopyConflicts` (an idempotent resolve of the open conflicts the copy raised)
// and `listSyncInboxPartialFiles` (a READ-ONLY listing of the partial transfer files it left behind).
//
// The module name is deliberately unchanged ("do not rename the module").

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Brief item 7: the `reason` the retired transcript copy stamped on a peer's conflict row when the
// copy could not land (the origin file and the local target disagreed). Nothing writes it any more;
// the cleanup below only closes the rows an older build left open.
const TRANSCRIPT_CONFLICT_REASON = 'transcript_target_conflict';
// The on-disk suffix a partial (in-flight) inbound transfer used. Read-only here — see
// `listSyncInboxPartialFiles`.
const INBOX_PART_SUFFIX = '.part';

const AGENT_SESSION_ID_RE = /^[A-Za-z0-9._-]{1,200}$/;
const PROVIDERS = new Set(['claude', 'codex']);
const CODE_EXT = { claude: '.jsonl', codex: '.jsonl' };
// The node-local setting the EFFECTIVE pool capability set is persisted under (written by
// lib/population-history.js's `persistPoolCapabilities`). Its last remaining reader is the
// population-history compaction gate in server/parts/47-refresh-session.js, which imports THIS
// constant — so it is kept here rather than in the retired transcript machinery.
const POOL_CAPABILITIES_SETTING = 'population_pool_capabilities';

// The peer's copy of the origin cwd: the workspace_bindings host_path this instance has for the
// logical id the ORIGIN host used for that cwd; no binding -> the origin path itself (a
// resume by id still works from a foreign path).
function resolvePeerCwd(coreDb, originCwd, originInstanceId, thisInstanceId) {
  const cwd = String(originCwd || '').trim();
  if (!cwd) return '';
  try {
    const originBinding = coreDb.prepare(
      'SELECT logical_id FROM workspace_bindings WHERE host_path = ? ORDER BY CASE WHEN host_instance_id = ? THEN 0 ELSE 1 END, updated_at DESC LIMIT 1',
    ).get(cwd, String(originInstanceId || ''));
    const logicalId = String(originBinding?.logical_id || '').trim();
    if (!logicalId || !thisInstanceId) return cwd;
    const localBinding = coreDb.prepare(
      'SELECT host_path FROM workspace_bindings WHERE logical_id = ? AND host_instance_id = ? LIMIT 1',
    ).get(logicalId, thisInstanceId);
    return String(localBinding?.host_path || '').trim() || cwd;
  } catch {
    return cwd; // expected: pre-schema / a database with no workspace_bindings — the origin path is the documented fallback
  }
}

// Where a provider transcript for `meta.agentSessionId` would land on THIS host. `codexStamp`
// is the origin file's first timestamp (ISO) — the codex directory layout and the rollout file name
// both derive from it. Kept because it names the ONE deterministic path the local transcript store and
// the resume rung agree on; nothing ships between machines any more.
function transcriptTargetPath(meta = {}, deps = {}) {
  const provider = String(meta.provider || '').trim().toLowerCase();
  const agentSessionId = String(meta.agentSessionId || '').trim();
  if (!PROVIDERS.has(provider) || !AGENT_SESSION_ID_RE.test(agentSessionId)) return null;
  const homeDir = String(deps.homeDir || os.homedir());
  const peerCwd = String(meta.peerCwd || meta.originCwd || '');
  if (provider === 'claude') {
    const resumeCwd = require('./resume-cwd');
    const dir = resumeCwd.claudeProjectDirForCwd(peerCwd, { homeDir, claudeConfigDir: deps.claudeConfigDir });
    return path.join(dir, `${agentSessionId}${CODE_EXT.claude}`);
  }
  const codexPaths = require('./codex-paths');
  const root = String(deps.codexSessionsDir || codexPaths.codexSessionsDir(homeDir));
  const started = new Date(String(meta.codexStamp || deps.now || Date.now()));
  const when = Number.isNaN(started.getTime()) ? new Date() : started;
  const iso = when.toISOString();
  const dir = path.join(root, String(when.getUTCFullYear()),
    String(when.getUTCMonth() + 1).padStart(2, '0'), String(when.getUTCDate()).padStart(2, '0'));
  return path.join(dir, `rollout-${iso.slice(0, 19).replace(/:/g, '-')}-${agentSessionId}${CODE_EXT.codex}`);
}

function _coreTableExists(db, name) {
  try {
    return !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  } catch {
    return false; // expected: a closed/foreign handle has no schema to read -- report "no table", never throw
  }
}

// Brief item 7, the one-time cleanup half. Close every OPEN `sync_peer_conflicts` row the retired
// transcript copy raised (`reason = 'transcript_target_conflict'`) by writing ONLY the resolve
// columns: `status` -> 'resolved' and `resolved_at`. That is the table's existing resolve
// vocabulary — db/parts/03-write-lock.js#_repairDeferredLinksOnHandle and
// db/parts/20-update-startup.js#createSyncResyncSnapshot both write exactly this pair; there is no
// separate `resolution` column. The row, its `detail`, its `occurrences` and its history are never
// touched, and NOTHING is deleted.
//
// IDEMPOTENT by construction: the WHERE clause is `status = 'open'`, so a second run changes 0 rows.
// It is therefore safe on every boot and every periodic reconciliation (`reconcileSyncOutbox`).
// An older database with no `sync_peer_conflicts` table reports `{ ok: false }` instead of throwing.
function retireTranscriptCopyConflicts(db, options = {}) {
  if (!db || typeof db.prepare !== 'function') return { ok: false, reason: 'no_database' };
  if (!_coreTableExists(db, 'sync_peer_conflicts')) return { ok: false, reason: 'no_conflict_table' };
  const resolvedAt = String(options.resolvedAt || '').trim();
  const result = resolvedAt
    ? db.prepare(`
        UPDATE sync_peer_conflicts
        SET status = 'resolved', resolved_at = ?
        WHERE reason = ? AND status = 'open'
      `).run(resolvedAt, TRANSCRIPT_CONFLICT_REASON)
    : db.prepare(`
        UPDATE sync_peer_conflicts
        SET status = 'resolved', resolved_at = datetime('now')
        WHERE reason = ? AND status = 'open'
      `).run(TRANSCRIPT_CONFLICT_REASON);
  return { ok: true, reason: TRANSCRIPT_CONFLICT_REASON, retired: Number(result?.changes || 0) || 0 };
}

// How far below `<data>/sync-inbox` the listing walks: its OWN entries are depth 1, so this admits four
// directory levels. The retired copy wrote a flat name, but some of the leftovers sit in a per-session
// subdirectory, so the walk recurses — bounded, so a read-only diagnostic can never become an unbounded
// scan of a tree the owner happens to have put there.
const MAX_INBOX_DEPTH = 4;

// One `sync-inbox` level, depth-first: every regular file whose name ends in `.part` becomes a fact,
// every directory is descended into while `depth < MAX_INBOX_DEPTH`, and everything else is skipped
// rather than reported — an unreadable or missing subtree, and a symlink (following one could leave
// `sync-inbox`, or loop). READ-ONLY: it never unlinks.
function collectInboxParts(dir, depth, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return; // expected: a missing/unreadable directory subtree is not a fact -- skip it
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth < MAX_INBOX_DEPTH) collectInboxParts(abs, depth + 1, out);
      continue;
    }
    if (!entry.isFile() || !String(entry.name).endsWith(INBOX_PART_SUFFIX)) continue;
    try {
      out.push({ path: abs, bytes: Number(fs.statSync(abs).size) || 0 });
    } catch {
      /* expected: a file that vanished mid-listing is not a fact -- skip it (the owner deletes these by hand) */
    }
  }
}

// Brief item 7, the listing half: every partial (`<data>/sync-inbox/**/*.part`) file the retired copy
// left mid-transfer, as `[{ path, bytes }]` sorted by path. READ-ONLY: it never unlinks — CTM has no
// code path that deletes a landed transcript file or a .part file ("Out of scope"), so the OWNER
// deletes them (`node bin/core-db-shrink-coverage.js parts` prints this list). A missing dir or a file
// that vanished mid-listing is simply not a fact, never an error.
function listSyncInboxPartialFiles(dataDir) {
  const base = String(dataDir || '').trim();
  if (!base) return [];
  const out = [];
  collectInboxParts(path.join(base, 'sync-inbox'), 1, out);
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

module.exports = {
  POOL_CAPABILITIES_SETTING,
  TRANSCRIPT_CONFLICT_REASON,
  INBOX_PART_SUFFIX,
  transcriptTargetPath,
  resolvePeerCwd,
  retireTranscriptCopyConflicts,
  listSyncInboxPartialFiles,
};

'use strict';

// ONE-TIME OFFLINE core.db SHRINK + POOL RE-BASELINE.
//
// Copies only the KEPT rows of the population-history journal into a new file, renumbers each source
// densely from 1, re-baselines the pool cursor/fanout state, verifies the result against the source,
// and (only on request) swaps it in keeping the original. Runs on the primary and on each member.
//
// SAFETY POSTURE. The source file is opened READ-ONLY and never written. Nothing here contacts a
// network, a port, or another process; the only host interaction is the pre-flight liveness probe,
// which reads the two in-repo holder records — `<db dir>/memda.pid` and the `<db>.write-lock` identity
// record (`packages/shared/sqlite-write-lock.js`) — and asks the platform seam for liveness
// (`packages/shared/platform/process-tree.js#isAlive`). File replacement goes through the seam's one rule
// (`packages/shared/platform/fs-replace.js`). Every destructive path is gated by
// `retentionReleased({ released: true })` — this offline tool IS the released path; it never flips
// the constant.
//
// CANONICAL FORM — from the store, never reimplemented. `canonicalEntry`/`entrySha` (the fixed-order
// entry object and its sha256) and `completeFanoutLog` (the one dense fanout rebuild order) all come
// from `lib/storage/population-history-store.js`, so the shrunk rows are byte-identical to what
// `appendEntry`/`applyReplica` write and the fanout log is the store's own order. Re-exported below
// so a caller that pinned `require('lib/core-db-shrink').entrySha` keeps working.
//
// PLAN FILE (so downtime never pays for the transcript scan). `substr(entry_json,1,N)` bounds the value
// that reaches Node, NOT the I/O: SQLite materialises the whole column first, so reading every
// transcript row (each in the MiB range) through a single process is the dominant cost of a plan pass and has
// nothing to do with the copy. `--plan-out` therefore computes the per-row facts a kept-set decision
// needs ONCE, off the downtime path (it may run with `--allow-live-read`), and saves them with the
// source's `max(rowid)`; `--plan <file>` + `--apply` trusts those facts for `rowid <= maxRowid` and
// re-reads only the appended tail (`rowid > maxRowid`). The journal is append-only — rows are immutable
// and never deleted outside this tool — so a plan is valid exactly while the pool/source set, the row
// count at/below `maxRowid`, and the sampled `entry_sha256` values still match the source.
//
// The plan is JSON Lines, not a second SQLite file: each shard child writes its OWN file, so there is no
// cross-process writer on one database and no page/WAL contention; the plan is read once, in rowid
// order, and is trivially inspectable on the box; and a sha256 over the fact lines (in the header) gives
// deterministic tamper detection with no schema to keep in step with the fact shape.
//
// MANIFEST GUARD (transcript drop is only safe against a proven copy). A `transcript_file` row is the
// only place a session's transcript content lives in the journal, so dropping it is only safe when the
// content is known to exist elsewhere. `--coverage-manifest M.json` (the record list
// `bin/core-db-shrink-coverage.js manifest` writes) makes the drop decision content-addressed: a
// session is dropped ONLY when its newest version in the journal at APPLY time has the same
// `payload.sha256` as the manifest record for `(source, session)` and it is not on the keep list.
// Every other session — absent from the manifest, or with a changed sha — is kept inline at its newest
// version, so a transcript the coverage pass never proved is never lost. In production `--transcripts
// drop` refuses without a manifest unless `--no-coverage-guard` is given.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');
const { retentionReleased } = require('./core-db-retention');
// Platform seam. Every POSIX primitive this file needs is reached
// through `packages/shared/platform/`, never called raw here: `renameReplaceSync` is the file-replace rule (one
// rename on POSIX, the retrying schedule on win32) and `isAlive` is liveness by pid — identical on
// Linux and macOS.
const { renameReplaceSync } = require('@memda/shared/platform/fs-replace.js');
const { isAlive } = require('@memda/shared/platform/process-tree.js');
const {
  canonicalEntry: storeCanonicalEntry,
  entrySha: storeEntrySha,
  completeFanoutLog,
} = require('./storage/population-history-store');

const TRANSCRIPT_FILE = 'transcript_file';

const ENTRIES = 'population_history_entries';
const FANOUT = 'population_history_fanout';
const SOURCES = 'population_history_sources';
const REPLICAS = 'population_history_replicas';
const OUTBOX = 'sync_outbox';

// Tables whose contents the shrink changes (so the per-table equality check is count-only).
const CHANGED_TABLES = Object.freeze([ENTRIES, FANOUT, SOURCES, REPLICAS, OUTBOX]);
// Tables emptied outright.
const EMPTIED_TABLES = Object.freeze([REPLICAS, OUTBOX]);

const PREFIX_CHARS = 2000; // on-page prefix only — never `length()` on a transcript overflow row

// Plan file (JSON Lines — see the header comment): one `kind:"header"` line carrying `digest`, then one
// fact object per journal row.
const PLAN_VERSION = 1;
const PLAN_SPOT_CHECK = 100; // rowids whose entry_sha256 the plan is re-checked against the source

const IDENT = (name) => `"${String(name).replace(/"/g, '""')}"`;
const toInt = (value, fallback = 0) => (Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : fallback);

/* ------------------------------------------------------------------------------------------------
 * Pre-flight: liveness, disk, source integrity.
 * ---------------------------------------------------------------------------------------------- */

/**
 * True when `pid` names a process this host can signal. The primitive itself lives in the platform
 * seam (`packages/shared/platform/process-tree.js#isAlive`: `process.kill(pid, 0)`, EPERM counts as alive, the
 * same on every platform); it is re-exported under this module's historical name.
 */
const pidAlive = isAlive;

function readPidFile(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    return toInt(raw.split(/\s+/)[0], 0);
  } catch { /* expected: a stopped box has no pid file */ }
  return 0;
}

/**
 * Every LIVE holder of the database this host can see, as `{ kind, pid, source }` rows: Memda by
 * `<db dir>/memda.pid`, CTM by the write-lock identity record `<db>.write-lock` (its JSON `pid`
 * field — packages/shared/sqlite-write-lock.js:512 `_writeIdentity`, fields written at :757). Those two
 * records are this repo's own answer to "who owns core.db": every CTM/Memda writer takes the lock
 * before it writes, so a live writer is always named here. Read-only: it never opens the lock
 * DB beside the identity record (doing so would drop a live holder's POSIX lock —
 * packages/shared/sqlite-write-lock.js). Liveness comes from the platform seam (`isAlive`), never a raw
 * signal call.
 *
 * There is deliberately NO process-holder scan (no `lsof`/`fuser`/`ps`): the seam has no
 * cross-platform "which process holds this path" API — `proc-info` lists processes/ports
 * asynchronously and `procfs` reads a Linux-only procfs — and the seam ratchet forbids naming such a
 * program outside `packages/shared/platform/` (pattern 9). The record-based signals above are the
 * authoritative ones for this database — the residual edge (an unrecorded
 * third-party read-only holder).
 */
function detectLiveHolders(dbPath) {
  const live = [];
  const memdaPidFile = path.join(path.dirname(dbPath), 'memda.pid');
  const memdaPid = readPidFile(memdaPidFile);
  if (memdaPid && pidAlive(memdaPid)) live.push({ kind: 'memda', pid: memdaPid, source: memdaPidFile });

  const lockFile = `${dbPath}.write-lock`;
  let ctmPid = 0;
  try {
    const record = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    ctmPid = toInt(record && record.pid, 0);
  } catch { /* expected: no write-lock record on a stopped box */ }
  if (ctmPid && pidAlive(ctmPid)) live.push({ kind: 'ctm', pid: ctmPid, source: lockFile });

  return live;
}

/** Free bytes available on the filesystem that holds `target`. */
function freeBytesOn(target, statfs = fs.statfsSync) {
  let dir = path.resolve(target);
  while (!fs.existsSync(dir) && dir !== path.dirname(dir)) dir = path.dirname(dir);
  const stats = statfs(dir);
  return Number(stats.bavail) * Number(stats.bsize);
}

/* ------------------------------------------------------------------------------------------------
 * Source introspection.
 * ---------------------------------------------------------------------------------------------- */

function openSourceReadOnly(dbPath) {
  return new Database(dbPath, { readonly: true, fileMustExist: true });
}

/** `PRAGMA table_list` split into ordinary tables, virtual tables and their shadow tables. */
function classifyTables(db) {
  const rows = db.prepare('PRAGMA table_list').all();
  const virtuals = [];
  const tables = [];
  const shadowOf = new Map();
  for (const row of rows) {
    if (String(row.name).startsWith('sqlite_')) continue;
    if (row.type === 'virtual') virtuals.push(row.name);
    else if (row.type !== 'shadow') tables.push(row.name);
  }
  for (const row of rows) {
    if (row.type !== 'shadow') continue;
    const owner = virtuals.find((v) => String(row.name).startsWith(`${v}_`));
    if (owner) shadowOf.set(row.name, owner);
  }
  return { tables, virtuals, shadowOf };
}

function objectSql(db, type, name) {
  const row = db.prepare('SELECT sql FROM sqlite_master WHERE type = ? AND name = ?').get(type, name);
  return row ? row.sql : null;
}

function columnsOf(db, table) {
  return db.prepare(`PRAGMA table_xinfo(${IDENT(table)})`).all();
}

function pkColumns(db, table) {
  return columnsOf(db, table).filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
}

function rowCount(db, table) {
  return toInt(db.prepare(`SELECT COUNT(*) AS n FROM ${IDENT(table)}`).get()?.n, 0);
}

/** sha256 over every row of `table`, ordered by rowid (or PK for WITHOUT ROWID), JSON per row. */
function tableDigest(db, table, columns) {
  const info = db.prepare('PRAGMA table_list').all().find((r) => r.name === table);
  const order = info && info.wr ? pkColumns(db, table).map(IDENT).join(', ') : 'rowid';
  const colList = columns.map(IDENT).join(', ');
  const hash = crypto.createHash('sha256');
  let rows = 0;
  for (const row of db.prepare(`SELECT ${colList} FROM ${IDENT(table)} ORDER BY ${order}`).iterate()) {
    hash.update(JSON.stringify(columns.map((c) => row[c])));
    hash.update('\n');
    rows += 1;
  }
  return { rows, digest: hash.digest('hex') };
}

/**
 * Rule 2's last bullet: every OTHER table/column that could store a journal `source_seq`, `fanout_seq`
 * or entry sha. Read-only survey; the caller reports each row with its disposition.
 */
function scanRelatedColumns(db) {
  const { tables } = classifyTables(db);
  const skip = new Set(CHANGED_TABLES);
  const hits = [];
  for (const table of tables) {
    if (skip.has(table)) continue;
    for (const column of columnsOf(db, table)) {
      if (!/seq|sha256|hash|digest/i.test(column.name)) continue;
      hits.push({ table, column: column.name });
    }
  }
  return hits;
}

/* ------------------------------------------------------------------------------------------------
 * Kept-set selection (rule 3) — prefix-only, so no transcript overflow is ever read here.
 * ---------------------------------------------------------------------------------------------- */

function matchString(prefix, re) {
  const m = re.exec(prefix);
  return m ? m[1] : '';
}
function matchInt(prefix, re) {
  const m = re.exec(prefix);
  return m ? toInt(m[1], 0) : 0;
}

/**
 * The keys a kept-set decision needs, parsed from the on-page prefix. The prefix is NOT valid JSON once
 * a transcript payload is truncated, so these are targeted reads of the fixed canonical key order
 * (canonicalEntry), never a full parse of the row.
 */
function prefixFields(prefix) {
  return {
    entityId: matchString(prefix, /"entityId":"((?:[^"\\]|\\.)*)"/),
    sha256: matchString(prefix, /"sha256":"([0-9a-fA-F]{64})"/),
    chunkLength: matchInt(prefix, /"length":(\d+)/),
    chunkIndex: matchInt(prefix, /"chunkIndex":(\d+)/),
    chunkCount: matchInt(prefix, /"chunkCount":(\d+)/),
  };
}

/** Estimated stored bytes of one row: transcript rows from `payload.chunk.length`, others exactly. */
function estimateRowBytes(entityType, fields, exactLen) {
  if (entityType !== TRANSCRIPT_FILE) return exactLen;
  // The base64 chunk is ~4/3 of the raw length; a fixed envelope covers the small JSON keys.
  return fields.chunkLength > 0 ? Math.ceil(fields.chunkLength / 3) * 4 + 400 : PREFIX_CHARS;
}

/**
 * Turn raw journal rows (`{ rowid, pool_id, source_instance_id, source_seq, entity_type,
 * entry_sha256, prefix, exact_len }`) into the per-row FACT list a kept-set decision needs. This is the
 * one place a row becomes a fact — the DB scan, the plan shard scan and the plan's tail scan all use it,
 * so the kept set can never fork by provenance.
 */
function factsFromRows(rows) {
  return rows.map((row) => {
    const fields = prefixFields(row.prefix);
    const fact = {
      rowid: toInt(row.rowid, 0),
      pool: String(row.pool_id),
      source: String(row.source_instance_id),
      sourceSeq: toInt(row.source_seq, 0),
      entityType: String(row.entity_type),
      entityId: fields.entityId,
      entrySha256: String(row.entry_sha256),
      bytes: estimateRowBytes(row.entity_type, fields, toInt(row.exact_len, PREFIX_CHARS)),
    };
    if (row.entity_type === TRANSCRIPT_FILE) {
      fact.agentSessionId = fields.entityId;
      fact.sha256 = fields.sha256;
      fact.chunkIndex = fields.chunkIndex;
      fact.chunkCount = fields.chunkCount;
    }
    return fact;
  });
}

// The manifest-guard reason a session was kept inline (or dropped) — the report's own vocabulary.
const MANIFEST_REASONS = Object.freeze(['keepList', 'latest', 'notInManifest', 'shaChanged']);
function emptyManifestReport() {
  const report = { reasons: {}, dropped: { sessions: 0, bytes: 0 } };
  for (const reason of MANIFEST_REASONS) report.reasons[reason] = { sessions: 0, bytes: 0 };
  return report;
}

/**
 * The kept rows of ONE (pool, source) from a fact list, ordered by original `source_seq` and assigned
 * dense new `source_seq` 1..N. Non-transcript keys keep their latest row; `transcript_file` keeps the
 * newest `payload.sha256` version per session — every session (`latest`), the listed ones (`drop`
 * without a manifest), or every session the coverage manifest does NOT prove unchanged (`drop` with a
 * manifest: a missing record or a changed sha keeps the session inline).
 *
 * `manifest` is a Map keyed `${source}\u0000${session}` -> the manifest record's lowercase
 * `payload.sha256`; `manifestReport` tallies sessions/bytes kept per reason.
 */
function factsToKept(facts, { transcripts, keepSessions, manifest, sourceInstanceId }) {
  const latestByKey = new Map();
  const bySession = new Map();
  let bytesNow = 0;
  for (const fact of facts) {
    bytesNow += fact.bytes;
    if (fact.entityType === TRANSCRIPT_FILE) {
      const entry = bySession.get(fact.entityId) || { rows: [] };
      entry.rows.push(fact);
      bySession.set(fact.entityId, entry);
    } else {
      const key = `${fact.entityType}\u0000${fact.entityId}`;
      const prev = latestByKey.get(key);
      if (!prev || fact.sourceSeq > prev.sourceSeq) latestByKey.set(key, fact);
    }
  }

  const kept = [];
  for (const fact of latestByKey.values()) {
    kept.push({ source_seq: fact.sourceSeq, entry_sha256: fact.entrySha256, bytes: fact.bytes });
  }

  const manifestReport = manifest ? emptyManifestReport() : null;
  for (const [session, entry] of bySession) {
    const newest = entry.rows.reduce((a, b) => (b.sourceSeq > a.sourceSeq ? b : a), entry.rows[0]);
    if (!newest) continue;
    const versionRows = entry.rows.filter((row) => row.sha256 === newest.sha256);
    const versionBytes = versionRows.reduce((total, row) => total + row.bytes, 0);
    let keep;
    let reason;
    if (transcripts === 'latest') { keep = true; reason = 'latest'; }
    else if (keepSessions.has(session)) { keep = true; reason = 'keepList'; }
    else if (!manifest) { keep = false; reason = 'dropped'; }
    else {
      const manifestSha = manifest.get(`${sourceInstanceId}\u0000${session}`);
      if (manifestSha === undefined) { keep = true; reason = 'notInManifest'; }
      else if (manifestSha !== String(newest.sha256 || '').toLowerCase()) { keep = true; reason = 'shaChanged'; }
      else { keep = false; reason = 'dropped'; }
    }
    if (manifestReport) {
      const bucket = keep ? manifestReport.reasons[reason] : manifestReport.dropped;
      bucket.sessions += 1;
      bucket.bytes += versionBytes;
    }
    if (!keep) continue;
    for (const row of versionRows) {
      kept.push({ source_seq: row.sourceSeq, entry_sha256: row.entrySha256, bytes: row.bytes });
    }
  }

  kept.sort((a, b) => a.source_seq - b.source_seq);
  kept.forEach((row, index) => { row.newSeq = index + 1; });
  return {
    rowsNow: facts.length,
    bytesNow,
    bytesKept: kept.reduce((total, row) => total + row.bytes, 0),
    kept,
    manifestReport,
  };
}

/** The kept rows of ONE (pool, source), read from the source journal (prefix-only, one pass). */
function selectKeptForSource(source, { poolId, sourceInstanceId, transcripts, keepSessions, manifest }) {
  const rows = source.prepare(`
    SELECT rowid, source_seq, entry_sha256, entity_type,
           substr(entry_json, 1, ${PREFIX_CHARS}) AS prefix,
           CASE WHEN entity_type = ? THEN 0 ELSE length(entry_json) END AS exact_len
    FROM ${IDENT(ENTRIES)}
    WHERE pool_id = ? AND source_instance_id = ?
    ORDER BY source_seq
  `).all(TRANSCRIPT_FILE, poolId, sourceInstanceId);
  return factsToKept(factsFromRows(rows), { transcripts, keepSessions, manifest, sourceInstanceId });
}

/**
 * sha256 over the new ordered `(newSeq, stored entry_sha256)` list — the cross-box kept-set
 * fingerprint. The stored sha is deterministic across boxes (appendEntry:603 and applyReplica:1104
 * both write `entrySha(canonicalEntry(sourceInstanceId, sourceSeq, ...))`, and the self-echo check at
 * :1137 refuses any divergence), so equal hashes prove the member and the primary renumbered identically.
 */
function keptSetHash(kept) {
  const hash = crypto.createHash('sha256');
  for (const row of kept) hash.update(`${row.newSeq}:${row.entry_sha256}\n`);
  return hash.digest('hex');
}

/* ------------------------------------------------------------------------------------------------
 * Planning (dry run) — writes nothing.
 * ---------------------------------------------------------------------------------------------- */

function listSourceRows(source) {
  return source.prepare(
    `SELECT DISTINCT pool_id, source_instance_id FROM ${IDENT(ENTRIES)} ORDER BY pool_id, source_instance_id`,
  ).all();
}

/** The shrink options, normalized once (role/transcripts/keep list/manifest). */
function normalizeOptions(options = {}) {
  return {
    role: options.role === 'member' ? 'member' : 'primary',
    transcripts: options.transcripts === 'latest' ? 'latest' : 'drop',
    keepSessions: options.keepSessions || new Set(),
    manifest: options.coverageManifestMap || null,
    selfInstanceId: options.selfInstanceId || '',
    ownThroughSeq: Math.max(0, toInt(options.ownThroughSeq, 0)),
  };
}

/**
 * MEMBER TAIL CARRY (--own-through-seq H). A member that wrote own rows AFTER the primary froze its
 * head (H = the primary's pre-shrink last_seq for this member) cannot match the primary's kept set
 * over its whole journal. The kept set is therefore chosen over rows <= H only — that hash is the one
 * --expect-own-hash compares with the primary's — and EVERY row above H is carried, unpruned and in
 * order, as newSeq kept+1.. The primary's cursor for this source is the kept count, so the carried
 * rows are exactly the next page the primary pulls: no row is lost.
 */
function withCarriedTail(selected, tailFacts) {
  const prefixHash = keptSetHash(selected.kept);
  const tail = tailFacts.slice().sort((a, b) => a.sourceSeq - b.sourceSeq);
  const base = selected.kept.length;
  const kept = selected.kept.concat(tail.map((fact, index) => ({
    source_seq: fact.sourceSeq, entry_sha256: fact.entrySha256, bytes: fact.bytes, newSeq: base + index + 1,
  })));
  return { ...selected, kept, prefixHash, tailRows: tail.length,
    bytesKept: selected.bytesKept + tail.reduce((total, fact) => total + fact.bytes, 0) };
}

function compareIds(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** Fold one source's manifest tally into the run's. */
function addManifestReport(total, part) {
  for (const reason of MANIFEST_REASONS) {
    total.reasons[reason].sessions += part.reasons[reason].sessions;
    total.reasons[reason].bytes += part.reasons[reason].bytes;
  }
  total.dropped.sessions += part.dropped.sessions;
  total.dropped.bytes += part.dropped.bytes;
  return total;
}

/**
 * Group a flat FACT list (any provenance: the source scan, a plan shard, a plan tail) into the
 * per-(pool, source) kept-set plan the builder consumes. This is the ONE place a kept set is computed,
 * so a plan-backed run and a scan-backed run cannot diverge.
 */
function perSourceFromFacts(facts, options) {
  const { role, transcripts, keepSessions, manifest, selfInstanceId, ownThroughSeq } = normalizeOptions(options);
  if (ownThroughSeq && role !== 'member') throw new Error('--own-through-seq is a member-only option');
  const groups = new Map();
  for (const fact of facts) {
    const key = `${fact.pool}\u0000${fact.source}`;
    let group = groups.get(key);
    if (!group) { group = { poolId: fact.pool, sourceInstanceId: fact.source, facts: [] }; groups.set(key, group); }
    group.facts.push(fact);
  }
  const ordered = [...groups.values()].sort((a, b) => compareIds(a.poolId, b.poolId) || compareIds(a.sourceInstanceId, b.sourceInstanceId));
  const manifestTotals = manifest && transcripts === 'drop' ? emptyManifestReport() : null;
  const perSource = [];
  for (const group of ordered) {
    if (role === 'member' && group.sourceInstanceId !== selfInstanceId) continue;
    const opts = { transcripts, keepSessions, manifest, sourceInstanceId: group.sourceInstanceId };
    let selected;
    if (ownThroughSeq && group.sourceInstanceId === selfInstanceId) {
      const head = group.facts.reduce((max, fact) => Math.max(max, fact.sourceSeq), 0);
      if (ownThroughSeq > head) throw new Error(`--own-through-seq ${ownThroughSeq} is above this box's own head ${head}`);
      selected = withCarriedTail(factsToKept(group.facts.filter((f) => f.sourceSeq <= ownThroughSeq), opts),
        group.facts.filter((f) => f.sourceSeq > ownThroughSeq));
    } else {
      selected = factsToKept(group.facts, opts);
    }
    if (manifestTotals && selected.manifestReport) addManifestReport(manifestTotals, selected.manifestReport);
    perSource.push({
      poolId: group.poolId,
      sourceInstanceId: group.sourceInstanceId,
      rowsNow: selected.rowsNow,
      rowsKept: selected.kept.length,
      bytesNow: selected.bytesNow,
      bytesKept: selected.bytesKept,
      // with a carried tail the compared hash is the prefix's (what the primary kept); the tail is extra
      hash: selected.prefixHash || keptSetHash(selected.kept),
      ...(selected.tailRows !== undefined ? { tailRows: selected.tailRows } : {}),
      kept: selected.kept,
    });
  }
  return { perSource, manifestTotals };
}

/** The `report.sources`/`report.totals` pair both the dry run and the plan pass print. */
function summarizePlan(perSource) {
  return {
    sources: perSource.map((group) => ({
      poolId: group.poolId,
      sourceInstanceId: group.sourceInstanceId,
      rowsNow: group.rowsNow,
      rowsKept: group.rowsKept,
      bytesNow: group.bytesNow,
      bytesKept: group.bytesKept,
      keptSetHash: group.hash,
      ...(group.tailRows !== undefined ? { carriedTailRows: group.tailRows } : {}),
    })),
    totals: {
      rowsNow: perSource.reduce((n, group) => n + group.rowsNow, 0),
      rowsKept: perSource.reduce((n, group) => n + group.rowsKept, 0),
      bytesNow: perSource.reduce((n, group) => n + group.bytesNow, 0),
      bytesKept: perSource.reduce((n, group) => n + group.bytesKept, 0),
    },
  };
}

/** The dry-run kept-set plan, read from the source journal in one prefix-only pass over the whole table. */
function planShrink(source, options) {
  const rows = source.prepare(`
    SELECT rowid, pool_id, source_instance_id, source_seq, entity_type, entry_sha256,
           substr(entry_json, 1, ${PREFIX_CHARS}) AS prefix,
           CASE WHEN entity_type = ? THEN 0 ELSE length(entry_json) END AS exact_len
    FROM ${IDENT(ENTRIES)}
    ORDER BY rowid
  `).all(TRANSCRIPT_FILE);
  return perSourceFromFacts(factsFromRows(rows), options);
}

/* ------------------------------------------------------------------------------------------------
 * Plan file — the transcript scan, moved off the downtime path (JSON Lines; see the header comment).
 * ---------------------------------------------------------------------------------------------- */

/** The disjoint, contiguous `(lo, hi]` rowid ranges one `--jobs` pass covers. */
function planRanges(maxRowid, jobs) {
  const count = Math.max(1, Math.floor(Number(jobs) || 1));
  const step = Math.ceil(maxRowid / count);
  const ranges = [];
  for (let index = 0; index < count; index += 1) {
    const lo = index * step;
    const hi = Math.min(maxRowid, (index + 1) * step);
    if (lo >= hi) break;
    ranges.push({ lo, hi });
  }
  return ranges;
}

/**
 * The transcript FACT rows in one `(lo, hi]` rowid range — the shard child's whole job. A transcript
 * row's `entry_json` is ~1.3 MiB of base64 in overflow pages and SQLite materialises the whole value to
 * return even the 2000-char prefix (measured: far more than a plain scan), so this range scan is what `--jobs`
 * fans out over N children; there is no cheaper read through better-sqlite3.
 */
function scanPlanShard(dbPath, lo, hi) {
  const db = openSourceReadOnly(dbPath);
  try {
    const rows = db.prepare(`
      SELECT rowid, pool_id, source_instance_id, source_seq, entity_type, entry_sha256,
             substr(entry_json, 1, ${PREFIX_CHARS}) AS prefix
      FROM ${IDENT(ENTRIES)}
      WHERE entity_type = ? AND rowid > ? AND rowid <= ?
    `).all(TRANSCRIPT_FILE, toInt(lo, 0), toInt(hi, 0));
    return factsFromRows(rows);
  } finally {
    db.close();
  }
}

/** Every NON-transcript FACT row (no overflow pages, so one cheap pass in the parent). */
function scanNonTranscriptFacts(source) {
  const rows = source.prepare(`
    SELECT rowid, pool_id, source_instance_id, source_seq, entity_type, entry_sha256,
           substr(entry_json, 1, ${PREFIX_CHARS}) AS prefix, length(entry_json) AS exact_len
    FROM ${IDENT(ENTRIES)}
    WHERE entity_type <> ?
  `).all(TRANSCRIPT_FILE);
  return factsFromRows(rows);
}

/** The digest over a plan's fact lines, so a hand-edited plan is refused deterministically. */
function planDigest(factLines) {
  return crypto.createHash('sha256').update(factLines.join('\n')).digest('hex');
}

/** Write one shard child's facts (JSON Lines). */
function writeShardFile(file, facts) {
  fs.writeFileSync(file, facts.map((fact) => JSON.stringify(fact)).join('\n'));
  return facts.length;
}

/** Write the plan file: the header line, then one JSON fact per line. */
function writePlanFile(planOut, { db, maxRowid, rowCount, jobs, facts }) {
  const factLines = facts.map((fact) => JSON.stringify(fact));
  const header = {
    kind: 'header', version: PLAN_VERSION, db, generatedAt: new Date().toISOString(),
    maxRowid, rowCount, jobs, count: facts.length, digest: planDigest(factLines),
  };
  fs.writeFileSync(planOut, `${[JSON.stringify(header), ...factLines].join('\n')}\n`);
  return header;
}

/** Read + parse a plan file, checking its own digest. Returns `{ header, facts }`. */
function readPlanFile(planFile) {
  const lines = fs.readFileSync(planFile, 'utf8').split('\n').filter((line) => line.trim() !== '');
  if (!lines.length) throw new Error(`plan file is empty: ${planFile}`);
  let header;
  try { header = JSON.parse(lines[0]); } catch (error) { throw new Error(`plan file header is not JSON: ${error.message}`); }
  if (!header || header.kind !== 'header' || !Number.isInteger(header.version)) throw new Error(`plan file has no header line: ${planFile}`);
  const factLines = lines.slice(1);
  const facts = factLines.map((line, index) => {
    try { return JSON.parse(line); } catch (error) { throw new Error(`plan file line ${index + 2} is not JSON: ${error.message}`); }
  });
  if (header.digest !== planDigest(factLines)) {
    throw new Error(`plan file digest mismatch: ${planFile} was modified after it was written`);
  }
  return { header, facts };
}

/**
 * `--coverage-manifest`: the record list `bin/core-db-shrink-coverage.js manifest` writes, as a Map
 * `${source}\u0000${session}` -> lowercase `sha256`. Records without a source or session id are skipped
 * (they cannot key a decision, and a session with no key is therefore kept inline).
 */
function loadCoverageManifest(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  const records = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.records) ? parsed.records : null);
  if (!records) throw new Error(`${file} is not a coverage manifest (expected {records:[...]})`);
  const map = new Map();
  for (const record of records) {
    const source = String((record && record.source) || '');
    const sessionId = String((record && (record.sessionId || record.agentSessionId)) || '');
    if (!source || !sessionId) continue;
    map.set(`${source}\u0000${sessionId}`, String(record.sha256 || '').toLowerCase());
  }
  return map;
}

/** `count` distinct rowids drawn uniformly at random (all of them when there are fewer). */
function sampleRowids(rowids, count) {
  if (rowids.length <= count) return [...rowids];
  const picked = new Set();
  while (picked.size < count) picked.add(rowids[crypto.randomInt(rowids.length)]);
  return [...picked];
}

/**
 * Refuse a stale or mismatched plan, and report what was checked. The journal is append-only — rows are
 * immutable and never deleted outside this tool — so a plan matches iff the pool/source set is
 * unchanged, the row count at or below the plan's `maxRowid` equals the plan's, and a sample of rowids
 * still carry the plan's `entry_sha256` (the plan's own digest catches a hand-edited plan file first).
 */
function verifyPlanAgainstSource(source, header, facts, options = {}) {
  const countRowids = toInt(options.planSpotCheck, PLAN_SPOT_CHECK);
  const problems = [];

  const sourcePairs = new Set(listSourceRows(source).map((row) => `${row.pool_id}\u0000${row.source_instance_id}`));
  const planPairs = new Set(facts.map((fact) => `${fact.pool}\u0000${fact.source}`));
  if (sourcePairs.size !== planPairs.size || [...sourcePairs].some((pair) => !planPairs.has(pair))) {
    problems.push(`pool/source set changed (source ${sourcePairs.size}, plan ${planPairs.size})`);
  }

  const maxRowid = toInt(header.maxRowid, 0);
  // `+rowid` stops SQLite from range-scanning the table b-tree (seconds on a large file, whose leaf
  // cells carry overflow pointers) and lets it count from a covering index instead (well under a second).
  const atOrBelow = toInt(source.prepare(`SELECT COUNT(*) AS n FROM ${IDENT(ENTRIES)} WHERE +rowid <= ?`).get(maxRowid)?.n, 0);
  if (atOrBelow !== toInt(header.rowCount, 0)) {
    problems.push(`row count at or below rowid ${maxRowid} is ${atOrBelow}, plan says ${header.rowCount}`);
  }

  const byRowid = new Map(facts.map((fact) => [toInt(fact.rowid, 0), fact]));
  const rowids = [...byRowid.keys()];
  const sampled = sampleRowids(rowids, countRowids);
  const readSha = source.prepare(`SELECT entry_sha256 FROM ${IDENT(ENTRIES)} WHERE rowid = ?`);
  for (const rowid of sampled) {
    const row = readSha.get(rowid);
    if (!row) { problems.push(`sampled rowid ${rowid} is gone from the source`); continue; }
    if (String(row.entry_sha256) !== String(byRowid.get(rowid).entrySha256)) {
      problems.push(`sampled rowid ${rowid} entry_sha256 changed`);
    }
  }

  if (problems.length) {
    throw new Error(`plan does not match ${options.db || 'the source'} (stale or tampered): ${problems.join('; ')}`);
  }
  return { ok: true, spotChecked: sampled.length, rowids: rowids.length, maxRowid, rowCountAtOrBelow: atOrBelow };
}

/**
 * A saved plan's kept-set plan: trust the plan's facts for `rowid <= maxRowid` (after verifying the
 * plan still matches the source), then scan only the rows appended after the plan. Returns
 * `{ plan, savedPlan, timings }`.
 */
function planFromSavedFile(source, options) {
  const loadStart = Date.now();
  const { header, facts } = readPlanFile(options.planFile);
  if (header.version !== PLAN_VERSION) throw new Error(`plan version ${header.version} != ${PLAN_VERSION}: regenerate it with --plan-out`);
  const loadMs = Date.now() - loadStart;

  const verifyStart = Date.now();
  const verify = verifyPlanAgainstSource(source, header, facts, options);
  const verifyMs = Date.now() - verifyStart;

  const tailStart = Date.now();
  const tailFacts = factsFromRows(source.prepare(`
    SELECT rowid, pool_id, source_instance_id, source_seq, entity_type, entry_sha256,
           substr(entry_json, 1, ${PREFIX_CHARS}) AS prefix,
           CASE WHEN entity_type = ? THEN 0 ELSE length(entry_json) END AS exact_len
    FROM ${IDENT(ENTRIES)}
    WHERE rowid > ?
    ORDER BY rowid
  `).all(TRANSCRIPT_FILE, toInt(header.maxRowid, 0)));
  const tailMs = Date.now() - tailStart;

  return {
    plan: perSourceFromFacts(facts.concat(tailFacts), options),
    savedPlan: { file: options.planFile, header, verify, tailRows: tailFacts.length },
    timings: { planLoad: loadMs, planVerify: verifyMs, planTail: tailMs },
  };
}

/**
 * `--plan-out`: build the plan file without touching the source. Transcript rows are scanned by
 * `options.runShards` (the CLI injects N parallel rowid-range children, so this module names no raw
 * launcher); non-transcript rows are read here in one pass. Returns a report with per-phase ms.
 */
async function runPlan(options = {}) {
  const started = Date.now();
  const timings = {};
  const jobs = Math.max(1, Math.floor(Number(options.jobs) || 1));
  // A lib caller may hand either the parsed map (the CLI's validate()) or the file: load it here too, so
  // the manifest-guard preview is identical whichever way the plan pass was started.
  if (!options.coverageManifestMap && options.coverageManifestFile) {
    options.coverageManifestMap = loadCoverageManifest(options.coverageManifestFile);
  }
  if (!options.planOut) throw new Error('runPlan needs planOut (the file to write the plan to)');
  options.planOut = path.resolve(options.planOut);
  const normalized = normalizeOptions(options);

  if (!fs.existsSync(options.db)) throw new Error(`database not found: ${options.db}`);
  const live = options.allowLiveRead ? [] : detectLiveHolders(options.db);
  if (live.length) {
    throw new Error(`refusing: live ${live.map((h) => `${h.kind} pid=${h.pid} (${h.source})`).join(', ')}; stop the box or pass --allow-live-read`);
  }

  const source = openSourceReadOnly(options.db);
  try {
    const report = await buildPlanReport(source, options, { jobs, started, timings });
    if (options.allowLiveRead) report.warnings.push('--allow-live-read: reading a live file read-only');
    return report;
  } finally {
    source.close();
  }
}

async function buildPlanReport(source, options, { jobs, started, timings }) {
  const normalized = normalizeOptions(options);
  const probeStart = Date.now();
  const maxRowid = toInt(source.prepare(`SELECT max(rowid) AS m FROM ${IDENT(ENTRIES)}`).get()?.m, 0);
  const rowCount = toInt(source.prepare(`SELECT COUNT(*) AS n FROM ${IDENT(ENTRIES)}`).get()?.n, 0);
  timings.probe = Date.now() - probeStart;

  const ranges = planRanges(maxRowid, jobs);
  const facts = [];
  const transcriptStart = Date.now();
  if (ranges.length > 1 && typeof options.runShards === 'function') {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-db-shrink-plan-'));
    const work = ranges.map((range, index) => ({ ...range, out: path.join(tmpDir, `shard-${index}.jsonl`) }));
    try {
      await options.runShards(work, options);
      for (const range of work) {
        const text = fs.readFileSync(range.out, 'utf8');
        for (const line of text.split('\n')) if (line.trim() !== '') facts.push(JSON.parse(line));
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } else {
    for (const range of ranges) { for (const f of scanPlanShard(options.db, range.lo, range.hi)) facts.push(f); }
  }
  timings.transcripts = Date.now() - transcriptStart;

  const nonStart = Date.now();
  for (const f of scanNonTranscriptFacts(source)) facts.push(f);
  timings.nonTranscripts = Date.now() - nonStart;

  facts.sort((a, b) => a.rowid - b.rowid);
  const writeStart = Date.now();
  const header = writePlanFile(options.planOut, { db: options.db, maxRowid, rowCount, jobs: ranges.length, facts });
  timings.write = Date.now() - writeStart;

  if (normalized.role === 'member') options.selfInstanceId = resolveSelfInstanceId(source, options);
  const plan = perSourceFromFacts(facts, options);
  const summary = summarizePlan(plan.perSource);
  if (normalized.role === 'member') assertMemberKeepsOwn(source, options.selfInstanceId, summary.sources);
  const report = {
    ok: true,
    mode: 'plan',
    db: options.db,
    planOut: options.planOut,
    role: normalized.role,
    transcripts: normalized.transcripts,
    jobs: ranges.length,
    sourceBytes: fs.statSync(options.db).size,
    plan: { version: header.version, db: header.db, maxRowid: header.maxRowid, rowCount: header.rowCount, count: header.count, digest: header.digest, shards: ranges.length },
    sources: summary.sources,
    totals: summary.totals,
    warnings: [],
    timings: { ...timings, total: Date.now() - started },
  };
  report.expectedOutputBytes = Math.max(0, report.sourceBytes - report.totals.bytesNow + report.totals.bytesKept);
  if (plan.manifestTotals) report.manifestGuard = plan.manifestTotals;
  return report;
}

/* ------------------------------------------------------------------------------------------------
 * Build the new file (rules 1/2/3).
 * ---------------------------------------------------------------------------------------------- */

function copyPragmas(source, out) {
  const pageSize = toInt(source.pragma('page_size', { simple: true }), 4096);
  const autoVacuum = toInt(source.pragma('auto_vacuum', { simple: true }), 0);
  const userVersion = toInt(source.pragma('user_version', { simple: true }), 0);
  const applicationId = toInt(source.pragma('application_id', { simple: true }), 0);
  out.pragma(`page_size = ${pageSize}`);
  out.pragma(`auto_vacuum = ${autoVacuum}`);
  out.pragma(`application_id = ${applicationId}`);
  out.pragma(`user_version = ${userVersion}`);
  return { pageSize, autoVacuum, userVersion, applicationId };
}

function copyTableRows(source, out, table) {
  const cols = columnsOf(source, table).filter((c) => !c.hidden).map((c) => c.name);
  if (!cols.length) return 0;
  const colList = cols.map(IDENT).join(', ');
  const insert = out.prepare(`INSERT INTO ${IDENT(table)} (${colList}) VALUES (${cols.map(() => '?').join(', ')})`);
  const select = source.prepare(`SELECT ${colList} FROM ${IDENT(table)}`);
  let count = 0;
  for (const row of select.iterate()) {
    insert.run(...cols.map((c) => row[c]));
    count += 1;
  }
  return count;
}

function copySqliteSequence(source, out) {
  const hasSource = !!source.prepare("SELECT name FROM sqlite_master WHERE name = 'sqlite_sequence'").get();
  const hasOut = !!out.prepare("SELECT name FROM sqlite_master WHERE name = 'sqlite_sequence'").get();
  if (!hasSource || !hasOut) return 0;
  out.prepare('DELETE FROM sqlite_sequence').run();
  const rows = source.prepare('SELECT name, seq FROM sqlite_sequence').all();
  const insert = out.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)');
  for (const row of rows) insert.run(row.name, row.seq);
  return rows.length;
}

/** Insert the kept entries, renumbered, with `sourceSeq`/`seq` rewritten and the sha recomputed. */
function copyEntries(source, out, plan) {
  const canonical = storeCanonicalEntry;
  const sha = storeEntrySha;
  const read = source.prepare(`
    SELECT entry_json, created_at FROM ${IDENT(ENTRIES)}
    WHERE pool_id = ? AND source_instance_id = ? AND source_seq = ?
  `);
  const insert = out.prepare(`
    INSERT INTO ${IDENT(ENTRIES)}
      (pool_id, source_instance_id, source_seq, operation_id, entity_type, entry_sha256, entry_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const newMax = new Map();
  let total = 0;
  for (const group of plan.perSource) {
    let max = 0;
    for (const row of group.kept) {
      const full = read.get(group.poolId, group.sourceInstanceId, row.source_seq);
      const stored = canonical(group.sourceInstanceId, row.newSeq, JSON.parse(full.entry_json));
      insert.run(group.poolId, group.sourceInstanceId, row.newSeq, stored.operationId, stored.entityType,
        sha(stored), JSON.stringify(stored), toInt(full.created_at, 0));
      max = row.newSeq;
      total += 1;
    }
    newMax.set(`${group.poolId}\u0000${group.sourceInstanceId}`, max);
  }
  return { total, newMax };
}

/** Rebuild `population_history_sources`: last_seq = new dense max, seed state untouched. */
function rebuildSources(source, out, plan, newMax, options) {
  const role = options.role === 'member' ? 'member' : 'primary';
  const rows = source.prepare(`SELECT * FROM ${IDENT(SOURCES)}`).all();
  const insert = out.prepare(`
    INSERT INTO ${IDENT(SOURCES)}
      (pool_id, source_instance_id, last_seq, seed_phase, seed_cursor, seed_done, stored_bytes, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  let count = 0;
  for (const row of rows) {
    if (role === 'member' && row.source_instance_id !== options.selfInstanceId) continue;
    const lastSeq = newMax.get(`${row.pool_id}\u0000${row.source_instance_id}`) || 0;
    insert.run(row.pool_id, row.source_instance_id, lastSeq, row.seed_phase, row.seed_cursor,
      row.seed_done, toInt(row.stored_bytes, 0), row.updated_at);
    count += 1;
  }
  return count;
}

/**
 * Rebuild `population_history_fanout` densely through the STORE's own `completeFanoutLog` — no forked
 * order. The output starts with an empty fanout table, so `fanoutCoversJournal` is false whenever the
 * pool kept any entry and the store's DELETE + ROW_NUMBER() runs exactly as it would on a promoted
 * box. `completeFanoutLog` participates in the caller's open transaction (`inWriteTransaction` is a
 * passthrough when `db.inTransaction`), so the rebuild stays inside the one load transaction.
 *
 * MEMBER SEMANTICS (what a member's fanout table must hold). A member mints NO fanout mapping: every
 * capture path passes `{ fanout: self === config.primaryInstanceId }` (population-history-store.js:857,
 * :1276) and `applyReplica` journals foreign rows with `{ fanout: false }` (:1160), so `fanoutPage`
 * is PRIMARY-only (`assertPrimary` :782). Calling the store's builder on the output therefore fans out
 * exactly the member's own kept rows, densely 1..N — the same numbers a promotion would mint — and
 * leaves no mapping for the dropped foreign sources, so there is no dangling FK into the pruned
 * entries. That is also the state `fanoutCoversJournal` reports as covered, so a member promoted later
 * serves its whole journal without a repair pass.
 */
function rebuildFanout(out, plan) {
  for (const poolId of new Set(plan.perSource.map((group) => group.poolId))) {
    completeFanoutLog(out, poolId);
  }
  return rowCount(out, FANOUT);
}

/**
 * Build the shrunk file at `options.out` from `keptPlan` — the plan runShrink already computed (from the
 * saved plan file plus the tail, or a full scan) and reported, hash-checked and sized. Never re-plan
 * here: a full re-scan is a serial read of every transcript (the bulk of a full rehearsal on a large
 * file) and could pick a kept set other than the one --expect-own-hash checked. A lib caller
 * that passes no plan gets a full scan. Returns `{ timings, pragmas, plan, counts }`.
 */
function buildOutput(source, options, keptPlan = null) {
  const now = () => Date.now();
  const timings = {};
  const partial = `${options.out}.partial`;
  fs.rmSync(partial, { force: true });
  const out = new Database(partial);

  let start = now();
  const pragmas = copyPragmas(source, out);
  out.pragma('foreign_keys = OFF');
  timings.pragmas = now() - start;

  const { tables, virtuals } = classifyTables(source);
  start = now();
  for (const table of tables) {
    const sql = objectSql(source, 'table', table);
    if (sql) out.exec(sql);
  }
  for (const name of virtuals) {
    const sql = objectSql(source, 'table', name);
    if (!sql) throw new Error(`virtual table ${name} has no DDL in sqlite_master`);
    out.exec(sql);
  }
  timings.schema = now() - start;

  start = now();
  // ONE transaction for the whole load, with synchronous OFF: without it every INSERT commits and
  // fsyncs on its own (minutes for a large kept set). The file is a fresh copy, so the few extra
  // milliseconds of durability risk at a crash are paid back at the next run.
  let plan;
  let counts;
  out.pragma('synchronous = OFF');
  out.transaction(() => {
    const perTable = {};
    const copyStart = now();
    for (const table of tables) {
      if (CHANGED_TABLES.includes(table)) continue;
      const mark = now();
      perTable[table] = copyTableRows(source, out, table);
      timings[`copy:${table}`] = now() - mark;
    }
    timings.copyTables = now() - copyStart;

    const journalStart = now();
    plan = keptPlan || planShrink(source, options);
    const { total: entriesCopied, newMax } = copyEntries(source, out, plan);
    const sourcesCopied = rebuildSources(source, out, plan, newMax, options);
    const fanoutCopied = rebuildFanout(out, plan);
    timings.journal = now() - journalStart;
    counts = { entries: entriesCopied, sources: sourcesCopied, fanout: fanoutCopied, perTable };
  })();
  out.pragma('synchronous = NORMAL');
  timings.load = now() - start;

  start = now();
  for (const row of source.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL ORDER BY name").all()) {
    out.exec(row.sql);
  }
  for (const row of source.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' ORDER BY name").all()) {
    if (row.sql) out.exec(row.sql);
  }
  timings.indexes = now() - start;

  start = now();
  for (const name of virtuals) {
    out.prepare(`INSERT INTO ${IDENT(name)} (${IDENT(name)}) VALUES ('rebuild')`).run();
  }
  for (const row of source.prepare("SELECT sql FROM sqlite_master WHERE type='view' ORDER BY name").all()) {
    if (row.sql) out.exec(row.sql);
  }
  copySqliteSequence(source, out);
  out.pragma('journal_mode = WAL');
  out.pragma('wal_checkpoint(TRUNCATE)');
  timings.virtuals = now() - start;

  out.close();
  renameReplaceSync(partial, options.out);
  return { timings, pragmas, plan, counts };
}

/* ------------------------------------------------------------------------------------------------
 * Verify the output before any swap (rule 5).
 * ---------------------------------------------------------------------------------------------- */

function verifyOutput(source, outPath) {
  // Read-write: the FTS `integrity-check` command is an INSERT and refuses a read-only handle. The
  // output is our own new file, so this writes nothing but the check's own transaction.
  const out = new Database(outPath);
  const problems = [];
  try {
    const integrity = out.pragma('integrity_check');
    const integrityOk = integrity.length === 1 && integrity[0].integrity_check === 'ok';
    if (!integrityOk) problems.push(`integrity_check: ${JSON.stringify(integrity)}`);

    const fkViolations = out.prepare('PRAGMA foreign_key_check').all();
    if (fkViolations.length) problems.push(`foreign_key_check: ${fkViolations.length} violation(s)`);

    const { tables, virtuals, shadowOf } = classifyTables(out);
    const perTable = {};
    for (const table of tables) {
      if (CHANGED_TABLES.includes(table)) {
        perTable[table] = { changed: true, outRows: rowCount(out, table) };
        continue;
      }
      const cols = columnsOf(out, table).map((c) => c.name);
      const outDigest = tableDigest(out, table, cols);
      const srcDigest = tableDigest(source, table, cols);
      const match = outDigest.rows === srcDigest.rows && outDigest.digest === srcDigest.digest;
      perTable[table] = { outRows: outDigest.rows, srcRows: srcDigest.rows, digest: outDigest.digest, match };
      if (!match) {
        problems.push(`table ${table}: ${outDigest.rows}/${srcDigest.rows} rows, digest ${outDigest.digest} != ${srcDigest.digest}`);
      }
    }
    const fts = {};
    for (const name of virtuals) {
      try {
        out.prepare(`INSERT INTO ${IDENT(name)} (${IDENT(name)}) VALUES ('integrity-check')`).run();
        fts[name] = 'ok';
      } catch (error) {
        fts[name] = String(error.message);
        problems.push(`fts ${name}: ${error.message}`);
      }
    }
    return {
      ok: problems.length === 0,
      integrityOk,
      fkViolations: fkViolations.length,
      perTable,
      fts,
      shadowTables: shadowOf.size,
      problems,
    };
  } finally {
    out.close();
  }
}

/* ------------------------------------------------------------------------------------------------
 * Swap / rollback — never delete the original.
 * ---------------------------------------------------------------------------------------------- */

function fsyncPath(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'EISDIR')) return; // expected: fsync is best-effort
    throw error;
  }
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function sidecarSuffixes() {
  return ['', '-wal', '-shm'];
}

/** fsync the output, move the original aside (never deleting it), then move the output into place. */
function swapShrink(options, report) {
  if (!retentionReleased({ released: true })) throw new Error('core-db-swap: retention is not released');
  if (options.allowLiveRead) throw new Error('refusing to swap: --swap is forbidden with --allow-live-read');
  const dbPath = options.db;
  const ts = options.ts;
  const dir = path.dirname(dbPath);
  // Re-check right before the rename: a service manager (launchd KeepAlive, systemd Restart=) can respawn
  // CTM/Memda during the build, and a Memda stage pass may have started reading the file.
  const live = detectLiveHolders(dbPath).filter((h) => h.pid !== process.pid);
  if (live.length) throw new Error(`refusing swap: live holder(s) ${live.map((h) => `${h.kind}=${h.pid}`).join(', ')}`);
  fsyncPath(options.out);
  const backup = `${dbPath}.pre-shrink-${ts}`;
  const moved = [];
  for (const suffix of sidecarSuffixes()) {
    const file = `${dbPath}${suffix}`;
    if (!fs.existsSync(file)) continue;
    renameReplaceSync(file, `${backup}${suffix}`);
    moved.push(`${backup}${suffix}`);
  }
  renameReplaceSync(options.out, dbPath);
  fsyncPath(dir);
  report.swap = {
    backup,
    moved,
    rollbackCommand: `node ${path.relative(process.cwd(), options.binPath || __filename)} --db ${dbPath} --rollback ${ts}`,
  };
  return report;
}

/** Restore `core.db.pre-shrink-TS[*]`, moving the current file aside (never deleting it). */
function rollbackShrink(options) {
  if (!retentionReleased({ released: true })) throw new Error('core-db-rollback: retention is not released');
  const dbPath = options.db;
  const backup = `${dbPath}.pre-shrink-${options.rollback}`;
  if (!fs.existsSync(backup)) throw new Error(`no pre-shrink backup for ${options.rollback}: ${backup}`);
  const live = detectLiveHolders(dbPath);
  if (live.length) throw new Error(`refusing rollback: live holder(s) ${live.map((h) => `${h.kind}=${h.pid}`).join(', ')}`);
  const rolled = `${dbPath}.rolled-back-${Date.now()}`;
  const moved = [];
  for (const suffix of sidecarSuffixes()) {
    const file = `${dbPath}${suffix}`;
    if (!fs.existsSync(file)) continue;
    renameReplaceSync(file, `${rolled}${suffix}`);
    moved.push(`${rolled}${suffix}`);
  }
  const restored = [];
  for (const suffix of sidecarSuffixes()) {
    const from = `${backup}${suffix}`;
    if (fs.existsSync(from)) { renameReplaceSync(from, `${dbPath}${suffix}`); restored.push(`${dbPath}${suffix}`); }
  }
  return { ok: true, rolledBackTo: rolled, restoredFrom: backup, moved, restored };
}

/* ------------------------------------------------------------------------------------------------
 * Orchestrator.
 * ---------------------------------------------------------------------------------------------- */

function readKeepSessions(file) {
  const set = new Set();
  if (!file) return set;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const value = line.trim();
    if (value && !value.startsWith('#')) set.add(value);
  }
  return set;
}

/**
 * A member keeps exactly its own source. Refuse a member plan that kept none of it while the journal is
 * not empty: that is a wrong or unresolved instance id (a live member rehearsal, built an empty
 * journal that verified), and the output would silently lose this box's whole journal.
 */
function assertMemberKeepsOwn(source, selfInstanceId, sources) {
  const own = sources.find((s) => s.sourceInstanceId === selfInstanceId);
  if (own && own.rowsKept > 0) return;
  const anyRow = source.prepare(`SELECT 1 AS one FROM ${IDENT(ENTRIES)} LIMIT 1`).get();
  if (anyRow) {
    throw new Error(`refusing: member '${selfInstanceId}' keeps no own journal rows but the journal is not empty;`
      + ' check --instance-id against this box\'s instance_identity');
  }
}

/** `instance_identity` row, read the way CTM reads it (db/parts/06-current-hosted.js:139). */
function resolveSelfInstanceId(source, options) {
  if (options.selfInstanceId) return options.selfInstanceId;
  try {
    const row = source.prepare('SELECT instance_id FROM instance_identity ORDER BY created_at LIMIT 1').get();
    if (row && row.instance_id) return String(row.instance_id);
  } catch { /* expected: a bare shrink fixture may have no instance_identity table */ }
  throw new Error('--role member needs this box\'s instance id (no instance_identity row; pass --instance-id)');
}

function runShrink(options = {}) {
  // A lib caller may hand the manifest as a parsed map (the CLI) or as the file itself.
  if (!options.coverageManifestMap && options.coverageManifestFile) {
    options.coverageManifestMap = loadCoverageManifest(options.coverageManifestFile);
  }
  const normalized = normalizeOptions(options);
  const report = {
    ok: false,
    mode: options.apply ? 'apply' : 'dry-run',
    role: normalized.role,
    transcripts: normalized.transcripts,
    db: options.db,
    out: options.out,
    timings: {},
    warnings: [],
  };

  const started = Date.now();
  if (!fs.existsSync(options.db)) throw new Error(`database not found: ${options.db}`);

  // Production guard. On the real core.db a transcript DROP carries real data loss, so it must be
  // content-addressed by a coverage manifest (or explicitly overridden) — never a bare `drop`.
  if (options.production && normalized.transcripts === 'drop' && !normalized.manifest && !options.noCoverageGuard) {
    throw new Error('refusing --transcripts drop on the production core.db without --coverage-manifest:'
      + ' a dropped session\'s content must be proven to exist elsewhere (run'
      + ' `bin/core-db-shrink-coverage.js manifest/check/merge` first), or pass --no-coverage-guard to override');
  }
  if (normalized.manifest && normalized.transcripts !== 'drop') {
    report.warnings.push('--coverage-manifest is ignored with --transcripts latest (every session keeps its newest version anyway)');
  }
  if (options.planFile && !options.apply) {
    throw new Error('--plan is only used with --apply: a dry run re-reads the source itself');
  }

  const live = options.allowLiveRead ? [] : detectLiveHolders(options.db);
  if (live.length) {
    throw new Error(`refusing: live ${live.map((h) => `${h.kind} pid=${h.pid} (${h.source})`).join(', ')}; stop the box or pass --allow-live-read`);
  }
  if (options.allowLiveRead) report.warnings.push('--allow-live-read: reading a live file read-only; --swap is forbidden');
  const sourceBytes = fs.statSync(options.db).size;
  report.sourceBytes = sourceBytes;

  const source = openSourceReadOnly(options.db);
  let sourceClosed = false;
  // One read transaction from plan to verify: every read of the source (plan tail, build, verify)
  // sees one snapshot. On a stopped box this changes nothing; on a live read-only rehearsal it is
  // what lets verify compare like with like. A WAL reader takes no write lock; it only holds back
  // checkpoints until COMMIT.
  source.exec('BEGIN');
  let inTxn = true;
  try {
    // Off by default: `quick_check` does not finish inside a sensible timeout on a large core.db, and the output is
    // fully verified (integrity_check + per-table digests + FTS) regardless. Opt in with --source-check
    // when you want the source itself re-checked before the copy.
    if (options.sourceCheck) {
      const checkStart = Date.now();
      const quick = source.pragma('quick_check');
      report.quickCheck = { ok: quick.length === 1 && quick[0].quick_check === 'ok', ms: Date.now() - checkStart };
      if (!report.quickCheck.ok) throw new Error(`source quick_check failed: ${JSON.stringify(quick)}`);
    } else {
      report.quickCheck = { ok: null, skipped: true, ms: 0 };
    }

    report.selfInstanceId = report.role === 'member' ? resolveSelfInstanceId(source, options) : '';
    // Every later step (kept-set selection, the sources rebuild) reads options.selfInstanceId: without
    // this a member run with no --instance-id selected NO source and built an empty journal that still
    // verified (caught by a live member rehearsal).
    if (report.role === 'member') options.selfInstanceId = report.selfInstanceId;
    report.relatedColumns = scanRelatedColumns(source);

    const planStart = Date.now();
    let plan;
    if (options.planFile) {
      const loaded = planFromSavedFile(source, options);
      plan = loaded.plan;
      report.savedPlan = loaded.savedPlan;
      Object.assign(report.timings, loaded.timings);
    } else {
      plan = planShrink(source, options);
    }
    report.timings.plan = Date.now() - planStart;
    const summary = summarizePlan(plan.perSource);
    report.sources = summary.sources;
    report.totals = summary.totals;
    if (report.role === 'member') assertMemberKeepsOwn(source, report.selfInstanceId, report.sources);
    if (plan.manifestTotals) report.manifestGuard = plan.manifestTotals;
    report.expectedOutputBytes = Math.max(0, sourceBytes - report.totals.bytesNow + report.totals.bytesKept);

    if (options.expectOwnHash) {
      const own = report.sources.find((s) => s.sourceInstanceId === report.selfInstanceId);
      if (!own) throw new Error(`no kept source ${report.selfInstanceId} to compare against --expect-own-hash`);
      if (own.keptSetHash !== options.expectOwnHash) {
        throw new Error(`own-source kept-set hash ${own.keptSetHash} != expected ${options.expectOwnHash}: this box and the primary did not renumber identically`);
      }
    }

    if (!options.apply) {
      report.timings.preflight = Date.now() - started;
      report.ok = true;
      return report;
    }

    const free = freeBytesOn(path.dirname(options.out));
    const need = 2 * report.expectedOutputBytes + 1024 * 1024 * 1024;
    report.disk = { free, need };
    if (free < need) throw new Error(`insufficient free disk on the output filesystem: ${free} < ${need}`);
    report.timings.preflight = Date.now() - started;

    const buildStart = Date.now();
    const built = buildOutput(source, options, plan);
    report.timings.build = Date.now() - buildStart;
    report.buildTimings = built.timings;
    report.pragmas = built.pragmas;
    report.counts = built.counts;

    const verifyStart = Date.now();
    report.verify = verifyOutput(source, options.out);
    report.timings.verify = Date.now() - verifyStart;
    if (!report.verify.ok) {
      fs.rmSync(options.out, { force: true });
      throw new Error(`verification failed (output removed): ${report.verify.problems.join('; ')}`);
    }
    report.outputBytes = fs.statSync(options.out).size;

    source.exec('COMMIT');
    inTxn = false;
    if (options.swap) {
      // Close our own read handle first: the swap renames the source and its WAL/SHM.
      source.close();
      sourceClosed = true;
      const swapStart = Date.now();
      swapShrink(options, report);
      report.timings.swap = Date.now() - swapStart;
    }
    report.ok = true;
    report.timings.total = Date.now() - started;
    return report;
  } catch (error) {
    // Keep the partial report (timings, verify) for the caller: a failed rehearsal still measures.
    report.timings.total = Date.now() - started;
    if (error && typeof error === 'object') error.report = report;
    throw error;
  } finally {
    if (inTxn && !sourceClosed) source.exec('COMMIT');
    if (!sourceClosed) source.close();
  }
}

module.exports = {
  runShrink,
  runPlan,
  planShrink,
  perSourceFromFacts,
  selectKeptForSource,
  factsFromRows,
  factsToKept,
  keptSetHash,
  buildOutput,
  verifyOutput,
  swapShrink,
  rollbackShrink,
  readKeepSessions,
  resolveSelfInstanceId,
  detectLiveHolders,
  pidAlive,
  freeBytesOn,
  openSourceReadOnly,
  classifyTables,
  scanRelatedColumns,
  // Plan file (JSON Lines) — the transcript scan moved off the downtime path.
  PLAN_VERSION,
  PLAN_SPOT_CHECK,
  planRanges,
  scanPlanShard,
  scanNonTranscriptFacts,
  writeShardFile,
  writePlanFile,
  readPlanFile,
  planDigest,
  verifyPlanAgainstSource,
  loadCoverageManifest,
  canonicalEntry: storeCanonicalEntry,
  entrySha: storeEntrySha,
  completeFanoutLog,
  CHANGED_TABLES,
  EMPTIED_TABLES,
};

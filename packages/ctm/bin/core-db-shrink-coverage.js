#!/usr/bin/env node
'use strict';

// A READ-ONLY proof that a session's NEWEST
// transcript version still exists BY CONTENT (sha256) on every box that must hold it, before the
// one-time shrink drops the superseded `transcript_file` rows out of the population-history journal.
//
// The shrink may drop a session's inline transcript chunks only when (1) the box that OWNS the
// session (the journal row's `source_instance_id`) holds the file on disk whose content matches that
// version, and (2) every pool member holds that version too. Anything else has to stay inline. This
// tool produces that keep-inline list; it never writes a database and never touches a service.
//
// THREE VERBS, one pipeline:
//
//   manifest  — on ANY box with the journal: for each (source_instance_id, agentSessionId) take the
//               NEWEST transcript version (the highest source_seq's payload.sha256) and emit one
//               record {source, sessionId, sha256, bytes, chunkCount, ...locator fields}. The journal
//               entry_json for a transcript chunk is ~1 MiB of base64; the pass selects only the
//               prefix (`substr(entry_json,1,PREFIX_BYTES)`, the census trick) and never
//               calls `length(entry_json)`, but NOTE this bounds the value returned to Node, not the
//               I/O: SQLite still materialises the whole column, so the scan reads the whole journal
//               (see the COST note on the SELECT below). `--jobs N` fans the scan over N disjoint
//               rowid ranges as child processes, which is the only thing that helps on a host whose
//               small synchronous reads are latency-bound.
//
//   check     — ON each pool box (the primary and every member; Linux + macOS, Node only): for every manifest
//               record find where THIS box would hold that transcript and hash it BY CONTENT:
//                 * owner  (record.source === --instance-id): resolve the path the SENDER uses
//                   (transcript_files.jsonl_path when that table is reachable, else the payload's
//                   originJsonlPath).
//                 * replica: the sync_transcript_replicas row this box wrote (jsonl_path), else the
//                   deterministic receiver target (claude) / a bounded rollout-directory search (codex).
//               Status: `exact` (file sha == record sha), `superset` (file larger and the first
//               `bytes` bytes hash to the record sha — append-only growth), `mismatch` (exists,
//               neither), `missing` (no file). Only exact/superset count as held.
//
//   merge     — combine `check` results; a session goes to KEEP.txt (one agentSessionId per line, the
//               format `core-db-shrink.js --keep-transcript-sessions` reads) if ANY result — INCLUDING
//               the owner's own — marks it missing/mismatch.
//
// READ-ONLY BY CONSTRUCTION: every database is opened `readonly: true` (no `-wal`/`-shm` write, no
// lock beyond a shared read); every transcript is opened through lib/transcript-source.js (the one
// sanctioned reader — bin/../lint/transcript-open-lint.js). No service is started, stopped or probed.
//
//   parts     — a
//               READ-ONLY listing (path + bytes) of the partial allocation-leftover files under
//               `<data>/sync-inbox/*.part` left behind by the RETIRED machine-to-machine transcript
//               copy. CTM never deletes them, so the OWNER runs this to see them and removes them by
//               hand. Same READ-ONLY contract as everything else here: it unlinks nothing, opens no
//               database and touches no service. The listing itself lives in
//               lib/sync-transcript-file.js#listSyncInboxPartialFiles.

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const childProcess = require('node:child_process');

const Database = require('better-sqlite3');
const transcriptSource = require('../lib/transcript-source');
const codexPaths = require('../lib/codex-paths');
const syncTranscriptFile = require('../lib/sync-transcript-file');
const { getDataDir } = require('../lib/data-dir');

const PREFIX_BYTES = 1500; // the census prefix: entryId + payload.sha256 + bytes + chunkCount all sit on-page
const HASH_HWM = 1 << 20; // 1 MiB streaming read watermark
const PROGRESS_EVERY = 1000;
const NON_HELD = new Set(['missing', 'mismatch', 'error']);
// Held beats not-held; among not-held, a real read error is more informative than a plain miss.
const STATUS_RANK = { exact: 4, superset: 3, mismatch: 2, error: 1, missing: 0 };

// ---------------------------------------------------------------------------------------------
// Small shared helpers.

function nowMs() {
  return Number(process.hrtime.bigint() / 1000000n);
}

function log(...args) {
  console.log(...args);
}

function expandHome(p, homeDir) {
  const s = String(p || '');
  if (s === '~') return homeDir;
  if (s.startsWith('~/')) return path.join(homeDir, s.slice(2));
  return s;
}

// A user-supplied path argument: expand a leading `~` (so a QUOTED `--data-dir '~/.memda/data'` still
// works — an unquoted one is expanded by the shell), then make it absolute.
function inputPath(p, homeDir = os.homedir()) {
  return path.resolve(expandHome(p, homeDir));
}

function parseArgs(argv, spec) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (!arg.startsWith('--')) throw new Error(`unexpected argument: ${arg}`);
    const eq = arg.indexOf('=');
    const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const isMulti = Boolean(spec.multi && spec.multi.has(key));
    const take = (value) => {
      if (value === undefined) throw new Error(`--${key} needs a value`);
      if (isMulti) (out[key] = out[key] || []).push(value);
      else out[key] = value;
    };
    if (isMulti) {
      if (eq !== -1) { take(arg.slice(eq + 1)); } else {
        // `--results <a> <b> <c>`: consume every bare token up to the next `--flag`.
        let got = 0;
        while (i + 1 < argv.length && !String(argv[i + 1]).startsWith('--')) { take(String(argv[(i += 1)])); got += 1; }
        if (got === 0) throw new Error(`--${key} needs at least one value`);
      }
      continue;
    }
    take(eq === -1 ? argv[(i += 1)] : arg.slice(eq + 1));
  }
  if (spec.required) {
    for (const key of spec.required) if (!out[key]) throw new Error(`--${key} is required`);
  }
  return out;
}

function openReadOnly(dbPath) {
  return new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 60000 });
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function jsonUnescape(value) {
  return String(value).replace(/\\(u[0-9a-fA-F]{4}|.)/g, (m, g) => {
    if (g[0] === 'u') return String.fromCharCode(parseInt(g.slice(1), 16));
    if (g === 'n') return '\n';
    if (g === 't') return '\t';
    if (g === 'r') return '\r';
    if (g === 'b') return '\b';
    if (g === 'f') return '\f';
    return g;
  });
}

// Pull one JSON string field out of a (possibly TRUNCATED) entry prefix. Regex, not JSON.parse: the
// prefix cuts the 1 MiB base64 chunk mid-string, so the value is not valid JSON.
function strField(text, key) {
  const m = new RegExp(`"${key}":"((?:[^"\\\\]|\\\\.)*)"`).exec(text);
  return m ? jsonUnescape(m[1]) : '';
}

function numField(text, key) {
  const m = new RegExp(`"${key}":(-?\\d+)`).exec(text);
  return m ? Number(m[1]) : 0;
}

// One manifest record from a transcript entry's on-page prefix. Returns null when the prefix does not
// carry the session id (a value we cannot key on is not a usable record).
function recordFromPrefix(prefix) {
  const sessionId = strField(prefix, 'entityId') || strField(prefix, 'agentSessionId');
  if (!sessionId) return null;
  return {
    sessionId,
    sha256: strField(prefix, 'sha256').toLowerCase(),
    bytes: numField(prefix, 'bytes'),
    chunkCount: numField(prefix, 'chunkCount'),
    provider: strField(prefix, 'provider').toLowerCase(),
    originCwd: strField(prefix, 'originCwd'),
    originJsonlPath: strField(prefix, 'originJsonlPath'),
    ctmSessionId: strField(prefix, 'ctmSessionId'),
    originInstanceId: strField(prefix, 'originInstanceId'),
    currentOwnerInstanceId: strField(prefix, 'currentOwnerInstanceId'),
  };
}

// ---------------------------------------------------------------------------------------------
// manifest

// COST, MEASURED: `substr(entry_json,1,N)` keeps the value that REACHES NODE bounded, but SQLite still
// materialises the WHOLE column value first — it reads every overflow page of the ~1 MiB base64 chunk.
// It is NOT a lazy prefix read, and it is no cheaper than `length(entry_json)` (both read the full
// value; a bare `SELECT source_seq` reads only the b-tree leaf pages). So this scan reads essentially
// the whole journal of the live core.db. No cheaper equivalent exists through better-sqlite3:
// `CAST(... AS BLOB)` materialises too, and incremental blob I/O is not exposed; `mmap_size` is capped
// at ~2 GB by this build (measured), i.e. ~2% of the file. The host's small synchronous reads are
// latency-bound (~10 MB/s at 4 KiB O_DIRECT, ~2 GB/s at 4 MiB), so a single process crawls and the only
// real lever is CONCURRENCY — `--jobs N` scans N disjoint rowid ranges as child processes.
function scanTranscriptRange(dbPath, lo, hi) {
  const db = openReadOnly(dbPath);
  try {
    if (!tableExists(db, 'population_history_entries')) {
      throw new Error(`${dbPath} has no population_history_entries table`);
    }
    // NO ORDER BY (it would materialise/sort the whole table); grouping happens in JS afterwards.
    let sql = `SELECT pool_id, source_instance_id, source_seq, substr(entry_json, 1, ${PREFIX_BYTES}) AS prefix
                 FROM population_history_entries
                WHERE entity_type = 'transcript_file'`;
    const params = [];
    if (lo !== null) { sql += ' AND rowid > ?'; params.push(lo); }
    if (hi !== null) { sql += ' AND rowid <= ?'; params.push(hi); }
    const records = [];
    let unkeyed = 0;
    for (const row of db.prepare(sql).iterate(...params)) {
      const rec = recordFromPrefix(row.prefix);
      if (!rec) { unkeyed += 1; continue; }
      records.push({ ...rec, source: String(row.source_instance_id), poolId: String(row.pool_id), sourceSeq: Number(row.source_seq) });
    }
    return { records, unkeyed, rowidLo: lo, rowidHi: hi };
  } finally {
    db.close();
  }
}

// Newest version per (source, session) wins; ties keep the later row (>= matches the ascending scan).
function newestBySession(records) {
  const newest = new Map();
  for (const r of records) {
    const key = `${r.source}\u0000${r.sessionId}`;
    const prev = newest.get(key);
    if (!prev || r.sourceSeq >= prev.sourceSeq) newest.set(key, r);
  }
  return [...newest.values()]
    .map(({ sourceSeq, ...rest }) => rest)
    .sort((a, b) => (a.source === b.source ? a.sessionId.localeCompare(b.sessionId) : a.source.localeCompare(b.source)));
}

function writeManifest(outPath, dbPath, records) {
  const out = { db: dbPath, generatedAt: new Date().toISOString(), count: records.length, records };
  fs.writeFileSync(inputPath(outPath), JSON.stringify(out, null, 2));
  return out;
}

async function manifest(opts) {
  const started = nowMs();
  const dbPath = inputPath(opts.db);
  const isShard = opts['rowid-lo'] !== undefined || opts['rowid-hi'] !== undefined;

  // Internal shard-worker mode: scan one rowid range and write its partial records.
  if (isShard) {
    const lo = opts['rowid-lo'] !== undefined ? Number(opts['rowid-lo']) : null;
    const hi = opts['rowid-hi'] !== undefined ? Number(opts['rowid-hi']) : null;
    const { records, unkeyed } = scanTranscriptRange(dbPath, lo, hi);
    writeManifest(opts.out, dbPath, records);
    log(`[manifest] shard (${lo},${hi}] scanned ${records.length} records${unkeyed ? `, ${unkeyed} unkeyed` : ''} in ${((nowMs() - started) / 1000).toFixed(1)}s`);
    return { count: records.length };
  }

  const jobs = Math.max(1, Math.floor(Number(opts.jobs) || 1));

  if (jobs === 1) {
    const { records, unkeyed } = scanTranscriptRange(dbPath, null, null);
    const merged = newestBySession(records);
    const out = writeManifest(opts.out, dbPath, merged);
    log(`[manifest] scanned ${records.length} transcript rows -> ${merged.length} (source, session) records` + (unkeyed ? `, ${unkeyed} unkeyed (prefix had no entityId)` : ''));
    log(`[manifest] wrote ${inputPath(opts.out)} in ${((nowMs() - started) / 1000).toFixed(1)}s`);
    return out;
  }

  // Parallel mode: split the rowid space into `jobs` disjoint ranges, one child process per range.
  const db = openReadOnly(dbPath);
  let maxRowid;
  try {
    if (!tableExists(db, 'population_history_entries')) throw new Error(`${dbPath} has no population_history_entries table`);
    maxRowid = Number((db.prepare('SELECT max(rowid) AS m FROM population_history_entries').get() || {}).m) || 0;
  } finally {
    db.close();
  }
  if (!maxRowid) return manifest({ ...opts, jobs: 1 });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-db-shrink-cov-'));
  const step = Math.ceil(maxRowid / jobs);
  const shards = [];
  for (let i = 0; i < jobs; i += 1) {
    const lo = i * step;
    const hi = Math.min(maxRowid, (i + 1) * step);
    if (lo >= hi) break;
    const shardOut = path.join(tmpDir, `shard-${i}.json`);
    shards.push({ lo, hi, shardOut });
  }
  log(`[manifest] jobs=${shards.length} over rowids 1..${maxRowid}`);
  let done = 0;
  await Promise.all(shards.map((s) => new Promise((resolve, reject) => {
    const args = [__filename, 'manifest', '--db', dbPath, '--rowid-lo', String(s.lo), '--rowid-hi', String(s.hi), '--out', s.shardOut];
    const child = childProcess.spawn(process.execPath, args, { stdio: ['ignore', 'ignore', 'inherit'] });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) { done += 1; resolve(); } else reject(new Error(`shard (${s.lo},${s.hi}] exited ${code}`));
    });
  })));

  const all = [];
  for (const s of shards) all.push(...JSON.parse(fs.readFileSync(s.shardOut, 'utf8')).records);
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* expected: a leftover temp dir is harmless */ }
  const merged = newestBySession(all);
  const out = writeManifest(opts.out, dbPath, merged);
  log(`[manifest] ${shards.length} shards scanned ${all.length} transcript rows -> ${merged.length} (source, session) records`);
  log(`[manifest] wrote ${inputPath(opts.out)} in ${((nowMs() - started) / 1000).toFixed(1)}s`);
  return out;
}

// ---------------------------------------------------------------------------------------------
// check

function loadManifest(p) {
  const parsed = JSON.parse(fs.readFileSync(inputPath(p), 'utf8'));
  if (Array.isArray(parsed)) return parsed;
  if (parsed && Array.isArray(parsed.records)) return parsed.records;
  throw new Error(`${p} is not a manifest (expected {records:[...]})`);
}

// Stream-hash the first `want` bytes (inclusive `end`) through the sanctioned transcript reader.
async function hashPrefix(filePath, want) {
  const hash = crypto.createHash('sha256');
  if (want <= 0) return { sha256: hash.digest('hex'), bytes: 0 };
  let read = 0;
  const stream = transcriptSource.createTranscriptReadStream(filePath, { start: 0, end: want - 1, highWaterMark: HASH_HWM });
  for await (const chunk of stream) {
    hash.update(chunk);
    read += chunk.length;
    if (read >= want) break;
  }
  return { sha256: hash.digest('hex'), bytes: read };
}

// A bounded search of the codex sessions root for `<...>-<sessionId>.jsonl[.zst]`. Codex's rollout
// directory is date-stamped and the file name carries the session id, so the name is the locator.
function findCodexRollout(root, sessionId, maxEntries = 200000) {
  const found = [];
  const stack = [root];
  let seen = 0;
  while (stack.length && seen < maxEntries) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue; // expected: an unreadable/absent date bucket — keep searching the rest
    }
    for (const entry of entries) {
      seen += 1;
      if (seen >= maxEntries) break;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name.endsWith(`-${sessionId}.jsonl`) || entry.name.endsWith(`-${sessionId}.jsonl.zst`)) found.push(full);
    }
  }
  return found;
}

async function check(opts) {
  const started = nowMs();
  const instanceId = String(opts['instance-id']);
  const dataDir = opts['data-dir'] ? inputPath(opts['data-dir']) : '';
  const homeDir = os.homedir();
  const dbPath = inputPath(opts.db || path.join(dataDir, 'core.db'));
  const records = loadManifest(opts.manifest);

  const coreDb = openReadOnly(dbPath);
  const extraDbs = [];
  try {
    const hasReplicas = tableExists(coreDb, 'sync_transcript_replicas');
    const replicaStmt = hasReplicas
      ? coreDb.prepare('SELECT jsonl_path FROM sync_transcript_replicas WHERE agent_session_id = ? AND instance_id = ? ORDER BY written_at DESC LIMIT 1')
      : null;
    // The transcript-file copy
    // is REMOVED, so a replica's landed path is no longer derived from the peer's workspace binding: the
    // `workspace_bindings` read + `resolvePeerCwd` (lib/sync-transcript-file.js) and the claude-target
    // derivation are gone. `sync_transcript_replicas.jsonl_path` is now HISTORY — the only local evidence
    // a legacy copy left behind — and a codex rollout is still found by id below.

    // transcript_files (firehose) lives in the BASE file, not core.db; open it read-only when present
    // so a locally-owned session's path is resolved the same way the local ingest wrote it. Best-effort.
    let transcriptStmt = null;
    const baseCandidates = [opts['transcripts-db'], dataDir && path.join(dataDir, 'task-manager.db')].filter(Boolean);
    for (const basePath of baseCandidates) {
      if (!fs.existsSync(basePath)) continue;
      try {
        const baseDb = openReadOnly(inputPath(basePath));
        extraDbs.push(baseDb);
        if (tableExists(baseDb, 'transcript_files')) {
          transcriptStmt = baseDb.prepare('SELECT jsonl_path FROM transcript_files WHERE agent_session_id = ? ORDER BY updated_at DESC, jsonl_path ASC LIMIT 1');
        }
        break;
      } catch {
        continue; // expected: the base file is absent/locked — fall back to the payload's origin path
      }
    }

    const candidatePaths = (rec) => {
      const out = [];
      if (rec.source === instanceId) {
        if (transcriptStmt) { try { const r = transcriptStmt.get(rec.sessionId); if (r?.jsonl_path) out.push(String(r.jsonl_path)); } catch { /* expected: no row / stale schema */ } }
        if (rec.originJsonlPath) out.push(String(rec.originJsonlPath));
      } else {
        if (replicaStmt) { try { const r = replicaStmt.get(rec.sessionId, instanceId); if (r?.jsonl_path) out.push(String(r.jsonl_path)); } catch { /* expected: no replica row */ } }
        if (rec.provider === 'codex') {
          try { out.push(...findCodexRollout(codexPaths.codexSessionsDir(homeDir), rec.sessionId)); }
          catch { /* expected: no codex sessions dir on this box */ }
        }
      }
      return [...new Set(out.filter(Boolean).map((p) => expandHome(p, homeDir)))];
    };

    const counts = { exact: 0, superset: 0, mismatch: 0, missing: 0, error: 0 };
    const ownerCounts = { exact: 0, superset: 0, mismatch: 0, missing: 0, error: 0 };
    const replicaCounts = { exact: 0, superset: 0, mismatch: 0, missing: 0, error: 0 };
    const results = [];
    const nonHeld = [];
    let bytesHashed = 0;
    let done = 0;

    for (const rec of records) {
      done += 1;
      const bytes = Math.max(0, Number(rec.bytes) || 0);
      const sha256 = String(rec.sha256 || '').toLowerCase();
      // Evaluate EVERY candidate and keep the best status: a stale transcript_files / replica row that
      // exists but mismatches must not hide a good copy at another locator. exact > superset > mismatch
      // > error > missing.
      let status = 'missing';
      let usedPath = '';
      let lastError = '';
      for (const filePath of candidatePaths(rec)) {
        let stat;
        try {
          stat = transcriptSource.statTranscriptSync(filePath);
        } catch (error) {
          lastError = String(error && error.message || error);
          if (STATUS_RANK.error > STATUS_RANK[status]) { status = 'error'; usedPath = filePath; }
          continue;
        }
        if (!stat || !stat.exists) continue;
        let candidate;
        try {
          if (bytes === 0) {
            candidate = 'exact';
          } else if (Number(stat.size) < bytes) {
            candidate = 'mismatch';
          } else {
            const got = await hashPrefix(filePath, bytes);
            bytesHashed += got.bytes;
            candidate = got.sha256 === sha256 ? (Number(stat.size) === bytes ? 'exact' : 'superset') : 'mismatch';
          }
        } catch (error) {
          candidate = 'error';
          lastError = String(error && error.message || error);
        }
        if (STATUS_RANK[candidate] > STATUS_RANK[status]) { status = candidate; usedPath = filePath; }
        if (status === 'exact') break;
      }
      counts[status] += 1;
      (rec.source === instanceId ? ownerCounts : replicaCounts)[status] += 1;
      if (NON_HELD.has(status)) nonHeld.push(rec.sessionId);
      const outRec = { source: rec.source, sessionId: rec.sessionId, status, bytes, provider: rec.provider };
      if (usedPath) outRec.path = usedPath;
      if (lastError) outRec.error = lastError;
      results.push(outRec);
      if (done % PROGRESS_EVERY === 0) {
        log(`[check] ${done}/${records.length} files | hashed ${(bytesHashed / (1 << 30)).toFixed(2)} GiB | missing=${counts.missing} mismatch=${counts.mismatch}`);
      }
    }

    const elapsed = nowMs() - started;
    const out = {
      instanceId, dataDir, db: dbPath, generatedAt: new Date().toISOString(),
      counts: { ...counts, total: records.length },
      ownerCounts: { ...ownerCounts, total: records.filter((r) => r.source === instanceId).length },
      replicaCounts: { ...replicaCounts, total: records.filter((r) => r.source !== instanceId).length },
      bytesHashed, elapsedMs: elapsed, nonHeld, records: results,
    };
    fs.writeFileSync(inputPath(opts.out), JSON.stringify(out, null, 2));
    log(`[check] ${instanceId}: total=${records.length} exact=${counts.exact} superset=${counts.superset} mismatch=${counts.mismatch} missing=${counts.missing} error=${counts.error}`);
    log(`[check] owner=${JSON.stringify(ownerCounts)} replica=${JSON.stringify(replicaCounts)}`);
    log(`[check] hashed ${(bytesHashed / (1 << 30)).toFixed(2)} GiB in ${(elapsed / 1000).toFixed(1)}s; ${nonHeld.length} non-held sessions -> ${inputPath(opts.out)}`);
    return out;
  } finally {
    for (const d of extraDbs) d.close();
    coreDb.close();
  }
}

// ---------------------------------------------------------------------------------------------
// merge

function merge(opts) {
  const results = opts.results.map((p) => JSON.parse(fs.readFileSync(inputPath(p), 'utf8')));
  const bytesBySession = new Map();
  const totals = new Set();
  const kept = new Set();
  for (const result of results) {
    for (const rec of result.records || []) {
      totals.add(rec.sessionId);
      const bytes = Math.max(0, Number(rec.bytes) || 0);
      if (!bytesBySession.has(rec.sessionId) || bytesBySession.get(rec.sessionId) < bytes) bytesBySession.set(rec.sessionId, bytes);
      if (NON_HELD.has(String(rec.status))) kept.add(rec.sessionId);
    }
  }
  const keptIds = [...kept].sort();
  fs.writeFileSync(inputPath(opts.out), keptIds.length ? `${keptIds.join('\n')}\n` : '');
  let keptBytes = 0;
  for (const id of keptIds) keptBytes += bytesBySession.get(id) || 0;
  const inlineCost = Math.ceil((keptBytes * 4) / 3); // base64 inline cost of the kept chunks
  log(`[merge] results=${results.length} totalSessions=${totals.size} keptInline=${keptIds.length}`);
  log(`[merge] kept bytes=${keptBytes} -> inline base64 ~${inlineCost} B (${(inlineCost / (1 << 30)).toFixed(2)} GiB) -> ${inputPath(opts.out)}`);
  return { total: totals.size, kept: keptIds.length, keptBytes, inlineCost };
}

// ---------------------------------------------------------------------------------------------
// The read-only leftover listing, exposed here so the owner has a command
// to run. `<data>/sync-inbox/*.part` files are the partial files of the RETIRED machine-to-machine
// transcript copy; nothing in CTM deletes them (deliberately: never delete a landed transcript
// file or a .part), so this prints them (path + bytes) and NOTHING ELSE — no unlink, no database.

function parts(opts) {
  const dir = String(opts['data-dir'] || '').trim() || getDataDir();
  const files = syncTranscriptFile.listSyncInboxPartialFiles(dir);
  const total = files.reduce((sum, file) => sum + file.bytes, 0);
  log(`[parts] ${files.length} partial file(s) under ${path.join(dir, 'sync-inbox')} (${total} bytes)`);
  for (const file of files) log(`[parts] ${file.path}  ${file.bytes} bytes`);
  if (files.length) log('[parts] these are leftovers of a retired transcript copy; CTM never deletes them — remove them by hand once no transfer is in flight');
  return { dir, count: files.length, bytes: total, files };
}

// ---------------------------------------------------------------------------------------------

async function main(argv) {
  const cmd = argv[0];
  if (cmd === 'manifest') {
    const opts = parseArgs(argv.slice(1), { required: ['db', 'out'] });
    return manifest(opts);
  }
  if (cmd === 'check') {
    const opts = parseArgs(argv.slice(1), { required: ['manifest', 'instance-id', 'out'] });
    return check(opts);
  }
  if (cmd === 'merge') {
    const opts = parseArgs(argv.slice(1), { required: ['results', 'out'], multi: new Set(['results']) });
    return merge(opts);
  }
  if (cmd === 'parts') {
    return parts(parseArgs(argv.slice(1), {}));
  }
  throw new Error('usage: core-db-shrink-coverage.js <manifest|check|merge|parts> ...');
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`core-db-shrink-coverage: ${error && error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { recordFromPrefix, main };

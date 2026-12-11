#!/usr/bin/env node
'use strict';

// Live-data migration guard: reconcile a phantom brain db that a
// mis-attributed migration created off to the side. This script
// NEVER writes the phantom, NEVER deletes anything, and NEVER opens the
// served brain directly — it opens the phantom READ-ONLY via a raw
// better-sqlite3 handle (not brain.js, which would assume ownership of the db).
//
// Removed the FILE lane: it POSTed one
// `memda_source_ingest` per distinct (source, metadata.sourceFile) group to the
// daemon, but that MCP tool is gone and its three session-ingest adapters
// (claude-code-jsonl, codex-jsonl, memda-jsonl) already returned
// CODING_SESSION_INGEST_RETIRED. Rows the file lane used to handle are now
// counted as `unimportable` with reason `session-ingest-retired`: they stay in
// the phantom (never dropped), and their presence blocks the rename below.
// `content`/`content_raw` are never selected or printed (ids, sources, paths,
// counts only).
//
// Usage:
//   node scripts/reconcile-phantom-brain.js --phantom <db> [--served-dir <dir>] [--apply]
//
// Without --apply: prints {mode:'dry-run', counts, journal} and writes nothing.
// With --apply: imports the JOURNAL lane (below) and renames the phantom (and
// any -wal/-shm siblings) to memda-brain.phantom-<YYYYMMDD>.db beside it only
// when every journal marker was consumed AND no memory is file-lane
// unimportable. Anything left behind leaves the phantom exactly where it was.
//
// The JOURNAL lane imports `source='memda-coding' / memory_type='coding_journal'`
// rows (which have no re-ingestable metadata.sourceFile) by writing standard
// journal-retry `entry` markers (packages/agent/coding/session-journal.js
// writeJournalRetryMarker's exact envelope) into the SERVED brain's
// `journal-retry/` dir and replaying them through the existing
// replayJournalRetryMarkers path — the same one-shot owner-grant child
// (workers/coding-journal-writer-child.js) the Stop hook uses today.
// `--served-dir <dir>` lets tests point the journal lane at a throwaway
// served-brain dir; production omits it and the script resolves the SERVED
// brain via lib/live-data-role-guard.js resolveServedBrainDbPath({ env:
// process.env }) — it NEVER falls back to ~/.memda/data. When there are
// journal rows to import and no brain is served, --apply refuses (code
// MEMDA_NO_SERVED_BRAIN) BEFORE writing anything.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');
const { MAX_SERIALIZED_ENTRY_BYTES } = require('../coding/session-journal');
const { resolveServedBrainDbPath, BRAIN_DB_FILENAME } = require('../lib/live-data-role-guard');

// The three session-ingest adapters that write memories with a
// metadata.sourceFile the retired file lane used to re-read
// (packages/agent/sources/{claude-code-jsonl,codex-jsonl,memda-jsonl}.js). Any other
// source (e.g. 'slack') was never re-ingestable and is left alone too.
const SESSION_ADAPTERS = new Set(['claude-code-jsonl', 'codex-jsonl', 'memda-jsonl']);

// Why a row cannot be imported by this script. `session-ingest-retired` is the
// file-lane case: re-ingestable metadata, no import path left.
const UNIMPORTABLE_REASON = Object.freeze({
  SESSION_INGEST_RETIRED: 'session-ingest-retired',
  SOURCE_FILE_MISSING: 'source-file-missing',
  UNSUPPORTED_SOURCE: 'unsupported-source',
});

function parseArgs(argv) {
  const opts = { phantom: null, servedDir: null, apply: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--phantom') opts.phantom = argv[++i];
    else if (arg === '--served-dir') opts.servedDir = argv[++i];
    else if (arg === '--apply') opts.apply = true;
  }
  return opts;
}

function openPhantomReadOnly(dbPath) {
  return new Database(dbPath, { readonly: true, fileMustExist: true });
}

// Never selects content/content_raw.
function readPhantomMemories(db) {
  return db.prepare('SELECT id, source, source_id, memory_type, timestamp, metadata FROM memories').all();
}

function parseMetadata(raw) {
  if (!raw) return {};
  try {
    return JSON.parse(raw) || {};
  } catch {
    return {};
  }
}

// Classifies rows into the journal lane and the unimportable buckets. Returns
// counts (total/journal/unimportable/perSource/unimportableByReason) plus
// journalIds (rows with source='memda-coding' && memory_type='coding_journal',
// ordered by timestamp asc then id — the journal lane's import order) — no
// content anywhere.
//
// A session-adapter row whose metadata.sourceFile still exists is
// `session-ingest-retired` (the deleted file lane's case); a session-adapter row
// with no readable file is `source-file-missing`; anything else was never
// re-ingestable (`unsupported-source`).
function classifyMemories(rows) {
  const perSource = {};
  const journalRows = [];
  const unimportableByReason = {
    [UNIMPORTABLE_REASON.SESSION_INGEST_RETIRED]: 0,
    [UNIMPORTABLE_REASON.SOURCE_FILE_MISSING]: 0,
    [UNIMPORTABLE_REASON.UNSUPPORTED_SOURCE]: 0,
  };
  let unimportable = 0;

  for (const row of rows) {
    perSource[row.source] = (perSource[row.source] || 0) + 1;
    const metadata = parseMetadata(row.metadata);
    const sourceFile = metadata.sourceFile;
    const isSessionAdapter = SESSION_ADAPTERS.has(row.source);
    const fileExists = Boolean(sourceFile) && fs.existsSync(sourceFile);
    const isJournal = row.source === 'memda-coding' && row.memory_type === 'coding_journal';

    if (isJournal) {
      journalRows.push(row);
      continue;
    }
    unimportable += 1;
    if (isSessionAdapter && fileExists) {
      unimportableByReason[UNIMPORTABLE_REASON.SESSION_INGEST_RETIRED] += 1;
    } else if (isSessionAdapter) {
      unimportableByReason[UNIMPORTABLE_REASON.SOURCE_FILE_MISSING] += 1;
    } else {
      unimportableByReason[UNIMPORTABLE_REASON.UNSUPPORTED_SOURCE] += 1;
    }
  }

  journalRows.sort((a, b) => {
    const ta = String(a.timestamp || '');
    const tb = String(b.timestamp || '');
    if (ta !== tb) return ta < tb ? -1 : 1;
    return String(a.id).localeCompare(String(b.id));
  });

  return {
    counts: {
      total: rows.length,
      journal: journalRows.length,
      unimportable,
      unimportableByReason,
      perSource,
    },
    journalIds: journalRows.map((row) => row.id),
  };
}

// The full row shape persistBuiltJournalEntry/brain.insertMemory expect —
// exactly buildJournalEntry's output shape (packages/agent/coding/session-journal.js)
// minus id/ingested_at. Never selects/logs the row's content elsewhere.
const JOURNAL_ENTRY_COLUMNS = [
  'source', 'source_id', 'source_channel', 'memory_type', 'direction', 'participants',
  'subject', 'content', 'content_raw', 'metadata', 'importance', 'timestamp', 'trigger_hint',
];

function readFullJournalRow(db, id) {
  const row = db.prepare(`SELECT ${JOURNAL_ENTRY_COLUMNS.join(', ')} FROM memories WHERE id = ?`).get(id);
  if (!row) return null;
  const entry = {};
  for (const key of JOURNAL_ENTRY_COLUMNS) {
    if (row[key] !== null && row[key] !== undefined) entry[key] = row[key];
  }
  return entry;
}

// Reads the full row for each journal id (in the classification's import
// order) and buckets it into either `toWrite` (marker-ready entry) or
// `tooLarge` (skipped, no marker) using the exact bound
// writeJournalRetryMarker enforces. Shared by the dry run (to predict
// tooLarge) and --apply (to actually write), so the dry run's prediction can
// never drift from what apply does.
function planJournalMarkers(db, journalIds) {
  const toWrite = [];
  let tooLarge = 0;
  for (const id of journalIds) {
    const entry = readFullJournalRow(db, id);
    if (!entry) continue;
    const bytes = Buffer.byteLength(JSON.stringify(entry), 'utf8');
    if (bytes > MAX_SERIALIZED_ENTRY_BYTES) {
      tooLarge += 1;
      continue;
    }
    toWrite.push(entry);
  }
  return { toWrite, tooLarge };
}

// Resolves the served brain's directory: an explicit --served-dir wins
// (tests); otherwise resolveServedBrainDbPath({ env }) — explicit dbPath >
// MEMDA_DATA_DIR > live-data-with-instance-id.json > null. Never touches
// ~/.memda/data.
function resolveServedDir(servedDirOpt, env) {
  if (servedDirOpt) return path.resolve(servedDirOpt);
  const { dbPath } = resolveServedBrainDbPath({ env });
  return dbPath ? path.dirname(dbPath) : null;
}

// Mirrors writeJournalRetryMarker's exact envelope and write discipline
// (dir mode 0o700, write .tmp then rename) without reusing that function
// directly — it resolves its own dir via journalRetryDir(options.env), which
// this script must not rely on since it needs an explicit servedDir for
// tests. Monotonic filenames (base + index) keep insertion order == the
// journal lane's timestamp-then-id order under the replay's lexical sort.
function writeJournalMarker(markerDir, entry, filenameSeq) {
  fs.mkdirSync(markerDir, { recursive: true, mode: 0o700 });
  const marker = {
    version: 1,
    retryable: true,
    kind: 'entry',
    createdAt: new Date().toISOString(),
    error: {
      code: 'MEMDA_PHANTOM_BRAIN_RECONCILE',
      message: 'imported from the phantom brain by reconcile-phantom-brain.js',
    },
    entry,
  };
  const markerPath = path.join(markerDir, `${filenameSeq}-${process.pid}-${crypto.randomUUID()}.json`);
  const tempPath = `${markerPath}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(marker), { mode: 0o600 });
  fs.renameSync(tempPath, markerPath);
  return markerPath;
}

// Writes one marker per plan.toWrite entry, then replays the marker dir via
// replayJournalRetryMarkers (or the injected `replay`, for tests) in a bounded
// loop: stop when a pass leaves nothing remaining, or when a pass replayed
// nothing (a wedged marker must not spin forever). Accumulates
// replayed/failed across passes; `remaining` is the last pass's count.
async function writeJournalMarkers({ servedDir, plan, env, replay }) {
  const markerDir = path.join(servedDir, 'journal-retry');
  const written = plan.toWrite.length;
  let replayed = 0;
  let failed = 0;
  let remaining = 0;

  if (written > 0) {
    const base = Date.now();
    plan.toWrite.forEach((entry, index) => writeJournalMarker(markerDir, entry, base + index));

    const doReplay = replay || require('../coding/session-journal').replayJournalRetryMarkers;
    const dbPath = path.join(servedDir, BRAIN_DB_FILENAME);
    for (;;) {
      const pass = await doReplay({ backstopDir: markerDir, env, dbPath, limit: 500 });
      replayed += pass.replayed || 0;
      failed += pass.failed || 0;
      remaining = pass.remaining || 0;
      if (remaining === 0 || !pass.replayed) break;
    }
  }

  return { markerDir, written, tooLarge: plan.tooLarge, replayed, failed, remaining };
}

// Rename only — never delete. Renames -wal/-shm siblings too, if present.
function renamePhantom(phantomPath) {
  const dir = path.dirname(phantomPath);
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const target = path.join(dir, `memda-brain.phantom-${stamp}.db`);
  fs.renameSync(phantomPath, target);
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${phantomPath}${suffix}`;
    if (fs.existsSync(sidecar)) fs.renameSync(sidecar, `${target}${suffix}`);
  }
  return target;
}

async function run(argv, { stdout = process.stdout, env = process.env, replay } = {}) {
  const opts = parseArgs(argv);
  if (!opts.phantom) throw new Error('--phantom <db> is required');

  const db = openPhantomReadOnly(opts.phantom);
  let classification;
  let journalPlan;
  try {
    classification = classifyMemories(readPhantomMemories(db));
    journalPlan = planJournalMarkers(db, classification.journalIds);
  } finally {
    db.close();
  }

  const servedDir = resolveServedDir(opts.servedDir, env);
  const markerDir = servedDir ? path.join(servedDir, 'journal-retry') : null;
  // The file lane is gone, so a row it used to re-ingest can never be
  // imported — it blocks the rename instead of being dropped with the phantom.
  const fileLaneMemories = classification.counts.unimportableByReason[UNIMPORTABLE_REASON.SESSION_INGEST_RETIRED];
  const renameBlocked = fileLaneMemories > 0;

  if (!opts.apply) {
    const result = {
      mode: 'dry-run',
      counts: classification.counts,
      renameBlocked,
      journal: { markerDir, tooLarge: journalPlan.tooLarge },
    };
    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return result;
  }

  // Fail fast, before anything else runs, whenever there are journal rows to
  // import and no brain is actually served — never silently skip the journal
  // lane and never write anything.
  if (classification.counts.journal > 0 && !servedDir) {
    throw Object.assign(
      new Error('no served brain: refusing to write journal-retry markers'),
      { code: 'MEMDA_NO_SERVED_BRAIN' },
    );
  }

  let journal = { markerDir, written: 0, tooLarge: journalPlan.tooLarge, replayed: 0, failed: 0, remaining: 0 };
  if (classification.counts.journal > 0) {
    journal = await writeJournalMarkers({ servedDir, plan: journalPlan, env, replay });
  }

  const result = { mode: 'apply', counts: classification.counts, renameBlocked, journal, renamed: null };
  // Rename when every marker was consumed (`remaining === 0`), not when no pass
  // ever failed: `journal.failed` accumulates transient dispatch failures
  // (SQLITE_BUSY against the live brain while the daemon writes) that a later
  // pass retried to success. A run can end every row imported, yet the phantom
  // stayed unrenamed.
  // There is a second condition too: with file-lane memories unimportable, renaming would
  // silently strand them, so the phantom stays (they are reported in
  // counts.unimportableByReason['session-ingest-retired']).
  if (journal.remaining === 0 && !renameBlocked) {
    result.renamed = renamePhantom(opts.phantom);
  }
  stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return result;
}

async function main() {
  await run(process.argv.slice(2));
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`[reconcile-phantom-brain] ${err.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  parseArgs,
  UNIMPORTABLE_REASON,
  openPhantomReadOnly,
  readPhantomMemories,
  classifyMemories,
  readFullJournalRow,
  planJournalMarkers,
  resolveServedDir,
  writeJournalMarkers,
  renamePhantom,
  run,
  main,
};

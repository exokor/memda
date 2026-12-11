'use strict';

// BACKFILL job. ONE load of the
// whole local corpus, and again after a PARSER_VERSION bump. It is NOT the LIVE lane:
//
//   * Trigger  -- it runs only from a run row (usage_backfill_runs): auto-created on
//     first worker boot when no done run exists for the current PARSER_VERSION, or
//     by an explicit request. Never periodic.
//   * File set -- the full corpus, snapshotted into the queue once, newest first.
//   * Commits  -- bounded per-step byte budgets, one ingest slice per commit.
//   * Pacing   -- it ALWAYS yields to LIVE and pauses entirely while main reports
//     shedding:true.
//   * Resume   -- run and queue rows survive a restart, so a killed run resumes.
//   * Scope    -- it touches usage.db only; it never opens any other database.
//
// This module runs only inside workers/usage-ledger-worker.js. Transcript bytes are
// read through lib/transcript-source.js (tools/transcript-open-lint.js). It has no fs of
// its own (bin/main-thread-lint.js): the directory walk's `listDir` and `realpath` are
// injected by the worker entrypoint, like the LIVE lane's `listDir`.

const path = require('node:path');

const { statTranscriptSync } = require('../transcript-source');
const { claudeFileIdentity } = require('./claude-parse');
const { DSH_USAGE_DIR_NAME } = require('./dsh-parse');

const CODEX_ROLLOUT_RE = /^rollout-.*\.jsonl$/;
const CLAUDE_TRANSCRIPT_RE = /\.jsonl(\.bak)?$/i;
const DSH_USAGE_FILE_RE = /\.jsonl$/i;
// Directories that hold no usage facts (memory notes, tool results).
const SKIP_DIR_NAMES = new Set(['memory', 'tool-results']);

const DEFAULT_STEP_BYTES = 64 * 1024 * 1024;
const DEFAULT_CHECKPOINT_EVERY_CALLS = 50000;
// The most corpus path + stat records `ensureRun` holds at once before they
// are appended to the run's queue through the store's own paged API (`createRunShell` /
// `appendRunPage` / `finishRunInsert`); nothing keys on the global mtime order (`nextQueued`
// orders by `ord`, the insertion order), so each page is sorted newest-first only to keep the
// processing order sensible, not to preserve a corpus-wide order.
const CORPUS_PAGE_FILES = 5000;
// The queue is filled one page at a time, so the run row exists while the walk is still going.
// Until the walk finishes the run carries this marker, which is the same `scan incomplete:`
// prefix `step()` already reads to retire a run as failed: a worker that aborts mid-insert
// leaves a run the next boot re-scans instead of one that looks like a complete corpus.
const CORPUS_INSERT_INCOMPLETE = 'scan incomplete: corpus insert in progress';

// Recursive directory walk over the injected `listDir(dir) -> [{name, isFile,
// isDirectory}]`, which returns [] for a missing or unreadable directory. A generator so
// `ensureRun` can stat and insert the corpus in bounded pages instead of
// materialising the whole path list first.
function* walkFilesGen(listDir, dir, onError = (_path, error) => { throw error; }) {
  let entries;
  try { entries = listDir(dir); } catch (err) { onError(dir, err); return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory) {
      if (SKIP_DIR_NAMES.has(entry.name)) continue;
      yield* walkFilesGen(listDir, full, onError);
    } else if (entry.isFile) {
      yield full;
    }
  }
}

// Every *.jsonl / *.jsonl.bak a Claude transcript identity accepts, including
// <sid>/subagents/agent-*.jsonl and <sid>/subagents/workflows/*/agent-*.jsonl.
function* claudeCorpusFilesGen(root, { listDir, onError }) {
  if (!root) return;
  for (const file of walkFilesGen(listDir, root, onError)) {
    if (!CLAUDE_TRANSCRIPT_RE.test(file)) continue;
    if (!claudeFileIdentity(file)) continue;
    yield file;
  }
}

function claudeCorpusFiles(root, fsOps) {
  return [...claudeCorpusFilesGen(root, fsOps)];
}

// Every rollout-*.jsonl under the realpath of the Codex sessions root (a symlink in
// production).
function* codexCorpusFilesGen(root, { listDir, realpath, onError = (_path, error) => { throw error; } }) {
  if (!root) return;
  let real;
  try { real = realpath(root); } catch (err) { onError(root, err); return; }
  if (!real) return;
  for (const file of walkFilesGen(listDir, real, onError)) {
    if (CODEX_ROLLOUT_RE.test(path.basename(file))) yield file;
  }
}

function codexCorpusFiles(root, fsOps) {
  return [...codexCorpusFilesGen(root, fsOps)];
}

// Every `*.jsonl` directly under the dsh usage directory. FLAT on purpose: the directory
// holds one file per CTM session, named by the session id, and nothing else -- no project nesting, no
// `subagents/` tree, no `workflows/`. A missing directory is normal (no dsh session has been routed
// through the proxy yet).
function* dshCorpusFilesGen(root, { listDir, onError = (_path, error) => { throw error; } }) {
  if (!root) return;
  let entries;
  try { entries = listDir(root); } catch (err) { onError(root, err); return; }
  for (const entry of entries) {
    if (!entry || !entry.isFile) continue;
    if (!DSH_USAGE_FILE_RE.test(entry.name)) continue;
    yield path.join(root, entry.name);
  }
}

function dshCorpusFiles(root, fsOps) {
  return [...dshCorpusFilesGen(root, fsOps)];
}

// The three corpus sources in listCorpusFiles' order, streamed so a caller can page the stat
// and the insert instead of holding every path in memory.
function* corpusFilePaths({ claudeProjectsDir, codexSessionsDir, dshUsageDir } = {}, fsOps) {
  yield* claudeCorpusFilesGen(claudeProjectsDir, fsOps);
  yield* codexCorpusFilesGen(codexSessionsDir, fsOps);
  yield* dshCorpusFilesGen(dshUsageDir, fsOps);
}

/**
 * The whole local corpus, newest first.
 *
 * @param {{claudeProjectsDir?: string, codexSessionsDir?: string, dshUsageDir?: string}} roots
 *   `dshUsageDir` is `<dataDir>/dsh-usage`; `createBackfill` derives it from the ledger's own
 *   database file when the caller does not name it.
 * @param {{listDir: (dir: string) => Array<{name: string, isFile: boolean, isDirectory: boolean}>,
 *          realpath: (p: string) => string|null}} fsOps
 * @returns {Array<{path: string, size: number, mtimeMs: number}>}
 */
function listCorpusFiles({ claudeProjectsDir, codexSessionsDir, dshUsageDir } = {}, fsOps) {
  const paths = [
    ...claudeCorpusFiles(claudeProjectsDir, fsOps),
    ...codexCorpusFiles(codexSessionsDir, fsOps),
    ...dshCorpusFiles(dshUsageDir, fsOps),
  ];
  const out = [];
  for (const filePath of paths) {
    try {
      const st = (fsOps.statTranscript || statTranscriptSync)(filePath);
      if (st.state === 'missing') continue; // expected: raced a concurrent retention move
      out.push({ path: filePath, size: st.size, mtimeMs: st.mtimeMs });
    } catch (err) { if (fsOps.onError) fsOps.onError(filePath, err); else throw err; }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

// The paged insert is the store's own API -- `createRunShell` (open the run
// with an empty queue and the incomplete marker), `appendRunPage` (one bounded page plus its
// totals), `finishRunInsert` (clear the marker) -- all in
// lib/usage-ledger/store/parts/02-open-usage.js. This file holds no statement and issues no
// SQL (main-write-owner-migration.test.js: 'all production owner mutations and SQL writes stay
// in owner-safe zones').
function storeSupportsPaging(store) {
  return !!store
    && typeof store.createRunShell === 'function'
    && typeof store.appendRunPage === 'function'
    && typeof store.finishRunInsert === 'function';
}

/**
 * @param {{store: object, ingestor: object, roots: {claudeProjectsDir?: string, codexSessionsDir?: string},
 *          parserVersion: number, isShedding?: () => boolean, isLiveClaimed?: (path: string) => boolean,
 *          stepBytes?: number, checkpointEveryCalls?: number, now?: () => number}} options
 */
function createBackfill({
  store,
  ingestor,
  roots,
  dshUsageDir = null,
  parserVersion,
  isShedding = () => false,
  isLiveClaimed = () => false,
  listDir,
  realpath,
  statTranscript = statTranscriptSync,
  stepBytes = DEFAULT_STEP_BYTES,
  checkpointEveryCalls = DEFAULT_CHECKPOINT_EVERY_CALLS,
  corpusPageFiles = CORPUS_PAGE_FILES,
  now = Date.now,
} = {}) {
  const STEP = Math.max(1, Math.floor(Number(stepBytes) || DEFAULT_STEP_BYTES));
  const CHECKPOINT_EVERY = Math.max(1, Math.floor(Number(checkpointEveryCalls) || DEFAULT_CHECKPOINT_EVERY_CALLS));
  const PAGE_FILES = Math.max(1, Math.floor(Number(corpusPageFiles) || CORPUS_PAGE_FILES));
  // The dsh corpus root. The Claude/Codex roots are HOME-derived and handed in by the worker;
  // dsh's is NOT (it lives under the CTM data dir), and the ledger's own database file is the one
  // thing in this process that already names that directory -- `<dataDir>/usage.db`. Deriving it here
  // keeps the worker entrypoint free of a second path source, and a caller that knows better (a test)
  // can still pass `dshUsageDir` explicitly.
  const DSH_USAGE_DIR = dshUsageDir
    || (store && store.db && typeof store.db.name === 'string' && store.db.name !== ''
      ? path.join(path.dirname(store.db.name), DSH_USAGE_DIR_NAME)
      : null);
  let callsSinceCheckpoint = 0;
  let lastError = null;
  // Calls upserted so far for a file that takes several steps, so the queue row is
  // credited with the whole file's calls, not only its last slice.
  const callsByPath = new Map();

  // Walk the corpus in bounded pages and append each page through the store's paged API. A
  // store that does not implement it (a hand-rolled stub in a test) falls back to the one
  // whole-list createRun it already understands.
  function insertCorpusPages(reason, fsOps) {
    if (!storeSupportsPaging(store)) {
      const files = listCorpusFiles({ ...(roots || {}), dshUsageDir: DSH_USAGE_DIR }, fsOps).map((f) => ({ path: f.path, size: f.size }));
      return store.createRun({ parserVersion, reason, files });
    }
    const runId = store.createRunShell({ parserVersion, reason, error: CORPUS_INSERT_INCOMPLETE });
    let ord = 0;
    let pages = 0;
    let page = [];
    const flush = () => {
      if (!page.length) return;
      page.sort((a, b) => b.mtimeMs - a.mtimeMs);
      ord += store.appendRunPage(runId, page.map((entry) => ({ path: entry.path, size: entry.size })));
      pages += 1;
      page = [];
    };
    for (const filePath of corpusFilePaths({ ...(roots || {}), dshUsageDir: DSH_USAGE_DIR }, fsOps)) {
      let st;
      try { st = fsOps.statTranscript(filePath); } catch (err) { fsOps.onError(filePath, err); continue; }
      if (st.state === 'missing') continue; // expected: raced a concurrent retention move
      page.push({ path: filePath, size: st.size, mtimeMs: st.mtimeMs });
      if (page.length >= PAGE_FILES) flush();
    }
    flush();
    store.finishRunInsert(runId);
    console.warn(`[usage-ledger] backfill corpus inserted pages=${pages} files=${ord}`);
    return runId;
  }

  // The id of the run this worker should work on, or null when there is nothing to do.
  // Never starts two runs: an active run always wins.
  function ensureRun(reason, { force = false } = {}) {
    const active = store.activeRun();
    if (active) return active.run_id;
    if (!force) {
      const last = store.lastRun(parserVersion);
      if (last && last.status === 'done') return null;
    }
    const scanErrors = [];
    const onError = (sourcePath, err) => {
      const message = String(err.message || err).slice(0, 300);
      lastError = { path: sourcePath, message, at: now() };
      if (scanErrors.length < 20) scanErrors.push(message);
    };
    const runId = insertCorpusPages(reason, { listDir, realpath, onError, statTranscript });
    if (scanErrors.length) store.setRunStatus(runId, 'queued', { error: `scan incomplete: ${scanErrors.join('; ')}`.slice(0, 500) });
    return runId;
  }

  // At most ONE bounded unit of work. Returns true while more backfill work remains.
  function step() {
    const run = store.activeRun();
    if (!run) return false;
    if (isShedding()) {
      if (run.status === 'running') store.setRunStatus(run.run_id, 'paused', { error: run.error });
      return false;
    }
    if (run.status !== 'running') store.setRunStatus(run.run_id, 'running', { error: run.error });

    const [next] = store.nextQueued(run.run_id, 1);
    if (!next) {
      // Complete the run, carrying forward any per-file error already recorded so a
      // finished run still shows which file failed (the test asserts `error`).
      store.setRunStatus(run.run_id, String(run.error || '').startsWith('scan incomplete:') ? 'failed' : 'done', { error: run.error || null });
      store.walCheckpointPassive();
      return false;
    }

    // A file in the live set is claimed by LIVE; skipping it keeps one writer per file.
    if (isLiveClaimed(next.source_path)) {
      store.markQueued(run.run_id, next.ord, { bytes: 0, calls: 0 });
      return true;
    }

    let st;
    try { st = statTranscript(next.source_path); } catch (err) {
      const message = String(err.message || err).slice(0, 300);
      lastError = { path: next.source_path, message, at: now() };
      store.setRunStatus(run.run_id, 'running', { error: `scan incomplete: ${message}` });
      store.markQueued(run.run_id, next.ord, { bytes: 0, calls: 0 });
      return true;
    }
    const row = store.getFile(next.source_path);
    // Already current: a re-run over an unchanged corpus is nearly free.
    if (row && row.status === 'current' && row.parser_version === parserVersion
        && row.size_seen === st.size && row.mtime_ms === Math.round(st.mtimeMs) && row.read_offset === st.size) {
      store.markQueued(run.run_id, next.ord, { bytes: st.size, calls: 0 });
      return true;
    }
    if (st.state === 'missing') {
      store.markQueued(run.run_id, next.ord, { bytes: 0, calls: 0 });
      return true;
    }

    let res;
    try {
      res = ingestor.ingestFile(next.source_path, { maxBytes: STEP });
    } catch (err) {
      // REPORT: one bad file can never stall the run.
      const message = String((err && err.message) || err).slice(0, 500);
      lastError = { path: next.source_path, message, at: now() };
      store.setRunStatus(run.run_id, 'running', { error: String(run.error || '').startsWith('scan incomplete:') ? run.error : message });
      store.markQueued(run.run_id, next.ord, { bytes: 0, calls: 0 });
      return true;
    }

    const fileCalls = (callsByPath.get(next.source_path) || 0) + res.calls;
    callsSinceCheckpoint += res.calls;
    if (callsSinceCheckpoint >= CHECKPOINT_EVERY) {
      store.walCheckpointPassive();
      callsSinceCheckpoint = 0;
    }
    // Not done: leave the file queued so the next step() resumes from its checkpoint.
    if (res.done) {
      callsByPath.delete(next.source_path);
      store.markQueued(run.run_id, next.ord, { bytes: st.size, calls: fileCalls });
    } else {
      callsByPath.set(next.source_path, fileCalls);
    }
    return true;
  }

  // The run to report on (the active one, else the newest for this parser version).
  function status() {
    const run = store.activeRun() || store.lastRun(parserVersion);
    if (!run) return null;
    return {
      runId: run.run_id,
      status: run.status,
      reason: run.reason,
      filesDone: run.files_done,
      filesTotal: run.files_total,
      bytesDone: run.bytes_done,
      bytesTotal: run.bytes_total,
      callsUpserted: run.calls_upserted,
      startedAt: run.started_at,
      finishedAt: run.finished_at,
      error: run.error,
    };
  }

  // The newest ingest failure (REPORT sink for step()'s catch).
  function lastFailure() {
    return lastError;
  }

  return { ensureRun, step, status, lastFailure };
}

module.exports = { listCorpusFiles, dshCorpusFiles, corpusFilePaths, CORPUS_PAGE_FILES, createBackfill };

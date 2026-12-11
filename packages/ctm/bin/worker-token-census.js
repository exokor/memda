#!/usr/bin/env node
'use strict';

// the read-only WORKER TOKEN CENSUS. It
// answers, for one box and one time window, WHERE delegated workers' input tokens go:
//
// totals: calls, context tokens, cache-hit share, output, delegated-worker share.
// by harness: workers, calls, context tokens, mean context per call, first-call context
//        p10/p50/p90, compaction count.
// shape: calls-per-worker buckets, per-worker total tokens p50/p90/p99/max, workers over
//        30M and their token share, generation buckets 1 / 2-3 / 4+, terminal status, and calls
//        by context bucket.
// by generation: one row per generation index 1 / 2 / 3 / 4 / 5-9 / 10+ -- workers
//        reaching it, calls, context tokens and the RESUME START SIZE (the first call's context),
//        plus the two prefix-cache probes (the first call of a resumed generation vs everything
//        else). Generation boundaries come from the ledger's `usage_delegations` rows.
// (with --transcripts) carried char-calls per category per harness, plus compaction stats.
//
// The attribution covers Claude transcripts, Codex rollouts, Codex
// visible/real + pre-compaction context, and Claude compaction points.
// Its model: every conversation item (tool result, assistant output, attachment,
// message) is charged `chars x the number of model calls made after it`, resetting at each
// compaction -- exactly what the harness re-sends. The naive "tokens per tool result" count is
// rejected on purpose: a 5 kB read at call 3 of 300 costs 300x a 5 kB read at call 299.
//
// READ-ONLY. Both databases are opened with `{ readOnly: true }` and never written. Transcripts
// are read through lib/transcript-source.js (the ONE transcript reader), so a Codex rollout that
// was archived into a `.zst` sibling still resolves. The only file this tool may ever write is
// the optional `--json <file>`.
//
// AGGREGATES ONLY. Nothing here prints a message body, a tool argument, a file path, a session
// id, a uuid, a prompt preview or any other free text -- only counts, sums, percentiles and
// category labels. `usage_prompts.preview` is never selected (it is the one ledger column that
// can hold prompt text), and `agent_sessions.jsonl_path` is never used: for the Codex workers it
// points at a file with no assistant lines. Transcripts are reached through
// `usage_files.source_path`.
//
// usage:
//   node bin/worker-token-census.js [--since <ISO>] [--until <ISO>] [--data-dir <dir>]
//                                   [--model <id>|all] [--transcripts] [--json [<file>]]
//
// Exit codes: 0 on success; 2 when usage.db or core.db is missing (or the invocation is
// malformed).
//
// Entry point: `main(argv, io)` RETURNS the exit code and writes only through the injected `io`
// sinks (`{ stdout, stderr }`, defaulting to the real streams), so the unit tier can exercise the
// real CLI in process; `require.main === module` is the thin wrapper that sets `process.exitCode`.

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { DatabaseSync } = require('node:sqlite');

const { getDataDir } = require('../lib/data-dir');
const { createTranscriptReadStream } = require('../lib/transcript-source');
// the pinned per-harness window the alarm below compares against -- ONE source of truth
// (lib/worker-context-policy.js), so the census can never disagree with what the launch pins.
const { WORKER_CONTEXT_POLICY } = require('../lib/worker-context-policy');

const DAY_MS = 24 * 60 * 60 * 1000;
// A single conversation item this large is reported in the `items >20k` column, exactly as the
// reference scripts do (results_over / big).
const BIG_ITEM_CHARS = 20000;
// The worker share prints: a worker whose own window total exceeds this many tokens.
const BIG_WORKER_TOKENS = 30e6;
// Concurrency for the transcript pass. The files are 100 kB .. hundreds of MB and the pass is
// parse-bound, so a small fan-out is enough to keep the whole run quick
// without exhausting file descriptors.
const TRANSCRIPT_CONCURRENCY = 4;

class UsageError extends Error {}

function usage() {
  return [
    'usage: node bin/worker-token-census.js [--since <ISO>] [--until <ISO>] [--data-dir <dir>]',
    '                                      [--model <id>|all] [--transcripts] [--json [<file>]]',
    '  --since <ISO>      window start, inclusive (default: 7 days before --until)',
    '  --until <ISO>      window end, exclusive (default: now)',
    "  --data-dir <dir>   directory holding usage.db and core.db (default: the CTM data dir)",
    "  --model <id>|all   model filter (default: none -- every model in the window counts; 'all'",
    '                     is an explicit synonym for that, it is not a model id)',
    '  --transcripts      also read every worker transcript the ledger points at',
    '  --json [<file>]    emit one JSON object instead of markdown; with no <file> it goes to',
    '                     stdout (the only file this tool may write)',
    '',
    'Read-only; aggregates only (no message text, paths, session ids or tool arguments).',
  ].join('\n');
}

/* ------------------------------------------------------------------ *
 * argv / paths
 * ------------------------------------------------------------------ */

function parseArgs(argv, now = Date.now()) {
  const parsed = {
    // `model: null` = no filter (every model counts). There is deliberately NO hard-coded default
    // model here: this tool reports what the ledger recorded, it never decides a model
    // (tools/lint-model-roles.js). `--model all` normalises to the same null.
    since: null, until: null, dataDir: null, model: null, transcripts: false,
    json: null, help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { parsed.help = true; continue; }
    if (arg === '--transcripts') { parsed.transcripts = true; continue; }
    if (arg === '--json') {
      // `--json <file>` writes the document to that file; a bare `--json` sends it to stdout so
      // it can be piped without a temp file.
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) { parsed.json = true; continue; }
      parsed.json = value;
      i += 1;
      continue;
    }
    if (['--since', '--until', '--data-dir', '--model'].includes(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
      i += 1;
      if (arg === '--since') parsed.since = value;
      else if (arg === '--until') parsed.until = value;
      else if (arg === '--data-dir') parsed.dataDir = value;
      // `all` is the documented synonym for "no filter"; both spellings mean `model === null`.
      else parsed.model = value === 'all' ? null : value;
      continue;
    }
    throw new UsageError(`unknown option ${arg}`);
  }
  if (parsed.help) return parsed;
  if (parsed.until === null) parsed.until = new Date(now).toISOString();
  if (parsed.since === null) parsed.since = new Date(Date.parse(parsed.until) - 7 * DAY_MS).toISOString();
  for (const key of ['since', 'until']) {
    if (!Number.isFinite(Date.parse(parsed[key]))) throw new UsageError(`--${key} must be an ISO timestamp, got ${parsed[key]}`);
  }
  parsed.w0 = Date.parse(parsed.since);
  parsed.w1 = Date.parse(parsed.until);
  if (!(parsed.w0 < parsed.w1)) throw new UsageError('--since must be earlier than --until');
  if (parsed.model === '') throw new UsageError('--model needs a value');
  // The reference script filters Claude events by the DATE prefix of --since; keep that spelling so the
  // version of the same ledger reproduces the same transcript call counts.
  parsed.sinceDate = String(parsed.since).slice(0, 10);
  return parsed;
}

/** The one data directory this tool reads: `--data-dir`, else the CTM data dir. */
function resolveDataDir(dataDir) {
  return dataDir ? path.resolve(dataDir) : path.resolve(getDataDir());
}

function openReadOnlyDb(dbPath) {
  return new DatabaseSync(dbPath, { readOnly: true });
}

/* ------------------------------------------------------------------ *
 * small helpers
 * ------------------------------------------------------------------ */

function str(value) { return value === null || value === undefined ? '' : String(value); }
function num(value) { const parsed = Number(value); return Number.isFinite(parsed) ? parsed : 0; }
function parseJson(text) {
  try { return JSON.parse(text); } catch { return null; } /* expected: a column the census must tolerate being empty/garbage */
}
function mean(values) { return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null; }
function sortedNums(values) { return [...values].sort((a, b) => a - b); }
/** The reference scripts' percentile: the value at `floor(f * n)`, clamped into the array
 * (the reference scripts' `q`). Deliberately NOT the nearest-rank form
 * bin/delegation-outcome-census.js uses for its own tables -- is reproduced from the same
 * convention the doc's numbers came from.
 */
function q(sorted, f) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(f * sorted.length)))];
}
function round(value, digits) {
  return value === null || value === undefined ? null : Number(value.toFixed(digits));
}
/** Millions, one decimal (`chars (M)` in the reference tables). */
function mChars(value) { return Number((value / 1e6).toFixed(1)); }
/** Billions, two decimals (`carried (G char-calls)`). */
function gChars(value) { return Number((value / 1e9).toFixed(2)); }
/** A share in basis points of the total (0..1), or null when the total is 0. */
function share(value, total) { return total > 0 ? Number((value / total).toFixed(4)) : null; }

function hasTable(db, name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return false;
  try {
    return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  } catch {
    return false; /* expected: an unreadable/absent database file */
  }
}

function tableColumns(db, name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return new Set();
  try {
    return new Set(db.prepare(`PRAGMA table_info(${name})`).all().map((row) => String(row.name)));
  } catch {
    return new Set(); /* expected: an unreadable/absent database file */
  }
}

/* ------------------------------------------------------------------ *
 * the worker join (core.db)
 * ------------------------------------------------------------------ */

// Every worker_sessions column this census reads. `generation`, `terminal_status` and
// `launch_json` are all added by migrations, so a core.db predating one is read with NULL rather
// than failing.
const WORKER_COLUMNS = ['ctm_session_id', 'agent', 'model', 'generation', 'terminal_status', 'launch_json'];

/**
 * The authoritative delegated-worker set: `worker_sessions.ctm_session_id` -> its row, plus the
 * `agent_sessions.agent_session_id -> ctm_session_id` map that turns a ledger provider session id
 * into a CTM session (and so into a worker). This is the join the worker index needs.
 */
function readWorkerIndex(coreDb) {
  const workers = new Map();
  if (hasTable(coreDb, 'worker_sessions')) {
    const cols = tableColumns(coreDb, 'worker_sessions');
    const select = WORKER_COLUMNS.map((name) => (cols.has(name) ? name : `NULL AS ${name}`)).join(', ');
    for (const row of coreDb.prepare(`SELECT ${select} FROM worker_sessions`).iterate()) {
      const ctmSessionId = str(row.ctm_session_id);
      if (!ctmSessionId) continue;
      const launch = parseJson(row.launch_json) || {};
      workers.set(ctmSessionId, {
        ctmSessionId,
        agent: str(row.agent) || 'unknown',
        model: str(row.model),
        generation: Math.max(1, num(row.generation) || 1),
        terminalStatus: str(row.terminal_status),
        profile: str(launch.workerProfile),
      });
    }
  }
  const sessionToCtm = new Map();
  if (hasTable(coreDb, 'agent_sessions')) {
    const cols = tableColumns(coreDb, 'agent_sessions');
    const ctmExpr = cols.has('ctm_session_id') ? 'ctm_session_id' : 'NULL';
    for (const row of coreDb.prepare(`SELECT agent_session_id, ${ctmExpr} AS ctm_session_id FROM agent_sessions`).iterate()) {
      const providerSessionId = str(row.agent_session_id);
      const ctmSessionId = str(row.ctm_session_id);
      if (providerSessionId && ctmSessionId) sessionToCtm.set(providerSessionId, ctmSessionId);
    }
  }
  return { workers, sessionToCtm };
}

/* ------------------------------------------------------------------ *
 * the ledger pass
 * ------------------------------------------------------------------ */

/** Context per call = input + cache_read + cache_write_5m + cache_write_1h. */
function contextOf(row) {
  return num(row.input) + num(row.cache_read) + num(row.cache_write_5m) + num(row.cache_write_1h);
}

/** Every usage_calls row of the window (model filter applied when one was asked for), plus the
 * worker join and the two per-session/per-worker rollups and read. No `--model` (or the
 * explicit `all`) means every model in the window is counted.
 */
function readCalls(usageDb, args, index) {
  const calls = [];
  const totals = { calls: 0, context: 0, cacheRead: 0, output: 0 };
  const byProvider = new Map();
  const bySession = new Map();
  const byWorker = new Map();
  if (!hasTable(usageDb, 'usage_calls')) return { calls, totals, byProvider, bySession, byWorker, workerTotals: emptyTotals() };

  const unfiltered = !args.model || args.model === 'all';
  const modelFilter = unfiltered ? '' : ' AND model = ?';
  const params = unfiltered ? [args.w0, args.w1] : [args.w0, args.w1, args.model];
  const sql = `SELECT provider, session_id, agent_id, ts, input, cache_read, cache_write_5m, cache_write_1h, output, source_file_id
    FROM usage_calls WHERE ts >= ? AND ts < ?${modelFilter}`;
  for (const row of usageDb.prepare(sql).iterate(...params)) {
    const provider = str(row.provider) || 'unknown';
    const sessionId = str(row.session_id);
    const ts = num(row.ts);
    const context = contextOf(row);
    const output = num(row.output);
    const cacheRead = num(row.cache_read);
    // `agentId` is kept for only: the generation split is over MAIN-agent calls (agent_id =
    // ''), i.e. the worker's own conversation, never its sub-agents' side calls.
    calls.push({ provider, sessionId, agentId: str(row.agent_id), ts, context, cacheRead, output, sourceFileId: num(row.source_file_id) });
    totals.calls += 1;
    totals.context += context;
    totals.cacheRead += cacheRead;
    totals.output += output;
    if (!byProvider.has(provider)) byProvider.set(provider, { provider, calls: 0, context: 0, cacheRead: 0, output: 0, sessions: new Set() });
    const prov = byProvider.get(provider);
    prov.calls += 1;
    prov.context += context;
    prov.cacheRead += cacheRead;
    prov.output += output;
    prov.sessions.add(sessionId);
    if (!bySession.has(sessionId)) bySession.set(sessionId, { provider, firstTs: ts, firstContext: context });
    else if (ts < bySession.get(sessionId).firstTs) { bySession.get(sessionId).firstTs = ts; bySession.get(sessionId).firstContext = context; }
    const ctmSessionId = index.sessionToCtm.get(sessionId) || '';
    if (!ctmSessionId || !index.workers.has(ctmSessionId)) continue;
    if (!byWorker.has(ctmSessionId)) {
      const worker = index.workers.get(ctmSessionId);
      byWorker.set(ctmSessionId, {
        ctmSessionId, agent: worker.agent, model: worker.model, generation: worker.generation,
        terminalStatus: worker.terminalStatus, profile: worker.profile,
        calls: 0, context: 0, output: 0, cacheRead: 0, providers: new Set(), sessions: new Set(), fileIds: new Set(),
      });
    }
    const worker = byWorker.get(ctmSessionId);
    worker.calls += 1;
    worker.context += context;
    worker.output += output;
    worker.cacheRead += cacheRead;
    worker.providers.add(provider);
    worker.sessions.add(sessionId);
    worker.fileIds.add(num(row.source_file_id));
  }
  const workerTotals = emptyTotals();
  for (const worker of byWorker.values()) {
    workerTotals.calls += worker.calls;
    workerTotals.context += worker.context;
    workerTotals.output += worker.output;
    workerTotals.cacheRead += worker.cacheRead;
  }
  return { calls, totals, byProvider, bySession, byWorker, workerTotals };
}

function emptyTotals() { return { calls: 0, context: 0, output: 0, cacheRead: 0 }; }

/** the one-row total, with the delegated-worker share by context tokens. */
function table11(totals, workerTotals) {
  return {
    calls: totals.calls,
    context_tokens: totals.context,
    context_tokens_m: round(totals.context / 1e6, 1),
    cache_hit_share: share(totals.cacheRead, totals.context),
    output_tokens: totals.output,
    output_tokens_m: round(totals.output / 1e6, 1),
    worker_calls: workerTotals.calls,
    worker_context_tokens: workerTotals.context,
    worker_share: share(workerTotals.context, totals.context),
    worker_sessions: null, // filled by the caller (the worker index size in the window)
  };
}

/** one row per provider, over ALL calls of the window (leads included). */
function table12(byProvider, bySession, sources) {
  const sessionProvider = new Map();
  for (const [sessionId, entry] of bySession) sessionProvider.set(sessionId, entry.provider);
  const firstCtxByProvider = new Map();
  for (const entry of bySession.values()) {
    if (!firstCtxByProvider.has(entry.provider)) firstCtxByProvider.set(entry.provider, []);
    firstCtxByProvider.get(entry.provider).push(entry.firstContext);
  }
  const rows = [];
  for (const prov of byProvider.values()) {
    const firsts = sortedNums(firstCtxByProvider.get(prov.provider) || []);
    rows.push({
      harness: prov.provider,
      workers: prov.sessions.size,
      calls: prov.calls,
      context_tokens: prov.context,
      context_tokens_b: round(prov.context / 1e9, 2),
      mean_context_per_call: prov.calls ? Math.round(prov.context / prov.calls) : null,
      first_call_context_p10: q(firsts, 0.1),
      first_call_context_p50: q(firsts, 0.5),
      first_call_context_p90: q(firsts, 0.9),
      first_call_context_share: share((firsts.length ? mean(firsts) : 0) * prov.calls, prov.context),
      compactions: sources ? (sources.get(prov.provider) || null) : null,
    });
  }
  rows.sort((a, b) => b.calls - a.calls || a.harness.localeCompare(b.harness));
  return rows;
}

const CALL_BUCKETS = Object.freeze([
  { label: '<25', test: (n) => n < 25 },
  { label: '25-75', test: (n) => n >= 25 && n < 75 },
  { label: '75-150', test: (n) => n >= 75 && n < 150 },
  { label: '150-300', test: (n) => n >= 150 && n < 300 },
  { label: '300+', test: (n) => n >= 300 },
]);
const CONTEXT_BUCKETS = Object.freeze([
  { label: '<50k', test: (n) => n < 50000 },
  { label: '50-100k', test: (n) => n >= 50000 && n < 100000 },
  { label: '100-150k', test: (n) => n >= 100000 && n < 150000 },
  { label: '150-200k', test: (n) => n >= 150000 && n < 200000 },
  { label: '200k+', test: (n) => n >= 200000 },
]);
const GENERATION_BUCKETS = Object.freeze([
  { label: '1', test: (g) => g === 1 },
  { label: '2-3', test: (g) => g >= 2 && g <= 3 },
  { label: '4+', test: (g) => g >= 4 },
]);

/** the shape of the worker population -- calls per worker, per-worker totals, generation,
 * terminal status and the per-call context distribution.
 */
function table13(byWorker, calls, index) {
  const workers = [...byWorker.values()];
  const workerTotals = sortedNums(workers.map((w) => w.context));
  const grandTotal = workerTotals.reduce((a, b) => a + b, 0);
  const bucket = (specs, valueOf) => specs.map((spec) => {
    let n = 0;
    let tokens = 0;
    for (const worker of workers) {
      if (!spec.test(valueOf(worker))) continue;
      n += 1;
      tokens += worker.context;
    }
    return { bucket: spec.label, workers: n, context_tokens: tokens, share: share(tokens, grandTotal) };
  });
  const over30 = workerTotals.filter((value) => value > BIG_WORKER_TOKENS);
  const terminal = new Map();
  for (const worker of workers) {
    const key = worker.terminalStatus || '(open)';
    if (!terminal.has(key)) terminal.set(key, { status: key, workers: 0, context_tokens: 0 });
    const entry = terminal.get(key);
    entry.workers += 1;
    entry.context_tokens += worker.context;
  }
  const review = workers.filter((worker) => worker.profile === 'review' && (worker.terminalStatus === 'exited' || worker.terminalStatus === 'report_ready'));
  const contextCounts = new Map(CONTEXT_BUCKETS.map((spec) => [spec.label, { bucket: spec.label, calls: 0, context_tokens: 0 }]));
  // The context-bucket row sums to the WINDOW's total call count, not to the worker calls,
  // so the cut is over every call of the window (the caller passes the full ledger).
  for (const call of calls) {
    const spec = CONTEXT_BUCKETS.find((entry) => entry.test(call.context));
    if (!spec) continue;
    const entry = contextCounts.get(spec.label);
    entry.calls += 1;
    entry.context_tokens += call.context;
  }
  return {
    calls_per_worker: bucket(CALL_BUCKETS, (w) => w.calls),
    per_worker_tokens: {
      workers: workerTotals.length,
      p50: q(workerTotals, 0.5),
      p90: q(workerTotals, 0.9),
      p99: q(workerTotals, 0.99),
      max: workerTotals.length ? workerTotals[workerTotals.length - 1] : null,
      over_30m_workers: over30.length,
      over_30m_share: share(over30.reduce((a, b) => a + b, 0), grandTotal),
    },
    generation: bucket(GENERATION_BUCKETS, (w) => w.generation),
    terminal: [...terminal.values()].sort((a, b) => b.workers - a.workers || a.status.localeCompare(b.status)),
    review_profile: { workers: review.length, context_tokens: review.reduce((a, b) => a + b.context, 0), share: share(review.reduce((a, b) => a + b.context, 0), grandTotal) },
    context_buckets: [...contextCounts.values()],
  };
}

/* ------------------------------------------------------------------ *
 * the resume generations
 * ------------------------------------------------------------------ */

// The index buckets: the generation index a worker REACHED, one row each. (`GENERATION_BUCKETS`
// above is the different cut, which groups a worker by its FINAL generation.)
const GENERATION_INDEX_BUCKETS = Object.freeze([
  { label: '1', test: (g) => g === 1 },
  { label: '2', test: (g) => g === 2 },
  { label: '3', test: (g) => g === 3 },
  { label: '4', test: (g) => g === 4 },
  { label: '5-9', test: (g) => g >= 5 && g <= 9 },
  { label: '10+', test: (g) => g >= 10 },
]);

/** The launch edges splits on: `usage_delegations` holds one row per delegate/resume call, so a
 * worker's generation g BEGINS at the `ts` of its row with `generation = g`.
 * The WHOLE table is read, not just the window: a worker delegated before the window and resumed
 * inside it must keep the generation label its pre-resume calls were made in (filtering the rows to
 * the window would relabel those calls "generation 1"). A retried resume (two ledger rows carrying
 * one generation) starts that generation at the EARLIER ts.
 * Returns Map<workerCtmSessionId, Map<generation, startTs>>.
 */
function readDelegationEdges(usageDb) {
  const edges = new Map();
  if (!hasTable(usageDb, 'usage_delegations')) return edges;
  for (const row of usageDb.prepare('SELECT worker_ctm_session_id, generation, ts FROM usage_delegations').iterate()) {
    const workerId = str(row.worker_ctm_session_id);
    if (!workerId) continue;
    const generation = Math.max(1, num(row.generation) || 1);
    const ts = num(row.ts);
    if (!edges.has(workerId)) edges.set(workerId, new Map());
    const starts = edges.get(workerId);
    const previous = starts.get(generation);
    if (previous === undefined || ts < previous) starts.set(generation, ts);
  }
  return edges;
}

/**
 * `[generation, startTs]` pairs, earliest first. Two generations sharing a ts are ordered by
 * generation, so the LATER index wins at that instant (a resume supersedes the generation it opens).
 */
function sortedStarts(starts) {
  if (!starts || !starts.size) return [];
  return [...starts.entries()].sort((a, b) => a[1] - b[1] || a[0] - b[0]);
}

/**
 * The generation a call at `ts` was made in: the newest start at or before it, else generation 1
 * (calls made before the first delegate row). Monotone in `ts`, so a worker's ts-sorted call list
 * yields non-decreasing generations and "the first call of the generation" is the first one seen.
 */
function generationIndexAt(starts, ts) {
  for (let i = starts.length - 1; i >= 0; i -= 1) {
    if (starts[i][1] <= ts) return starts[i][0];
  }
  return 1;
}

/** One cache-hit row under the table: the prefix-cache probe, `sum(cache_read) / sum(context)`. */
function cacheHitRow(totals) {
  return {
    calls: totals.calls,
    context_tokens: totals.context,
    cache_read: totals.cacheRead,
    cache_hit_share: share(totals.cacheRead, totals.context),
  };
}

/** split every delegated worker's MAIN-agent calls (`agent_id = ''`) into generations, one row
 * per generation index, and answer what a resume costs and whether it hits the prefix cache.
 * A worker with NO `usage_delegations` row on this box (its lead lives elsewhere) has every call
 * counted as generation 1 and is counted once in `generation_source_missing_workers`.
 * "First-call ctx" is the context of the first call OF EACH GENERATION (the resume start size): its
 * percentiles are taken over the workers reaching that bucket. `resume_first_call` aggregates the
 * first call of every resumed generation (g >= 2) -- the calls that start from the previous
 * history -- and `other_calls` is every remaining call, so the two shares are a like-for-like
 * prefix-cache comparison.
 */
function table15(calls, index, delegationEdges) {
  const perWorker = new Map();
  for (const call of calls) {
    if (call.agentId !== '') continue;
    const ctmSessionId = index.sessionToCtm.get(call.sessionId) || '';
    if (!ctmSessionId || !index.workers.has(ctmSessionId)) continue;
    if (!perWorker.has(ctmSessionId)) {
      perWorker.set(ctmSessionId, { starts: sortedStarts(delegationEdges.get(ctmSessionId)), calls: [] });
    }
    perWorker.get(ctmSessionId).calls.push(call);
  }
  const buckets = new Map(GENERATION_INDEX_BUCKETS.map((spec) => [spec.label, {
    generation: spec.label, workers: new Set(), calls: 0, context_tokens: 0, first_contexts: [],
  }]));
  const resumeFirst = emptyTotals();
  const otherCalls = emptyTotals();
  let totalCalls = 0;
  let totalContext = 0;
  let workersWithoutSource = 0;
  for (const [ctmSessionId, worker] of perWorker) {
    if (!worker.starts.length) workersWithoutSource += 1;
    worker.calls.sort((a, b) => a.ts - b.ts);
    let generation = null;
    for (const call of worker.calls) {
      const reached = generationIndexAt(worker.starts, call.ts);
      const row = buckets.get(GENERATION_INDEX_BUCKETS.find((bucket) => bucket.test(reached)).label);
      row.workers.add(ctmSessionId);
      row.calls += 1;
      row.context_tokens += call.context;
      const isFirstCall = reached !== generation;
      if (isFirstCall) {
        generation = reached;
        row.first_contexts.push(call.context);
      }
      const totals = isFirstCall && reached >= 2 ? resumeFirst : otherCalls;
      totals.calls += 1;
      totals.context += call.context;
      totals.cacheRead += call.cacheRead;
      totalCalls += 1;
      totalContext += call.context;
    }
  }
  return {
    buckets: GENERATION_INDEX_BUCKETS.map((spec) => {
      const row = buckets.get(spec.label);
      const firsts = sortedNums(row.first_contexts);
      return {
        generation: row.generation,
        workers: row.workers.size,
        calls: row.calls,
        context_tokens: row.context_tokens,
        context_tokens_b: round(row.context_tokens / 1e9, 2),
        share: share(row.context_tokens, totalContext),
        first_call_context_p50: q(firsts, 0.5),
        first_call_context_p90: q(firsts, 0.9),
        mean_context_per_call: row.calls ? Math.round(row.context_tokens / row.calls) : null,
      };
    }),
    workers: perWorker.size,
    calls: totalCalls,
    context_tokens: totalContext,
    generation_source_missing_workers: workersWithoutSource,
    resume_first_call: cacheHitRow(resumeFirst),
    other_calls: cacheHitRow(otherCalls),
  };
}

/* ------------------------------------------------------------------ *
 * the transcript pass
 * ------------------------------------------------------------------ */

// The Bash sub-categorizer, verbatim from the reference implementation's `bash_cat`.
function bashCategory(command) {
  const c = String(command || '').trim();
  if (/node\s+--test|npm (run )?test|run-test-suite|run-hermetic|test-gate|\.test\.js/.test(c)) return 'bash:test';
  if (/^(cd [^;&]+(&&|;)\s*)?git\b/.test(c)) return 'bash:git';
  if (/\b(rg|grep|ag)\b/.test(c)) return 'bash:grep';
  if (/\b(cat|sed -n|head|tail|nl|awk)\b/.test(c)) return 'bash:cat/sed';
  if (/\b(ls|find|tree|wc)\b/.test(c)) return 'bash:ls/find';
  if (/\bnode\b/.test(c)) return 'bash:node-other';
  return 'bash:other';
}

// The shell sub-categorizer, verbatim from the reference implementation's `shell_cat`.
function shellCategory(command) {
  const c = (typeof command === 'string' ? command : (Array.isArray(command) ? command.join(' ') : '')).replace('bash -lc ', '');
  if (/node\s+--test|npm (run )?test|run-test-suite|run-hermetic|test-gate|\.test\.js/.test(c)) return 'shell:test';
  if (/(^|[;&|\s"'])git\s/.test(c)) return 'shell:git';
  if (/\b(rg|grep|ag)\b/.test(c)) return 'shell:grep';
  if (/\b(cat|sed -n|head|tail|nl|awk)\b/.test(c)) return 'shell:cat/sed';
  if (/\b(ls|find|tree|wc)\b/.test(c)) return 'shell:ls/find';
  return 'shell:other';
}

/** The reference `text_len`: string length, or the sum over content blocks (an image counts 4000). */
function textLen(content) {
  if (typeof content === 'string') return content.length;
  let n = 0;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text') n += String(block.text || '').length;
      else if (block.type === 'image') n += 4000;
      else n += JSON.stringify(block).length;
    }
  }
  return n;
}

/** A carry accumulator: category -> chars, items, carried char-calls, and the >20k item count. */
function newCounter() { return { chars: new Map(), items: new Map(), carry: new Map(), big: new Map() }; }
function bump(map, key, by) { map.set(key, (map.get(key) || 0) + by); }
function foldCounter(counter, category, chars, remaining) {
  bump(counter.chars, category, chars);
  bump(counter.items, category, 1);
  bump(counter.carry, category, chars * remaining);
  if (chars > BIG_ITEM_CHARS) bump(counter.big, category, 1);
}
function counterTotal(counter) {
  let total = 0;
  for (const value of counter.carry.values()) total += value;
  return total;
}
/** The category table rows, most-carried first, with the reference's 1e6/1e9 scalings. */
function counterRows(counter, limit) {
  const total = counterTotal(counter);
  return [...counter.carry.entries()]
    .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
    .slice(0, limit)
    .map(([category, carry]) => ({
      category,
      items: counter.items.get(category) || 0,
      chars: counter.chars.get(category) || 0,
      chars_m: mChars(counter.chars.get(category) || 0),
      carried: carry,
      carried_g: gChars(carry),
      share: share(carry, total),
      items_over_20k: counter.big.get(category) || 0,
    }));
}

function newTranscriptReport() {
  return {
    files: 0, sessions: 0, calls: 0, compactions: 0, compacted_sessions: 0,
    call_context_total: 0, counter: newCounter(),
    first_call_context: [], compact_before: [], compact_after: [],
    // one peak context per transcript that had a completed call -- the alarm's input.
    peak_context: [],
    read_paths_total: 0, read_paths_repeat: 0, read_repeat_carry: 0,
  };
}

/**
 * One Claude transcript (the reference scripts).
 *
 * A call is a distinct `message.id` on a `type:'assistant'` line. Items are: tool_result blocks
 * in user lines (categorized by the tool_use name, Bash sub-categorized), assistant
 * text/thinking/tool_use input, user text (with or without `<system-reminder>`) and
 * `type:'attachment'` lines. A compaction is `type:'system'` + `subtype:'compact_boundary'`, or
 * `isCompactSummary`.
 */
async function scanClaudeTranscript(filePath, sinceDate, report) {
  const events = [];
  const seenMessages = new Set();
  const toolById = new Map();
  let lastContext = null;
  let pendingCompact = false;
  let hadCompaction = false;
  // this transcript's peak call context (the largest context any one call carried).
  let peakContext = 0;
  await forEachLine(filePath, (line) => {
    const record = parseJson(line);
    if (!record) return;
    const type = record.type;
    const ts = str(record.timestamp);
    if (ts && ts.slice(0, 10) < sinceDate) return;
    const isBoundary = type === 'system' && record.subtype === 'compact_boundary';
    if (record.isCompactSummary || isBoundary) {
      // Claude Code writes ONE compaction as TWO records: a `system`/`compact_boundary` line and a
      // `user` line carrying `isCompactSummary`.
      // Both reset the carry, but the COMPACTION POINT is the boundary record, which is what the
      // count reports. Counting both records would double every number, so only the
      // boundary form feeds the count and the before/after context percentiles.
      if (isBoundary) {
        // The reference script records a point only when a completed call precedes it.
        if (lastContext !== null) { report.compact_before.push(lastContext); report.compactions += 1; }
        pendingCompact = true;
        hadCompaction = true;
      }
      events.push({ kind: 'compact' });
      return;
    }
    const message = record.message || {};
    if (type === 'assistant') {
      const messageId = message.id;
      const context = usageContext(message.usage);
      if (messageId && !seenMessages.has(messageId)) {
        seenMessages.add(messageId);
        events.push({ kind: 'call', context });
        if (context !== null) {
          lastContext = context;
          report.call_context_total += context;
          if (context > peakContext) peakContext = context;
        }
        if (pendingCompact && context !== null) { report.compact_after.push(context); pendingCompact = false; }
      }
      for (const block of message.content || []) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'tool_use') {
          const name = str(block.name) || '?';
          const input = block.input || {};
          let category = name;
          if (name === 'Bash') category = bashCategory(input.command);
          else if (name.startsWith('mcp__')) category = `mcp:${name.split('__').pop()}`;
          toolById.set(block.id, { category, readPath: name === 'Read' ? input.file_path : null });
          events.push({ kind: 'item', category: 'out:tool_use_input', chars: JSON.stringify(input).length });
        } else if (block.type === 'text') {
          events.push({ kind: 'item', category: 'out:text', chars: String(block.text || '').length });
        } else if (block.type === 'thinking') {
          events.push({ kind: 'item', category: 'out:thinking', chars: String(block.thinking || '').length });
        }
      }
      return;
    }
    if (type === 'user') {
      const content = message.content;
      if (typeof content === 'string') {
        events.push({ kind: 'item', category: 'user:text', chars: content.length });
        return;
      }
      for (const block of content || []) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'tool_result') {
          const tool = toolById.get(block.tool_use_id) || { category: '?', readPath: null };
          events.push({ kind: 'item', category: `res:${tool.category}`, chars: textLen(block.content), readPath: tool.readPath || null });
        } else if (block.type === 'text') {
          const text = String(block.text || '');
          events.push({ kind: 'item', category: text.includes('<system-reminder>') ? 'user:system-reminder' : 'user:text', chars: text.length });
        }
      }
      return;
    }
    if (type === 'attachment') {
      events.push({ kind: 'item', category: 'user:attachment', chars: JSON.stringify(record.attachment || {}).length });
    }
  });

  const callCount = events.reduce((n, event) => n + (event.kind === 'call' ? 1 : 0), 0);
  if (callCount === 0) return;
  report.files += 1;
  report.sessions += 1;
  report.calls += callCount;
  if (peakContext > 0) report.peak_context.push(peakContext);
  if (hadCompaction) report.compacted_sessions += 1;
  const first = events.find((event) => event.kind === 'call');
  if (first && first.context !== null) report.first_call_context.push(first.context);

  // Remaining calls after each event, counting backwards and resetting at a compaction.
  let remaining = 0;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event.kind === 'call') { remaining += 1; event.remaining = remaining; }
    else if (event.kind === 'compact') { remaining = 0; event.remaining = 0; }
    else event.remaining = remaining;
  }
  const seenReads = new Set();
  for (const event of events) {
    if (event.kind !== 'item') continue;
    foldCounter(report.counter, event.category, event.chars, event.remaining);
    if (event.readPath) {
      report.read_paths_total += 1;
      if (seenReads.has(event.readPath)) {
        report.read_paths_repeat += 1;
        report.read_repeat_carry += event.chars * event.remaining;
      }
      seenReads.add(event.readPath);
    }
  }
}

/** `input + cache_read + cache_creation` of one Anthropic usage blob (the reference script). */
function usageContext(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const value = num(usage.input_tokens) + num(usage.cache_read_input_tokens) + num(usage.cache_creation_input_tokens);
  return value || null;
}

/**
 * One Codex rollout (the reference scripts).
 *
 * A call is an `event_msg` with `payload.type:'token_count'` and a non-zero
 * `last_token_usage` (`input_tokens + cached_input_tokens`). Items are `response_item` payloads:
 * function/custom tool calls (shell commands sub-categorized), their outputs, `reasoning` and
 * `message`. A compaction is `type:'compacted'`.
 */
async function scanCodexTranscript(filePath, report) {
  const events = [];
  const toolById = new Map();
  let seenFirstCall = false;
  let peak = 0;
  let lastUsage = null;
  await forEachLine(filePath, (line) => {
    const record = parseJson(line);
    if (!record) return;
    const type = record.type;
    const payload = record.payload || {};
    if (type === 'compacted') {
      if (lastUsage) report.compact_before.push(lastUsage.context);
      events.push({ kind: 'compact' });
      return;
    }
    if (type === 'event_msg' && payload.type === 'token_count') {
      const info = payload.info || {};
      const usage = info.last_token_usage || {};
      const context = num(usage.input_tokens) + num(usage.cached_input_tokens);
      if (context === 0) return;
      const total = num(usage.total_tokens);
      report.visible_ratio.push(total / context);
      report.context_windows.push(info.model_context_window === null || info.model_context_window === undefined ? 'unknown' : String(info.model_context_window));
      events.push({ kind: 'call', context });
      lastUsage = { context, total };
      peak = Math.max(peak, context);
      if (!seenFirstCall) { report.first_call_context.push(context); seenFirstCall = true; }
      return;
    }
    if (type !== 'response_item') return;
    const itemType = payload.type;
    if (itemType === 'function_call' || itemType === 'custom_tool_call') {
      const name = str(payload.name) || '?';
      const args = payload.arguments !== undefined && payload.arguments !== null ? payload.arguments : (payload.input !== undefined && payload.input !== null ? payload.input : '');
      let category = name;
      if (['shell', 'exec_command', 'shell_command', 'local_shell'].includes(name)) {
        let parsed = args;
        if (typeof args === 'string') parsed = parseJson(args) || {};
        category = parsed && typeof parsed === 'object' ? shellCategory(parsed.command !== undefined ? parsed.command : parsed.cmd) : 'shell:other';
      }
      toolById.set(payload.call_id, category);
      events.push({ kind: 'item', category: `out:call_args:${name === 'apply_patch' ? 'apply_patch' : 'other'}`, chars: typeof args === 'string' ? args.length : JSON.stringify(args === undefined ? '' : args).length });
      return;
    }
    if (itemType === 'function_call_output' || itemType === 'custom_tool_call_output') {
      const output = payload.output;
      const chars = typeof output === 'string' ? output.length : JSON.stringify(output === undefined ? '' : output).length;
      events.push({ kind: 'item', category: `res:${toolById.get(payload.call_id) || '?'}`, chars });
      return;
    }
    if (itemType === 'reasoning') {
      let chars = 0;
      for (const block of payload.content || []) if (block && typeof block === 'object') chars += String(block.text || '').length;
      for (const block of payload.summary || []) if (block && typeof block === 'object') chars += String(block.text || '').length;
      events.push({ kind: 'item', category: 'out:reasoning', chars });
      return;
    }
    if (itemType === 'message') {
      let chars = 0;
      for (const block of payload.content || []) if (block && typeof block === 'object') chars += String(block.text || '').length;
      events.push({ kind: 'item', category: `msg:${str(payload.role) || 'unknown'}`, chars });
    }
  });

  const callCount = events.reduce((n, event) => n + (event.kind === 'call' ? 1 : 0), 0);
  if (callCount === 0) return;
  report.files += 1;
  report.sessions += 1;
  report.calls += callCount;
  report.call_context_total += events.reduce((n, event) => n + (event.kind === 'call' ? event.context : 0), 0);
  report.peak_context.push(peak);
  // The reference script counts only a compaction that has a completed call before it; that is the same number
  // `report.compact_before` collects, so the two can never drift apart.
  report.compactions += report.compact_before.length - report.compact_before_consumed;
  report.compact_before_consumed = report.compact_before.length;
  if (events.some((event) => event.kind === 'compact')) report.compacted_sessions += 1;

  let remaining = 0;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event.kind === 'call') { remaining += 1; event.remaining = remaining; }
    else if (event.kind === 'compact') { remaining = 0; event.remaining = 0; }
    else event.remaining = remaining;
  }
  for (const event of events) {
    if (event.kind !== 'item') continue;
    foldCounter(report.counter, event.category, event.chars, event.remaining);
  }
}

function newCodexReport() {
  const report = newTranscriptReport();
  report.visible_ratio = [];
  report.context_windows = [];
  report.peak_context = [];
  report.compact_before_consumed = 0;
  return report;
}

/** Stream one transcript's lines; a missing/unreadable file contributes nothing. */
async function forEachLine(filePath, onLine) {
  let stream;
  try {
    stream = createTranscriptReadStream(filePath, {});
  } catch {
    return; /* expected: a transcript the ledger knows but the box no longer has */
  }
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line) continue;
      onLine(line);
    }
  } catch {
    /* expected: a transcript that is mid-rotate / unreadable; keep the lines already folded */
  } finally {
    lines.close();
    stream.destroy();
  }
}

/** Run `worker` over `items` with a bounded fan-out. */
async function mapWithConcurrency(items, limit, worker) {
  let cursor = 0;
  const runners = [];
  const width = Math.max(1, Math.min(limit, items.length));
  for (let i = 0; i < width; i += 1) {
    runners.push((async () => {
      for (;;) {
        const index = cursor;
        cursor += 1;
        if (index >= items.length) return;
        await worker(items[index]);
      }
    })());
  }
  await Promise.all(runners);
}

/** attribute the carried char-calls of every worker transcript the ledger points at.
 * The file list is `usage_files.source_path` reached through `usage_calls.source_file_id` for the
 * worker calls of the window -- never `agent_sessions.jsonl_path` (for the Codex workers that
 * points at a file with no assistant lines). Paths are de-duplicated, and one path is either a
 * Claude transcript or a Codex rollout, never both.
 */
async function scanTranscripts(usageDb, calls, byWorker, args) {
  const claude = { report: newTranscriptReport(), codex: newCodexReport() };
  const fileIds = new Set();
  for (const worker of byWorker.values()) for (const fileId of worker.fileIds) if (fileId) fileIds.add(fileId);
  const byId = new Map();
  if (hasTable(usageDb, 'usage_files')) {
    for (const row of usageDb.prepare('SELECT file_id, source_path, provider FROM usage_files').iterate()) {
      byId.set(num(row.file_id), { sourcePath: str(row.source_path), provider: str(row.provider) });
    }
  }
  const seen = new Set();
  const jobs = [];
  for (const fileId of fileIds) {
    const file = byId.get(fileId);
    if (!file || !file.sourcePath || seen.has(file.sourcePath)) continue;
    seen.add(file.sourcePath);
    jobs.push(file);
  }
  jobs.sort((a, b) => a.sourcePath.localeCompare(b.sourcePath));
  await mapWithConcurrency(jobs, TRANSCRIPT_CONCURRENCY, async (file) => {
    if (file.provider === 'codex') await scanCodexTranscript(file.sourcePath, claude.codex);
    else await scanClaudeTranscript(file.sourcePath, args.sinceDate, claude.report);
  });
  return claude;
}

/** The reference script: `sum(first_ctx)/len(first_ctx) * calls_total / sum(ctxs)`. */
function firstCallContextShare(firsts, calls, contextTotal) {
  if (!firsts.length || !calls || !contextTotal) return null;
  return Number(((mean(firsts) * calls) / contextTotal).toFixed(4));
}

function transcriptSection(claude) {
  const { report, codex } = claude;
  const claudeBefore = sortedNums(report.compact_before);
  const claudeAfter = sortedNums(report.compact_after);
  const firsts = sortedNums(report.first_call_context);
  const claudePeaks = sortedNums(report.peak_context);
  const codexBefore = sortedNums(codex.compact_before);
  const ratios = sortedNums(codex.visible_ratio);
  const peaks = sortedNums(codex.peak_context);
  const windows = new Map();
  for (const value of codex.context_windows) windows.set(value, (windows.get(value) || 0) + 1);
  const claudeTotal = counterTotal(report.counter);
  const codexTotal = counterTotal(codex.counter);
  return {
    claude: {
      transcripts: report.files,
      calls: report.calls,
      compactions: report.compactions,
      compacted_transcripts: report.compacted_sessions,
      carried_chars: claudeTotal,
      categories: counterRows(report.counter, 30),
      first_call_context_p10: q(firsts, 0.1),
      first_call_context_p50: q(firsts, 0.5),
      first_call_context_p90: q(firsts, 0.9),
      first_call_context_share: firstCallContextShare(firsts, report.calls, report.call_context_total),
      compact_before_p10: q(claudeBefore, 0.1),
      compact_before_p50: q(claudeBefore, 0.5),
      compact_before_p90: q(claudeBefore, 0.9),
      compact_after_p10: q(claudeAfter, 0.1),
      compact_after_p50: q(claudeAfter, 0.5),
      compact_after_p90: q(claudeAfter, 0.9),
      // the alarm's input -- the peak context of one worker transcript, p50/p90/max.
      peak_context_p50: q(claudePeaks, 0.5),
      peak_context_p90: q(claudePeaks, 0.9),
      peak_context_max: claudePeaks.length ? claudePeaks[claudePeaks.length - 1] : null,
      read_results: report.read_paths_total,
      read_repeats: report.read_paths_repeat,
      read_repeat_share: share(report.read_paths_repeat, report.read_paths_total),
      read_repeat_carry_share: claudeTotal > 0 ? Number((report.read_repeat_carry / claudeTotal).toFixed(4)) : null,
    },
    codex: {
      rollouts: codex.files,
      calls: codex.calls,
      compactions: codex.compactions,
      carried_chars: codexTotal,
      categories: counterRows(codex.counter, 30),
      first_call_context_p10: q(codex.first_call_context.length ? sortedNums(codex.first_call_context) : [], 0.1),
      first_call_context_p50: q(codex.first_call_context.length ? sortedNums(codex.first_call_context) : [], 0.5),
      first_call_context_p90: q(codex.first_call_context.length ? sortedNums(codex.first_call_context) : [], 0.9),
      first_call_context_share: firstCallContextShare(sortedNums(codex.first_call_context), codex.calls, codex.call_context_total),
      visible_ratio_p50: q(ratios, 0.5),
      visible_ratio_p90: q(ratios, 0.9),
      compact_before_p10: q(codexBefore, 0.1),
      compact_before_p50: q(codexBefore, 0.5),
      compact_before_p90: q(codexBefore, 0.9),
      peak_context_p50: q(peaks, 0.5),
      peak_context_p90: q(peaks, 0.9),
      peak_context_max: peaks.length ? peaks[peaks.length - 1] : null,
      context_windows: Object.fromEntries([...windows].sort()),
    },
  };
}

/* ------------------------------------------------------------------ *
 * the non-compaction alarm
 * ------------------------------------------------------------------ */

// A harness needs this many worker transcripts in the window before the alarm may fire: below it
// the sample is too small and a quiet window is simply a quiet window.
const ALARM_MIN_TRANSCRIPTS = 20;

/** A harness can run many worker transcripts with ZERO compactions while single calls
 * reach very large context. The signal is cheap and aggregate-only: a harness that saw at least
 * `ALARM_MIN_TRANSCRIPTS` transcripts, compacted NONE of them, yet whose per-worker peak context
 * p90 is already past the window CTM pins. One WARN line per such harness; the caller prints it.
 * The window is read from lib/worker-context-policy.js -- the same constant the worker launch
 * pins -- never re-declared here. Counts only: no path, no session id, no message text.
 * @param {object|null} transcripts the section (result.transcripts)
 * @returns {string[]} zero or one line per harness, in claude-then-codex order
 */
function compactionAlarmWarnings(transcripts) {
  const lines = [];
  if (!transcripts || typeof transcripts !== 'object') return lines;
  const harnesses = [
    { key: 'claude', label: 'Claude harness', window: WORKER_CONTEXT_POLICY.claude.autoCompactWindow },
    { key: 'codex', label: 'Codex harness', window: WORKER_CONTEXT_POLICY.codex.autoCompactTokenLimit },
  ];
  for (const { key, label, window } of harnesses) {
    const section = transcripts[key];
    if (!section || typeof section !== 'object') continue;
    const count = key === 'claude' ? section.transcripts : section.rollouts;
    if (!Number.isFinite(window) || !Number.isFinite(count) || count < ALARM_MIN_TRANSCRIPTS) continue;
    if (section.compactions !== 0) continue;
    const p90 = section.peak_context_p90;
    if (!Number.isFinite(p90) || p90 <= window) continue;
    lines.push(`WARN ${label}: ${count} worker transcripts, 0 compactions, per-worker peak context p90 ${p90} exceeds the pinned window ${window} -- the harness is not compacting; check the pinned window and the CLI's model-window default.`);
  }
  return lines;
}

/* ------------------------------------------------------------------ *
 * output
 * ------------------------------------------------------------------ */

function pad(text, width) { const s = String(text); return s.length >= width ? `${s} ` : s.padEnd(width); }
function padLeft(text, width) { return String(text).padStart(width); }
function numText(value) { return value === null || value === undefined ? 'n/a' : String(value); }
function pct(value) { return value === null || value === undefined ? 'n/a' : `${(value * 100).toFixed(1)}%`; }
function mm(value) { return value === null || value === undefined ? 'n/a' : `${(value / 1e6).toFixed(1)}M`; }
function bTokens(value) { return value === null || value === undefined ? 'n/a' : `${(value / 1e9).toFixed(2)}B`; }

function markdownTable(header, rows) {
  return [`| ${header.join(' | ')} |`, `|${header.map(() => '---').join('|')}|`, ...rows.map((row) => `| ${row.join(' | ')} |`)];
}

function renderText(result) {
  const lines = [];
  lines.push(`worker-token-census  window ${result.window.since} .. ${result.window.until} (exclusive)  model=${result.model}`);
  lines.push('');
  lines.push('## 1.1 Totals');
  lines.push(...markdownTable(
    ['Calls', 'Context tokens', 'Cache-hit share', 'Output', 'Delegated-worker share'],
    [[
      result.totals.calls, mm(result.totals.context_tokens), pct(result.totals.cache_hit_share),
      mm(result.totals.output_tokens), `${pct(result.totals.worker_share)} (${result.totals.worker_sessions} workers, ${result.totals.worker_calls} calls)`,
    ]],
  ));
  lines.push('');
  lines.push('## 1.2 By harness');
  lines.push(...markdownTable(
    ['Harness', 'Workers', 'Calls', 'Context tokens', 'Mean ctx / call', 'First-call ctx p10 / p50 / p90', 'Compactions'],
    result.by_harness.map((row) => [
      row.harness, row.workers, row.calls, bTokens(row.context_tokens), numText(row.mean_context_per_call),
      `${numText(row.first_call_context_p10)} / ${numText(row.first_call_context_p50)} / ${numText(row.first_call_context_p90)}`,
      row.compactions === null ? 'n/a (needs --transcripts)' : numText(row.compactions),
    ]),
  ));
  lines.push('');
  lines.push('## 1.3 Shape');
  lines.push('Calls per worker | workers | context tokens | share');
  lines.push(...markdownTable(
    ['calls/worker', 'workers', 'context tokens', 'share'],
    result.shape.calls_per_worker.map((row) => [row.bucket, row.workers, bTokens(row.context_tokens), pct(row.share)]),
  ));
  lines.push('');
  const per = result.shape.per_worker_tokens;
  lines.push(`Per-worker total tokens p50/p90/p99/max: ${mm(per.p50)} / ${mm(per.p90)} / ${mm(per.p99)} / ${mm(per.max)}; workers over 30M = ${per.over_30m_workers} (${pct(per.over_30m_share)} of tokens)`);
  lines.push('');
  lines.push(...markdownTable(
    ['generation', 'workers', 'context tokens', 'share'],
    result.shape.generation.map((row) => [row.bucket, row.workers, bTokens(row.context_tokens), pct(row.share)]),
  ));
  lines.push('');
  lines.push(...markdownTable(
    ['terminal status', 'workers', 'context tokens'],
    result.shape.terminal.map((row) => [row.status, row.workers, bTokens(row.context_tokens)]),
  ));
  lines.push(`Review profile: ${result.shape.review_profile.workers} workers, ${bTokens(result.shape.review_profile.context_tokens)} (${pct(result.shape.review_profile.share)})`);
  lines.push('');
  lines.push(...markdownTable(
    ['context bucket', 'calls', 'context tokens'],
    result.shape.context_buckets.map((row) => [row.bucket, row.calls, bTokens(row.context_tokens)]),
  ));
  lines.push('');
  lines.push('## 1.5 By generation');
  lines.push(...markdownTable(
    ['generation', 'workers reaching it', 'calls', 'context tokens', 'share of tokens', 'first-call ctx p50 / p90', 'mean ctx / call'],
    result.byGeneration.buckets.map((row) => [
      row.generation, row.workers, row.calls, bTokens(row.context_tokens), pct(row.share),
      `${numText(row.first_call_context_p50)} / ${numText(row.first_call_context_p90)}`,
      numText(row.mean_context_per_call),
    ]),
  ));
  lines.push('');
  const generations = result.byGeneration;
  lines.push(`Generation source missing: ${generations.generation_source_missing_workers} workers with no usage_delegations row on this box (their calls count as generation 1)`);
  lines.push(`Cache-hit share of the first call of a resumed generation (g >= 2): ${pct(generations.resume_first_call.cache_hit_share)} (${generations.resume_first_call.calls} calls, ${bTokens(generations.resume_first_call.context_tokens)})`);
  lines.push(`Cache-hit share of every other call: ${pct(generations.other_calls.cache_hit_share)} (${generations.other_calls.calls} calls, ${bTokens(generations.other_calls.context_tokens)})`);

  if (result.transcripts) {
    lines.push('');
    lines.push('## 1.4 Context attribution (carried char-calls)');
    for (const [harness, label] of [['claude', 'Claude harness'], ['codex', 'Codex harness']]) {
      const section = result.transcripts[harness];
      lines.push('');
      lines.push(`### ${label} (${harness === 'claude' ? section.transcripts : section.rollouts} ${harness === 'claude' ? 'transcripts' : 'rollouts'}, ${section.calls} calls)`);
      lines.push(...markdownTable(
        ['category', 'items', 'chars (M)', 'carried (G)', 'share', 'items >20k'],
        section.categories.map((row) => [row.category, row.items, row.chars_m, row.carried_g, pct(row.share), row.items_over_20k]),
      ));
      if (harness === 'claude') {
        lines.push(`first-call ctx p10/p50/p90: ${numText(section.first_call_context_p10)} / ${numText(section.first_call_context_p50)} / ${numText(section.first_call_context_p90)}`);
        lines.push(`per-transcript peak ctx p50/p90/max: ${numText(section.peak_context_p50)} / ${numText(section.peak_context_p90)} / ${numText(section.peak_context_max)}`);
        lines.push(`compactions ${section.compactions} in ${section.compacted_transcripts} of ${section.transcripts} transcripts; ctx before compact p10/p50/p90 ${numText(section.compact_before_p10)} / ${numText(section.compact_before_p50)} / ${numText(section.compact_before_p90)}; after ${numText(section.compact_after_p10)} / ${numText(section.compact_after_p50)} / ${numText(section.compact_after_p90)}`);
        lines.push(`Read results ${section.read_results}, repeats of an already-read path ${section.read_repeats} (${pct(section.read_repeat_share)}), repeat carry ${pct(section.read_repeat_carry_share)} of total`);
      } else {
        lines.push(`visible/real p50/p90: ${numText(round(section.visible_ratio_p50, 4))} / ${numText(round(section.visible_ratio_p90, 4))}`);
        lines.push(`real ctx before compaction p10/p50/p90: ${numText(section.compact_before_p10)} / ${numText(section.compact_before_p50)} / ${numText(section.compact_before_p90)}; compactions ${section.compactions}`);
        lines.push(`per-session peak ctx p50/p90/max: ${numText(section.peak_context_p50)} / ${numText(section.peak_context_p90)} / ${numText(section.peak_context_max)}`);
        lines.push(`context windows reported: ${Object.entries(section.context_windows).map(([k, v]) => `${k} (${v})`).join(' · ') || '(none)'}`);
      }
    }
    // the alarm, aggregate-only (counts and one window number, never a path).
    const warnings = compactionAlarmWarnings(result.transcripts);
    if (warnings.length) { lines.push(''); lines.push(...warnings); }
  } else {
    lines.push('');
    lines.push('## 1.4 Context attribution: skipped (pass --transcripts)');
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------ *
 * run
 * ------------------------------------------------------------------ */

function buildResult(args, dataDir, usageDb, coreDb) {
  const index = readWorkerIndex(coreDb);
  const ledger = readCalls(usageDb, args, index);
  const result = {
    window: { since: args.since, until: args.until },
    // `all` is the reported spelling of "no filter" (there is no default model to name here).
    model: args.model ? args.model : 'all',
    totals: table11(ledger.totals, ledger.workerTotals),
    by_harness: null,
    shape: null,
    // Per-generation breakdown, keyed `byGeneration`.
    byGeneration: null,
    transcripts: null,
  };
  result.totals.worker_sessions = ledger.byWorker.size;
  result.by_harness = table12(ledger.byProvider, ledger.bySession, null);
  result.shape = table13(ledger.byWorker, ledger.calls, index);
  result.byGeneration = table15(ledger.calls, index, readDelegationEdges(usageDb));
  return { result, ledger, index };
}

/**
 * The whole tool: parses argv, reads, prints, and RETURNS the exit code. Nothing here calls
 * `process.exit` or writes to `process.stdout`/`process.stderr` directly -- output goes through the
 * injected `io` sinks, so a unit test can drive the real entry point in process (a test in the
 * `tests/` tier may not spawn one) and assert on both the text and the code.
 *
 * `io` defaults to the real streams; `--json <file>` is still a real file write, the one file this
 * tool is allowed to create.
 */
async function main(argv, io = {}) {
  const out = io && io.stdout ? io.stdout : process.stdout;
  const err = io && io.stderr ? io.stderr : process.stderr;
  try {
    const args = parseArgs(argv);
    if (args.help) { out.write(`${usage()}\n`); return 0; }
    const dataDir = resolveDataDir(args.dataDir);
    for (const name of ['usage.db', 'core.db']) {
      if (!fs.existsSync(path.join(dataDir, name))) {
        err.write(`worker-token-census: ${name} not found under the data dir\n`);
        return 2;
      }
    }
    const usageDb = openReadOnlyDb(path.join(dataDir, 'usage.db'));
    const coreDb = openReadOnlyDb(path.join(dataDir, 'core.db'));
    try {
      const { result, ledger } = buildResult(args, dataDir, usageDb, coreDb);
      if (args.transcripts) {
        const scanned = await scanTranscripts(usageDb, ledger.calls, ledger.byWorker, args);
        result.transcripts = transcriptSection(scanned);
        // compaction column is a transcript-side fact: fill it in now that the pass ran.
        const codexCompactions = result.transcripts.codex.compactions;
        const claudeCompactions = result.transcripts.claude.compactions;
        for (const row of result.by_harness) {
          if (row.harness === 'codex') row.compactions = codexCompactions;
          else if (row.harness === 'claude') row.compactions = claudeCompactions;
        }
      }
      if (args.json === true) {
        out.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        out.write(`${renderText(result)}\n`);
        if (args.json) fs.writeFileSync(args.json, `${JSON.stringify(result, null, 2)}\n`);
      }
    } finally {
      usageDb.close();
      coreDb.close();
    }
    return 0;
  } catch (error) {
    if (error instanceof UsageError) { err.write(`worker-token-census: ${error.message}\n${usage()}\n`); return 2; }
    err.write(`worker-token-census: ${error && error.stack ? error.stack : error}\n`);
    return 1;
  }
}

module.exports = {
  parseArgs,
  resolveDataDir,
  openReadOnlyDb,
  hasTable,
  tableColumns,
  readWorkerIndex,
  readCalls,
  contextOf,
  table11,
  table12,
  table13,
  table15,
  readDelegationEdges,
  generationIndexAt,
  bashCategory,
  shellCategory,
  textLen,
  scanClaudeTranscript,
  scanCodexTranscript,
  scanTranscripts,
  transcriptSection,
  compactionAlarmWarnings,
  ALARM_MIN_TRANSCRIPTS,
  // Re-exported so the alarm test asserts against the SAME window the launch pins.
  WORKER_CONTEXT_POLICY,
  renderText,
  buildResult,
  usage,
  UsageError,
  q,
  main,
};

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}

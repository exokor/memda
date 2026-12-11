'use strict';

// The AI-paste shingle index — one cheap, explainable overlap test.
//
// The owner's strongest voice evidence is their own prose — but an owner row can be a verbatim
// paste of an assistant's draft, so AI text must never be treated as voice evidence. This module
// builds one cheap, explainable overlap test: which n-word shingles of a text also occur in any
// recent assistant FINAL. `classifyAuthorship` turns `overlap(text) >= 0.5` into `ai_assisted`.
//
// Source of truth is CTM's conversation store (`packages/ctm/lib/conversation-store-v2.js`):
//   conversation_text_items_v2(item_id, stable_key, session_id, turn_id, kind, text, content_hash,
//     provenance, provider, model, source_event_digest, provider_message_digest, created_at_ms,
//     content_version, updated_at_ms)
// Assistant finals are the rows with `kind = 'assistant_final'` (the CHECK constraint's other kinds
// are user_prompt/context_note/assistant_progress/assistant_reasoning/reasoning_hidden/
// assistant_progress_summary/assistant_context_summary — only the final is the model's answer).
//
// The build is OFF-THREAD. `getAiShingleIndex()`/`getAgentTextIndex()` are synchronous and
// never build on the calling thread: they return the current index whatever its age, and start
// a worker build when none exists or the index is stale. The
// returned index is a sorted, duplicate-free Float64Array looked up by binary search. The
// synchronous `buildAiShingleIndex`/`buildAgentDocPayloadIndex` builders stay exported for tests and
// `memory/relabel-backfill.js`.
//
// No new dependency: the shingle hash is a small inline 52-bit FNV-1a-style combine (a Number stays
// exact to 2^53).

const path = require('node:path');
const { Worker } = require('node:worker_threads');

// Seam: `lib/` may not require the rest of memda (lint/dependency-rules.json ladder
// shared-memda: packages/agent/lib -> shared|packages/agent/lib only), so the CTM db opener + path resolver come
// from the composition root (mcp-server.js) or from a test, exactly like this project's other
// lib/ collaborators. Unwired => the index reports "unavailable" (null), never throws.
let _openCtmDb = null;
let _resolveCtmDbPath = null;

// Test seam: a worker factory so a test injects a fake worker and never spawns real threads
// unless it means to. Production uses the real `worker_threads.Worker` for the file beside us.
function _defaultSpawnWorker(workerData) {
  return new Worker(path.resolve(__dirname, '..', 'workers', 'ai-shingle-index-worker.js'), {
    workerData,
    // An unsampled `.all()` costs hundreds of MB RSS; sampling divides the hashes
    // by SAMPLE_MOD, and this bounds the rest.
    resourceLimits: { maxOldGenerationSizeMb: 512 },
  });
}
let _spawnWorker = _defaultSpawnWorker;
// Seam: the first-index wait. `null` -> INDEX_WAIT_MS; a test shrinks it through this option,
// never by mutating process.env at module top level.
let _indexWaitMs = null;

function configureAiShingleIndex({ openCtmDb, resolveCtmDbPath, spawnWorker, indexWaitMs } = {}) {
  if (typeof openCtmDb === 'function') _openCtmDb = openCtmDb;
  if (typeof resolveCtmDbPath === 'function') _resolveCtmDbPath = resolveCtmDbPath;
  if (typeof spawnWorker === 'function') _spawnWorker = spawnWorker;
  if (Number.isFinite(Number(indexWaitMs))) _indexWaitMs = Number(indexWaitMs);
}

const DEFAULT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000; // The previous 30 days
const DEFAULT_N = 8;
const DEFAULT_MAX_ROWS = 200 * 1000; // rows, not tokens
const CACHE_TTL_MS = 10 * 60 * 1000;
// Memory bound (an unsampled `.all()` over a month of assistant finals yields millions of
// distinct 8-shingles and hundreds of MB RSS). Hash-mod sampling keeps the same 1-in-SAMPLE_MOD
// shingles on BOTH sides, so overlap() stays an unbiased estimate of the full ratio; MAX_SHINGLES is
// a hard ceiling under V8's Set limit (~16.7M) for a host with far more history.
const SAMPLE_MOD = 4;
const MAX_SHINGLES = 4000000;
// The pack and the check wait this long for a FIRST index (the worker build), then proceed
// with the `ai_index_pending` gap. A full rebuild (window eviction) runs when the base
// build is older than a day.
const INDEX_WAIT_MS = 240 * 1000;
const FULL_REBUILD_MS = 24 * 60 * 60 * 1000;

// \p{L}\p{N}\p{M} over the lowercased, NFKC-normalised text: Unicode letters/digits/combining marks
// form a run, everything else (punctuation, whitespace, emoji) is a separator. `\p{M}` keeps a
// combining mark inside the token it follows (Devanagari, Arabic, Hebrew, Vietnamese, any decomposed
// spelling) — mirrors packages/shared/owner-sinks.js#tokenize, which copied this module's tokenizer.
const TOKEN_RE = /[\p{L}\p{N}\p{M}]+/gu;
// NFKC is only meaningful for text that holds a non-ASCII character; the guard keeps the common case
// (ASCII prose, JSON, code) on exactly the code path it was on before.
const NON_ASCII_RE = /[^\x00-\x7f]/;

/** Lower-case, then NFKC-normalise when the text holds a non-ASCII character. */
function normaliseForMatch(text) {
  const s = String(text == null ? '' : text).toLowerCase();
  return NON_ASCII_RE.test(s) ? s.normalize('NFKC') : s;
}

function tokenize(text) {
  const matches = normaliseForMatch(text).match(TOKEN_RE);
  return matches || [];
}

// Two independent 32-bit passes over the string -> one 52-bit number (exactly representable as a
// double: (2^32-1) * 2^21 + (2^21-1) = 2^53-1).
function hashText(str) {
  let h = 0x811c9dc5; // FNV-1a 32-bit offset basis
  let g = 0x9e3779b9;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    h = Math.imul(h ^ code, 0x01000193) >>> 0;
    g = Math.imul(g ^ (code + 0x85ebca6b), 0x85ebca6b) >>> 0;
  }
  return (h >>> 0) * 0x200000 + ((g >>> 11) >>> 0);
}

// The shingle identity: n consecutive tokens, joined by a single space, hashed. Hashing the
// joined window (rather than combining per-token hashes) keeps one definition for both the index
// and `overlap`, so the two sides can never drift.
function shingleHashes(text, n) {
  const tokens = tokenize(text);
  if (tokens.length < n) return [];
  const out = [];
  for (let i = 0; i + n <= tokens.length; i += 1) {
    out.push(hashText(tokens.slice(i, i + n).join(' ')));
  }
  return out;
}

// The sampled subset both sides use (see SAMPLE_MOD).
function sampledShingles(text, n) {
  return shingleHashes(text, n).filter((hash) => hash % SAMPLE_MOD === 0);
}

/** Binary search for `value` in an ascending Float64Array. */
function _sortedHas(sorted, value) {
  let lo = 0;
  let hi = sorted.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const v = sorted[mid];
    if (v === value) return true;
    if (v < value) lo = mid + 1; else hi = mid - 1;
  }
  return false;
}

/**
 * The same {overlap,size,shingles,truncated,built_at_ms,n} shape `buildAiShingleIndex`
 * returns, over a sorted, duplicate-free `Float64Array` of sampled shingle hashes. `overlap(text)`
 * dedups the text's sampled hashes and counts those present by binary search — the SAME distinct-hash
 * ratio the Set-based builder returns, so `classifyAuthorship`'s verdict cannot change.
 * @param {Float64Array|number[]} sorted  ascending, duplicate-free hashes
 * @returns {{overlap:(text:any)=>number, size:number, shingles:number, truncated:boolean, built_at_ms:number, n:number}}
 */
function indexFromSortedHashes(sorted, { n = DEFAULT_N, size = 0, truncated = false, builtAtMs = Date.now() } = {}) {
  const width = Number.isFinite(Number(n)) && Number(n) >= 1 ? Math.trunc(Number(n)) : DEFAULT_N;
  const arr = sorted instanceof Float64Array ? sorted : Float64Array.from(sorted || []);
  return {
    n: width,
    size: Number(size) || 0,
    shingles: arr.length,
    truncated: Boolean(truncated),
    built_at_ms: Number(builtAtMs),
    // |distinct text shingles present in the index| / |distinct text shingles|; a text shorter than
    // n tokens has no shingle and scores 0 (never NaN).
    overlap(text) {
      const hashes = sampledShingles(text, width);
      if (!hashes.length) return 0;
      const seen = new Set(hashes);
      let hit = 0;
      for (const hash of seen) if (_sortedHas(arr, hash)) hit += 1;
      return hit / seen.size;
    },
  };
}

/**
 * Merge two ascending, duplicate-free hash arrays into a new one, O(a+b). A delta refresh
 * merges its (newest-first) result into the current index on the main thread — a bounded, cheap step
 * never a rebuild.
 * @param {Float64Array} a @param {Float64Array} b
 * @returns {Float64Array}
 */
function mergeSortedHashes(a, b) {
  const x = a || new Float64Array(0);
  const y = b || new Float64Array(0);
  if (!x.length) return y;
  if (!y.length) return x;
  const out = new Float64Array(x.length + y.length);
  let i = 0;
  let j = 0;
  let k = 0;
  while (i < x.length && j < y.length) {
    if (x[i] < y[j]) out[k++] = x[i++];
    else if (x[i] > y[j]) out[k++] = y[j++];
    else { out[k++] = x[i++]; j += 1; } // equal: keep one copy
  }
  while (i < x.length) out[k++] = x[i++];
  while (j < y.length) out[k++] = y[j++];
  return out.subarray(0, k);
}

/**
 * Build an in-memory AI-paste index over CTM's assistant finals.
 * Kept synchronous and exported: tests and `memory/relabel-backfill.js` build on an injected
 * handle. It is NOT called on a request path any more — the worker owns that.
 * @param {{db?: object, sinceMs?: number, nowMs?: number, n?: number, maxRows?: number}} [options]
 * @returns {{overlap:(text:any)=>number, size:number, shingles:number, built_at_ms:number, n:number}}
 */
function buildAiShingleIndex({ db, sinceMs, nowMs = Date.now(), n = DEFAULT_N, maxRows = DEFAULT_MAX_ROWS } = {}) {
  const width = Number.isFinite(Number(n)) && Number(n) >= 1 ? Math.trunc(Number(n)) : DEFAULT_N;
  const since = Number.isFinite(Number(sinceMs)) ? Number(sinceMs) : Number(nowMs) - DEFAULT_WINDOW_MS;
  const rowCap = Number.isFinite(Number(maxRows)) ? Math.max(0, Math.trunc(Number(maxRows))) : DEFAULT_MAX_ROWS;

  const shingles = new Set();
  let rowsRead = 0;
  let truncated = false;
  if (db) {
    let rows = [];
    try {
      rows = db.prepare(
        `SELECT text FROM conversation_text_items_v2
          WHERE kind = 'assistant_final' AND created_at_ms >= ?
          ORDER BY created_at_ms DESC
          LIMIT ?`,
      ).iterate(since, rowCap); // iterate(): never hold the whole window's text at once
    } catch {
      rows = []; // expected: the injected handle has no conversation_text_items_v2 -> an empty index
    }
    for (const row of rows) {
      for (const hash of sampledShingles(row?.text, width)) shingles.add(hash);
      rowsRead += 1;
      if (shingles.size >= MAX_SHINGLES) { truncated = true; break; } // newest first: the cap drops the oldest
    }
  }

  return {
    n: width,
    size: rowsRead,
    shingles: shingles.size,
    truncated,
    built_at_ms: Number(nowMs),
    overlap(text) {
      const hashes = sampledShingles(text, width);
      if (!hashes.length) return 0;
      const seen = new Set(hashes);
      let hit = 0;
      for (const hash of seen) if (shingles.has(hash)) hit += 1;
      return hit / seen.size;
    },
  };
}

/**
 * The same shingle index over the document
 * text CTM recorded an agent WRITING (`agent_doc_write_payloads`, filled by CTM's agent-doc-write pass
 * from provider transcripts). Pure over an injected handle, exactly like buildAiShingleIndex — the
 * shingle definition, sampling and ceilings are the SAME CODE, so the two sides can never drift.
 * A missing table (a CTM DB predating the pass) is an empty index, never an error.
 * @param {{db?: object, nowMs?: number, n?: number, maxRows?: number}} [options]
 * @returns {{overlap:(text:any)=>number, size:number, shingles:number, built_at_ms:number, n:number}}
 */
function buildAgentDocPayloadIndex({ db, nowMs = Date.now(), n = DEFAULT_N, maxRows = DEFAULT_MAX_ROWS } = {}) {
  const width = Number.isFinite(Number(n)) && Number(n) >= 1 ? Math.trunc(Number(n)) : DEFAULT_N;
  const rowCap = Number.isFinite(Number(maxRows)) ? Math.max(0, Math.trunc(Number(maxRows))) : DEFAULT_MAX_ROWS;

  const shingles = new Set();
  let rowsRead = 0;
  let truncated = false;
  if (db) {
    let rows = [];
    try {
      rows = db.prepare(
        `SELECT text FROM agent_doc_write_payloads
          ORDER BY created_at_ms DESC
          LIMIT ?`,
      ).iterate(rowCap); // iterate(): never hold the whole history's payloads at once
    } catch {
      rows = []; // expected: the injected handle has no agent_doc_write_payloads table -> an empty index
    }
    for (const row of rows) {
      for (const hash of sampledShingles(row?.text, width)) shingles.add(hash);
      rowsRead += 1;
      if (shingles.size >= MAX_SHINGLES) { truncated = true; break; } // newest first: the cap drops the oldest
    }
  }

  return {
    n: width,
    size: rowsRead,
    shingles: shingles.size,
    truncated,
    built_at_ms: Number(nowMs),
    overlap(text) {
      const hashes = sampledShingles(text, width);
      if (!hashes.length) return 0;
      const seen = new Set(hashes);
      let hit = 0;
      for (const hash of seen) if (shingles.has(hash)) hit += 1;
      return hit / seen.size;
    },
  };
}

// ── The off-thread, stale-while-revalidate index state ─────────────────────────────────────

/**
 * One source's cached index. `sorted`/`highWaterMs`/`baseBuiltAtMs`/`refreshedAtMs`/`inflight` are
 * the cached state; `index` is the object handed to callers. Exactly one build runs at a time per
 * source (`inflight`), and a worker error keeps `index`.
 */
function _newSourceState() {
  return {
    index: null, sorted: null, n: DEFAULT_N, size: 0, truncated: false,
    highWaterMs: 0, baseBuiltAtMs: 0, refreshedAtMs: 0, inflight: null, unavailable: false,
  };
}

const _finalsState = _newSourceState(); // getAiShingleIndex: the 30-day window
let _agentFinalsState = _newSourceState(); // getAgentTextIndex: ALL history (sinceMs 0, still row-capped)
let _payloadsState = _newSourceState(); // getAgentTextIndex: agent_doc_write_payloads
let _agentComposed = null; // the stable getAgentTextIndex() object over `finals` + `payloads`

/** The full-build floor — the pack's window, or 0 for the all-history / payloads sources. */
function _fullSinceMs(source, opts) {
  return source === 'finals' && !opts.allHistory ? Date.now() - DEFAULT_WINDOW_MS : 0;
}

/** One warning per failure phase; a one-shot worker keeps the previous index and never retries here. */
function _logIndexError(error, phase) {
  const detail = error && error.message ? error.message : String(error);
  console.warn(`[memda] ai-shingle-index ${phase} failed: ${detail}`);
}

/**
 * Start one worker build. CTM access is checked on THIS thread with the injected
 * opener (open, then close); if it refuses — no db, a denied direct read (`CTM_PROCESS_ROLE`) — no
 * worker is spawned and the index stays null. At most one build per source is in flight.
 * @returns {Promise|null} the build promise, or null when nothing was started
 */
function _startBuild(state, source, kind, opts) {
  const env = opts.env || process.env;
  let dbPath = null;
  let handle = null;
  try {
    if (typeof _openCtmDb !== 'function' || typeof _resolveCtmDbPath !== 'function') {
      state.unavailable = true;
      return null;
    }
    dbPath = _resolveCtmDbPath(env);
    handle = _openCtmDb({ dbPath, readonly: true, env });
    if (!handle || !handle.db) {
      state.unavailable = true;
      return null;
    }
  } catch {
    // expected: no CTM DB on this host, or a denied direct read — the index stays null (unavailable)
    // and the caller reports the register as unknown, never treating the text as the owner's voice.
    state.unavailable = true;
    return null;
  } finally {
    try { handle?.close?.(); } catch { /* expected: closing a read-only handle that never opened */ }
  }
  state.unavailable = false;

  const n = Number.isFinite(Number(opts.n)) && Number(opts.n) >= 1 ? Math.trunc(Number(opts.n)) : DEFAULT_N;
  const maxRows = Number.isFinite(Number(opts.maxRows)) ? Math.max(0, Math.trunc(Number(opts.maxRows))) : DEFAULT_MAX_ROWS;
  const workerData = {
    dbPath,
    source,
    sinceMs: kind === 'delta' ? state.highWaterMs : _fullSinceMs(source, opts),
    n,
    maxRows,
    maxShingles: MAX_SHINGLES,
  };

  let worker;
  try {
    worker = _spawnWorker(workerData);
  } catch (error) {
    // expected: a worker that cannot be constructed keeps the previous index; the next stale read
    // starts a fresh one.
    _logIndexError(error, 'spawn');
    return null;
  }
  if (!worker || typeof worker.on !== 'function') return null;

  const promise = new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (state.inflight && state.inflight.promise === promise) state.inflight = null;
      resolve(state.index);
    };
    worker.on('message', (message) => { _applyBuildResult(state, source, kind, n, message); finish(); });
    worker.on('error', (error) => { _logIndexError(error, 'worker'); finish(); });
    worker.on('exit', (code) => {
      if (code !== 0) _logIndexError(new Error(`worker exited with code ${code}`), 'exit');
      finish();
    });
  });
  state.inflight = { kind, promise, worker };
  return promise;
}

/** Fold a build result into the state. A bad/failed result keeps the previous index. */
function _applyBuildResult(state, source, kind, n, message) {
  if (!message || message.ok !== true || !(message.hashes instanceof Float64Array)) {
    // REPORT: keep the previous index; a worker error is logged once, never thrown.
    if (message && message.ok === false) _logIndexError(message, 'worker-result');
    return;
  }
  const nowMs = Date.now();
  if (kind === 'delta' && state.sorted) {
    state.sorted = mergeSortedHashes(state.sorted, message.hashes);
    state.size += Number(message.rows) || 0;
    state.truncated = state.truncated || Boolean(message.truncated);
  } else {
    state.sorted = message.hashes;
    state.size = Number(message.rows) || 0;
    state.truncated = Boolean(message.truncated);
    state.baseBuiltAtMs = nowMs;
  }
  state.n = n;
  const highWater = Number(message.highWaterMs);
  if (Number.isFinite(highWater)) state.highWaterMs = highWater;
  state.refreshedAtMs = nowMs;
  state.index = indexFromSortedHashes(state.sorted, {
    n: state.n, size: state.size, truncated: state.truncated, builtAtMs: nowMs,
  });
}

/**
 * Read one source. Sync, never builds on this thread. Returns the current index whatever
 * its age (or null if none was ever built), starting a full build when none exists and a delta (or a
 * 24 h full rebuild) when the index is older than CACHE_TTL_MS. At most one build is in flight.
 */
function _readSource(state, source, opts) {
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
  if (!state.index) {
    if (!state.inflight) _startBuild(state, source, 'full', opts);
    return state.index;
  }
  if (nowMs - state.refreshedAtMs >= CACHE_TTL_MS && !state.inflight) {
    const full = nowMs - state.baseBuiltAtMs >= FULL_REBUILD_MS;
    _startBuild(state, source, full ? 'full' : 'delta', opts);
  }
  return state.index;
}

/** Resolve after `ms`, or when `promise` settles — the timer is cleared on settle and unref'd. */
function _raceTimeout(promise, ms) {
  if (!(Number(ms) > 0)) return Promise.resolve();
  return new Promise((resolve) => {
    let timer = setTimeout(done, Number(ms));
    if (timer && typeof timer.unref === 'function') timer.unref();
    function done() {
      if (timer) { clearTimeout(timer); timer = null; }
      resolve();
    }
    Promise.resolve(promise).then(done, done);
  });
}

/**
 * The process-wide index over CTM's assistant finals (the 30-day window), or null (NEVER
 * throws) when CTM's DB is unreadable. Sync: it returns the current index whatever its age and
 * starts an off-thread build; it NEVER builds on the calling thread. Callers that get null
 * report `ai_assisted:false` with an `ai_index_pending`/`ai_index_unavailable` gap.
 */
function getAiShingleIndex({ env = process.env, ...options } = {}) {
  return _readSource(_finalsState, 'finals', { env, ...options });
}

// The current index, any age, and never starts a build — the cheap read `search_memories` uses
// so it never pays a build on a request path.
function peekAiShingleIndex() {
  return _finalsState.index;
}

/**
 * A cheap predicate so the pack can tell a still-building index from an unreadable store.
 * `'ready'` — an index exists; `'unavailable'` — the CTM opener refused (no db / denied read);
 * `'pending'` — a build is in flight or about to start.
 */
function indexState() {
  if (_finalsState.index) return 'ready';
  if (_finalsState.unavailable) return 'unavailable';
  return 'pending';
}

/**
 * Resolve with the first index once one exists (starting a full build if none is in
 * flight), or with null after `waitMs`. Non-blocking: the wait is a cleared, unref'd timer.
 * @param {{waitMs?: number, env?: object}} [options]
 */
// Sync: starts whatever build is due and returns a promise ONLY when the caller must wait for a first
// index (none built yet, a build in flight); null when the index is ready or the CTM opener refused.
// Callers `if (wait) await wait;` so a ready/unavailable index adds no microtask turn: an
// unconditional await shifted runWritingCheck's synchronous prefix and hung a faked-timer test
// (its embedder deadline timer was registered after tick()).
function aiShingleIndexWait({ waitMs, env = process.env } = {}) {
  const state = _finalsState;
  const opts = { env };
  if (state.index) {
    if (!state.inflight && Date.now() - state.refreshedAtMs >= CACHE_TTL_MS) {
      _startBuild(state, 'finals', Date.now() - state.baseBuiltAtMs >= FULL_REBUILD_MS ? 'full' : 'delta', opts);
    }
    return null;
  }
  if (!state.inflight) _startBuild(state, 'finals', 'full', opts);
  const inflight = state.inflight;
  if (!inflight) return null; // the CTM opener refused: no build will start
  const ms = Number.isFinite(Number(waitMs)) ? Number(waitMs) : (_indexWaitMs ?? INDEX_WAIT_MS);
  return _raceTimeout(inflight.promise, ms);
}

async function ensureAiShingleIndex(options = {}) {
  const wait = aiShingleIndexWait(options);
  if (wait) await wait;
  return _finalsState.index;
}

/** Start the full build(s) at daemon start if none exist. Returns immediately. */
function warmAiShingleIndex({ env = process.env } = {}) {
  if (!_finalsState.index && !_finalsState.inflight) _startBuild(_finalsState, 'finals', 'full', { env });
  if (!_agentFinalsState.index && !_agentFinalsState.inflight) _startBuild(_agentFinalsState, 'finals', 'full', { env, allHistory: true });
  if (!_payloadsState.index && !_payloadsState.inflight) _startBuild(_payloadsState, 'payloads', 'full', { env });
}

/**
 * The one object this rule asks about: `overlap(text)` is the MAXIMUM overlap of
 * `text` with either corpus — the assistant finals CTM holds (ALL history: `sinceMs: 0`, still
 * row-capped) and the agent document-write payloads — so a paragraph copied out of a Doc an agent
 * wrote is caught even though it was never a chat message. Sync, stale-while-revalidate, never
 * builds on this thread; null when the CTM DB is unavailable or the opener is unwired, in which case
 * the caller reports the register as unknown rather than treating the text as the owner's voice.
 * @param {{env?: object}} [options]
 * @returns {{overlap:(text:any)=>number, sources:{finals:{size:number,truncated:boolean}, payloads:{size:number,truncated:boolean}}}|null}
 */
function getAgentTextIndex({ env = process.env, ...options } = {}) {
  const finals = _readSource(_agentFinalsState, 'finals', { env, allHistory: true, ...options });
  const payloads = _readSource(_payloadsState, 'payloads', { env, ...options });
  if (!finals && !payloads) return null;
  if (_agentComposed) return _agentComposed;
  _agentComposed = {
    overlap(text) {
      const f = _agentFinalsState.index ? _agentFinalsState.index.overlap(text) : 0;
      const p = _payloadsState.index ? _payloadsState.index.overlap(text) : 0;
      return Math.max(f, p);
    },
    get sources() {
      return {
        finals: {
          size: _agentFinalsState.index ? _agentFinalsState.index.size : 0,
          truncated: _agentFinalsState.index ? _agentFinalsState.index.truncated : false,
        },
        payloads: {
          size: _payloadsState.index ? _payloadsState.index.size : 0,
          truncated: _payloadsState.index ? _payloadsState.index.truncated : false,
        },
      };
    },
  };
  return _agentComposed;
}

/** Terminate a build the caller is dropping (test resets), so no worker outlives its state. */
function _abandonInflight(state) {
  const worker = state.inflight && state.inflight.worker;
  if (worker && typeof worker.terminate === 'function') {
    try { worker.terminate(); } catch { /* expected: best-effort teardown of a test-injected worker */ }
  }
  state.inflight = null;
}

function _resetAiShingleIndexCacheForTests() {
  _abandonInflight(_finalsState);
  Object.assign(_finalsState, _newSourceState());
}

function _resetAgentTextIndexCacheForTests() {
  _abandonInflight(_agentFinalsState);
  _abandonInflight(_payloadsState);
  _agentFinalsState = _newSourceState();
  _payloadsState = _newSourceState();
  _agentComposed = null;
}

function _resetAiShingleIndexWiringForTests() {
  _openCtmDb = null;
  _resolveCtmDbPath = null;
  _spawnWorker = _defaultSpawnWorker;
  _indexWaitMs = null;
  _resetAiShingleIndexCacheForTests();
  _resetAgentTextIndexCacheForTests();
}

module.exports = {
  buildAiShingleIndex,
  buildAgentDocPayloadIndex,
  indexFromSortedHashes,
  mergeSortedHashes,
  configureAiShingleIndex,
  getAiShingleIndex,
  getAgentTextIndex,
  peekAiShingleIndex,
  ensureAiShingleIndex,
  aiShingleIndexWait,
  warmAiShingleIndex,
  indexState,
  hashText,
  tokenize,
  shingleHashes,
  sampledShingles,
  SAMPLE_MOD,
  MAX_SHINGLES,
  DEFAULT_WINDOW_MS,
  DEFAULT_N,
  DEFAULT_MAX_ROWS,
  CACHE_TTL_MS,
  INDEX_WAIT_MS,
  FULL_REBUILD_MS,
  _resetAiShingleIndexCacheForTests,
  _resetAgentTextIndexCacheForTests,
  _resetAiShingleIndexWiringForTests,
};

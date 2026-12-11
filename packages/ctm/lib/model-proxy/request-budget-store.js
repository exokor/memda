'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { getDataDir } = require('../data-dir');
const { validTiming } = require('./worker-clock');
// The journal's ceiling bounds read the ONE source of truth. request-budget.js
// does not require this store (it requires worker-failure-classify/output-cap/worker-finalization/
// worker-clock only), so this import is acyclic.
const { LEGACY_LEASE_CEILING, TASK_LEASE_CEILING_MAX } = require('./request-budget');

const VERSION = 4; // v4 adds optional timing on admit/complete/lease/stop
const READER_VERSIONS = [1, 2, 3, 4]; // older budget journals remain readable
const MAX_JOURNAL_BYTES = 1024 * 1024;
const MAX_IDENTITY_PAGE_RECORDS = 512;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function validateIdentity(identity) {
  if (!identity || !UUID_RE.test(identity.ctmSessionId || '')
      || !Number.isSafeInteger(identity.generation) || identity.generation < 1) {
    throw new TypeError('worker request budget identity is invalid');
  }
}

const TERMINAL_KEYS = ['v', 'type', 'generation', 'at', 'unit', 'turns', 'providerRequests', 'outputTokens', 'durationMs', 'status', 'failureClass', 'terminalCode', 'extension', 'limits', 'writeToolCalls', 'filesChanged', 'linesAdded', 'linesRemoved', 'baselineChanged', 'toolCounts'];
const LIMIT_KEYS = ['maxTurns', 'maxProviderRequests', 'maxOutputTokensTotal', 'deadlineMs'];
const nullableCount = (value) => value === null || (Number.isSafeInteger(value) && value >= 0);
const boundedOpaque = (value) => value === null || (typeof value === 'string' && value.length <= 160 && /^[A-Za-z0-9._:@/+\-]+$/.test(value));

function validTerminalLimits(limits) {
  if (limits === null) return true;
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) return false;
  const keys = Object.keys(limits);
  if (keys.length !== LIMIT_KEYS.length || keys.some((key) => !LIMIT_KEYS.includes(key))) return false;
  return LIMIT_KEYS.every((key) => limits[key] === null || (Number.isSafeInteger(limits[key]) && limits[key] > 0));
}

function validToolCounts(value) {
  if (value === null) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return entries.length <= 24 && entries.every(([name, count]) => name.length <= 80 && Number.isSafeInteger(count) && count >= 0);
}

function validTerminalRecord(record) {
  if (!Object.keys(record).every((key) => TERMINAL_KEYS.includes(key))
      || !TERMINAL_KEYS.every((key) => Object.prototype.hasOwnProperty.call(record, key))) return false;
  return ['turn', 'request'].includes(record.unit)
    && nullableCount(record.turns) && nullableCount(record.providerRequests)
    && nullableCount(record.outputTokens) && nullableCount(record.durationMs)
    && ['failed', 'report_ready', 'exited'].includes(record.status)
    && ['budget', 'quota', 'transient', 'terminal', ''].includes(record.failureClass)
    && typeof record.terminalCode === 'string' && record.terminalCode.length <= 64 && /^[a-z0-9_]*$/.test(record.terminalCode)
    && Number.isInteger(record.extension) && record.extension >= 1 && record.extension <= 4
    && validTerminalLimits(record.limits)
    && nullableCount(record.writeToolCalls) && nullableCount(record.filesChanged)
    && nullableCount(record.linesAdded) && nullableCount(record.linesRemoved)
    && (record.baselineChanged === null || typeof record.baselineChanged === 'boolean')
    && validToolCounts(record.toolCounts);
}

function buildTerminalRecord(input = {}) {
  const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
  const positive = (value) => (Number.isSafeInteger(value) && value > 0 ? value : null);
  const code = typeof input.terminalCode === 'string' && input.terminalCode.length <= 64 && /^[a-z0-9_]*$/.test(input.terminalCode) ? input.terminalCode : '';
  let limits = null;
  if (input.limits && typeof input.limits === 'object' && !Array.isArray(input.limits)) {
    limits = Object.fromEntries(LIMIT_KEYS.map((key) => [key, positive(input.limits[key])]));
  }
  let toolCounts = null;
  if (input.toolCounts && typeof input.toolCounts === 'object' && !Array.isArray(input.toolCounts)) {
    toolCounts = Object.fromEntries(Object.entries(input.toolCounts)
      .filter(([name, n]) => name.length <= 80 && Number.isSafeInteger(n) && n >= 0).slice(0, 24));
  }
  return {
    v: VERSION, type: 'terminal',
    generation: input.generation,
    at: Number.isSafeInteger(input.at) && input.at >= 0 ? input.at : 0,
    unit: input.unit === 'request' ? 'request' : 'turn',
    turns: count(input.turns), providerRequests: count(input.providerRequests),
    outputTokens: count(input.outputTokens), durationMs: count(input.durationMs),
    status: ['failed', 'report_ready', 'exited'].includes(input.status) ? input.status : 'exited',
    failureClass: ['budget', 'quota', 'transient', 'terminal'].includes(input.failureClass) ? input.failureClass : '',
    terminalCode: code,
    extension: Number.isInteger(input.extension) && input.extension >= 1 && input.extension <= 4 ? input.extension : 1,
    limits,
    writeToolCalls: count(input.writeToolCalls), filesChanged: count(input.filesChanged),
    linesAdded: count(input.linesAdded), linesRemoved: count(input.linesRemoved),
    baselineChanged: typeof input.baselineChanged === 'boolean' ? input.baselineChanged : null,
    toolCounts,
  };
}

// `timing` is the optional v4 measurement envelope (basis/source/startedAt/
// activeElapsedMs/wallElapsedMs/absoluteExpiresAt) -- integer ms only, never a raw monotonic epoch.
const STOP_RECORD_KEYS = ['v', 'type', 'generation', 'kind', 'unit', 'limit', 'used', 'lease', 'leaseCeiling', 'unknownUsageRequests', 'timing', 'at'];
// Every key above except the timing envelope: a v1-v3 stop record carries no timing and keeps
// validating exactly as it did.
const STOP_REQUIRED_KEYS = STOP_RECORD_KEYS.filter((key) => key !== 'timing');
const STOP_OPTIONAL_KEYS = ['mode', 'reason', 'requestedBy']; // lead stop: optional strings, <= 512 bytes
const LEASE_RECORD_KEYS = ['v', 'type', 'generation', 'lease', 'timing', 'at'];
const STOP_UNITS = ['request', 'output_token', 'ms', 'truncation', 'none', 'lead'];

function validStopRecord(record) {
  // The version distinction. A v1 stop keeps leaseCeiling === 4
  // (LEGACY_LEASE_CEILING) and lease 1..4; only a v2 stop may carry a task ceiling in
  // [LEGACY_LEASE_CEILING, TASK_LEASE_CEILING_MAX] with lease 1..leaseCeiling — a v1 stop
  // claiming a higher ceiling is invalid.
  const v1 = record.v === 1;
  const ceiling = v1 ? LEGACY_LEASE_CEILING
    : (Number.isSafeInteger(record.leaseCeiling) && record.leaseCeiling >= LEGACY_LEASE_CEILING && record.leaseCeiling <= TASK_LEASE_CEILING_MAX ? record.leaseCeiling : null);
  if (ceiling === null || (v1 && record.leaseCeiling !== LEGACY_LEASE_CEILING)) return false;
  const optionalOk = STOP_OPTIONAL_KEYS.every((key) => !Object.prototype.hasOwnProperty.call(record, key)
    || (typeof record[key] === 'string' && Buffer.byteLength(record[key]) <= 512));
  return optionalOk && Object.keys(record).every((key) => STOP_RECORD_KEYS.includes(key) || STOP_OPTIONAL_KEYS.includes(key))
    && STOP_REQUIRED_KEYS.every((key) => Object.prototype.hasOwnProperty.call(record, key))
    && typeof record.kind === 'string' && /^[a-z0-9_]{1,64}$/.test(record.kind)
    && STOP_UNITS.includes(record.unit)
    && (record.timing === undefined || validTiming(record.timing))
    && nullableCount(record.limit) && nullableCount(record.used)
    && Number.isSafeInteger(record.lease) && record.lease >= 1 && record.lease <= ceiling
    && Number.isSafeInteger(record.unknownUsageRequests) && record.unknownUsageRequests >= 0;
}

function validLeaseRecord(record) {
  return Object.keys(record).every((key) => LEASE_RECORD_KEYS.includes(key))
    && (record.timing === undefined || validTiming(record.timing))
    && Number.isSafeInteger(record.lease) && record.lease >= 2 && record.lease <= TASK_LEASE_CEILING_MAX;
}

// The admit limits may carry the task carry-in. The four fields
// are optional (v1 admits predate them); when present they must be sane. The
// counts are any non-negative safe integer; the two lease fields are bounded
// (startLease 1..TASK_LEASE_CEILING_MAX, leaseCeiling LEGACY_LEASE_CEILING..TASK_LEASE_CEILING_MAX
// by the budget's own normalizeCarry).
const CARRY_COUNT_KEYS = ['priorRequests', 'priorOutputTokens'];
function validCarryLimits(limits) {
  for (const key of CARRY_COUNT_KEYS) {
    if (limits[key] !== undefined && (!Number.isSafeInteger(limits[key]) || limits[key] < 0)) return false;
  }
  for (const key of ['startLease', 'leaseCeiling']) {
    if (limits[key] !== undefined && (!Number.isSafeInteger(limits[key]) || limits[key] < 1 || limits[key] > TASK_LEASE_CEILING_MAX)) return false;
  }
  if (limits.leaseCeiling !== undefined && limits.leaseCeiling < LEGACY_LEASE_CEILING) return false;
  return true;
}

function validRecord(record, identity) {
  if (!record || !READER_VERSIONS.includes(record.v) || record.generation !== identity.generation
      || !Number.isSafeInteger(record.at) || record.at < 0) return false;
  if (record.type === 'terminal') return validTerminalRecord(record);
  if (record.type === 'stop') return validStopRecord(record);
  if (record.type === 'lease') return validLeaseRecord(record);
  if (typeof record.requestId !== 'string' || !/^\d+-\d+$/.test(record.requestId)) return false;
  const allowed = record.type === 'admit'
    // A v4 admit may carry the finalization `phase` ('working' | 'finalizing'); a
    // legacy record simply omits it and reads as 'working'.
    ? ['v', 'type', 'requestId', 'generation', 'reservation', 'phase', 'deadlineAt', 'limits', 'timing', 'at']
    // Complete records additionally journal input/cache-write token counts
    // and the display-only costUsd/pricingBasis (never read by stop logic), and the v4
    // timing envelope (optional: every older journal predates it).
    : ['v', 'type', 'requestId', 'generation', 'timing', 'at', 'status', 'stop', 'outputTokens', 'completedToolCalls', 'visibleTextBytes', 'streamIntegrity', 'durationMs', 'outputCapSource',
      'inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'costUsd', 'pricingBasis', 'retryAfterMs', 'invocationId', 'downstreamRequestId', 'downstreamResponseId'];
  if (Object.keys(record).some((key) => !allowed.includes(key))) return false;
  if (record.timing !== undefined && !validTiming(record.timing)) return false;
  if (record.type === 'admit') return (record.phase === undefined || record.phase === 'working' || record.phase === 'finalizing')
    && Number.isSafeInteger(record.reservation) && record.reservation > 0
    // `deadlineAt` is the nominal wall deadline minted with the generation. A v4
    // record validates it against the MINT epoch, because its own `at` may legitimately follow
    // it -- wall time advances through host sleep without spending the active allowance. A v1-v3
    // record keeps the legacy `deadlineAt >= at` check.
    && Number.isSafeInteger(record.deadlineAt) && record.deadlineAt >= 0
    && (record.timing ? record.deadlineAt >= record.timing.startedAt : record.deadlineAt >= record.at)
    && record.limits && typeof record.limits.revision === 'string' && /^[a-zA-Z0-9._:-]{1,64}$/.test(record.limits.revision)
    && Number.isSafeInteger(record.limits.maxProviderRequests) && record.limits.maxProviderRequests > 0
    && Number.isSafeInteger(record.limits.maxOutputTokensTotal) && record.limits.maxOutputTokensTotal > 0
    && Number.isSafeInteger(record.limits.maxOutputTokensPerRequest) && record.limits.maxOutputTokensPerRequest > 0
    && Number.isSafeInteger(record.limits.maxConsecutiveTruncationsNoAction) && record.limits.maxConsecutiveTruncationsNoAction > 0
    && Number.isSafeInteger(record.limits.deadlineMs) && record.limits.deadlineMs > 0
    // The four optional carry fields (v2); a v1 admit simply omits them.
    && validCarryLimits(record.limits);
  if (record.type !== 'complete' || typeof record.status !== 'number' && record.status !== null
      || !['end_turn', 'max_tokens', 'tool_use', 'stop_sequence', 'unknown'].includes(record.stop)
      || !['complete', 'incomplete', 'invalid', 'aborted', 'unknown'].includes(record.streamIntegrity)
      || !Number.isSafeInteger(record.completedToolCalls) || record.completedToolCalls < 0
      || !Number.isSafeInteger(record.visibleTextBytes) || record.visibleTextBytes < 0
      || !(record.retryAfterMs === undefined || record.retryAfterMs === null || (Number.isSafeInteger(record.retryAfterMs) && record.retryAfterMs >= 0))
      || record.durationMs !== null && (!Number.isSafeInteger(record.durationMs) || record.durationMs < 0)
      || record.outputTokens !== null && (!Number.isSafeInteger(record.outputTokens) || record.outputTokens < 0)) return false;
  if (record.type === 'complete' && (record.inputTokens !== undefined || record.cacheReadTokens !== undefined
      || record.cacheWriteTokens !== undefined || record.costUsd !== undefined || record.pricingBasis !== undefined)) {
    // display-only pricing fields (older journals predate them): all optional
    // and never consulted by admission/renewal/stop.
    const nullableTokenCount = (value) => value === null || (Number.isSafeInteger(value) && value >= 0);
    if (!nullableTokenCount(record.inputTokens) || !nullableTokenCount(record.cacheReadTokens) || !nullableTokenCount(record.cacheWriteTokens)) return false;
    if (record.costUsd !== null && !(typeof record.costUsd === 'number' && Number.isFinite(record.costUsd) && record.costUsd >= 0)) return false;
    if (!['usage_unknown', 'unpriced', 'model_registry', 'list_price_fallback'].includes(record.pricingBasis)) return false;
  }
  if (record.type === 'complete' && ['invocationId', 'downstreamRequestId', 'downstreamResponseId'].some((field) => Object.hasOwn(record, field) && !boundedOpaque(record[field]))) return false;
  return true;
}

function journalLocation(dataDir, identity) {
  const directory = path.join(path.resolve(dataDir), 'worker-request-budgets');
  return { directory, file: path.join(directory, `${identity.ctmSessionId}.${identity.generation}.jsonl`) };
}

async function readRequestBudgetJournalPage({ dataDir = getDataDir(), identity, offset = 0, maxBytes = MAX_JOURNAL_BYTES,
  maxRecords = MAX_IDENTITY_PAGE_RECORDS, fsImpl = fs.promises } = {}) {
  validateIdentity(identity);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(maxBytes) || maxBytes < 0
      || maxBytes > MAX_JOURNAL_BYTES || !Number.isSafeInteger(maxRecords) || maxRecords < 1 || maxRecords > MAX_IDENTITY_PAGE_RECORDS) {
    throw new RangeError('worker budget journal page limits are invalid');
  }
  const { directory, file } = journalLocation(dataDir, identity);
  let handle;
  try {
    let directoryStat;
    try { directoryStat = await fsImpl.lstat(directory); }
    catch (error) {
      if (error?.code === 'ENOENT') return { text: '', start: 0, offset: 0, readBytes: 0, size: 0, missing: true, unavailable: false, overflow: false };
      throw error;
    }
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink() || (directoryStat.mode & 0o077) !== 0) {
      return { text: '', start: offset, offset, readBytes: 0, size: null, missing: false, unavailable: true, overflow: false };
    }
    handle = await fsImpl.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || stat.size > MAX_JOURNAL_BYTES) {
      return { text: '', start: offset, offset, readBytes: 0, size: stat.size, missing: false, unavailable: true, overflow: false };
    }
    const start = offset <= stat.size ? offset : 0;
    const count = Math.min(Math.max(0, stat.size - start), maxBytes);
    if (!count) return { text: '', start, offset: start, readBytes: 0, size: stat.size, missing: false, unavailable: false, overflow: false };
    const buffer = Buffer.alloc(count);
    const { bytesRead } = await handle.read(buffer, 0, count, start);
    let pageLength = bytesRead;
    let records = 0;
    for (let index = 0; index < bytesRead; index += 1) {
      if (buffer[index] !== 0x0a) continue;
      records += 1;
      if (records === maxRecords) { pageLength = index + 1; break; }
    }
    const overflow = pageLength < bytesRead || start + pageLength < stat.size && records === maxRecords;
    return { text: buffer.toString('utf8', 0, pageLength), start, offset: start + pageLength,
      readBytes: bytesRead, size: stat.size, missing: false, unavailable: false, overflow };
  } catch (error) {
    if (error?.code === 'ENOENT') return { text: '', start: 0, offset: 0, readBytes: 0, size: 0, missing: true, unavailable: false, overflow: false };
    return { text: '', start: offset, offset, readBytes: 0, size: null, missing: false, unavailable: true, overflow: false };
  } finally {
    if (handle) await handle.close();
  }
}

function createRequestBudgetStore({ identity, dataDir = getDataDir(), fsImpl = fs.promises } = {}) {
  validateIdentity(identity);
  const { directory, file } = journalLocation(dataDir, identity);

  async function ensureDirectory() {
    await fsImpl.mkdir(directory, { recursive: true, mode: 0o700 });
    const stat = await fsImpl.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) throw new Error('worker budget journal directory is unsafe');
  }

  async function read() {
    await ensureDirectory();
    let stat;
    try { stat = await fsImpl.lstat(file); } catch (err) { if (err.code === 'ENOENT') return []; throw err; }
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || stat.size > MAX_JOURNAL_BYTES) throw new Error('worker budget journal is unsafe or oversized');
    const text = await fsImpl.readFile(file, 'utf8');
    const completeEnd = text.lastIndexOf('\n');
    const lines = completeEnd < 0 ? [] : text.slice(0, completeEnd).split('\n').filter(Boolean);
    if (completeEnd < text.length - 1) {
      const flags = fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0);
      const handle = await fsImpl.open(file, flags);
      try { await handle.truncate(completeEnd + 1); await handle.sync(); }
      finally { await handle.close(); }
    }
    const records = [];
    const requests = new Map();
    let sawTerminal = false;
    // At most ONE finalizing admission, and nothing admits work after it. Both are
    // structural journal invariants, so every reader of this store (mint, snapshot recovery, task
    // ledger) refuses an inconsistent journal instead of replaying a second final attempt.
    let sawFinalization = false;
    for (const line of lines) {
      let record;
      try { record = JSON.parse(line); } catch { throw new Error('worker budget journal contains malformed record'); }
      if (!validRecord(record, identity)) throw new Error('worker budget journal contains invalid record');
      // After the terminal record only an in-flight request's completion may still land (its `finally`).
      // Any OTHER record after it means the generation kept working, so that terminal was
      // stamped too early (a CTM boot read a surviving worker as lost). The later records are the
      // truth: the stale terminal is dropped and the generation reads on, so a resume never fails here;
      // a later terminal likewise supersedes an earlier one; a completion for a request never admitted
      // stays corrupt.
      if (sawTerminal && record.type === 'complete' && !requests.has(record.requestId)) {
        throw new Error('worker budget journal contains invalid record');
      }
      if (sawTerminal && record.type !== 'complete') {
        records.splice(records.findLastIndex((prior) => prior.type === 'terminal'), 1);
        sawTerminal = false;
      }
      if (record.type === 'terminal') { sawTerminal = true; records.push(record); continue; }
      if (record.type === 'stop') { records.push(record); continue; }
      if (record.type === 'lease') {
        // A renewal is refused the moment the generation enters finalizing (the live
        // budget appends nothing and returns worker_finalization_exhausted), so a lease record that
        // FOLLOWS a finalizing admit is an inconsistent journal -- it would restore an allowance
        // finalization never granted. Refuse it here, the same way the direct replay path does.
        if (sawFinalization) throw new Error('worker budget journal renews the lease after finalization');
        records.push(record);
        continue;
      }
      if (record.type === 'admit') {
        if (record.phase === 'finalizing') {
          if (sawFinalization) throw new Error('worker budget journal contains a second finalization admission');
          sawFinalization = true;
        } else if (sawFinalization) throw new Error('worker budget journal contains an admission after finalization');
      }
      const prior = requests.get(record.requestId);
      if (record.type === 'admit') {
        if (prior) throw new Error('worker budget journal contains duplicate request id');
        requests.set(record.requestId, { reservation: record.reservation, complete: false });
      } else {
        if (!prior || prior.complete) throw new Error('worker budget journal contains orphan completion');
        prior.complete = true;
      }
      records.push(record);
    }
    return records;
  }

  async function append(record) {
    await ensureDirectory();
    const encoded = Buffer.from(JSON.stringify({ v: VERSION, ...record }) + '\n');
    let currentSize = 0;
    try {
      const stat = await fsImpl.lstat(file);
      if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0) throw new Error('worker budget journal file is unsafe');
      currentSize = stat.size;
    } catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (currentSize + Buffer.byteLength(encoded) > MAX_JOURNAL_BYTES) throw new Error('worker budget journal byte limit exceeded');
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW || 0);
    const handle = await fsImpl.open(file, flags, 0o600);
    try {
      let written = 0;
      while (written < encoded.length) {
        const result = await handle.write(encoded, written, encoded.length - written, null);
        if (result.bytesWritten <= 0) throw new Error('worker budget journal write made no progress');
        written += result.bytesWritten;
      }
      await handle.sync();
    } finally { await handle.close(); }
  }

  return { read, append, filePath: file };
}

// The first `stop` record of a generation's journal, or null. Never rejects.
async function readStopRecord({ ctmSessionId, generation, dataDir = getDataDir(), fsImpl = fs.promises } = {}) {
  if (!UUID_RE.test(ctmSessionId || '') || !Number.isSafeInteger(generation) || generation < 1) return null;
  let text;
  try {
    text = await fsImpl.readFile(journalLocation(dataDir, { ctmSessionId, generation }).file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    console.warn(`[request-budget-store] stop record unreadable (${err && err.code ? err.code : 'unknown'})`);
    return null;
  }
  for (const line of text.split('\n')) {
    if (!line) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; /* expected: a torn or garbage line is skipped */ }
    if (record && record.type === 'stop' && record.generation === generation) return record;
  }
  return null;
}

// The task ledger. Reads EVERY generation journal of one worker
// session and sums it: the carry-in for a resumed generation's budget mint.
// The journals are the single source of truth; the caller's resume decides
// what to do with an unsafe or inconsistent journal — this rejects.
async function readTaskLedger({ ctmSessionId, dataDir = getDataDir(), fsImpl = fs.promises } = {}) {
  if (typeof ctmSessionId !== 'string' || !UUID_RE.test(ctmSessionId)) throw new TypeError('worker task ledger ctmSessionId is invalid');
  const directory = path.join(path.resolve(dataDir), 'worker-request-budgets');
  const generations = [];
  try {
    const names = await fsImpl.readdir(directory);
    for (const name of names) {
      const match = name.match(new RegExp(`^${ctmSessionId}\\.(\\d+)\\.jsonl$`));
      if (match && Number.isSafeInteger(Number(match[1])) && Number(match[1]) >= 1) generations.push(Number(match[1]));
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') return {
      priorRequests: 0, priorOutputTokens: 0, endLease: 1, leaseCeiling: 4,
      spend: { usd: null, pricedRequests: 0, unpricedRequests: 0 }, generations: [],
    };
    throw err;
  }
  generations.sort((a, b) => a - b);
  const rows = [];
  for (const generation of generations) {
    const records = await createRequestBudgetStore({ identity: { ctmSessionId, generation }, dataDir, fsImpl }).read();
    const terminal = records.find((record) => record.type === 'terminal') || null;
    const admits = records.filter((record) => record.type === 'admit');
    const leases = records.filter((record) => record.type === 'lease');
    const completes = records.filter((record) => record.type === 'complete');
    const terminalRequests = terminal && Number.isSafeInteger(terminal.providerRequests) ? terminal.providerRequests : null;
    const terminalOutput = terminal && Number.isSafeInteger(terminal.outputTokens) ? terminal.outputTokens : null;
    const priced = completes.filter((record) => typeof record.costUsd === 'number' && Number.isFinite(record.costUsd));
    // The journal's own admits/completions are the floor, never a ceiling. CTM's terminal
    // report is derived runtime telemetry: it can be stale (a runtime restart or a report written
    // before the proxy actor's own appends land) and it can legitimately lag a completion that the
    // writer journals after the terminal for an already-admitted id. The admit and known-completion
    // records are append-only observations made by this store itself, so a smaller terminal snapshot
    // cannot erase them. Math.max is a lower bound over two views of the SAME work, never an
    // addition -- a larger legacy terminal snapshot stays the bound -- and a null terminal count is
    // no bound at all, not a measured 0: usage no record observed stays unmeasured.
    const knownCompletionOutputTokens = completes.reduce((sum, record) => sum + (record.outputTokens || 0), 0);
    rows.push({
      generation,
      requests: Math.max(terminalRequests ?? 0, admits.length),
      outputTokens: Math.max(terminalOutput ?? 0, knownCompletionOutputTokens),
      // A v1 admit has no limits.startLease, so the fallback defaults to 1
      // (a v1 journal's endLease is always a number).
      endLease: leases.length ? Math.max(...leases.map((record) => record.lease)) : (admits.length ? admits[0].limits.startLease ?? 1 : 1),
      terminalStatus: terminal ? terminal.status : null,
      failureClass: terminal ? terminal.failureClass : null,
      spendUsd: completes.length && priced.length === completes.length ? priced.reduce((sum, record) => sum + record.costUsd, 0) : null,
      admits,
      completes,
      priced,
    });
  }
  const last = rows.at(-1) || null;
  const allCompletes = rows.flatMap((row) => row.completes);
  const pricedAll = allCompletes.filter((record) => typeof record.costUsd === 'number' && Number.isFinite(record.costUsd));
  return {
    priorRequests: rows.reduce((sum, row) => sum + row.requests, 0),
    priorOutputTokens: rows.reduce((sum, row) => sum + row.outputTokens, 0),
    endLease: last ? last.endLease : 1,
    leaseCeiling: last && last.admits.length && last.admits[0].limits.leaseCeiling !== undefined ? last.admits[0].limits.leaseCeiling : 4,
    spend: {
      usd: pricedAll.length ? pricedAll.reduce((sum, record) => sum + record.costUsd, 0) : null,
      pricedRequests: pricedAll.length,
      unpricedRequests: allCompletes.length - pricedAll.length,
    },
    generations: rows.map(({ generation, requests, outputTokens, endLease, terminalStatus, failureClass, spendUsd }) => ({
      generation, requests, outputTokens, endLease, terminalStatus, failureClass, spendUsd,
    })),
  };
}

module.exports = { createRequestBudgetStore, buildTerminalRecord, readStopRecord, readTaskLedger, readRequestBudgetJournalPage,
  MAX_JOURNAL_BYTES, MAX_IDENTITY_PAGE_RECORDS, UUID_RE, validRecord };

'use strict';

const fs = require('fs');
const transcriptSource = require('./transcript-source');
const path = require('path');
const { homeDir: homeDirectory } = require('@memda/shared/platform/fs-path.js');

// The ONE decoder. Before, this logic was
// duplicated -- session-utils.js's decodeProjectEntry had the backtracking search + a 10-minute
// TTL memo but no authoritative-transcript-cwd fallback; lib/resume-cwd.js's
// decodeClaudeProjectEntry had that fallback but no memo at all (a hot path). Every
// caller now goes through this file: session-utils.js's decodeProjectEntry,
// lib/resume-cwd.js's decodeClaudeProjectEntry, and server.js's decodeProjectEntry wrapper (which
// delegates to lib/resume-cwd.js) all resolve here.
//
// Memoization: a decode that resolves to a REAL, verified path (the backtracking search found an
// existing directory, or the transcript-cwd fallback read a real "cwd" field) is cached for the
// PROCESS LIFETIME -- that answer cannot become wrong without the entry itself changing, which
// never happens for an already-encoded Claude project dir name. A decode that falls through to
// the naive hidden-segment guess (no existing directory, no readable transcript) is a MISS, not a
// verified answer -- it is cached with the pre-existing 10-minute TTL so a project directory that
// shows up moments later (or a transcript that gets written) is picked up on the next walk after
// the TTL expires, instead of being pinned to a wrong guess for the life of the process.
//
// Dependency injection (`opts.existsSync` / `opts.projectDir` / `opts.claudeConfigDir` /
// `opts.homeDir`) is test-only -- tests-integration/resume-cwd.test.js is the only caller that
// passes it, always with a fresh entry per test. A call that supplies ANY of those bypasses the
// memo entirely (computed fresh, every time) so test-injected fakes never leak into, or get
// stale answers from, the shared process-lifetime cache. Every real production call site passes
// no opts at all (verified: `grep decodeClaudeProjectEntry\\(` finds exactly one non-test call,
// server.js's wrapper, with no second argument).

const { intFlag, registerFlag } = require('./env-flags');

registerFlag('CTM_DECODE_PROJECT_ENTRY_MEMO_MAX', {
  kind: 'int',
  default: 20000,
  desc: 'Upper bound on each of the two process-lifetime decode memos in lib/decode-project-entry.js '
    + '(verified answers and TTL-bounded fallback guesses). Both are keyed by project-directory entry, '
    + 'so past this many distinct entries the oldest is evicted and re-decoded on its next call. '
    + '0 or a negative value keeps every entry (the pre-cap behaviour).',
  expires: null,
});

const FALLBACK_TTL_MS = 10 * 60 * 1000;
// The memo tables are keyed by project-directory entry, so they are bounded by the number of
// entries an owner has ever had -- not by anything this process controls. The worker that reads
// them is the one running under a fixed heap cap, so a cap (oldest evicted first; a Map iterates
// in insertion order) turns "one entry per project forever" into "one entry per project per
// window", at the cost of a re-decode for an evicted entry.
const DEFAULT_MEMO_MAX_ENTRIES = 20000;
const _successMemo = new Map(); // entry -> decoded path (process lifetime; verified answers only)
const _fallbackMemo = new Map(); // entry -> { value, decodedAt } (10-minute TTL; unverified guesses)

function _memoMaxEntries() {
  const value = Number(intFlag('CTM_DECODE_PROJECT_ENTRY_MEMO_MAX', DEFAULT_MEMO_MAX_ENTRIES));
  if (!Number.isFinite(value) || value <= 0) return 0; // 0 = unlimited (pre-cap behaviour)
  return Math.floor(value);
}

function _memoSet(memo, key, value) {
  const max = _memoMaxEntries();
  if (max > 0 && !memo.has(key)) {
    while (memo.size >= max) {
      const oldest = memo.keys().next().value;
      if (oldest === undefined) break;
      memo.delete(oldest);
    }
  }
  // Delete before set: `Map.set` on a live key keeps its ORIGINAL position, which would leave the
  // insertion order stale and make the eviction order (and the expired sweep below) wrong.
  memo.delete(key);
  memo.set(key, value);
}

function resetDecodeProjectEntryMemo() {
  _successMemo.clear();
  _fallbackMemo.clear();
}

// Test seam: the two memo sizes, so a cap can be asserted without reaching into the module scope.
function _decodeMemoSizes() {
  return { success: _successMemo.size, fallback: _fallbackMemo.size, max: _memoMaxEntries() };
}

// Claude records the real cwd in EVERY transcript line (`"cwd":"…"`). Because the project-dir
// name is lossy (every non-alphanumeric -> '-'), that field is the only lossless way to recover a
// path whose segment held a '.'/'_'/space/'@'. Read the head of one transcript and pull the first
// cwd. Best-effort: any error -> ''.
function _readTranscriptCwd(filePath, opts = {}) {
  try {
    const text = transcriptSource.readTranscriptRangeSync(filePath, 0, 64 * 1024, { db: opts.db }).toString('utf8');
    const m = text.match(/"cwd"\s*:\s*"([^"]*)"/);
    return m ? m[1] : '';
  } catch {
    return '';
  }
}

function _readProjectDirCwd(projectDir, opts = {}) {
  let names;
  try { names = fs.readdirSync(projectDir); } catch { return ''; }
  // Prefer a live transcript over a `.bak`; otherwise first wins (one project dir maps to one
  // cwd in the overwhelmingly common case).
  const jsonls = names.filter((n) => n.endsWith('.jsonl'));
  for (const name of jsonls) {
    const cwd = _readTranscriptCwd(path.join(projectDir, name), opts);
    if (cwd) return cwd;
  }
  return '';
}

// Core decode, no memo. Returns { value, verified } -- verified=true iff the backtracking search
// found an existing directory, or the transcript fallback read a real cwd; verified=false iff the
// naive hidden-segment guess (hiddenFallback) is all that's left.
function _decodeProjectEntryCore(entry, opts = {}) {
  if (!entry || !String(entry).startsWith('-')) return { value: entry, verified: true };
  const existsSync = opts.existsSync || fs.existsSync;
  const parts = entry.slice(1).split('-');

  function hiddenFallback() {
    const merged = [];
    for (let i = 0; i < parts.length; i++) {
      if (parts[i] === '' && i + 1 < parts.length) merged.push('.' + parts[++i]);
      else merged.push(parts[i]);
    }
    while (merged.length > 0 && merged[merged.length - 1] === '') merged.pop();
    return '/' + merged.join('/');
  }

  function authoritative() {
    const projectDir = opts.projectDir
      || path.join(
        opts.claudeConfigDir || path.join(opts.homeDir || homeDirectory() || '', '.claude'),
        'projects',
        entry,
      );
    return _readProjectDirCwd(projectDir, opts);
  }

  if (parts.length > 12) {
    // Too deep for the exponential backtracking -- try the lossless transcript cwd first (it
    // sidesteps the heuristic entirely), then the naive hidden fallback.
    const auth = authoritative();
    return auth ? { value: auth, verified: true } : { value: hiddenFallback(), verified: false };
  }

  const memo = new Map();
  function solve(idx, current) {
    const key = `${idx}:${current}`;
    if (memo.has(key)) return memo.get(key);
    let result;
    if (idx >= parts.length) { result = existsSync(current) ? current : null; }
    else {
      // Claude Code encodes /.hidden/path as --hidden-path. Try that branch without losing
      // support for real double-hyphen names.
      if (parts[idx] === '' && idx + 1 < parts.length) {
        result = solve(idx + 2, current + '/.' + parts[idx + 1]);
      }
      if (!result) result = solve(idx + 1, current + '/' + parts[idx]);
      if (!result) result = solve(idx + 1, current + '-' + parts[idx]);
    }
    memo.set(key, result);
    return result;
  }

  const found = solve(1, '/' + parts[0]);
  if (found) return { value: found, verified: true };
  const auth = authoritative();
  if (auth) return { value: auth, verified: true };
  return { value: hiddenFallback(), verified: false };
}

// Pure, uncached decode -- kept for callers/tests that want the raw search with no memo
// involvement at all.
function decodeProjectEntryUncached(entry, opts = {}) {
  return _decodeProjectEntryCore(entry, opts).value;
}

// Memoized decode. See the header comment above for the memo/opts-bypass contract.
function decodeProjectEntry(entry, opts = {}) {
  const hasInjectedDeps = !!(opts && (opts.existsSync || opts.projectDir || opts.claudeConfigDir || opts.homeDir || opts.db));
  if (hasInjectedDeps) return _decodeProjectEntryCore(entry, opts).value;

  const cachedSuccess = _successMemo.get(entry);
  if (cachedSuccess !== undefined) return cachedSuccess;

  const cachedFallback = _fallbackMemo.get(entry);
  if (cachedFallback && Date.now() - cachedFallback.decodedAt < FALLBACK_TTL_MS) return cachedFallback.value;

  const { value, verified } = _decodeProjectEntryCore(entry, opts);
  // The fallback table is TTL-bounded but was write-only: an expired guess stayed until it was
  // overwritten, so a box that walked many one-off entries kept them all. Sweep the expired rows
  // on every write (cheap: the table is small and the sweep is bounded by the cap) so the TTL is
  // a real bound on size as well as on staleness.
  const expiredBefore = Date.now() - FALLBACK_TTL_MS;
  for (const [key, row] of _fallbackMemo) {
    if (row.decodedAt < expiredBefore) _fallbackMemo.delete(key);
    else break; // insertion-ordered: nothing older follows
  }
  if (verified) _memoSet(_successMemo, entry, value);
  else _memoSet(_fallbackMemo, entry, { value, decodedAt: Date.now() });
  return value;
}

// decodeClaudeProjectEntry is lib/resume-cwd.js's historical export name for this same decoder
// (kept so that module's public API is unchanged for its own callers/tests).
module.exports = {
  decodeProjectEntry,
  decodeClaudeProjectEntry: decodeProjectEntry,
  decodeProjectEntryUncached,
  resetDecodeProjectEntryMemo,
  _decodeMemoSizes,
};

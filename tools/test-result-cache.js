#!/usr/bin/env node
'use strict';

// The green-result cache. A hit is a CACHED
// verdict, never a PASS -- lookup() only ever returns what was recorded, and the
// caller decides what a CACHED row means for the receipt. record() stores both
// PASS and FAIL rows (red attribution reads the FAIL rows; they are never
// used to skip a spawn). Never in the repo, never under os.tmpdir() (reaped by
// the OS mid-run) -- ~/.cache (or $XDG_CACHE_HOME) only, and always through an
// explicit `dir` option so a test never touches the real cache.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  createTestResult, validateTestResult, validateCacheSourceRow,
  validateCachedSourceEvidence,
} = require('./test-result-schema');

// Only verified native source evidence can be reused. A green consumer first
// owns a labeled historical file-scope snapshot, never another execution.
const CACHE_METADATA_VERSION = 2;
const SNAPSHOT_LANE = 'cache-source-file-snapshot';
const CACHE_EVIDENCE_KIND = 'first-attempt-source-file-snapshot';
const DIGEST_RE = /^[a-f0-9]{64}$/;
const TREE_RE = /^[a-f0-9]{40}$/;
const runContexts = new WeakMap();

function sourceMemo({ context, dir, evidenceRoot, consumerReceiptPath }) {
  if (!context || (typeof context !== 'object' && typeof context !== 'function')) return null;
  const identity = JSON.stringify([path.resolve(dir), evidenceRoot, consumerReceiptPath]);
  let state = runContexts.get(context);
  if (!state || state.identity !== identity || state.fs !== fs) {
    state = { identity, fs, sources: new Map() };
    runContexts.set(context, state);
  }
  return state.sources;
}

function sourceVersion(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}

function readSourceIndex(receiptPath, memo) {
  const stat = fs.lstatSync(receiptPath);
  if (!stat.isFile() || stat.isSymbolicLink()) return null;
  const version = sourceVersion(stat), previous = memo?.get(receiptPath);
  if (previous && previous.version === version) return previous;
  if (memo) memo.delete(receiptPath);
  const bytes = fs.readFileSync(receiptPath), after = fs.lstatSync(receiptPath);
  if (!after.isFile() || after.isSymbolicLink() || sourceVersion(after) !== version) return null;
  const receipt = JSON.parse(bytes.toString('utf8'));
  if (!validateTestResult(receipt).ok || receipt.lane === SNAPSHOT_LANE || receipt.cacheEvidence) return null;
  const rows = new Map(), duplicates = new Set(), seen = new Set();
  for (const row of receipt.tests) {
    if (seen.has(row.file)) duplicates.add(row.file);
    seen.add(row.file);
    if (['PASS', 'FAIL'].includes(row.verdict) && row.cached !== true
      && typeof row.digest === 'string' && DIGEST_RE.test(row.digest)) rows.set(row.file, row);
  }
  // Private native-row index; do not retain full-suite phases/resources/usage.
  const index = { version, rows, duplicates, header: {
    tree: receipt.tree, lane: receipt.lane, verdict: receipt.verdict, planPath: receipt.planPath,
  }, receiptDigest: crypto.createHash('sha256').update(bytes).digest('hex') };
  if (memo) memo.set(receiptPath, index);
  return index;
}

function materializeOwnedSnapshot(source, { evidenceRoot, consumerReceiptPath, digest }) {
  let capsule, complete = false;
  try {
    fs.mkdirSync(evidenceRoot, { recursive: true });
    const rootStat = fs.lstatSync(evidenceRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;
    capsule = fs.mkdtempSync(path.join(evidenceRoot, 'cache-source-'));
    fs.chmodSync(capsule, 0o700);
    const copiedOutput = path.join(capsule, 'attempt-1.output');
    fs.copyFileSync(source.row.attempts[0].outputPath, copiedOutput,
      fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
    const copiedRow = JSON.parse(JSON.stringify(source.row));
    copiedRow.attempts[0].outputPath = copiedOutput;
    const native = copiedRow.attempts[0];
    const snapshot = createTestResult({
      tree: source.header.tree, artifactDigest: digest, lane: SNAPSHOT_LANE,
      phases: [{ id: copiedRow.file, startedAt: native.startedAt, finishedAt: native.finishedAt,
        durationMs: native.durationMs, verdict: copiedRow.verdict }],
      tests: [copiedRow], skips: copiedRow.skips.map(skip => ({ file: copiedRow.file, ...skip })),
      flaky: [], quarantined: copiedRow.quarantined,
      resources: { usage: null, leases: [{ file: copiedRow.file, ...native.resources }] },
      startedAt: native.startedAt, finishedAt: native.finishedAt,
      verdict: copiedRow.verdict, planPath: null, cachedCount: 0,
    });
    snapshot.cacheEvidence = {
      version: 1, kind: CACHE_EVIDENCE_KIND, inputDigest: digest, consumerReceiptPath,
      sourceReceiptPath: source.receiptPath, sourceReceiptDigest: source.receiptDigest,
      sourceLane: source.header.lane, sourceVerdict: source.header.verdict,
      sourcePlanPath: source.header.planPath,
    };
    const candidate = path.join(capsule, 'candidate.json'), snapshotPath = path.join(capsule, 'source.json');
    fs.writeFileSync(candidate, JSON.stringify(snapshot), { flag: 'wx', mode: 0o600 });
    const owned = validateCachedSourceEvidence({
      file: copiedRow.file, verdict: 'CACHED', cached: true, digest, source: candidate,
      attempts: [{ attempt: 0, verdict: 'CACHED', cached: true, source: candidate }],
    }, { consumerReceiptPath, cacheEvidenceRoot: evidenceRoot });
    if (!owned.ok) return null;
    fs.renameSync(candidate, snapshotPath);
    complete = true;
    return snapshotPath;
  } catch {
    return null;
  } finally {
    if (capsule && !complete) {
      // Only this call's NEW unique directory is ours to remove.
      try { fs.rmSync(capsule, { recursive: true, force: true }); } catch { /* unadvertised residue */ }
    }
  }
}

function defaultCacheDir({ env = process.env } = {}) {
  const xdg = env.XDG_CACHE_HOME;
  const base = xdg && xdg.trim() ? xdg : path.join(os.homedir(), '.cache');
  return path.join(base, 'ctm-memda-test-results');
}

function cachePathFor(digest, dir = defaultCacheDir()) {
  const d = String(digest);
  return path.join(dir, d.slice(0, 2), `${d}.json`);
}

// lookup(digest, { dir, file, evidenceRoot, consumerReceiptPath, context }) ->
// verified version-2 metadata | null.
//
// Without consumer arguments this returns verified HISTORICAL metadata for
// attribution/diagnosis (the launcher must not treat it as an owned green hit).
// With `evidenceRoot` + `consumerReceiptPath`, a PASS hit additionally OWNS a
// copied, labeled file-scope snapshot under that root and its returned
// `receiptPath` IS that snapshot. A FAIL hit is never a green hit and never
// materializes a snapshot. Bare metadata that cannot be opened, bound and
// qualified is a MISS -- never a silently upgraded hit.
function lookupDecision(digest, options = {}) {
  let failureReason = 'unknown';
  try {
    if (typeof digest !== 'string' || !DIGEST_RE.test(digest)
      || !options || typeof options !== 'object') return { value: null, reason: 'unknown' };
    const { dir: providedDir, file, evidenceRoot, consumerReceiptPath, context } = options;
    const dir = providedDir === undefined ? defaultCacheDir() : providedDir;
    if (typeof dir !== 'string' || !dir) return { value: null, reason: 'unknown' };
    const hasConsumer = evidenceRoot !== undefined || consumerReceiptPath !== undefined;
    if (hasConsumer && (typeof evidenceRoot !== 'string' || !path.isAbsolute(evidenceRoot)
      || typeof consumerReceiptPath !== 'string' || !path.isAbsolute(consumerReceiptPath))) return { value: null, reason: 'unknown' };
    failureReason = 'invalid-evidence';
    let metadataText;
    try {
      metadataText = fs.readFileSync(cachePathFor(digest, dir), 'utf8');
    } catch (error) {
      const missing = Boolean(error) && typeof error === 'object' && error.code === 'ENOENT';
      return { value: null, reason: missing ? 'no-entry' : 'invalid-evidence' };
    }
    let raw;
    try {
      raw = JSON.parse(metadataText);
    } catch (error) {
      return { value: null, reason: 'invalid-evidence' };
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.version !== CACHE_METADATA_VERSION
      || raw.inputDigest !== digest || !['PASS', 'FAIL'].includes(raw.verdict)
      || typeof raw.file !== 'string' || !raw.file.trim() || (file !== undefined && raw.file !== file)
      || typeof raw.tree !== 'string' || !TREE_RE.test(raw.tree)
      || typeof raw.receiptPath !== 'string' || !path.isAbsolute(raw.receiptPath)
      || typeof raw.recordedAt !== 'string' || Number.isNaN(Date.parse(raw.recordedAt))
      || typeof raw.hostId !== 'string' || !raw.hostId.trim() || /[\u0000-\u001f\u007f]/.test(raw.hostId)) return { value: null, reason: 'invalid-evidence' };
    const memo = sourceMemo({ context, dir, evidenceRoot, consumerReceiptPath });
    const index = readSourceIndex(raw.receiptPath, memo);
    if (!index || index.header.tree !== raw.tree || index.duplicates.has(raw.file)) return { value: null, reason: 'invalid-evidence' };
    const row = index.rows.get(raw.file);
    if (!validateCacheSourceRow(row, { file: raw.file, digest, verdict: raw.verdict }).ok) return { value: null, reason: 'invalid-evidence' };
    if (raw.verdict === 'FAIL') return { value: raw, reason: 'historical-failure' };
    if (!hasConsumer) return { value: raw, reason: 'historical-pass' };
    const owned = materializeOwnedSnapshot({
      header: index.header, row, receiptPath: raw.receiptPath, receiptDigest: index.receiptDigest,
    }, { evidenceRoot, consumerReceiptPath, digest });
    return owned ? { value: { ...raw, receiptPath: owned }, reason: 'hit' } : { value: null, reason: 'invalid-evidence' };
  } catch {
    return { value: null, reason: failureReason };
  }
}

function lookup(digest, options = {}) {
  const decision = lookupDecision(digest, options);
  // Optional observation of the SAME lookup; diagnostics cannot change reuse.
  try { if (typeof options?.onDecision === 'function') options.onDecision(decision.reason); }
  catch { /* diagnostic observers never replace the cache result */ }
  return decision.value;
}

// record(digest, row, { dir }) -> path written. row.verdict must be 'PASS' or
// 'FAIL' -- callers enforce the rule "PASS only on a first-attempt pass, a
// rerun-pass is FLAKY and never cached" and "a hit must never chain" rules
// themselves; this function only refuses a verdict that is neither.
function record(digest, row, { dir = defaultCacheDir() } = {}) {
  if (!row || (row.verdict !== 'PASS' && row.verdict !== 'FAIL')) {
    throw new Error('test-result-cache.record: verdict must be PASS or FAIL');
  }
  const key = digest;
  if (typeof key !== 'string' || !DIGEST_RE.test(key)) throw new Error('test-result-cache.record: digest must be a 64-character lowercase SHA-256 digest');
  const target = cachePathFor(digest, dir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const payload = {
    // D1: metadata version 2 binds the row to the input digest it was recorded
    // under, so a later lookup can demand that exact binding instead of trusting
    // the key it happened to be filed under.
    version: CACHE_METADATA_VERSION,
    inputDigest: key,
    verdict: row.verdict,
    file: row.file,
    tree: row.tree,
    receiptPath: row.receiptPath,
    recordedAt: row.recordedAt || new Date().toISOString(),
    hostId: row.hostId || os.hostname(),
  };
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(payload));
  fs.renameSync(temp, target);
  return target;
}

// A file whose resource vector carries any of these (as a prefix, since
// sqlite-writer classes are `sqlite-writer:<project>/<rel>`) is NOT eligible.
// local-server is eligible (ports are leased, not fixed); platform-service,
// browser, and sqlite-writer:* shared writer tokens are not.
const INELIGIBLE_RESOURCE_PREFIXES = ['platform-service', 'browser', 'sqlite-writer'];

// Only a row that countsAsFlake makes a file ineligible -- a starved, burst
// or infra row says the host failed, not that the file's result is untrustworthy.
function isLedgerRecent(storePath, file, { project, windowDays = 14, now = new Date() } = {}) {
  // Lazy: flaky-ledger-lib requires this module for defaultCacheDir().
  const { readFlakeEvents, countsAsFlake } = require('./flaky-ledger-lib');
  const sinceMs = now.getTime() - windowDays * 24 * 60 * 60 * 1000;
  return readFlakeEvents({ storePath, sinceMs, file, project }).some(countsAsFlake);
}

// eligible(file, opts) -> boolean. Eligible tiers: unit (tests/) and integration
// (tests-integration/), resource class pure/filesystem/local-server. Never
// eligible: tests-e2e/, tests-slow/, Playwright specs (tests/rendering/),
// quarantined files, files with a counted flake-store row in the last 14 days, files
// with an undeclared dynamic site.
function eligibilityDecision(file, {
  tier, resourceClass = [], quarantine = false, ledgerRecentDays = 14,
  ledgerPath, project, now = new Date(), undeclaredDynamic = false,
} = {}) {
  const rel = String(file || '');
  if (undeclaredDynamic) return { eligible: false, reason: 'undeclared-input' };
  if (quarantine) return { eligible: false, reason: 'quarantine' };
  if (tier !== 'unit' && tier !== 'integration') return { eligible: false, reason: 'ineligible-tier' };
  if (rel.includes('tests/rendering/')) return { eligible: false, reason: 'ineligible-tier' };
  const classes = Array.isArray(resourceClass) ? resourceClass : [resourceClass];
  for (const cls of classes) {
    if (INELIGIBLE_RESOURCE_PREFIXES.some((prefix) => String(cls).startsWith(prefix))) return { eligible: false, reason: 'ineligible-resource' };
  }
  if (ledgerPath && isLedgerRecent(ledgerPath, rel, { project, windowDays: ledgerRecentDays, now })) return { eligible: false, reason: 'recent-flake' };
  return { eligible: true, reason: 'eligible' };
}

function eligible(file, opts) {
  return eligibilityDecision(file, opts).eligible;
}

// prune({ maxAgeDays, dir, now, deadlineMs, startShard }) -> { removed, unreadable, nextShard }.
// Run by the retention CLI (tools/test-cache-retention.js), which is called from the
// commit gate and the nightly. Removes rows older than maxAgeDays by recordedAt.
//
// Stat pre-filter: a row whose mtimeMs is at/after cutoffMs is skipped WITHOUT
// being read -- a row is written at its recordedAt, so its mtime is never older than
// the record it holds, and on a 1.5M-row cache that is the difference between
// stat-ing every row and parsing the ~46% that can be stale. A row that cannot be
// read or parsed is counted in `unreadable` and left for the next prune (never
// treated as instantly stale from one bad read).
//
// Shards are walked in sorted order starting at the first shard >= startShard, and
// the walk stops early once Date.now() reaches deadlineMs; `nextShard` then names
// the shard the walk stopped in -- the resumed walk re-reads it, which is safe
// because every row it already handled is either gone or untouched -- so the next
// run resumes there ('' once the walk completed, and also when the cache dir does
// not exist).
//
// The deadline is checked INSIDE a shard's rows too, not only between shards: one
// shard of a 1.5M-row cache can hold thousands of rows, and a per-shard-only check
// lets a single shard (or a single recursive rm) outrun the caller's budget by an
// unbounded amount -- the budget a synchronous gate call passes is a ceiling, never
// a hint.
function prune({ maxAgeDays = 30, dir = defaultCacheDir(), now = new Date(), deadlineMs = Infinity, startShard = '' } = {}) {
  let removed = 0;
  let unreadable = 0;
  let shards;
  try {
    shards = fs.readdirSync(dir).filter((name) => name >= startShard).sort();
  } catch {
    return { removed, unreadable, nextShard: '' };
  }
  const cutoffMs = now.getTime() - maxAgeDays * 24 * 60 * 60 * 1000;
  for (let index = 0; index < shards.length; index += 1) {
    if (Date.now() >= deadlineMs) return { removed, unreadable, nextShard: shards[index] };
    const shardDir = path.join(dir, shards[index]);
    let files;
    try {
      files = fs.readdirSync(shardDir);
    } catch {
      continue; // expected: shard is not a directory (should not happen, harmless to skip)
    }
    for (const name of files) {
      if (Date.now() >= deadlineMs) return { removed, unreadable, nextShard: shards[index] };
      const target = path.join(shardDir, name);
      try {
        if (fs.statSync(target).mtimeMs >= cutoffMs) continue; // fresh row -- never read
      } catch {
        unreadable += 1; // expected: the row vanished under us (concurrent prune)
        continue;
      }
      try {
        const raw = JSON.parse(fs.readFileSync(target, 'utf8'));
        const recordedMs = Date.parse(raw.recordedAt || '');
        if (Number.isFinite(recordedMs) && recordedMs < cutoffMs) {
          fs.unlinkSync(target);
          removed += 1;
        }
      } catch {
        unreadable += 1; /* expected: unreadable/corrupt cache row -- leave it, a future prune retries */
      }
    }
  }
  return { removed, unreadable, nextShard: '' };
}

function stamp(now) {
  return now.toISOString().replace(/\.\d+Z$/, '').replace(/[-:]/g, '');
}

// durableRunDir(kind) -> a fresh private run directory under
// <cache>/runs/<kind>/. Gate logs and render artifacts used to live in os.tmpdir(),
// which the OS reaps; the only record of a real gate failure was lost that way.
function durableRunDir(kind, { env = process.env, now = new Date() } = {}) {
  const parent = path.join(defaultCacheDir({ env }), 'runs', String(kind));
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(parent, `${kind}-${stamp(now)}-`));
  fs.chmodSync(dir, 0o700);
  return dir;
}

// statfsFreeBytes(statfs, target) -> free bytes on the filesystem holding `target`, or
// null when the number cannot be established (a platform without statfs, a vanished
// path, an unusable injected impl). `statfs` is DI [default fs.statfsSync] so a test can
// simulate disk pressure without touching a real filesystem. Never throws.
function statfsFreeBytes(statfs, target) {
  if (typeof statfs !== 'function') return null;
  try {
    const stat = statfs(target);
    const bytes = Number(stat?.bavail) * Number(stat?.bsize);
    return Number.isFinite(bytes) ? bytes : null;
  } catch {
    return null; // expected: statfs unavailable (non-POSIX) or `target` vanished
  }
}

// pruneRunDirs(parent, opts) -- keep the newest `keep` directories by mtime; delete
// only those beyond `keep` that are also older than maxAgeMs. Symlinks and
// non-directories are never touched. `match` (a RegExp tested against the basename)
// limits which directories are candidates at all; `protect` (absolute paths) names
// directories that are never removed and never count toward `keep` -- the one run
// dir a live pointer still needs. Both default to today's behaviour: every
// directory is a candidate and nothing is protected. Never throws: problems are
// returned.
//
// `deadlineMs` bounds the REMOVALS: once Date.now() reaches it the walk stops early
// (the caller re-runs later; a run dir left behind is only disk). This matters because
// one removal is an `rmSync(recursive)` over a whole nightly run dir -- gigabytes,
// thousands of files -- so an unbounded loop over the surplus is exactly the shape that
// makes a synchronous gate call run for minutes with almost no CPU. The return shape is
// unchanged (`{ removed, errors }`): a caller that passed a deadline just re-checks
// `Date.now() >= deadlineMs` itself, which is what it already does between steps.
//
// `minFreeBytes` (default Infinity -> off, so every existing caller keeps today's
// age-only rule) adds a free-space FLOOR: while `statfsFreeBytes(statfs, parent)` is
// below it, directories beyond `keep` are removed OLDEST-FIRST regardless of age, and
// the walk stops as soon as the floor is met (or the surplus is exhausted). Age-expired
// directories beyond `keep` are still removed after the floor is met -- pressure
// widens the candidate set, it never narrows the age rule. A statfs that cannot report
// (null) leaves the age-only rule in force.
function pruneRunDirs(parent, {
  keep = 20, maxAgeMs = 14 * 24 * 60 * 60 * 1000, now = new Date(), fsImpl = fs, match = null, protect = [], deadlineMs = Infinity,
  minFreeBytes = Infinity, statfs = fs.statfsSync,
} = {}) {
  const removed = [];
  const errors = [];
  let names;
  try {
    names = fsImpl.readdirSync(parent);
  } catch (error) {
    if (error?.code !== 'ENOENT') errors.push(`${parent}: ${error?.message || String(error)}`);
    return { removed, errors };
  }
  const guarded = new Set(protect);
  const rows = [];
  for (const name of names) {
    if (match && !match.test(name)) continue;
    const target = path.join(parent, name);
    if (guarded.has(target)) continue;
    try {
      const stat = fsImpl.lstatSync(target);
      if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
      rows.push({ target, mtimeMs: stat.mtimeMs });
    } catch (error) {
      errors.push(`${target}: ${error?.message || String(error)}`);
    }
  }
  rows.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const cutoffMs = now.getTime() - maxAgeMs;
  const surplus = rows.slice(keep);
  // Free-space floor: engage ONLY when a positive floor is asked for, so a caller that
  // omits the option (every caller before this change) never even stats the filesystem.
  let overFloor = false;
  if (Number.isFinite(minFreeBytes) && minFreeBytes > 0) {
    const free = statfsFreeBytes(statfs, parent);
    if (free !== null && free < minFreeBytes) overFloor = true;
  }
  // Under pressure the surplus is walked OLDEST-first (the least recently used dirs go
  // first); otherwise the historical newest-first order is preserved.
  const order = overFloor ? [...surplus].reverse() : surplus;
  for (const row of order) {
    if (overFloor) {
      const free = statfsFreeBytes(statfs, parent);
      if (free === null || free >= minFreeBytes) overFloor = false; // floor met -> back to the age rule
    }
    if (!overFloor && row.mtimeMs >= cutoffMs) continue;
    if (Date.now() >= deadlineMs) return { removed, errors };
    try {
      fsImpl.rmSync(row.target, { recursive: true, force: true });
      removed.push(row.target);
    } catch (error) {
      errors.push(`${row.target}: ${error?.message || String(error)}`);
    }
  }
  return { removed, errors };
}

module.exports = {
  durableRunDir,
  pruneRunDirs,
  defaultCacheDir,
  cachePathFor,
  lookup,
  lookupDecision,
  record,
  eligible,
  eligibilityDecision,
  isLedgerRecent,
  prune,
};

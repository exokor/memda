'use strict';

// Shard the `ctm-changed` file list across N parallel runner PROCESSES.
//
// WHY a separate module: bin/run-test-suite.js sits exactly at its file-size ratchet
// ceiling (lint/file-size-baseline.json -> "bin/run-test-suite.js": 820), so the whole
// shard orchestration lives here and the runner makes ONE call:
//
//   await require('./lib/changed-shards').runChangedLane(selected, { parsed, runFirstFiles, runExplicitFiles });
//
// The per-run resource limits (`filesystem=4`, `local-server=4`, fixed-port=1,
// platform-service=exclusive -- tools/test-runner-adapter/parts/02-read-delegated.js's
// resolveResourceLimits) are computed PER RUNNER PROCESS, so N runner processes multiply
// the cap while the host-wide slot broker still bounds total admission. Every shard
// runs under the SAME broker tenant -- `tenantId = sha(commonDir + gitDir)`, one per git
// layout rather than per process (tools/test-broker-context.js:482-484) -- so the sibling-family
// rule never fires BETWEEN shards (both halves of
// tools/test-slot-broker/sibling-family.js#isSiblingDeferral require a DIFFERENT tenant) and
// their contention is instead bounded by the same-tenant cap
// (tools/test-slot-broker/init/02.js:1241). An admission failure surfaces as INCONCLUSIVE /
// exit 3, never as FAIL (see shardExitedInconclusive).
//
// `CTM_CHANGED_SHARDS`: unset -> 3; 0 or 1 -> today's single unsharded run (byte-for-byte
// the same call); 2..6 -> that many shards; anything else -> 3. Default ON in source only,
// never in .env/a plist. Both `--changed` and an explicit-file list (the gate's ctm-selected,
// bin/run-test-suite.js's `parsed.files.length` branch) reach this module; the switch governs both.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');

// bin/lib/ -> packages/ctm/ (ROOT, the same ROOT run-test-suite.js resolves) and
// the repo root above it (REPO_ROOT). This module sits one directory DEEPER than
// bin/run-test-suite.js, so every repo-root `bin/...` require is `../../../../tools...`.
const ROOT = path.resolve(__dirname, '../..');
const REPO_ROOT = path.resolve(ROOT, '../..');

// Pure ordering helpers (LPT + run-first partition). Required directly from the split
// part so no runner export has to grow for this change; these functions touch no shared state.
const loadCache = require('../../../../tools/test-runner-adapter/parts/01-load-cache.js');
// The ONE admission predicate/exit code every runner entry point shares
// (tools/test-slot-broker/init/03.js#ADMISSION_EXIT_CODE) -- never a second copy of the 3.
const { ADMISSION_EXIT_CODE } = require('../../../../tools/test-slot-broker.js');

const DEFAULT_SHARDS = 3;
const MAX_SHARDS = 6;
const UNKNOWN_DURATION_MS = 1000;
const TEMP_PREFIX = 'changed-shards-';
// How many past lane run dirs survive. The dir holds each shard's receipt, which the
// content-addressed cache index points at (test-result-cache.js#record's `receiptPath`),
// so it must outlive the run -- but not forever (see pruneLaneRunDirs).
const LANE_RUN_KEEP = 20;
const LANE_RUN_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Switch
// ---------------------------------------------------------------------------

// `env` is a parameter (default process.env) rather than a raw process.env member read, so
// the value is injectable in tests and tools/flag-lint.js's `process\.env\.CTM_...` scan stays
// quiet -- the same idiom lib/env-flags.js uses.
function shardCountFromEnv(env = process.env) {
  const raw = env && env.CTM_CHANGED_SHARDS;
  if (raw === undefined || raw === null) return DEFAULT_SHARDS;
  const text = String(raw).trim();
  if (!/^-?\d+$/.test(text)) return DEFAULT_SHARDS;
  const n = Number(text);
  if (n === 0 || n === 1) return 1;
  if (n >= 2 && n <= MAX_SHARDS) return n;
  return DEFAULT_SHARDS;
}

// ---------------------------------------------------------------------------
// Partition (pure)
// ---------------------------------------------------------------------------

function medianOf(values) {
  if (!values.length) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// One duration per input file, aligned to the input order. `timings` is the same
// `tests/.timings.json`-shaped store orderFilesLongestFirst reads: a Map or plain object of
// `{ durationMs }` entries (a bare number is also accepted). A file with no recorded time
// gets the MEDIAN of this call's own known times, or UNKNOWN_DURATION_MS when nothing is known.
function estimateDurations(orderedFiles, timings) {
  const map = timings instanceof Map ? timings : new Map(Object.entries(timings || {}));
  const lookup = (file) => {
    const entry = map.get(file);
    if (entry === undefined || entry === null) return undefined;
    const ms = typeof entry === 'object' ? entry.durationMs : entry;
    return Number.isFinite(ms) ? ms : undefined;
  };
  const known = [];
  for (const file of orderedFiles) {
    const ms = lookup(file);
    if (ms !== undefined) known.push(ms);
  }
  const median = medianOf(known);
  const fallback = median !== undefined ? median : UNKNOWN_DURATION_MS;
  return orderedFiles.map((file) => {
    const ms = lookup(file);
    return ms === undefined ? fallback : ms;
  });
}

function shardPermutationError(input, shards) {
  const size = (value) => (Array.isArray(value) ? value.length : 'n/a');
  const error = new Error(
    `partitionShards output is not a permutation of its input (${size(input)} in, ${shards.reduce((n, s) => n + size(s), 0)} out)`,
  );
  error.code = 'SHARDS_NOT_A_PERMUTATION';
  return error;
}

// The runtime guard: no file is ever dropped or duplicated by the partition. A bug
// surfaces as a coded throw here, never as a test that quietly never ran.
function assertShardPermutation(input, shards) {
  const flat = shards.flat();
  if (flat.length !== input.length) throw shardPermutationError(input, shards);
  const remaining = [...input];
  for (const file of flat) {
    const at = remaining.indexOf(file);
    if (at === -1) throw shardPermutationError(input, shards);
    remaining.splice(at, 1);
  }
}

// Duration-balanced greedy bin-pack (LPT). `orderedFiles` is already LPT + run-first ordered,
// so a shard's list is a STABLE SUBSEQUENCE of the input (run-first files stay first in every
// shard). Files in `pinnedToShard0` (resource class fixed-port / platform-service) ALL go to
// shard 0 so no two shards can contend on one fixed port or platform service. n <= 1 returns
// one shard equal to the input. The union is asserted to be a permutation of the input.
function partitionShards(orderedFiles, n, { timings, pinnedToShard0 } = {}) {
  const files = Array.isArray(orderedFiles) ? [...orderedFiles] : [];
  const requested = Number.isInteger(n) && n >= 1 ? n : 1;
  const count = Math.min(requested, Math.max(1, files.length));
  if (count <= 1) return [files.slice()];
  const pinned = pinnedToShard0 instanceof Set ? pinnedToShard0 : new Set(pinnedToShard0 || []);
  const durations = estimateDurations(files, timings);
  const items = files.map((file, index) => ({ file, index, duration: durations[index], pinned: pinned.has(file) }));
  // LPT order: longest first, ties broken by original index so the order is deterministic.
  const lpt = [...items].sort((a, b) => (b.duration - a.duration) || (a.index - b.index));
  const loads = new Array(count).fill(0);
  const counts = new Array(count).fill(0);
  const buckets = Array.from({ length: count }, () => []);
  for (const item of lpt) {
    let target = 0;
    if (!item.pinned) {
      for (let i = 1; i < count; i += 1) {
        // Fewest files first on a load TIE. Recorded durationMs is 0 for a sub-millisecond
        // test, so an all-zero timing set leaves every load at 0; a strict `<` would then put
        // every file in shard 0 and leave the others EMPTY, and runShard throws on an empty
        // list -- the lane would publish no merged receipt at all. Positive durations are
        // unaffected (the loads differ, so the tie-break is never consulted).
        if (loads[i] < loads[target] || (loads[i] === loads[target] && counts[i] < counts[target])) target = i;
      }
    }
    buckets[target].push(item);
    loads[target] += item.duration;
    counts[target] += 1;
  }
  const shards = buckets.map((bucket) => bucket.sort((a, b) => a.index - b.index).map((item) => item.file));
  assertShardPermutation(files, shards);
  return shards;
}

// ---------------------------------------------------------------------------
// Resource-class pinning
// ---------------------------------------------------------------------------

// The SAME classifier the adapter uses to compute filesystem/local-server/fixed-port/
// platform-service limits (tools/test-runner-adapter deriveFileSpec). A file carrying
// `fixed-port` (one fixed port number) or `platform-service` (slow-tier / live-e2e exclusive
// token) is pinned to shard 0 so two runner processes can never hold it at once.
function pinnedFileKeys(files, { groupsConfig, projectRoot = ROOT, project = 'ctm' } = {}) {
  const adapter = require('../../../../tools/test-runner-adapter.js');
  const pinned = new Set();
  for (const file of files) {
    const spec = adapter.deriveFileSpec({ project, projectRoot, file, groupsConfig });
    const resources = spec.resources || [];
    if (resources.includes('fixed-port') || resources.includes('platform-service')) pinned.add(file);
  }
  return pinned;
}

// ---------------------------------------------------------------------------
// Result paths / plan binding (mirror tools/test-runner-adapter/parts/02-read-delegated.js)
// ---------------------------------------------------------------------------

function resolveParentResultPath(env) {
  const configured = env && env.CTM_TEST_RESULT_PATH;
  const base = configured
    ? path.resolve(ROOT, configured)
    : path.join(ROOT, 'tests', '.results', `ctm-${process.pid}.json`);
  return loadCache.canonicalizeImmediateResultParent(base);
}

// Gate-bound receipts must carry the SAME planPath the gate bound into request.json
// (currentPlanBinding -> realpath); a non-gate run mirrors the adapter's canonicalized plan.
function resolvePlanPath(parsed, { gateBound }) {
  if (!parsed || parsed.plan === undefined || parsed.plan === null) return null;
  return gateBound ? fs.realpathSync(path.resolve(parsed.plan)) : loadCache.canonicalizeImmediateResultParent(parsed.plan);
}

// ---------------------------------------------------------------------------
// Child process plumbing
// ---------------------------------------------------------------------------

// Every live shard child, so ONE parent signal handler reaches them all (see
// forwardSignalToShards). RunShard owns the registration; the parent lane owns the handler.
const LIVE_SHARD_CHILDREN = new Set();

// Never split a line: buffer per child and emit only at newline boundaries (the tail is
// flushed when the stream ends). setEncoding('utf8') decodes a multibyte character spanning
// two chunks before it reaches this buffer.
function pipeLines(stream, out) {
  if (!stream) return;
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    let newline = buffer.indexOf('\n');
    while (newline !== -1) {
      out.write(buffer.slice(0, newline + 1));
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
    }
  });
  stream.on('end', () => {
    if (buffer) {
      out.write(buffer);
      buffer = '';
    }
  });
}

// Parent SIGTERM/SIGINT -> every live shard child. The caller (runChangedLane) installs the
// handlers; RunShard only maintains the registry, so the exported entry point keeps its
// documented signature while a signal still reaches every child it started.
function forwardSignalToShards(signal) {
  for (const proc of LIVE_SHARD_CHILDREN) {
    try {
      proc.kill(signal);
    } catch {
      // expected: the child already exited -- nothing left to signal.
    }
  }
}

// A readable receipt object, even one whose `tests` is EMPTY: the launcher writes a
// truthful partial receipt on a rejected admission (tools/test-process-launcher.js ~3863
// `writeTestResultAtomic(partial, resultPath)`) and then throws, so a 0-row receipt is
// real evidence (its `admissionFailure`/`infraFailure` is the cause) -- it is not the same
// thing as no receipt at all.
function readShardReceipt(resultPath) {
  try {
    const receipt = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
    return receipt && typeof receipt === 'object' && !Array.isArray(receipt) && Array.isArray(receipt.tests) ? receipt : null;
  } catch {
    // expected: the shard produced no receipt (crashed/killed) -- its files get synthesized
    // rows below, never a silent pass.
    return null;
  }
}

// ---------------------------------------------------------------------------
// Shard exit code -> the row class for the files it never published (finding 3)
// ---------------------------------------------------------------------------

// The runner's own mapping is FAIL/CANCELLED -> 1 and INCONCLUSIVE -> ADMISSION_EXIT_CODE
// (tools/test-runner-adapter/parts/02-read-delegated.js ~985, reached through
// tools/test-ctm-gate-context.js#reportCtmRunnerError). A shard that exited 3 judged NOTHING
// about its files -- the host slot broker refused it a slot, its run root vanished, its gate
// evidence was invalid -- so its files are INCONCLUSIVE, exactly what the UNSHARDED
// `--changed` run reports for the same failure. Never FAIL: a starvation is not a red test.
const FAIL_ROW_REASON = 'shard runner exited without publishing a result (crashed or killed)';
const INCONCLUSIVE_ROW_REASON = 'shard runner exited INCONCLUSIVE (no test verdict was reached)';
const MISSING_ROW_REASON = 'shard receipt has no row for this file';

function shardExitedInconclusive(rc) {
  return rc === ADMISSION_EXIT_CODE;
}

function syntheticRow(file, when, { inconclusive = false, reason }) {
  const verdict = inconclusive ? 'INCONCLUSIVE' : 'FAIL';
  const exitCode = inconclusive ? ADMISSION_EXIT_CODE : 1;
  return {
    file,
    verdict,
    exitCode,
    attempts: [{ attempt: 1, verdict, exitCode, durationMs: 0, startedAt: when, finishedAt: when }],
    reasons: [reason],
  };
}

// ---------------------------------------------------------------------------
// Remote-shard PASS rows: a file the pool member ran and passed
// carries a VERIFIED remote receipt, so it has no local receipt row to merge.
// ---------------------------------------------------------------------------

// The launcher's own PASS row shape. tools/test-result-schema.js#validateTestResult
// only requires a non-empty `attempts` array and runs NO native-output check on a
// plain PASS row (validateNativeSourceRow is the strict no-cache campaign
// entrypoint, not the gate). tools/test-gate-coverage.js#receiptForCompletion
// validates only CACHED-MARKED rows, so a remote PASS row with no local output
// artifact is accepted by both. cacheDecision is deliberately omitted: a member
// ran the file natively, it is not a cache hit, and coverage then counts it as
// 'unknown' (a value CACHE_DECISION_REASONS already lists).
function remotePassRow(row) {
  const seconds = row && Number.isFinite(row.seconds) ? row.seconds : 0;
  const durationMs = Math.max(0, Math.round(seconds * 1000));
  const finishedAt = new Date().toISOString();
  const member = row && row.member ? String(row.member) : null;
  return {
    file: row.file,
    verdict: 'PASS',
    exitCode: 0,
    reasons: [`passed on remote shard member ${member || 'unknown'} with a verified shard receipt`],
    attempts: [{ attempt: 1, verdict: 'PASS', exitCode: 0, durationMs, startedAt: finishedAt, finishedAt }],
    ranOn: 'remote',
    ...(member ? { member } : {}),
  };
}

// The merged row set must be EXACTLY the lane's `files`: same size, every file present once.
// A bug that drops or duplicates a file surfaces as a coded throw here, never as a file that
// quietly never ran.
function assertMergedFiles(files, rows) {
  const expected = new Set(files);
  const seen = new Set();
  for (const row of rows) {
    if (!expected.has(row.file) || seen.has(row.file)) throw mergedMismatch(files, rows);
    seen.add(row.file);
  }
  if (seen.size !== expected.size) throw mergedMismatch(files, rows);
}

function mergedMismatch(files, rows) {
  const error = new Error(
    `merged shard rows are not exactly the lane's file set (${files.length} file(s), ${rows.length} row(s))`,
  );
  error.code = 'SHARD_MERGE_MISMATCH';
  return error;
}

// ---------------------------------------------------------------------------
// Cached-evidence ownership of the MERGED receipt
// ---------------------------------------------------------------------------

// The launcher declares each run's evidence root as <dirname(resultPath)>/.output/<suiteId>
// (tools/test-process-launcher.js ~3426-3429) and every CACHED row it publishes points at a
// capsule under it whose snapshot records `cacheEvidence.consumerReceiptPath` = THAT run's
// receipt (tools/test-result-cache.js#materializeOwnedSnapshot). The merged receipt lives at a
// different path, so carrying a child's root through cannot validate -- the binding is to the
// child receipt, not content-addressed. Each cached row's capsule is therefore COPIED into
// the merged receipt's own root (the evidence itself is copied byte-for-byte, and validated
// again afterwards) and re-bound to the merged consumer path.
function parentEvidenceRootFor(resultPath) {
  return path.join(path.dirname(resultPath), '.output', `ctm-changed-${crypto.randomBytes(6).toString('hex')}`);
}

// The row-level CACHED markers tools/test-result-schema.js#isCachedMarkedRow looks at.
function isCachedMarkedRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
  if (row.verdict === 'CACHED' || row.cached === true) return true;
  return Array.isArray(row.attempts) && row.attempts.some((attempt) => attempt && (attempt.cached === true || attempt.verdict === 'CACHED'));
}

function rebindCachedEvidence(rows, { evidenceRoot, consumerReceiptPath }) {
  let rebound = 0;
  for (const row of rows) {
    if (!isCachedMarkedRow(row)) continue;
    const sourceDir = path.dirname(String(row.source));
    fs.mkdirSync(evidenceRoot, { recursive: true });
    const capsule = fs.mkdtempSync(path.join(evidenceRoot, 'cache-source-'));
    for (const name of fs.readdirSync(sourceDir)) fs.copyFileSync(path.join(sourceDir, name), path.join(capsule, name));
    const snapshotPath = path.join(capsule, path.basename(String(row.source)));
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
    snapshot.cacheEvidence.consumerReceiptPath = consumerReceiptPath;
    // The snapshot's OWN native row must point at the copied output in THIS capsule:
    // validateCachedSourceEvidence demands the copied output share the snapshot's directory
    // ('cached output belongs to another capsule' otherwise), and it re-hashes that output.
    for (const copied of Array.isArray(snapshot.tests) ? snapshot.tests : []) {
      for (const attempt of Array.isArray(copied && copied.attempts) ? copied.attempts : []) {
        if (!attempt || typeof attempt.outputPath !== 'string') continue;
        const target = path.join(capsule, path.basename(attempt.outputPath));
        if (!fs.existsSync(target)) fs.copyFileSync(attempt.outputPath, target);
        attempt.outputPath = target;
      }
    }
    fs.writeFileSync(snapshotPath, JSON.stringify(snapshot));
    row.source = snapshotPath;
    if (Array.isArray(row.attempts)) for (const attempt of row.attempts) if (attempt && attempt.source) attempt.source = snapshotPath;
    rebound += 1;
  }
  return rebound;
}

// The gate validates the merged receipt with THIS exact call
// (tools/test-gate-coverage.js#receiptForCompletion -> validateCachedResultEvidence). Never
// publish a receipt the gate will reject: a coded throw, not a silent bad artifact.
function assertMergedCachedEvidence(result, receiptPath) {
  const check = require('../../../../tools/test-result-schema.js').validateCachedResultEvidence(result, { receiptPath });
  if (check.ok) return;
  const error = new Error(`merged shard receipt cached evidence is unverified: ${check.errors.join('; ')}`);
  error.code = 'SHARDS_CACHE_EVIDENCE_UNVERIFIED';
  throw error;
}

// ---------------------------------------------------------------------------
// Receipt-level state the merge must carry
// ---------------------------------------------------------------------------

// RESULT_KEYS (tools/test-result-schema.js) is a whitelist, so createTestResult drops every
// one of these: the launcher/adapter attach them AFTER creation (result.starved,
// partial.infraFailure, attachCacheEvidenceRoot, ...). The merge ORs the objects/booleans
// and concatenates the lists, so a doubt one child recorded is never lost in the join.
const MERGED_RECEIPT_FIELDS = Object.freeze([
  { key: 'infraFailure', kind: 'object' },
  { key: 'admissionFailure', kind: 'object' },
  { key: 'harnessFailure', kind: 'object' },
  { key: 'startedIncomplete', kind: 'boolean' },
  { key: 'starved', kind: 'list' },
  { key: 'quarantineExpired', kind: 'list' },
  { key: 'neverStarted', kind: 'list' },
]);

function collectReceiptEvidence(receipts) {
  const merged = {};
  for (const { key, kind } of MERGED_RECEIPT_FIELDS) {
    if (kind === 'list') {
      const value = receipts.flatMap((receipt) => (Array.isArray(receipt[key]) ? receipt[key] : []));
      if (value.length) merged[key] = value;
      continue;
    }
    if (kind === 'boolean') {
      if (receipts.some((receipt) => receipt[key] === true)) merged[key] = true;
      continue;
    }
    const first = receipts.find((receipt) => receipt[key] !== undefined && receipt[key] !== null);
    if (first) merged[key] = first[key];
  }
  return merged;
}

// The adapter's own precedence (tools/test-runner-adapter/parts/02-read-delegated.js
// ~932-943): FAIL > INCONCLUSIVE (an infra/admission failure, or any INCONCLUSIVE row) >
// FLAKY > QUARANTINED (when quarantined.length; FAIL in release mode) > all-SKIPPED > PASS.
function verdictFromFacts(rows, { quarantined = [], infraFailure, admissionFailure } = {}) {
  if (rows.some((row) => row.verdict === 'FAIL')) return 'FAIL';
  if (infraFailure || admissionFailure || rows.some((row) => row.verdict === 'INCONCLUSIVE')) return 'INCONCLUSIVE';
  if (rows.some((row) => row.verdict === 'FLAKY')) return 'FLAKY';
  if (quarantined.length) return 'QUARANTINED';
  if (rows.length && rows.every((row) => row.verdict === 'SKIPPED')) return 'SKIPPED';
  return 'PASS';
}

// The merged receipt is never BETTER than the worst child receipt verdict: a child already
// applied rules only it knows (release mode forbids quarantine acceptance -> FAIL there).
// CANCELLED ranks with FAIL -- its exit code is 1 -- and is reported as FAIL.
const VERDICT_RANK = Object.freeze(['PASS', 'SKIPPED', 'QUARANTINED', 'FLAKY', 'INCONCLUSIVE', 'FAIL', 'CANCELLED']);

function verdictRank(verdict) {
  return VERDICT_RANK.indexOf(verdict);
}

function worstVerdict(verdicts) {
  let worst = 'PASS';
  for (const verdict of verdicts) {
    if (verdictRank(verdict) > verdictRank(worst)) worst = verdict;
  }
  return worst === 'CANCELLED' ? 'FAIL' : worst;
}

function mergeShardResults(children, { tree, planPath, files, consumerReceiptPath = null, remoteRows = [] }) {
  const startedAt = new Date().toISOString();
  const adapter = require('../../../../tools/test-runner-adapter.js');
  const schema = require('../../../../tools/test-result-schema.js');
  const rows = [];
  const seen = new Set();
  const skips = [];
  const flaky = [];
  const quarantined = [];
  const crashed = [];
  const inconclusive = [];
  const receipts = [];
  for (const child of children) {
    // `rc` is optional: a hand-built child (a unit test, a foreign caller) has none, and
    // then a missing receipt stays FAIL -- today's behaviour.
    const aborted = shardExitedInconclusive(child.rc);
    const receipt = readShardReceipt(child.resultPath);
    if (receipt) receipts.push(receipt);
    else (aborted ? inconclusive : crashed).push(child);
    for (const row of (receipt ? receipt.tests : [])) {
      if (!row || typeof row.file !== 'string' || seen.has(row.file)) continue;
      seen.add(row.file);
      rows.push(row);
    }
    // A shard that never published a row for one of its own files must
    // not silently drop it. An INCONCLUSIVE shard judged nothing about it (finding 3); any
    // other missing row -- a half-published receipt, a crash, a kill -- is FAIL.
    for (const file of child.files) {
      if (seen.has(file)) continue;
      seen.add(file);
      const reason = receipt ? MISSING_ROW_REASON : (aborted ? INCONCLUSIVE_ROW_REASON : FAIL_ROW_REASON);
      rows.push(syntheticRow(file, startedAt, { inconclusive: aborted, reason }));
    }
    if (!receipt) continue;
    skips.push(...(receipt.skips || []));
    flaky.push(...(receipt.flaky || []));
    quarantined.push(...(receipt.quarantined || []));
  }
  // A file that passed on a pool member (with a verified remote receipt) has no local receipt
  // row, so it would otherwise be synthesized FAIL. Add its PASS row from the remote outcome. A
  // file a local receipt already published keeps the LOCAL verdict -- a file still appears once.
  for (const remote of remoteRows) {
    if (!remote || typeof remote.file !== 'string' || seen.has(remote.file)) continue;
    seen.add(remote.file);
    rows.push(remotePassRow(remote));
  }
  // The union must be EXACTLY the lane's files -- a missing, duplicated OR unexpected row is a
  // coded throw, never a partial artifact the gate would read as a pass.
  assertMergedFiles(files, rows);
  // Deterministic artifact: rows in the lane's own file order, not completion order.
  const ordered = new Map(rows.map((row) => [row.file, row]));
  const mergedRows = files.map((file) => ordered.get(file));
  const evidence = collectReceiptEvidence(receipts);
  const verdict = worstVerdict([
    verdictFromFacts(mergedRows, { quarantined, ...evidence }),
    ...receipts.map((receipt) => receipt.verdict),
  ]);
  const artifactDigest = crypto.createHash('sha256').update(files.join('\n')).digest('hex');
  const result = schema.createTestResult({
    tree,
    artifactDigest,
    lane: adapter.inferLane(files, ROOT),
    phases: [],
    tests: mergedRows,
    skips,
    flaky,
    quarantined,
    resources: { leases: [] },
    startedAt,
    finishedAt: new Date().toISOString(),
    verdict,
    planPath,
    // The schema requires cachedCount to equal the number of CACHED tests[] rows; a shard
    // whose children served cache hits contributes those rows verbatim.
    cachedCount: mergedRows.filter((row) => row.verdict === 'CACHED').length,
  });
  // Receipt-level evidence rides ON TOP of the whitelisted result, exactly as the launcher
  // attaches it.
  Object.assign(result, evidence);
  // F-CACHE-E D3 (review 2b): a merged receipt with CACHED rows owns the evidence every one
  // of those rows is validated against, and it is not the children's root.
  if (mergedRows.some(isCachedMarkedRow)) {
    if (typeof consumerReceiptPath !== 'string' || !path.isAbsolute(consumerReceiptPath)) {
      const error = new Error('a merged receipt with CACHED rows needs the parent result path it will be validated at');
      error.code = 'SHARDS_CACHE_EVIDENCE_UNBOUND';
      throw error;
    }
    result.cacheEvidenceRoot = parentEvidenceRootFor(consumerReceiptPath);
    rebindCachedEvidence(mergedRows, { evidenceRoot: result.cacheEvidenceRoot, consumerReceiptPath });
    assertMergedCachedEvidence(result, consumerReceiptPath);
  }
  return { result, crashed, inconclusive };
}

// "Worst code" preserves the runner's own mapping (adapter: FAIL/CANCELLED -> 1,
// INCONCLUSIVE -> ADMISSION_EXIT_CODE 3). A real FAIL (1) must dominate an inconclusive
// sibling: the gate's terminal-FAIL predicate is rc ∉ {"",0,3}, so exiting 3 over a FAIL
// would hide the failure as "unknown".
function worstExit(codes) {
  if (codes.some((code) => code === 1)) return 1;
  if (codes.some((code) => code === ADMISSION_EXIT_CODE)) return ADMISSION_EXIT_CODE;
  if (codes.some((code) => code !== 0)) return 1;
  return 0;
}

function reportShardFailures({ crashed, inconclusive }) {
  if (!crashed.length && !inconclusive.length) return;
  const failedFiles = crashed.flatMap((child) => child.files);
  const inconclusiveFiles = inconclusive.flatMap((child) => child.files);
  const lines = [];
  if (failedFiles.length) {
    lines.push(`\n[test-suite] FAILED (${failedFiles.length} file(s)): crashed shard(s) produced no result`);
    for (const file of failedFiles) lines.push(`  - ${file}: ${FAIL_ROW_REASON}`);
  }
  if (inconclusiveFiles.length) {
    lines.push(`\n[test-suite] INCONCLUSIVE (${inconclusiveFiles.length} file(s)): shard(s) aborted before judging them`);
    for (const file of inconclusiveFiles) lines.push(`  - ${file}: ${INCONCLUSIVE_ROW_REASON}`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

// ---------------------------------------------------------------------------
// Shared one-shard entry point (local lane AND a caller on another machine)
// ---------------------------------------------------------------------------

// Runs EXACTLY `files` (project-relative, in order) through this project's runner in a
// child process; never re-selects. family -> CTM_TEST_SLOT_FAMILY for the child.
async function runShard({
  files, project = 'ctm', family, resultPath, env = process.env,
  noBroker = false, noCache = false, stdout = process.stdout, stderr = process.stderr,
} = {}) {
  const projectName = project === undefined || project === null ? 'ctm' : project;
  if (projectName !== 'ctm') throw new Error(`unsupported project: ${projectName}`);
  const list = Array.isArray(files) ? files.map(String) : [];
  if (!list.length) throw new Error('runShard requires a non-empty files list');
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_PREFIX));
  const listPath = path.join(runDir, 'shard.files');
  fs.writeFileSync(listPath, `${list.join('\n')}\n`);
  const shardResultPath = resultPath || path.join(runDir, 'shard.result.json');

  const args = [__filename, '--shard-files', listPath];
  if (noBroker) args.push('--no-broker');
  if (noCache) args.push('--no-cache');
  const childEnv = { ...env };
  delete childEnv.NODE_TEST_CONTEXT;
  // Each shard owns its OWN result path; the parent owns the merged one the gate reads.
  childEnv.CTM_TEST_RESULT_PATH = shardResultPath;
  // Every shard is a same-family sibling of its parent, so the host slot broker
  // bounds the WHOLE lane's admission rather than admitting N unrelated tenants.
  if (family !== undefined && family !== null) childEnv.CTM_TEST_SLOT_FAMILY = String(family);

  const proc = spawn(process.execPath, args, { cwd: ROOT, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  LIVE_SHARD_CHILDREN.add(proc);
  pipeLines(proc.stdout, stdout);
  pipeLines(proc.stderr, stderr);
  const outcome = await new Promise((resolve) => {
    let settled = false;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      resolve({ code, signal });
    };
    proc.on('error', () => finish(null, null));
    proc.on('close', (code, signal) => finish(code, signal));
  });
  LIVE_SHARD_CHILDREN.delete(proc);

  const receipt = readShardReceipt(shardResultPath);
  const rowsByFile = new Map((receipt ? receipt.tests : []).filter((row) => row && typeof row.file === 'string').map((row) => [row.file, row]));
  // A file with no row follows the shard's own exit code (finding 3): an INCONCLUSIVE shard
  // judged nothing, a crashed one failed. Never a silent PASS.
  const aborted = shardExitedInconclusive(outcome.code);
  const shardFiles = list.map((file) => {
    const row = rowsByFile.get(file);
    const attempts = row && Array.isArray(row.attempts) ? row.attempts : [];
    const seconds = attempts.reduce((sum, attempt) => sum + (Number.isFinite(attempt && attempt.durationMs) ? attempt.durationMs : 0), 0) / 1000;
    return { file, verdict: row && row.verdict ? row.verdict : (aborted ? 'INCONCLUSIVE' : 'FAIL'), seconds };
  });

  return { rc: outcome.code, signal: outcome.signal, resultPath: shardResultPath, receipt, files: shardFiles };
}

// ---------------------------------------------------------------------------
// Remote shard glue: ONE shard of the ctm-changed lane may run
// through tools/remote-shard/index.js#runShardWithRemote, which offloads part of a
// file list to a reachable pool member and re-runs anything unverified locally.
// ---------------------------------------------------------------------------

// The remote-shard module, required lazily (never at module load): a caller that
// never shards pays no require edge into it.
// The project name remote-shard expects for CTM (tools/remote-shard/hub-transport.js
// SHARD_RUNNERS keys). One spelling, so the binding table and this call agree.
const REMOTE_SHARD_PROJECT = 'ctm';

// A runner verdict -> the lowercase spelling tools/remote-shard/dispatch.js speaks
// ('pass'/'fail'/...). A real shard receipt carries UPPERCASE verdicts
// (tools/task-verdict.js VERDICTS) while dispatch.js#summarize counts only the
// lowercase form, so an unmapped FAIL would otherwise read as rc 0.
function remoteShardVerdict(verdict) {
  const text = String(verdict == null ? '' : verdict).toLowerCase();
  return text || 'fail';
}

// The 40-hex HEAD commit of `repoRoot`, resolved ONCE for the whole remote shard.
function resolveHeadCommit(repoRoot) {
  return String(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' })).trim();
}

// Resolve the remote runner, or null when the lane must behave EXACTLY as before:
// CTM_REMOTE_SHARD=0 (tools/remote-shard/index.js#remoteShardEnabled), or fewer than
// two shards. The module is required lazily and only when a runner is actually
// needed; a test may inject its own runner, but the env opt-out still wins.
function resolveRemoteShardRunner(env, injected) {
  if (typeof injected === 'function') {
    return require('../../../../tools/remote-shard/index.js').remoteShardEnabled(env) ? injected : null;
  }
  const mod = require('../../../../tools/remote-shard/index.js');
  return mod.remoteShardEnabled(env) ? mod.runShardWithRemote : null;
}

// Run ONE shard through runShardWithRemote. The wrapper it drives calls the REAL
// runShard with a FRESH resultPath per call (the local half, then a re-run of any
// remote-failed files), records each call as a child for mergeShardResults, and
// returns the lowercase {rc, files} shape remote-shard expects. `result.files`
// rows carry `ranOn:'remote'` for every file the member ran and passed -- those
// rows are the caller's `remoteRows`.
async function runShardThroughRemote({ runner, files, family, env, repoRoot, commit, runDir, shardIndex, parsed, stdout, stderr, pinned }) {
  const recorded = [];
  let call = 0;
  const localRunShard = async ({ files: subset }) => {
    const resultPath = path.join(runDir, `shard-${shardIndex}-local-${call}.result.json`);
    call += 1;
    const outcome = await runShard({
      files: subset,
      project: 'ctm',
      resultPath,
      env,
      noBroker: parsed.noBroker,
      noCache: parsed.noCache,
      stdout,
      stderr,
    });
    recorded.push({ index: shardIndex, files: subset, resultPath, rc: outcome.rc, signal: outcome.signal });
    return {
      rc: outcome.rc,
      files: outcome.files.map((row) => ({ file: row.file, verdict: remoteShardVerdict(row.verdict), seconds: row.seconds })),
    };
  };
  const result = await runner({
    files,
    project: REMOTE_SHARD_PROJECT,
    family,
    runShard: localRunShard,
    env,
    repoRoot,
    commit,
    // The shard-0 pinned set (fixed-port / platform-service files): never neutral, so the
    // remote runner folds it into its exclude set. A fake runner ignores it.
    pinned,
  });
  return { result, children: recorded };
}

// ---------------------------------------------------------------------------
// Lane
// ---------------------------------------------------------------------------

function singleRun(selected, parsed, runExplicitFiles, runFirstFiles) {
  // The exact call bin/run-test-suite.js's --changed branch made before sharding.
  return runExplicitFiles(selected, {
    noBroker: parsed.noBroker,
    planPath: parsed.plan,
    gateInvocation: parsed.gateInvocation,
    resumeFrom: parsed.resumeFrom,
    noCache: parsed.noCache,
    runFirstFiles,
  });
}

// Settle a STARTED gate invocation whose lane is about to throw. The gate refuses to read a
// dangling invocation (tools/test-gate-coverage.js#validateCompletion -> readPrivateJson
// 'completed.json'), so the record must be COMPLETED, not merely left behind. The invocation is
// completed against the receipt a fully crashed shard set would publish -- FAIL rows for exactly
// the lane's files (mergeShardResults synthesizes them for a child with no receipt) -- so the
// lane reads as failed and never as a silent pass. Never throws: the caller's own throw must win,
// and a settlement failure (a missing receipt path, an already-completed invocation) must not
// mask it.
function settleInvocationAfterFailure({ gateCoverage, gateHandle, tree, planPath, files, env }) {
  try {
    const parentResultPath = resolveParentResultPath(env);
    // A path that is never written, so readShardReceipt returns null and mergeShardResults
    // synthesizes the FAIL rows this receipt is made of.
    const absentShardPath = `${parentResultPath}.missing-shard-receipt`;
    const { result } = mergeShardResults(
      [{ files, resultPath: absentShardPath, rc: 1 }],
      { tree, planPath, files, consumerReceiptPath: parentResultPath },
    );
    require('../../../../tools/test-result-schema.js').writeTestResultAtomic(result, parentResultPath);
    gateCoverage.completeGateInvocation(gateHandle, { receiptPath: parentResultPath });
    return true;
  } catch {
    // expected: settlement is best-effort; the throw this accompanies is the outcome of record.
    return false;
  }
}

async function runChangedLane(selected, { parsed = {}, runFirstFiles = [], runExplicitFiles, env = process.env, runShardWithRemote: remoteShardRunner } = {}) {
  if (typeof runExplicitFiles !== 'function') throw new Error('runChangedLane requires the runner\'s runExplicitFiles');
  const n = shardCountFromEnv(env);
  if (n < 2) return singleRun(selected, parsed, runExplicitFiles, runFirstFiles);

  // NEVER require('../run-test-suite') from here: bin/run-test-suite.js is the module that
  // requires THIS one, and it does so while it is still evaluating (its own
  // `module.exports = {...}` is its last statement, below the `require.main` block that calls
  // runCli). A back-require therefore resolves to an EMPTY exports object and the lane dies
  // with `runner.loadTimings is not a function` on a real `--changed` run. The two things the
  // lane needs are read the same way the runner reads them, through the adapter part both
  // modules already share: tests/.timings.json (run-test-suite.js#TIMINGS_PATH) and
  // CTM_TEST_GROUPS_PATH / tests/test-groups.json (its testGroupsConfigPath).
  const timings = loadCache.readJsonIfPresent(path.join(ROOT, 'tests', '.timings.json'), {});
  // The adapter keys every receipt row by its PROJECT-RELATIVE form
  // (tools/test-runner-adapter/parts/01-load-cache.js#relativeFile), which is exactly what
  // mergeShardResults -> assertMergedFiles compares the lane's own list against. Normalise the
  // lane list to that same form so the two agree for whatever form the runner handed us -- the
  // real case is an OUT-OF-TREE absolute path, which bin/run-test-suite.js#resolveExplicitFiles
  // absolutises (its `..`-escaping relative form is replaced by the absolute one). A
  // project-relative input -- the gate's own ctm-selected lane -- is already canonical, so this
  // is a no-op for it. The unsharded path below still passes the ORIGINAL `selected`, so a
  // too-small run stays byte-for-byte the unsharded call.
  const ordered = loadCache.orderFilesForRun(selected, ROOT, timings, { runFirstFiles })
    .map((file) => loadCache.relativeFile(ROOT, path.resolve(ROOT, file)));
  // A list too small to fill N shards is not worth the process overhead -- run it whole.
  if (ordered.length < 2 * n) {
    console.log(`[shards] n=${n} skipped: ${ordered.length} file(s) < ${2 * n}`);
    return singleRun(selected, parsed, runExplicitFiles, runFirstFiles);
  }

  // Publish the invocation's START record BEFORE any shard
  // set-up work. tools/test-gate.sh#overlap_lane_declared_files gives every launched lane
  // CTM_GATE_DECLARATION_WAIT_S (60 s) to publish <invocation-dir>/started.json; a lane that
  // misses it fails the gate's coverage PREDICTION and the verify ends INCONCLUSIVE
  // ("predicted coverage unavailable"). Only the three values the record needs -- tree, planPath
  // and files -- are computed first; groups/partition/prune/remote-resolution/head-commit follow
  // the start, so a slow one can no longer starve the declaration.
  const gateBound = parsed.gateInvocation !== undefined && parsed.gateInvocation !== null;
  const tree = require('../../../../tools/test-runner-adapter.js').resolveTree(REPO_ROOT);
  const planPath = resolvePlanPath(parsed, { gateBound });
  const gateCoverage = gateBound ? require('../../../../tools/test-gate-coverage.js') : null;
  // The PARENT owns the single gate invocation: children run with no --gate-invocation, so
  // they never collide on the exclusive started.json/completed.json writes.
  let gateHandle = null;
  if (gateCoverage) {
    gateHandle = gateCoverage.startGateInvocation(parsed.gateInvocation, {
      repoRoot: REPO_ROOT, projectRoot: ROOT, tree, planPath, files: ordered,
    });
  }

  const onSigterm = () => forwardSignalToShards('SIGTERM');
  const onSigint = () => forwardSignalToShards('SIGINT');
  process.on('SIGTERM', onSigterm);
  process.on('SIGINT', onSigint);
  try {
    const groupsConfig = require('../../../../tools/lib-test-groups.js').loadTestGroups(
      loadCache.defaultPath(ROOT, env, 'CTM_TEST_GROUPS_PATH', path.join('tests', 'test-groups.json')), ROOT);
    const pinned = pinnedFileKeys(ordered, { groupsConfig });
    const shards = partitionShards(ordered, n, { timings, pinnedToShard0: pinned });
    const durations = estimateDurations(ordered, timings);
    const durationOf = new Map(ordered.map((file, index) => [file, durations[index]]));
    const estimateSec = shards.map((shard) => Math.round(shard.reduce((sum, file) => sum + (durationOf.get(file) || 0), 0) / 1000));
    console.log(`[shards] n=${n} files=${ordered.length} est-s=[${estimateSec.join(',')}] pinned=${pinned.size}`);

    const parentResultPath = resolveParentResultPath(env);

    // Review 2b (finding 1): the run dir holds each shard's receipt, and the content-addressed
    // cache index points at that path (`record`'s `receiptPath`), so a later run's lookup reads
    // it back through `readSourceIndex`. A dir under os.tmpdir() that the lane deletes on exit
    // would make a sharded lane's cache entries dead on arrival (every later run a MISS), so the
    // dir is durable and pruning replaces deletion -- never `rmSync`, since the merged receipt's
    // evidence and every cache row's source receipt must outlive the run.
    pruneLaneRunDirs(env);
    const runDir = require('../../../../tools/test-result-cache.js').durableRunDir('changed-shards', { env });
    const children = shards.map((files, index) => ({ index, files, resultPath: path.join(runDir, `shard-${index}.result.json`) }));

    // The HIGHEST-index shard -- never shard 0, which holds the pinned
    // fixed-port/platform-service files -- may run through the remote-shard dispatcher, with local
    // fallback. With CTM_REMOTE_SHARD=0, with fewer than two shards, or when the remote-shard
    // module is unavailable this is null, so NOTHING changes below: no runShardWithRemote call, no
    // [remote-shard] line, no network or git call.
    const remoteIndex = shards.length >= 2 ? shards.length - 1 : -1;
    const remoteRunner = remoteIndex >= 0 ? resolveRemoteShardRunner(env, remoteShardRunner) : null;
    const remoteCommit = remoteRunner ? resolveHeadCommit(REPO_ROOT) : null;

    // Every shard but the remote one runs exactly as before: runShard owns the child spawn. The
    // remote shard instead drives runShardWithRemote, whose wrapper spawns the SAME runShard once
    // per local run (the local half, then a re-run of any remote-failed files).
    const tasks = children.map((child, index) => {
      if (!remoteRunner || index !== remoteIndex) {
        return runShard({
          files: child.files,
          project: 'ctm',
          resultPath: child.resultPath,
          env,
          noBroker: parsed.noBroker,
          noCache: parsed.noCache,
          stdout: process.stdout,
          stderr: process.stderr,
        }).then((outcome) => {
          // Each child's OWN exit code classifies the files it never published a row for.
          child.rc = outcome.rc;
          child.signal = outcome.signal;
          return { rcs: [outcome.rc], children: [child], remoteRows: [] };
        });
      }
      return runShardThroughRemote({
        runner: remoteRunner,
        files: child.files,
        family: env.CTM_TEST_SLOT_FAMILY,
        env,
        repoRoot: REPO_ROOT,
        commit: remoteCommit,
        runDir,
        shardIndex: index,
        parsed,
        stdout: process.stdout,
        stderr: process.stderr,
        pinned,
      }).then(({ result: remoteResult, children: remoteChildren }) => ({
        // The remote shard's exit contribution is its own rc PLUS every LOCAL run's own rc, so an
        // admission abort (3) inside it still reaches worstExit.
        rcs: [remoteResult.rc, ...remoteChildren.map((childRun) => childRun.rc)],
        children: remoteChildren,
        remoteRows: remoteResult.files.filter((row) => row && row.ranOn === 'remote'),
      }));
    });
    const taskResults = await Promise.all(tasks);
    const mergedChildren = taskResults.flatMap((task) => task.children);
    const remoteRows = taskResults.flatMap((task) => task.remoteRows);
    const { result, crashed, inconclusive } = mergeShardResults(mergedChildren, {
      tree, planPath, files: ordered, consumerReceiptPath: parentResultPath, remoteRows,
    });
    // The linux half of the platform-neutrality proof: record this coordinator's own per-file
    // verdicts, tagged with its OS/arch, so a later darwin run can prove a file neutral at the same
    // input digest. Best effort -- the ledger is evidence, never a lane failure. Rows with no
    // resolvable digest are simply not written.
    try {
      require('../../../../tools/remote-shard/platform-ledger.js').appendLocalVerdicts(result.tests, {
        repoRoot: REPO_ROOT, projectRoot: ROOT, project: 'ctm', env, log: (line) => console.log(line),
      });
    } catch (error) {
      // REPORT: a ledger fault must never fail the lane; the shard verdict is already decided above.
      console.log(`platform-ledger: local verdict append failed: ${(error && error.message) || error}`);
    }
    reportShardFailures({ crashed, inconclusive });
    require('../../../../tools/test-result-schema.js').writeTestResultAtomic(result, parentResultPath);
    if (gateHandle) {
      gateCoverage.completeGateInvocation(gateHandle, { receiptPath: parentResultPath });
      // The invocation is settled: clear the handle so the catch below never re-settles a
      // finished one (a second completeInternal would fail on its already-used handle).
      gateHandle = null;
    }
    process.exitCode = worstExit(taskResults.flatMap((task) => task.rcs));
  } catch (error) {
    // The start record is published before the set-up work above, so a throw anywhere after it
    // (partition, prune, remote resolution, head commit, or a shard/merge failure) must not
    // leave a started-but-never-completed invocation: the gate's coverage walk reads
    // completed.json (tools/test-gate-coverage.js#validateCompletion) and fails closed on a
    // dangling record, which surfaces as INCONCLUSIVE. Settle it with the SAME receipt a wholly
    // crashed shard set would produce -- FAIL rows for the whole lane -- so the record is
    // complete and the lane reads as failed, never as a silent pass. Best-effort: a settlement
    // failure never replaces the original error.
    if (gateHandle) settleInvocationAfterFailure({ gateCoverage, gateHandle, tree, planPath, files: ordered, env });
    throw error;
  } finally {
    process.removeListener('SIGTERM', onSigterm);
    process.removeListener('SIGINT', onSigint);
  }
}

// Bounded retention for the durable lane run dirs (review 2b, finding 1): at most
// LANE_RUN_KEEP newest, and only beyond that older than LANE_RUN_MAX_AGE_MS. A run dir a live
// lane is still writing is never a candidate (it is the newest). Deletion here can only cost a
// cache MISS, never evidence the merged receipt references -- that evidence lives beside the
// parent receipt, not in the run dir.
function pruneLaneRunDirs(env) {
  const cache = require('../../../../tools/test-result-cache.js');
  const parent = path.join(cache.defaultCacheDir({ env }), 'runs', 'changed-shards');
  try {
    cache.pruneRunDirs(parent, { keep: LANE_RUN_KEEP, maxAgeMs: LANE_RUN_MAX_AGE_MS, match: /^changed-shards-/ });
  } catch {
    // expected: retention is never allowed to fail a lane -- a run dir left behind is disk.
  }
}

// ---------------------------------------------------------------------------
// Shard-child entry point
// ---------------------------------------------------------------------------

// `node bin/lib/changed-shards.js --shard-files <path> [--no-broker] [--no-cache]` -- runs
// EXACTLY the listed files in the given order (the list order is also the run-first order, so
// the adapter's own ordering cannot reshuffle a shard). Not --changed mode, so no re-entry.
async function runShardChild(argv) {
  let listPath;
  let noBroker = false;
  let noCache = false;
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === '--shard-files') {
      listPath = argv[index + 1];
      index += 1;
      continue;
    }
    if (value === '--no-broker') {
      noBroker = true;
      continue;
    }
    if (value === '--no-cache') {
      noCache = true;
      continue;
    }
    throw new Error(`unknown shard-child argument: ${value}`);
  }
  if (!listPath) throw new Error('--shard-files <path> is required');
  const files = fs.readFileSync(listPath, 'utf8').split('\n').map((line) => line.trim()).filter(Boolean);
  if (!files.length) throw new Error(`shard file list is empty: ${listPath}`);
  await require('../run-test-suite').runExplicitFiles(files, {
    noBroker, planPath: undefined, gateInvocation: undefined, noCache, runFirstFiles: files,
  });
}

if (require.main === module) {
  // The runner's OWN process-level error projection (bin/run-test-suite.js's `require.main`
  // catch): an admission abort keeps the broker's exit 3, invalid gate evidence keeps its
  // exit 3, anything else is a plain uncaught-error exit 1. A shard child that starved must
  // read as INCONCLUSIVE to the parent, never as a red test (finding 3) -- and this is the
  // same mapping the UNSHARDED `--changed` run applies to the same error.
  runShardChild(process.argv.slice(2)).then(undefined, (error) => {
    require('../../../../tools/test-ctm-gate-context.js').reportCtmRunnerError(error);
  });
}

module.exports = {
  DEFAULT_SHARDS,
  MAX_SHARDS,
  UNKNOWN_DURATION_MS,
  shardCountFromEnv,
  estimateDurations,
  partitionShards,
  assertShardPermutation,
  pinnedFileKeys,
  mergeShardResults,
  runShard,
  runChangedLane,
  forwardSignalToShards,
};

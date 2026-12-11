'use strict';

// Shared flaky-ledger record shape + the
// burst-collapse rule, used by both runners (packages/ctm/bin/run-test-suite.js,
// packages/agent/tests/run-hermetic.js) and by tools/flaky-report.js.
//
// The ledger is ONE machine-level JSONL
// store, <defaultCacheDir()>/flake-events.jsonl, shared by both projects, every
// worktree and every pre-commit snapshot -- never a tracked file. countsAsFlake()
// is the single predicate recurrence, result-cache eligibility and the report use.
//
// Record shape: { ts, project, file, test, run_id, attempt, kind: 'flaky'|'runner-error', firstAttemptError,
//   cause: 'infra'|'starved'|'exit-hang'|'timeout'|'assertion', tree, worktree, disposition,
//   resultsPath: <absolute path of the run's .results/*.json, or null> }
// A 'burst' record instead: { ts, project, run_id, kind: 'burst', count, distinctFiles }
//
// Census evidence: one bad run wrote 1,899 FLAKY ledger entries in 25
// same-minute bursts (one 307-file burst) -- 99.1% of the ledger was noise from a
// single bad environment, not genuine recurring flakiness. a synthetic run
// that fails BURST_THRESHOLD_FILES or more files writes exactly ONE 'burst' record
// for that run_id, not one line per file.
const BURST_THRESHOLD_FILES = 20;

// A phase-error / runner-bug test name (__phase-error: ...) is never a genuine
// flaky TEST -- it's the harness itself failing to attribute a result (census
// "9 __phase-error: unattributed-failure-count-mismatch runner bugs recorded as
// flakes"). Classified as kind:'runner-error' so flaky-report can exclude it from
// "distinct flaky tests" the same way it excludes a burst.
//
// (exit-hang instrumentation): '(exit-hang)' is the synthetic test name
// tools/test-runner-adapter.js uses for a first attempt whose classifyAttempt()
// (tools/test-process-launcher.js) set `exitHang: true` -- every TAP record so far
// was `ok`, but the process never printed its own plan before being killed.
// Unlike 'runner-error'/'burst', this IS a real recurrence signal (countsAsFlake
// below keeps counting it) -- the point is to make the pattern visible,
// not to hide it.
function classifyEventKind(testName) {
  const name = String(testName || '');
  if (name === '(exit-hang)') return 'exit-hang';
  return /^__phase-error:/.test(name) ? 'runner-error' : 'flaky';
}

// rawEvents: [{ file, test, firstFailure, at, attempt }] -- the shape each runner's
// existing flaky-detection loop already builds (attempt defaults to 1 if omitted).
// Returns the FINAL array of records to append to the ledger: either one record per
// event (tagged with kind + run_id), or -- if this run produced BURST_THRESHOLD_FILES+
// distinct failing files -- a single collapsed 'burst' record.
// concurrency + failureText are REQUIRED -- a caller building a
// flaky event without them is a caller that lost the information needed to tell
// "one bad host under load" from "a genuinely flaky test", which is the entire
// point of carrying these fields. Fail loudly (throw) rather than silently write
// a ledger row missing the evidence.
function buildLedgerRecords(rawEvents, {
  project, runId, tree = null, worktree = null, burstThresholdFiles = BURST_THRESHOLD_FILES,
} = {}) {
  if (!rawEvents.length) return [];
  for (const event of rawEvents) {
    if (event.concurrency === undefined || event.concurrency === null) {
      throw new Error(`buildLedgerRecords: event missing required field 'concurrency' (file=${event.file} test=${event.test})`);
    }
    if (!event.failureText) {
      throw new Error(`buildLedgerRecords: event missing required field 'failureText' (file=${event.file} test=${event.test})`);
    }
  }
  const distinctFiles = new Set(rawEvents.map((e) => e.file)).size;
  if (distinctFiles >= burstThresholdFiles) {
    return [{
      ts: rawEvents[0].at || new Date().toISOString(),
      project,
      run_id: runId,
      kind: 'burst',
      count: rawEvents.length,
      distinctFiles,
      tree,
      worktree,
    }];
  }
  return rawEvents.map((e) => ({
    ts: e.at || new Date().toISOString(),
    project,
    file: e.file,
    test: e.test,
    run_id: runId,
    attempt: e.attempt || 1,
    // exit-hang keeps its own named kind
    // FIRST -- a leaked-handle finding must never be masked by a co-occurring
    // low-CPU reading -- with `starved` next (a caller-attached fact, wins over
    // the name-based classifier), falling back to the name-based classifier last.
    // The three starved fields below are carried ADDITIVELY regardless of which
    // kind wins, so an exit-hang row with low CPU still shows the evidence.
    kind: e.exitHang ? 'exit-hang' : (e.starved ? 'starved' : classifyEventKind(e.test)),
    firstAttemptError: e.failureText,
    firstFailure: e.failureText,
    failureText: e.failureText,
    // the absolute path of the run's own `.results/*.json` (what the
    // runner prints as `[test-result] <path>`), so a row -- especially one from
    // another checkout -- still points at the full TAP that produced it. Carried
    // additively: a caller that has no result file simply writes null, exactly as
    // a missing sidecar leaves `evidencePath` off the row.
    resultsPath: e.resultsPath ?? null,
    concurrency: e.concurrency,
    tier: e.tier ?? null,
    bundle: e.bundle ?? null,
    hostLoad1m: e.hostLoad1m ?? null,
    // carried beside hostLoad1m -- idle core
    // count and foreign test-process count at lease-grant time, plus the
    // (currently always-null) broker slot count will fill.
    hostIdleCores: e.hostIdleCores ?? null,
    foreignTestProcs: e.foreignTestProcs ?? null,
    brokerSlots: e.brokerSlots ?? null,
    // why the attempt failed, which tree/checkout ran it, and whether
    // the persisted plan reached this file (null when the run had no plan).
    cause: e.cause ?? null,
    tree,
    worktree,
    disposition: e.disposition ?? null,
    // A FLAKY the changed lane allowed only because the test's edits are a verified split's mechanical
    // output (tools/split-rerun-eligibility.js) names that split's plan; absent on every other record.
    ...(e.splitRerun ? { splitRerun: e.splitRerun } : {}),
    // the sidecar holding this row's FULL first-attempt error
    // (writeFlakeEvidence below). Carried additively: a row whose sidecar could not
    // be written simply has no evidencePath -- the row is still the record.
    ...(e.evidencePath ? { evidencePath: e.evidencePath } : {}),
    // carried through when the caller attached them on an exit-hang
    // event -- optional, so every other caller's rawEvents shape is unaffected.
    ...(e.exitHang ? { exitHang: true } : {}),
    ...(e.diagnosticReports ? { diagnosticReports: e.diagnosticReports } : {}),
    ...(e.hostLoad ? { hostLoad: e.hostLoad } : {}),
    ...(e.processTreeAtKill ? { processTreeAtKill: e.processTreeAtKill } : {}),
    // the CPU-vs-budget evidence a starved row exists to carry.
    // plus idleCoresAtKill -- the host
    // evidence that CORROBORATED the attribution. A low-CPU kill on an idle
    // host is not starvation at all any more, so every starved row can now say
    // how busy the host actually was when it was killed.
    ...(e.starved
      ? {
        starved: true,
        cpuSecondsAtKill: e.cpuSecondsAtKill ?? null,
        budgetMs: e.budgetMs ?? null,
        idleCoresAtKill: e.idleCoresAtKill ?? null,
      }
      : {}),
  }));
}

// the one predicate that decides what counts as flake history. A record
// caused by infrastructure or starvation is attribution (the host or harness
// failed, never a judgement about the TEST), and a 'burst' / 'runner-error' row
// carries no file/test to match -- none of them may trip recurrence, make a
// file cache-ineligible, or reach flaky-report's "distinct flaky tests".
const NON_COUNTING_CAUSES = Object.freeze(['infra', 'starved']);
const NON_COUNTING_KINDS = Object.freeze(['burst', 'runner-error']);

function countsAsFlake(record) {
  if (!record || typeof record !== 'object') return false;
  if (NON_COUNTING_CAUSES.includes(record.cause)) return false;
  if (NON_COUNTING_KINDS.includes(record.kind)) return false;
  if (record.kind === 'starved') return false; // legacy rows written before `cause` existed
  return true;
}

// The agents-cannot-leave-red mechanism. Before this,
// a rerun-once pass on a flaky file that happened to pass its retry made the RUN
// green even if that exact file::test had been flaky on every run for two weeks --
// flaky-report.js was purely advisory (nobody reads a report the run never made
// them read). checkRecurrence makes the decision the runner enforces: if the SAME
// file::test has recurred >= threshold times within the trailing windowDays, the
// run fails outright and the rerun-pass no longer erases that verdict.
//
// "Recurrence" counts DISTINCT RUNS, not raw ledger lines: a run that retried the
// same test more than once internally (attempt 1, 2, 3 all logged) or that landed
// inside a burst-collapsed record must not inflate the count past what a human
// would call "this happened again" -- one flaky run is one recurrence regardless
// of how many lines it wrote. A 'burst'/'runner-error' record is never reportable
// evidence of THIS test recurring (countsAsFlake already encodes that), so
// burst rows are excluded rather than "collapsed to one" -- functionally the same
// result (they never inflate the count) but for the correct reason: a burst row
// carries no file/test to match against in the first place.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { defaultCacheDir } = require('./test-result-cache');
const RECURRENCE_THRESHOLD = 2;

function flakeStorePath({ env = process.env } = {}) {
  return path.join(defaultCacheDir({ env }), 'flake-events.jsonl');
}

// A line must stay under PIPE_BUF-scale (4096 bytes) so concurrent O_APPEND
// writers from many processes never interleave inside one record. Long free-text
// fields shrink first, then structured evidence is dropped; the identity fields
// recurrence needs (ts, project, file, test, run_id, kind, cause) are never cut.
const MAX_LINE_BYTES = 4095;

function fitLine(record) {
  let line = JSON.stringify(record);
  if (Buffer.byteLength(line) <= MAX_LINE_BYTES) return line;
  for (const limit of [400, 120]) {
    const shrunk = {};
    for (const [key, value] of Object.entries(record)) {
      shrunk[key] = typeof value === 'string' && value.length > limit ? value.slice(0, limit) : value;
    }
    line = JSON.stringify(shrunk);
    if (Buffer.byteLength(line) <= MAX_LINE_BYTES) return line;
  }
  const slim = {};
  for (const [key, value] of Object.entries(record)) {
    if (value === null || typeof value !== 'object') slim[key] = typeof value === 'string' ? value.slice(0, 120) : value;
  }
  return JSON.stringify(slim);
}

// A flaky row can only carry a
// truncated excerpt as `failureText` (fitLine shrinks it to fit PIPE_BUF, and the
// render lane caps it at 1000 chars), while the run's own output dir is deleted on
// PASS -- a flaky row's removal stack can be lost that way.
// So the FULL first-attempt error is written beside the durable store, and the row
// points at it. Content-addressed by key so a rerun of the same case overwrites its
// own sidecar rather than littering; atomic tmp+rename so a reader never sees a
// half-written file. Returns null when there is nothing to record (empty text).
const FLAKE_EVIDENCE_DIRNAME = 'flake-evidence';
const FLAKE_EVIDENCE_MAX_BYTES = 65536;
// The truncation marker must fit INSIDE maxBytes together with the kept prefix, so
// the prefix is cut this many bytes short of the cap before the marker is appended
// (`\n…[truncated <N> bytes]` is well under this for any N).
const FLAKE_EVIDENCE_MARKER_BYTES = 64;

// The longest prefix of `buf` that ends on a UTF-8 character boundary and is at most
// `limit` bytes. A cut inside a multi-byte character would make the sidecar invalid
// UTF-8, i.e. unreadable evidence.
function utf8Prefix(buf, limit) {
  let end = Math.min(limit, buf.length);
  while (end > 0 && end < buf.length && (buf[end] & 0xc0) === 0x80) end -= 1;
  return end;
}

function writeFlakeEvidence({ storePath, key, text, maxBytes = FLAKE_EVIDENCE_MAX_BYTES }) {
  const body = text === undefined || text === null ? '' : String(text);
  if (!body) return null;
  const dir = path.join(path.dirname(storePath), FLAKE_EVIDENCE_DIRNAME);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const buf = Buffer.from(body, 'utf8');
  let payload = buf;
  if (buf.length > maxBytes) {
    const kept = utf8Prefix(buf, maxBytes - FLAKE_EVIDENCE_MARKER_BYTES);
    payload = Buffer.concat([buf.subarray(0, kept), Buffer.from(`\n…[truncated ${buf.length - kept} bytes]`, 'utf8')]);
  }
  const dest = path.join(dir, `${crypto.createHash('sha256').update(String(key), 'utf8').digest('hex').slice(0, 16)}.txt`);
  const temp = `${dest}.${process.pid}.tmp`;
  fs.writeFileSync(temp, payload, { mode: 0o600 });
  fs.chmodSync(temp, 0o600); // the store's evidence is never group/world readable, whatever the umask
  fs.renameSync(temp, dest);
  return dest;
}

function appendFlakeEvents(records, { storePath = flakeStorePath() } = {}) {
  if (!records.length) return;
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  fs.appendFileSync(storePath, `${records.map(fitLine).join('\n')}\n`);
}

function readFlakeEvents({ storePath = flakeStorePath(), sinceMs = 0, project, file } = {}) {
  let raw;
  try {
    raw = fs.readFileSync(storePath, 'utf8');
  } catch {
    return []; // expected: absent store => no flake history yet
  }
  const records = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let record;
    try {
      record = JSON.parse(trimmed);
    } catch {
      continue; // expected: a corrupt/partial line (crash mid-write) -- the store is evidence, not a database
    }
    if (!record || typeof record !== 'object') continue;
    if (project !== undefined && record.project !== project) continue;
    if (file !== undefined && record.file !== file) continue;
    if (sinceMs > 0) {
      const tsMs = Date.parse(record.ts || '');
      if (!Number.isFinite(tsMs) || tsMs < sinceMs) continue;
    }
    records.push(record);
  }
  return records;
}

// the sidecars live in the same dir as the store, so a row that no longer
// exists must not keep its file. Only *.txt inside flake-evidence is considered, and
// only files no KEPT row references. Runs after the store rewrite, so the store is
// already the authority on what survives; a sidecar that cannot be removed (already
// gone, permissions) is never fatal -- the prune's contract is the store, not the dir.
//
// Note: "unreferenced" is not the same as "orphaned". A run writes its
// sidecar FIRST and appends its row second, so a concurrent prune that reads the store
// in between sees a perfectly live sidecar as unreferenced and would unlink it, leaving
// the soon-to-be-appended row with a dangling evidencePath. Anything younger than this
// grace window may still be about to be referenced, so it is kept; only sidecars older
// than the window are treated as orphans. `now` is the caller's clock (pruneFlakeEvents'
// `now`), never Date.now(), so the behaviour is testable without a fake timer.
const FLAKE_EVIDENCE_PRUNE_GRACE_MS = 60 * 60_000;

function pruneFlakeEvidence(evidenceDir, kept, { now = new Date() } = {}) {
  let names;
  try {
    names = fs.readdirSync(evidenceDir);
  } catch {
    return 0; // expected: no sidecars yet -- the dir appears with the first flake
  }
  const nowMs = now.getTime();
  const referenced = new Set(kept.map((record) => record?.evidencePath).filter((value) => typeof value === 'string' && value));
  let removed = 0;
  for (const name of names) {
    if (!name.endsWith('.txt')) continue;
    const file = path.join(evidenceDir, name);
    if (referenced.has(file)) continue;
    let mtimeMs;
    try {
      mtimeMs = fs.statSync(file).mtimeMs;
    } catch {
      continue; // expected: gone already (concurrent prune) -- there is nothing to remove
    }
    if (nowMs - mtimeMs < FLAKE_EVIDENCE_PRUNE_GRACE_MS) continue; // may still be about to be referenced
    try {
      fs.unlinkSync(file);
      removed += 1;
    } catch {
      // expected: the sidecar vanished under us (concurrent prune) or is not removable
    }
  }
  return removed;
}

// Nightly prune: keep rows newer than maxAgeDays; rewrite via temp file + rename
// so a reader never sees a half-written store.
function pruneFlakeEvents({ storePath = flakeStorePath(), maxAgeDays = 60, now = new Date() } = {}) {
  const cutoffMs = now.getTime() - maxAgeDays * 24 * 60 * 60 * 1000;
  const all = readFlakeEvents({ storePath });
  const kept = all.filter((record) => {
    const tsMs = Date.parse(record.ts || '');
    return Number.isFinite(tsMs) && tsMs >= cutoffMs;
  });
  if (kept.length === all.length) return { kept: kept.length, removed: 0 };
  const temp = `${storePath}.${process.pid}.tmp`;
  fs.writeFileSync(temp, kept.length ? `${kept.map(fitLine).join('\n')}\n` : '');
  fs.renameSync(temp, storePath);
  // Only after the store rewrite: the kept rows are now the durable set of things a
  // sidecar may still be referenced by. The rewrite itself can still race a concurrent
  // run (sidecar written, row not yet appended), which is what pruneFlakeEvidence's
  // grace window is for; the caller's `now` is passed through so that window is measured
  // on the same clock the row cutoff used.
  pruneFlakeEvidence(path.join(path.dirname(storePath), FLAKE_EVIDENCE_DIRNAME), kept, { now });
  return { kept: kept.length, removed: all.length - kept.length };
}

function deflakeCommandFor(file) {
  return `bash tools/deflake.sh ${file}`;
}

// storePath: path to the JSONL flake store (flakeStorePath()).
// project: the store is shared by both projects, so recurrence is per project.
// fileTestKey: "<file>::<test>" -- the same join both runners already use to key
//   their in-memory recurrence tracking, if any (kept as a plain string so callers
//   don't need to import a shape from here).
// notBefore: epoch ms of the instant this key's flake was FIXED on main (tools/flaky-actions.json's
//   `fixed.at`, handed over by tools/flaky-report.js#nightlyCheck). Flake history older than the fix
//   is not evidence about the current tree, so the window start becomes max(windowStart, notBefore)
//   and a run landing exactly at the fix instant -- the fix's own commit run -- does not count
//   either: only runs STRICTLY AFTER the fix are. Omitted/null = no effect, so every existing
//   caller (both runners' per-run gate) keeps today's verdict exactly.
function checkRecurrence(storePath, fileTestKey, {
  project, windowDays = 14, threshold = RECURRENCE_THRESHOLD, now = new Date(), notBefore = null,
} = {}) {
  const sep = fileTestKey.indexOf('::');
  const file = sep === -1 ? fileTestKey : fileTestKey.slice(0, sep);
  const test = sep === -1 ? '' : fileTestKey.slice(sep + 2);

  const notBeforeMs = Number.isFinite(notBefore) ? notBefore : null;
  const windowStartMs = Math.max(
    now.getTime() - windowDays * 24 * 60 * 60 * 1000,
    notBeforeMs === null ? -Infinity : notBeforeMs,
  );
  const records = readFlakeEvents({ storePath, project });

  const runIds = new Set();
  for (const record of records) {
    if (!countsAsFlake(record)) continue; // excludes burst/runner-error/infra/starved rows
    if (record.file !== file || record.test !== test) continue;
    const tsMs = Date.parse(record.ts || '');
    if (!Number.isFinite(tsMs) || tsMs < windowStartMs) continue;
    if (notBeforeMs !== null && tsMs === notBeforeMs) continue; // the fix's own run, not a recurrence
    runIds.add(record.run_id ?? `${record.ts}:${record.attempt ?? 1}`);
  }

  const count = runIds.size;
  const block = count >= threshold;
  if (!block) {
    return { block: false, count, windowDays, threshold, message: '' };
  }

  const message = [
    `[flaky-recurrence] ${fileTestKey} has recurred ${count} times in the last ${windowDays} days`,
    `(threshold ${threshold}) -- a rerun-pass no longer clears this verdict.`,
    `Reproduce and quantify: ${deflakeCommandFor(file)}`,
    'Then either fix the root cause, or quarantine it with that evidence: add an entry to',
    '<project>/tests/quarantine.json ({file, test, evidence, owner, created, expires} -- all six',
    'required, schema-validated; an expired entry stops quarantining and fails the nightly).',
  ].join('\n');

  return { block: true, count, windowDays, threshold, message };
}

module.exports = {
  BURST_THRESHOLD_FILES,
  classifyEventKind,
  buildLedgerRecords,
  countsAsFlake,
  flakeStorePath,
  writeFlakeEvidence,
  FLAKE_EVIDENCE_DIRNAME,
  FLAKE_EVIDENCE_MAX_BYTES,
  FLAKE_EVIDENCE_PRUNE_GRACE_MS,
  appendFlakeEvents,
  readFlakeEvents,
  pruneFlakeEvents,
  checkRecurrence,
  RECURRENCE_THRESHOLD,
};

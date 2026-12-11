'use strict';
// The machine-level flake store API of
// tools/flaky-ledger-lib.js -- location, append/read round trip, the countsAsFlake
// predicate, buildLedgerRecords' new fields, and the nightly prune. Every path is
// a temp dir; XDG_CACHE_HOME is set in before() and restored in after(), so the
// real ~/.cache store is never read or written.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const lib = require('../tools/flaky-ledger-lib');

let root;
let savedXdg;

test.before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'flaky-ledger-lib-'));
  savedXdg = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = root;
});

test.after(() => {
  if (savedXdg === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = savedXdg;
  fs.rmSync(root, { recursive: true, force: true });
});

test('flakeStorePath is <cache dir>/flake-events.jsonl, independent of any checkout', () => {
  assert.equal(lib.flakeStorePath(), path.join(root, 'ctm-memda-test-results', 'flake-events.jsonl'));
  assert.equal(
    lib.flakeStorePath({ env: { XDG_CACHE_HOME: '/elsewhere' } }),
    path.join('/elsewhere', 'ctm-memda-test-results', 'flake-events.jsonl'),
  );
});

test('appendFlakeEvents creates the parent dir; readFlakeEvents round-trips, filters, skips corrupt lines', () => {
  const storePath = lib.flakeStorePath();
  const base = { run_id: 'r', kind: 'flaky', cause: 'assertion' };
  lib.appendFlakeEvents([
    { ...base, ts: '2026-10-01T00:00:00.000Z', project: 'ctm', file: 'a.test.js', test: 't1' },
    { ...base, ts: '2026-10-01T00:00:01.000Z', project: 'memda', file: 'b.test.js', test: 't2' },
  ]);
  fs.appendFileSync(storePath, '{"truncated": \n');
  lib.appendFlakeEvents([{ ...base, ts: '2026-09-01T00:00:00.000Z', project: 'ctm', file: 'a.test.js', test: 't3' }]);

  assert.equal(lib.readFlakeEvents().length, 3, 'the corrupt line is skipped, not fatal');
  assert.deepEqual(lib.readFlakeEvents({ project: 'memda' }).map((r) => r.test), ['t2']);
  assert.deepEqual(lib.readFlakeEvents({ file: 'a.test.js' }).map((r) => r.test), ['t1', 't3']);
  assert.deepEqual(
    lib.readFlakeEvents({ file: 'a.test.js', sinceMs: Date.parse('2026-09-15T00:00:00Z') }).map((r) => r.test),
    ['t1'],
  );
  assert.deepEqual(lib.readFlakeEvents({ storePath: path.join(root, 'missing.jsonl') }), []);
});

test('appendFlakeEvents keeps every line under 4096 bytes without losing identity fields', () => {
  const storePath = path.join(root, 'long-lines.jsonl');
  lib.appendFlakeEvents([{
    ts: '2026-10-01T00:00:00.000Z', project: 'ctm', file: 'a.test.js', test: 't', run_id: 'r', kind: 'flaky', cause: 'assertion',
    failureText: 'x'.repeat(10_000), stderrTail: 'y'.repeat(10_000), diagnosticReports: ['z'.repeat(6_000)],
  }], { storePath });
  const lines = fs.readFileSync(storePath, 'utf8').split('\n').filter(Boolean);
  assert.equal(lines.length, 1);
  assert.ok(Buffer.byteLength(lines[0]) < 4096);
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.file, 'a.test.js');
  assert.equal(parsed.cause, 'assertion');
});

// The ledger is a pass-through consumer -- it neither opens nor
// resolves a report file, so BOTH reference shapes must survive serialization
// verbatim: the historical project-relative string and the new absolute one an
// explicit resultPath produces. Short arrays are not slimmed, so what comes back
// is exactly what went in.
test('diagnosticReports preserves legacy relative and new absolute references verbatim', () => {
  const storePath = path.join(root, 'diagnostic-reports.jsonl');
  const legacy = [
    'tests/.results/reports/ctm-unit-0123456789ab-4242/tests__a.test.js-a1/report.20261029.120000.4242.0.001.json',
  ];
  const absolute = [
    '/private/var/folders/xy/results/.output/ctm-unit-0123456789ab/reports/ctm-unit-0123456789ab-4242/tests__a.test.js-a1/report.20261029.120000.4242.0.001.json',
  ];
  lib.appendFlakeEvents([
    { ts: '2026-10-29T12:00:00.000Z', project: 'ctm', file: 'a.test.js', test: '(exit-hang)', run_id: 'r', kind: 'exit-hang', cause: 'exit-hang', diagnosticReports: legacy },
    { ts: '2026-10-29T12:00:01.000Z', project: 'ctm', file: 'b.test.js', test: '(exit-hang)', run_id: 'r', kind: 'exit-hang', cause: 'exit-hang', diagnosticReports: absolute },
  ], { storePath });
  const rows = lib.readFlakeEvents({ storePath });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0].diagnosticReports, legacy, 'the historical relative reference is stored verbatim');
  assert.deepEqual(rows[1].diagnosticReports, absolute, 'the new absolute reference is stored verbatim');
  assert.equal(path.isAbsolute(rows[1].diagnosticReports[0]), true, 'the absolute form stays absolute');
});

test('countsAsFlake: false for infra/starved causes and burst/runner-error kinds, true otherwise', () => {
  assert.equal(lib.countsAsFlake({ kind: 'flaky', cause: 'assertion' }), true);
  assert.equal(lib.countsAsFlake({ kind: 'exit-hang', cause: 'exit-hang' }), true);
  assert.equal(lib.countsAsFlake({ kind: 'flaky', cause: 'timeout' }), true);
  assert.equal(lib.countsAsFlake({ file: 'x', test: 'y' }), true, 'a record with neither kind nor cause counts');
  assert.equal(lib.countsAsFlake({ kind: 'flaky', cause: 'infra' }), false);
  assert.equal(lib.countsAsFlake({ kind: 'flaky', cause: 'starved' }), false);
  assert.equal(lib.countsAsFlake({ kind: 'starved' }), false, 'legacy starved row without a cause');
  assert.equal(lib.countsAsFlake({ kind: 'burst' }), false);
  assert.equal(lib.countsAsFlake({ kind: 'runner-error' }), false);
  assert.equal(lib.countsAsFlake(null), false);
});

test('buildLedgerRecords stamps cause, tree, worktree and disposition on every record', () => {
  const [row] = lib.buildLedgerRecords([{
    file: 'a.test.js', test: 't', failureText: 'boom', concurrency: 4, cause: 'timeout', disposition: 'run', at: '2026-10-01T00:00:00.000Z',
  }], { project: 'ctm', runId: 'r', tree: 'a'.repeat(40), worktree: 'flake-design' });
  assert.equal(row.cause, 'timeout');
  assert.equal(row.tree, 'a'.repeat(40));
  assert.equal(row.worktree, 'flake-design');
  assert.equal(row.disposition, 'run');
  const [bare] = lib.buildLedgerRecords([{ file: 'a', test: 't', failureText: 'boom', concurrency: 1 }], { project: 'ctm', runId: 'r' });
  assert.equal(bare.cause, null);
  assert.equal(bare.disposition, null);
});

// A flaky/starved row must point at the run's own
// `.results/*.json`, so an event from another checkout is still diagnosable. Uses a
// temp cache dir (XDG_CACHE_HOME, set in before()) -- the real ~/.cache store is
// never touched. The file, suite and failure text on the row are SYNTHETIC (invented
// here, never a recorded run).
test('an appended row carries the run\'s resultsPath, and that file exists', () => {
  const storePath = path.join(root, 'results-pointer', 'flake-events.jsonl');
  const resultsDir = path.join(root, 'results-pointer', 'tests', '.results');
  fs.mkdirSync(resultsDir, { recursive: true });
  const resultsPath = path.join(resultsDir, 'ctm-1234.json');
  fs.writeFileSync(resultsPath, JSON.stringify({ verdict: 'FLAKY', tests: [] }));

  lib.appendFlakeEvents(lib.buildLedgerRecords([
    {
      file: 'tests/example-suite.test.js',
      test: 'example resolver (shared)',
      failureText: 'AC-N: reports a mismatch for an unknown key: expected the example value to equal the configured value',
      concurrency: 4,
      cause: 'assertion',
      resultsPath,
      at: '2026-11-06T00:00:00.000Z',
    },
    {
      file: 'tests/other.test.js',
      test: '(file)',
      failureText: 'killed after Nms (timeout)',
      concurrency: 1,
      cause: 'timeout',
      starved: true,
      at: '2026-11-06T00:00:01.000Z',
    },
  ], { project: 'ctm', runId: 'ctm-1234-1' }), { storePath });

  const rows = lib.readFlakeEvents({ storePath });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].resultsPath, resultsPath, 'the flaky row keeps the absolute results path verbatim');
  assert.equal(path.isAbsolute(rows[0].resultsPath), true);
  assert.equal(fs.existsSync(rows[0].resultsPath), true, 'the pointed-at result file exists');
  assert.equal(rows[0].test, 'example resolver (shared)', 'the `test` field the quarantine match depends on is unchanged');
  // A row whose caller has no result file writes an explicit null, never a missing key.
  assert.equal(Object.hasOwn(rows[1], 'resultsPath'), true);
  assert.equal(rows[1].resultsPath, null);
  assert.equal(rows[1].kind, 'starved');
});

test('pruneFlakeEvents drops rows past maxAgeDays via temp file + rename, and leaves a young store untouched', () => {
  const storePath = path.join(root, 'prune.jsonl');
  const now = new Date('2026-10-01T00:00:00Z');
  const day = 86400000;
  lib.appendFlakeEvents([
    { ts: new Date(now.getTime() - 90 * day).toISOString(), project: 'ctm', file: 'old' },
    { ts: new Date(now.getTime() - 10 * day).toISOString(), project: 'ctm', file: 'young' },
  ], { storePath });
  const result = lib.pruneFlakeEvents({ storePath, maxAgeDays: 60, now });
  assert.deepEqual(result, { kept: 1, removed: 1 });
  assert.deepEqual(lib.readFlakeEvents({ storePath }).map((r) => r.file), ['young']);
  assert.deepEqual(fs.readdirSync(root).filter((name) => name.endsWith('.tmp')), []);
  assert.deepEqual(lib.pruneFlakeEvents({ storePath, maxAgeDays: 60, now }), { kept: 1, removed: 0 });
  assert.deepEqual(lib.pruneFlakeEvents({ storePath: path.join(root, 'nope.jsonl'), now }), { kept: 0, removed: 0 });
});

// ---------------------------------------------------------------------------
// The durable flake-evidence sidecar
// beside the store, plus the prune hook that keeps the dir bounded.
// ---------------------------------------------------------------------------
test('writeFlakeEvidence writes the full text content-addressed beside the store, mode 0600', () => {
  const storePath = path.join(root, 'evidence-store', 'flake-events.jsonl');
  const text = 'E'.repeat(5_000);
  const file = lib.writeFlakeEvidence({ storePath, key: 'run-1\0a.spec.js', text });
  assert.equal(file, path.join(root, 'evidence-store', lib.FLAKE_EVIDENCE_DIRNAME, `${crypto.createHash('sha256').update('run-1\0a.spec.js', 'utf8').digest('hex').slice(0, 16)}.txt`));
  assert.equal(path.isAbsolute(file), true);
  assert.equal(fs.readFileSync(file, 'utf8'), text, 'the sidecar is the FULL error, not the 1000-char excerpt');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'evidence is never group/world readable');
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith('.tmp')), [], 'the tmp file is renamed away, never left behind');
  // Same key => same file (overwrite in place); a different key => a different file.
  assert.equal(lib.writeFlakeEvidence({ storePath, key: 'run-1\0a.spec.js', text: 'shorter' }), file);
  assert.equal(fs.readFileSync(file, 'utf8'), 'shorter');
  assert.notEqual(lib.writeFlakeEvidence({ storePath, key: 'run-1\0b.spec.js', text: 'x' }), file);
  // Nothing to record => no file, not an empty one.
  assert.equal(lib.writeFlakeEvidence({ storePath, key: 'run-1\0c.spec.js', text: '' }), null);
  assert.equal(lib.writeFlakeEvidence({ storePath, key: 'run-1\0d.spec.js', text: null }), null);
});

test('writeFlakeEvidence cuts text over maxBytes at a UTF-8 boundary with a correct truncation marker', () => {
  const storePath = path.join(root, 'evidence-cap', 'flake-events.jsonl');
  const text = 'x'.repeat(70_000);
  const file = lib.writeFlakeEvidence({ storePath, key: 'k', text });
  const buf = fs.readFileSync(file);
  assert.ok(buf.length <= lib.FLAKE_EVIDENCE_MAX_BYTES, `capped at ${lib.FLAKE_EVIDENCE_MAX_BYTES} bytes, got ${buf.length}`);
  const body = buf.toString('utf8');
  assert.equal(body.startsWith('x'.repeat(1_000)), true);
  const match = body.match(/\n…\[truncated (\d+) bytes\]$/);
  assert.ok(match, `ends with the truncation marker, got tail ${JSON.stringify(body.slice(-40))}`);
  const kept = body.length - match[0].length;
  assert.equal(Number(match[1]), text.length - kept, 'N is the number of bytes dropped');
  assert.equal(Buffer.byteLength(body), buf.length, 'the kept prefix is valid UTF-8, not a split character');
  // A multi-byte character straddling the cap must be dropped whole, never split.
  const wide = '…'.repeat(40_000); // 3 bytes each
  const wideFile = lib.writeFlakeEvidence({ storePath, key: 'wide', text: wide });
  const wideBuf = fs.readFileSync(wideFile);
  assert.ok(wideBuf.length <= lib.FLAKE_EVIDENCE_MAX_BYTES);
  assert.doesNotMatch(wideBuf.toString('utf8'), /�/, 'no replacement character: the cut landed on a character boundary');
});

test('pruneFlakeEvents unlinks sidecars no kept row references and keeps the referenced ones', () => {
  const storePath = path.join(root, 'evidence-prune', 'flake-events.jsonl');
  const now = new Date('2026-10-01T00:00:00Z');
  const day = 86400000;
  const oldPath = lib.writeFlakeEvidence({ storePath, key: 'old-case', text: 'old error' });
  const youngPath = lib.writeFlakeEvidence({ storePath, key: 'young-case', text: 'young error' });
  const orphanPath = path.join(path.dirname(oldPath), 'deadbeefdeadbeef.txt');
  fs.writeFileSync(orphanPath, 'nobody references me');
  const notText = path.join(path.dirname(oldPath), 'notes.md');
  fs.writeFileSync(notText, 'ignore non-txt');
  // The row timestamps are the caller's clock, so the sidecars' mtimes are pinned to that
  // same clock: the prune decides "orphan" against `now`, and a real orphan is exactly as
  // old as the row that used to reference it.
  const stale = new Date(now.getTime() - 2 * lib.FLAKE_EVIDENCE_PRUNE_GRACE_MS);
  for (const file of [oldPath, orphanPath]) fs.utimesSync(file, stale, stale);
  lib.appendFlakeEvents([
    { ts: new Date(now.getTime() - 90 * day).toISOString(), project: 'ctm', file: 'old.test.js', test: 't', evidencePath: oldPath },
    { ts: new Date(now.getTime() - 10 * day).toISOString(), project: 'ctm', file: 'young.test.js', test: 't', evidencePath: youngPath },
  ], { storePath });

  assert.deepEqual(lib.pruneFlakeEvents({ storePath, maxAgeDays: 60, now }), { kept: 1, removed: 1 });
  assert.equal(fs.existsSync(oldPath), false, "the dropped row's sidecar is gone");
  assert.equal(fs.existsSync(orphanPath), false, 'an unreferenced sidecar with no row at all is gone too');
  assert.equal(fs.existsSync(youngPath), true, 'the kept row keeps its evidence');
  assert.equal(fs.existsSync(notText), true, 'only *.txt is considered');
  // A second prune with nothing to drop must not touch the surviving sidecar.
  assert.deepEqual(lib.pruneFlakeEvents({ storePath, maxAgeDays: 60, now }), { kept: 1, removed: 0 });
  assert.equal(fs.existsSync(youngPath), true);
});

test('a just-written unreferenced sidecar survives the prune, an old one does not', () => {
  const storePath = path.join(root, 'evidence-grace', 'flake-events.jsonl');
  const now = new Date('2026-10-01T00:00:00Z');
  const day = 86400000;
  const grace = lib.FLAKE_EVIDENCE_PRUNE_GRACE_MS;
  // What a concurrent run looks like to a prune that read the store between its sidecar
  // write and its row append: a file nobody references YET, with an mtime of "just now".
  const freshPath = lib.writeFlakeEvidence({ storePath, key: 'in-flight-case', text: 'about to be referenced' });
  fs.utimesSync(freshPath, now, now);
  const stalePath = lib.writeFlakeEvidence({ storePath, key: 'long-forgotten-case', text: 'orphan' });
  const staleMtime = new Date(now.getTime() - 2 * grace);
  fs.utimesSync(stalePath, staleMtime, staleMtime);
  // One aged-out row is needed for the prune to take the rewrite path at all.
  lib.appendFlakeEvents([{ ts: new Date(now.getTime() - 90 * day).toISOString(), project: 'ctm', file: 'old.test.js', test: 't' }], { storePath });

  assert.deepEqual(lib.pruneFlakeEvents({ storePath, maxAgeDays: 60, now }), { kept: 0, removed: 1 });
  assert.equal(fs.existsSync(freshPath), true, 'a sidecar younger than the grace window may still be referenced -- kept');
  assert.equal(fs.readFileSync(freshPath, 'utf8'), 'about to be referenced');
  assert.equal(fs.existsSync(stalePath), false, 'a sidecar older than the grace window is a genuine orphan');

  // And it is only a delay: once the in-flight sidecar ages past the window it goes too.
  const later = new Date(now.getTime() + 2 * grace);
  lib.appendFlakeEvents([{ ts: new Date(later.getTime() - 90 * day).toISOString(), project: 'ctm', file: 'older.test.js', test: 't' }], { storePath });
  assert.deepEqual(lib.pruneFlakeEvents({ storePath, maxAgeDays: 60, now: later }), { kept: 0, removed: 1 });
  assert.equal(fs.existsSync(freshPath), false, 'the grace window postpones the removal, never cancels it');
});

// `notBefore` is how a `fixed` record (tools/flaky-actions.json) raises the
// window start past the fix, so history the fix removed stops counting. Every case below
// also pins the default: no `notBefore` = today's verdict, byte for byte.
const NOW = new Date('2026-10-01T00:00:00Z');

function recurrenceRecord({ daysAgo, runId, file = 'tests/a.test.js', test = 't' }) {
  return {
    ts: new Date(NOW.getTime() - daysAgo * 86400000).toISOString(),
    project: 'ctm', file, test, run_id: runId, attempt: 1, kind: 'flaky', cause: 'assertion',
  };
}

test('notBefore (the fix instant) raises the window start; runs before it do not count', () => {
  const storePath = path.join(root, 'recurrence-fixed', 'flake-events.jsonl');
  lib.appendFlakeEvents([
    recurrenceRecord({ daysAgo: 10, runId: 'run-1' }),
    recurrenceRecord({ daysAgo: 9, runId: 'run-2' }),
    recurrenceRecord({ daysAgo: 5, runId: 'run-3' }),
  ], { storePath });
  const fixedAtMs = NOW.getTime() - 7 * 86400000; // the fix landed 7 days before `now`
  const key = 'tests/a.test.js::t';

  // Two runs before the fix, one after: only the post-fix run is recurrence evidence.
  const raised = lib.checkRecurrence(storePath, key, { project: 'ctm', now: NOW, threshold: 1, notBefore: fixedAtMs });
  assert.equal(raised.count, 1);
  assert.equal(raised.block, true);
  assert.equal(lib.checkRecurrence(storePath, key, { project: 'ctm', now: NOW, notBefore: fixedAtMs }).count, 1);
  assert.equal(lib.checkRecurrence(storePath, key, { project: 'ctm', now: NOW, notBefore: fixedAtMs }).block, false);
  // Without it, the same store holds three runs (the default is unchanged).
  assert.equal(lib.checkRecurrence(storePath, key, { project: 'ctm', now: NOW }).count, 3);
  // A `notBefore` older than the window never widens it: 30 days ago is just the 14-day window.
  assert.equal(lib.checkRecurrence(storePath, key, { project: 'ctm', now: NOW, notBefore: NOW.getTime() - 30 * 86400000 }).count, 3);
  // `null`/absent are both "no effect", so the per-run gate's callers keep their verdict.
  assert.equal(lib.checkRecurrence(storePath, key, { project: 'ctm', now: NOW, notBefore: null }).count, 3);
});

test('a run landing exactly at the fix instant is the fix\'s own run, never a recurrence', () => {
  const storePath = path.join(root, 'recurrence-boundary', 'flake-events.jsonl');
  const fixedAtMs = NOW.getTime() - 3 * 86400000;
  lib.appendFlakeEvents([
    { ts: new Date(fixedAtMs).toISOString(), project: 'ctm', file: 'tests/b.test.js', test: 't', run_id: 'at-fix', attempt: 1, kind: 'flaky' },
    { ts: new Date(fixedAtMs + 1000).toISOString(), project: 'ctm', file: 'tests/b.test.js', test: 't', run_id: 'after-fix', attempt: 1, kind: 'flaky' },
    { ts: new Date(fixedAtMs - 1000).toISOString(), project: 'ctm', file: 'tests/b.test.js', test: 't', run_id: 'before-fix', attempt: 1, kind: 'flaky' },
  ], { storePath });
  const key = 'tests/b.test.js::t';

  // Strictly after: the run at the fix instant and the one before it are both history.
  assert.equal(lib.checkRecurrence(storePath, key, { project: 'ctm', now: NOW, notBefore: fixedAtMs }).count, 1);
  // The boundary is inclusive-without-notBefore, exactly as it was.
  assert.equal(lib.checkRecurrence(storePath, key, { project: 'ctm', now: NOW }).count, 3);
});

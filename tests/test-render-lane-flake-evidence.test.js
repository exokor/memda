'use strict';
// A render-lane FLAKY row carries a 1000-char `failureText` excerpt (the ledger line stays small) AND an
// `evidencePath` pointing at a sidecar beside the durable store holding the FULL
// first-attempt error -- the run's own render output dir is deleted by tools/test-gate.sh
// on PASS, so the sidecar is the only durable copy.
//
// Driven through the lane's real seam (`cli` + `storePath` + `write`/`writeErr`), the
// same way tests/test-browser-selection-shards.test.js drives its rerun decisions: a fake
// Playwright CLI fails the first attempt with a long error and passes the rerun. No
// Playwright, no browser, no network, no cache-dir write (storePath is always a temp dir).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const flakyLedgerLib = require('../tools/flaky-ledger-lib');
const { runRenderLane } = require('../tools/test-render-lane');

// FAKE_ERROR_LEN characters of 'E' as the first attempt's failure error; the rerun passes.
const FAKE_PLAYWRIGHT = `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const out = process.env.CTM_RENDER_OUTPUT_DIR;
const lastFailed = args.includes('--last-failed');
const errorText = 'E'.repeat(Number(process.env.FAKE_ERROR_LEN || 5));
const failure = { file: 'scenarios/fake.spec.js', name: 'fake renders cleanly', status: 'failed', error: errorText, id: 'smoke-image:abc' };
const expected = { id: 'smoke-image:abc', file: 'scenarios/fake.spec.js', name: 'fake renders cleanly', project: 'smoke-image' };
function finish(code, runStatus, failures) {
  if (out) {
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, '.last-run.json'), JSON.stringify({ status: runStatus === 'passed' ? 'passed' : 'failed', failedTests: failures.map((f) => f.id) }));
    fs.writeFileSync(path.join(out, 'run-summary.json'), JSON.stringify({
      schema: 1, runStatus, finalStatus: runStatus === 'passed' ? 'passed' : 'failed', observed: 1,
      counts: { passed: failures.length ? 0 : 1, failed: failures.length, timedOut: 0, interrupted: 0, skipped: 0 },
      unquarantinedFailures: failures, quarantinedFailures: 0, reporterErrors: [], expectedCases: [expected],
      observedCases: [{ ...expected, status: failures.length ? 'failed' : 'passed', retry: 0 }],
    }));
  }
  process.exit(code);
}
if (lastFailed) finish(0, 'passed', []);
finish(1, 'failed', [failure]);
`;

async function laneRun(t, { errorLen = 5000, env = {}, prepareStoreDir } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'render-lane-evidence-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = path.join(dir, 'fake-playwright.js');
  fs.writeFileSync(cli, FAKE_PLAYWRIGHT);
  const storePath = path.join(dir, 'store', 'flake-events.jsonl');
  if (prepareStoreDir) prepareStoreDir(path.dirname(storePath));
  const lines = [];
  const code = await runRenderLane({
    projectRoot: dir, projects: ['smoke-image'], budgetMs: 60000, cli, storePath,
    env: { PATH: process.env.PATH, FAKE_ERROR_LEN: String(errorLen), CTM_RENDER_OUTPUT_DIR: path.join(dir, 'out'), ...env },
    write: (s) => lines.push(s), writeErr: (s) => lines.push(s),
  });
  const ledger = fs.existsSync(storePath)
    ? fs.readFileSync(storePath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : [];
  return { code, text: lines.join(''), ledger, storePath, dir };
}

test('the row keeps a 1000-char excerpt and points at a 0600 sidecar holding the full error', async (t) => {
  const r = await laneRun(t, { errorLen: 5000 });
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /FLAKY \(rerun passed\): scenarios\/fake\.spec\.js :: fake renders cleanly/, r.text);
  assert.equal(r.ledger.length, 1);

  const [row] = r.ledger;
  assert.equal(row.failureText.length, 1000, 'the ledger line stays an excerpt');
  assert.equal(row.failureText, `${'E'.repeat(999)}…`);
  assert.equal(row.source, 'render-lane-rerun');

  assert.equal(typeof row.evidencePath, 'string', 'the row points at its durable evidence');
  assert.equal(path.dirname(row.evidencePath), path.join(path.dirname(r.storePath), flakyLedgerLib.FLAKE_EVIDENCE_DIRNAME));
  assert.match(path.basename(row.evidencePath), /^[0-9a-f]{16}\.txt$/, 'content-addressed by run_id + test name');
  assert.equal(fs.readFileSync(row.evidencePath, 'utf8'), 'E'.repeat(5000), 'the sidecar holds ALL 5,000 chars');
  assert.equal(fs.statSync(row.evidencePath).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(path.dirname(row.evidencePath)).filter((name) => name.endsWith('.tmp')), []);
});

test('an error over 64 KiB is cut to <= 65536 bytes with a correct truncation marker', async (t) => {
  const errorLen = 70_000;
  const r = await laneRun(t, { errorLen });
  assert.equal(r.code, 0, r.text);
  const [row] = r.ledger;
  assert.equal(row.failureText.length, 1000, 'the row excerpt is unaffected by the sidecar cap');
  const buf = fs.readFileSync(row.evidencePath);
  assert.ok(buf.length <= flakyLedgerLib.FLAKE_EVIDENCE_MAX_BYTES, `sidecar is ${buf.length} bytes`);
  const body = buf.toString('utf8');
  const match = body.match(/\n…\[truncated (\d+) bytes\]$/);
  assert.ok(match, `ends with the truncation marker, tail=${JSON.stringify(body.slice(-40))}`);
  assert.equal(Number(match[1]), errorLen - (body.length - match[0].length), 'N is the number of bytes dropped');
});

test('pruning an aged-out render row unlinks its sidecar, keeps a fresh unreferenced one', async (t) => {
  const r = await laneRun(t, { errorLen: 5000 });
  const [row] = r.ledger;
  const sidecar = row.evidencePath;
  assert.equal(fs.existsSync(sidecar), true);
  const dir = path.dirname(sidecar);
  const orphan = path.join(dir, '0000000000000000.txt');
  fs.writeFileSync(orphan, 'no row references me');
  const inFlight = path.join(dir, '1111111111111111.txt');
  fs.writeFileSync(inFlight, 'a concurrent run wrote this and has not appended its row yet');

 // Age the row out of the window (same record, stale ts) and age its sidecar with it, then
 // prune as the nightly does. The in-flight sidecar keeps its "just written" mtime.
  const staleDate = new Date(Date.now() - 90 * 86400000);
  fs.utimesSync(sidecar, staleDate, staleDate);
  fs.utimesSync(orphan, staleDate, staleDate);
  fs.writeFileSync(r.storePath, `${JSON.stringify({ ...row, ts: staleDate.toISOString() })}\n`);
  assert.deepEqual(flakyLedgerLib.pruneFlakeEvents({ storePath: r.storePath, maxAgeDays: 60 }), { kept: 0, removed: 1 });
  assert.equal(fs.existsSync(sidecar), false, "the dropped row's evidence goes with it");
  assert.equal(fs.existsSync(orphan), false, 'an unreferenced sidecar goes too');
  assert.equal(fs.existsSync(inFlight), true, 'a sidecar written moments ago may still be about to be referenced -- kept');

 // A row that survives keeps its evidence.
  const keptRun = await laneRun(t, { errorLen: 5000 });
  const keptSidecar = keptRun.ledger[0].evidencePath;
  assert.deepEqual(flakyLedgerLib.pruneFlakeEvents({ storePath: keptRun.storePath, maxAgeDays: 60 }), { kept: 1, removed: 0 });
  assert.equal(fs.existsSync(keptSidecar), true);
});

test('a sidecar write failure still appends the row without evidencePath and says so on stderr', async (t) => {
 // flake-evidence exists as a regular FILE: mkdirSync of the sidecar dir throws EEXIST,
 // while the store itself stays appendable.
  const r = await laneRun(t, {
    errorLen: 5000,
    prepareStoreDir: (dir) => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, flakyLedgerLib.FLAKE_EVIDENCE_DIRNAME), 'not a directory');
    },
  });
  assert.equal(r.code, 0, `a lost sidecar never blocks the row: ${r.text}`);
  assert.match(r.text, /\[render-lane\] flake evidence sidecar NOT written: /, r.text);
  assert.match(r.text, /FLAKY \(rerun passed\)/, r.text);
  assert.equal(r.ledger.length, 1, 'the row is still the durable record');
  assert.equal('evidencePath' in r.ledger[0], false);
  assert.equal(r.ledger[0].failureText.length, 1000);
});

// ---------------------------------------------------------------------------
// SHARDING. One spec file with hundreds of cases can run under ONE globalTimeout: past the ceiling
// Playwright stops and which cases were cut moves run to run. The named-spec form now discovers its cases
// (`playwright test --list`) and, above the per-invocation cap
// (budgetMs / PER_CASE_PLAN_MS, 12000), splits them across sequential
// invocations that each keep the UNCHANGED budget. The split is by explicit
// `file:line` call-site selectors, not Playwright's `--shard` (with workers:1 a
// file is one test group, so --shard cannot split it). The fake CLI below
// answers both `--list --reporter=json` and `file:line` selector runs.
//
// budgetMs 60000 -> cap 5. 12 cases -> 3 shards of 4.
// ---------------------------------------------------------------------------
const FAKE_PLAYWRIGHT_SHARDED = `
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const root = process.env.FAKE_ROOT_DIR;
const inventory = JSON.parse(process.env.FAKE_INVENTORY || '[]');
if (args.indexOf('--list') !== -1) {
  const suites = [{ specs: inventory.map(function (c) { return { file: c.file, line: c.line, title: c.title, tests: [{ projectName: 'smoke-image' }] }; }) }];
  process.stdout.write(JSON.stringify({ config: { rootDir: root, projects: [] }, suites: suites, errors: [] }));
  process.exit(0);
}
const out = process.env.CTM_RENDER_OUTPUT_DIR;
const selectorOf = function (c) { return root + '/' + c.file + ':' + c.line; };
let matched = inventory.filter(function (c) { return args.indexOf(selectorOf(c)) !== -1; });
const rerun = args.indexOf('--last-failed') !== -1;
if (!rerun && !matched.length) {
 // The unsharded named-spec form passes the spec FILE path, not file:line selectors.
  const positional = args.filter(function (a) { return a !== 'test' && a.charAt(0) !== '-'; });
  matched = inventory.filter(function (c) { return positional.some(function (f) { return f === c.file || f.slice(-1 - c.file.length) === '/' + c.file; }); });
}
if (rerun) {
 // A real --last-failed run executes ONLY the cases .last-run.json lists.
  const last = JSON.parse(fs.readFileSync(path.join(out, '.last-run.json'), 'utf8'));
  const failedTests = new Set(last.failedTests || []);
  matched = matched.filter(function (c) { return failedTests.has(c.id); });
}
if (!matched.length) { process.stderr.write('fake playwright: no cases matched\\n'); process.exit(1); }
const failIds = new Set((process.env.FAKE_FAIL_IDS || '').split(',').filter(Boolean));
const flakyIds = new Set((process.env.FAKE_FLAKY_IDS || '').split(',').filter(Boolean));
const timeoutIds = new Set((process.env.FAKE_TIMEOUT_IDS || '').split(',').filter(Boolean));
const failures = matched.filter(function (c) { return failIds.has(c.id) || (flakyIds.has(c.id) && !rerun); })
  .map(function (c) { return { id: c.id, file: c.file, name: c.title, status: 'failed', error: 'boom' }; });
const timedout = !failures.length && matched.some(function (c) { return timeoutIds.has(c.id); });
const failedIds = new Set(failures.map(function (f) { return f.id; }));
const observedCases = matched.map(function (c) { return { id: c.id, file: c.file, name: c.title, project: 'smoke-image', status: failedIds.has(c.id) ? 'failed' : 'passed', retry: 0 }; });
const runStatus = failures.length ? 'failed' : (timedout ? 'timedout' : 'passed');
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, '.last-run.json'), JSON.stringify({ status: failures.length ? 'failed' : 'passed', failedTests: failures.map(function (f) { return f.id; }) }));
fs.writeFileSync(path.join(out, 'run-summary.json'), JSON.stringify({
  schema: 1, runStatus: runStatus, finalStatus: runStatus, observed: matched.length,
  counts: { passed: observedCases.filter(function (o) { return o.status === 'passed'; }).length, failed: failures.length, timedOut: 0, interrupted: 0, skipped: 0 },
  unquarantinedFailures: failures, quarantinedFailures: 0, reporterErrors: [],
  expectedCases: matched.map(function (c) { return { id: c.id, file: c.file, name: c.title, project: 'smoke-image' }; }), observedCases: observedCases,
}));
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args: args, out: out, budget: process.env.CTM_RENDER_GLOBAL_TIMEOUT_MS, lastFailed: rerun }) + '\\n');
process.exit(failures.length || timedout ? 1 : 0);
`;

function shardCases(count, file = 'scenarios/mobile-pwa.spec.js') {
  return Array.from({ length: count }, (_, i) => ({ id: `smoke-image:c${i + 1}`, file, line: 100 + i * 10, title: `case ${i + 1}` }));
}

async function shardedLaneRun(t, { cases, budgetMs = 60000, env = {} } = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'render-lane-shard-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = path.join(dir, 'fake-playwright.js');
  fs.writeFileSync(cli, FAKE_PLAYWRIGHT_SHARDED);
  const root = path.join(dir, 'tests', 'rendering');
  const log = path.join(dir, 'invocations.jsonl');
  const storePath = path.join(dir, 'store', 'flake-events.jsonl');
  const lines = [];
  const code = await runRenderLane({
    projectRoot: dir, projects: ['smoke-image'], budgetMs, cli, storePath,
    specs: ['tests/rendering/scenarios/mobile-pwa.spec.js'],
    env: { PATH: process.env.PATH, FAKE_LOG: log, FAKE_ROOT_DIR: root, FAKE_INVENTORY: JSON.stringify(cases), CTM_RENDER_OUTPUT_DIR: path.join(dir, 'out'), ...env },
    write: (s) => lines.push(s), writeErr: (s) => lines.push(s),
  });
  const invocations = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const ledger = fs.existsSync(storePath) ? fs.readFileSync(storePath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { code, text: lines.join(''), invocations, ledger, dir, outputDir: path.join(dir, 'out') };
}

test('SH-1: a 12-case named-spec run is split into 3 sequential invocations, each with the UNCHANGED budget', async (t) => {
  const cases = shardCases(12);
  const r = await shardedLaneRun(t, { cases });
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /discovered 12 case\(s\) in 12 call site\(s\); cap 5\/invocation/, r.text);
  assert.match(r.text, /sharding 12 case\(s\) across 12 call site\(s\) into 3 invocation\(s\): 1:4c, 2:4c, 3:4c/, r.text);
  assert.equal(r.invocations.length, 3, 'twelve cases over a cap of five is three invocations');

 // Every invocation keeps the SAME, UNCHANGED budget -- the whole point of the fix.
  for (const call of r.invocations) {
    assert.equal(call.budget, '60000', `each shard keeps the unchanged budget: ${JSON.stringify(call)}`);
    assert.equal(call.lastFailed, false, 'a first attempt is never --last-failed');
    assert.ok(call.args.includes('--project=smoke-image'), call.args.join(' '));
  }

 // The three shards' selectors are disjoint and cover every discovered case exactly once.
  const selectors = r.invocations.map((c) => c.args.filter((a) => /:\d+$/.test(a)));
  const seen = selectors.flat();
  assert.equal(seen.length, 12);
  assert.equal(new Set(seen).size, 12, 'no case is run in two shards');
  assert.deepEqual([...new Set(seen)].sort(), cases.map((c) => `${r.dir}/tests/rendering/${c.file}:${c.line}`).sort());

 // The merged summary the receipt reader consumes carries every case.
  const merged = JSON.parse(fs.readFileSync(path.join(r.outputDir, 'run-summary.json'), 'utf8'));
  assert.equal(merged.runStatus, 'passed');
  assert.deepEqual(merged.expectedCases.map((row) => row.id).sort(), cases.map((c) => c.id).sort());
});

test('SH-2: a red shard makes the lane red (and only that shard reruns)', async (t) => {
  const cases = shardCases(12);
  const r = await shardedLaneRun(t, { cases, env: { FAKE_FAIL_IDS: 'smoke-image:c3' } });
  assert.equal(r.code, 1, r.text);
  assert.match(r.text, /VERDICT: FAIL/, r.text);
 // 3 first attempts + 1 isolated rerun of the red shard.
  assert.equal(r.invocations.length, 4, r.text);
  assert.equal(r.invocations.filter((c) => c.lastFailed).length, 1, 'only the red shard reruns');
});

test('SH-3: an inconclusive shard makes the lane inconclusive', async (t) => {
  const cases = shardCases(12);
  const r = await shardedLaneRun(t, { cases, env: { FAKE_TIMEOUT_IDS: 'smoke-image:c5' } });
  assert.equal(r.code, 3, `a did-not-run shard fails closed: ${r.text}`);
  assert.match(r.text, /INCONCLUSIVE/, r.text);
  assert.equal(r.invocations.length, 3, 'a run-level timeout is never rerun');
});

test('SH-4: a small named-spec run (<= cap) stays ONE invocation', async (t) => {
  const r = await shardedLaneRun(t, { cases: shardCases(3) });
  assert.equal(r.code, 0, r.text);
  assert.equal(r.invocations.length, 1, r.text);
  assert.match(r.text, /3 case\(s\) <= cap 5\/invocation; one invocation/, r.text);
  assert.doesNotMatch(r.text, /sharding /, r.text);
});

test('SH-5: a shard whose rerun passes is FLAKY evidence, same store semantics as the single run', async (t) => {
  const cases = shardCases(12);
  const r = await shardedLaneRun(t, { cases, env: { FAKE_FLAKY_IDS: 'smoke-image:c1' } });
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /rerun 1\/1: 1 failed case\(s\) alone/, r.text);
  assert.match(r.text, /FLAKY \(rerun passed\): scenarios\/mobile-pwa\.spec\.js :: case 1/, r.text);
  assert.equal(r.ledger.length, 1);
  assert.equal(r.ledger[0].source, 'render-lane-rerun');
  assert.equal(r.ledger[0].test, 'case 1');
});

test('SH-6: the cap is derived from the run budget, never a remembered case count', async (t) => {
  const cases = shardCases(12);
 // 300000 / 12000 = 25 -> all 12 cases fit in ONE invocation.
  const wide = await shardedLaneRun(t, { cases, budgetMs: 300000 });
  assert.equal(wide.code, 0, wide.text);
  assert.equal(wide.invocations.length, 1, wide.text);
  assert.match(wide.text, /12 case\(s\) <= cap 25\/invocation; one invocation/, wide.text);
 // 12000 / 12000 = 1 -> twelve invocations of one case each.
  const narrow = await shardedLaneRun(t, { cases, budgetMs: 12000 });
  assert.equal(narrow.code, 0, narrow.text);
  assert.equal(narrow.invocations.length, 12, narrow.text);
  assert.match(narrow.text, /cap 1\/invocation/, narrow.text);
});


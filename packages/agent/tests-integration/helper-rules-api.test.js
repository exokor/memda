'use strict';

// The helper-rules panel's
// four routes, driven directly against the exported handler with a fake req/res on a temp brain
// database migrated to head -- the same idiom tests-integration/helper-rules-cell-state.test.js uses for the
// Guidance route.
//
// The write path is exercised through the injected `deps.brainWrite` spy, which applies the SAME
// lib/helper-rules/store.js call the real owner path reaches
// (loops/brain-custom-writes.js's helperRulesSetCellState wraps store.setCellState), so --
// "after a veto the next readCellState is 'off', after enable 'on'" -- is asserted against the stored
// record, not the handler's echo.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { cloneDb } = require('../tests/helpers/temp-brain-db');
const brain = require('../brain');
const store = require('../lib/helper-rules/store');
const hook = require('../lib/helper-rules/lead-call-hook');
const { handleHelperRulesApi } = require('../http/helper-rules-api');

const WATCH_CELL = 'wait-watch|default|route-a';
const EXPLORE_CELL = 'explore|default|claude';

let dir;
let db;
let writeCalls;

test.before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-helper-rules-api-'));
  cloneDb(dir);
  db = brain.getDb();
  writeCalls = [];
});

test.after(() => {
  try { brain.closeDb(true); } catch { /* expected: the handle may already be closed by a failed initDb */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

function resCapture() {
  const captured = {};
  return {
    captured,
    res: {
      writeHead(status, headers) { captured.status = status; captured.headers = headers; },
      end(body) { captured.body = JSON.parse(body); },
    },
  };
}

function brainDeps(overrides = {}) {
  return {
    brain: { getDb: () => db },
    ensureBrainInit: () => true,
    // The spy records the exact brainWrite contract and then performs the real store write.
    brainWrite: (method, ...args) => {
      writeCalls.push([method, ...args]);
      return Promise.resolve(store.setCellState(db, ...args));
    },
    ...overrides,
  };
}

async function call(pathname, method = 'GET', deps = brainDeps()) {
  const { captured, res } = resCapture();
  const handled = await handleHelperRulesApi({ method }, res, new URL(`http://127.0.0.1${pathname}`), deps);
  return { handled, captured };
}

const cellPath = (key, action) => `/api/memda/helper-rules/cells/${encodeURIComponent(key)}/${action}`;

test('GET /cells on a fresh record lists the two explore cells as collecting synthetics', async () => {
  const { handled, captured } = await call('/api/memda/helper-rules/cells');
  assert.equal(handled, true);
  assert.equal(captured.status, 200);
  assert.equal(captured.body.ok, true);
  assert.deepEqual(
    captured.body.cells.map((cell) => cell.cell_key),
    ['explore|default|claude', 'explore|default|codex'],
  );
  for (const cell of captured.body.cells) {
    assert.equal(cell.kind, 'explore');
    assert.equal(cell.state, 'on');
    assert.equal(cell.user_veto, 0);
    assert.equal(cell.n_window, 0);
    assert.equal(cell.collecting, true);
    assert.equal(cell.last_event, null);
    assert.deepEqual(cell.metrics, {});
  }
});

test('GET /cells answers 200 with the synthetic explore rows when the record tables are missing', async () => {
  const bare = new Database(':memory:');
  try {
    const { captured } = await call('/api/memda/helper-rules/cells', 'GET',
      { brain: { getDb: () => bare }, ensureBrainInit: () => true });
    assert.equal(captured.status, 200);
    assert.equal(captured.body.ok, true);
    assert.deepEqual(
      captured.body.cells.map((cell) => cell.cell_key),
      ['explore|default|claude', 'explore|default|codex'],
    );
    assert.ok(captured.body.cells.every((cell) => cell.collecting === true));
  } finally {
    bare.close();
  }
});

test('GET /cells reports a stored cell with its trailing window, metrics and state', async () => {
  for (let i = 0; i < 12; i += 1) {
    store.recordOutcome(db, { id: `w1:worker-a:${i}`, cell_key: WATCH_CELL, label: 'useful', decision: 'WAKE_LEAD', helper_usd: 0.01 });
  }
  const { captured } = await call('/api/memda/helper-rules/cells');
  const cell = captured.body.cells.find((row) => row.cell_key === WATCH_CELL);
  assert.ok(cell, 'the stored cell must appear in the list');
  assert.equal(cell.kind, 'wait-watch');
  assert.equal(cell.n_window, 12);
  assert.equal(cell.collecting, false);
  assert.equal(cell.state, 'on');
  assert.equal(cell.metrics.n_window, 12);
  assert.equal(cell.metrics.precision, 1);
  assert.equal(cell.last_event, null);
});

test('GET /cells/:key/outcomes clamps limit to 100 and carries no brief or report text', async () => {
  for (let i = 0; i < 105; i += 1) {
    store.recordOutcome(db, {
      id: `deleg-${i}`,
      cell_key: EXPLORE_CELL,
      kind: 'explore',
      decision: i % 2 === 0 ? 'handoff' : 'fallback',
      helper_usd: 0.02,
      lead_usd: 0.4,
      seconds_to_report: 12,
      reread_rate: 0.25,
      report_rows: 3,
      grade_json: JSON.stringify({ sufficient: true, coverage: 'most', inaccuracies: 0 }),
    });
  }

  const clamped = await call(`${cellPath(EXPLORE_CELL, 'outcomes')}?limit=500`);
  assert.equal(clamped.captured.status, 200);
  assert.equal(clamped.captured.body.outcomes.length, 100);

  const byDefault = await call(cellPath(EXPLORE_CELL, 'outcomes'));
  assert.equal(byDefault.captured.body.outcomes.length, 20);

  const row = clamped.captured.body.outcomes[0];
  assert.deepEqual(
    Object.keys(row).sort(),
    ['created_at', 'decision', 'facts', 'grade', 'helper_usd', 'id', 'kind', 'label', 'label_version', 'lead_usd', 'report_rows', 'seconds_to_report', 'seq', 'worker_id'].sort(),
  );
  assert.deepEqual(row.grade, { sufficient: true, coverage: 'most', inaccuracies: 0 });
  assert.equal(row.helper_usd, 0.02);
  assert.equal(row.lead_usd, 0.4);
  assert.equal(row.seconds_to_report, 12);
  assert.equal(row.report_rows, 3);
  // The window is a projection, never the raw row: no brief/report text, no reread_rate, no grade blob.
  assert.doesNotMatch(JSON.stringify(clamped.captured.body), /report_text|"brief"|grade_json|reread_rate/);
});

test('veto writes off + user_veto 1 with one user_veto event, and enable reverses it', async () => {
  const veto = await call(cellPath(WATCH_CELL, 'veto'), 'POST');
  assert.equal(veto.handled, true);
  assert.equal(veto.captured.status, 200);
  assert.equal(veto.captured.body.ok, true);
  assert.equal(veto.captured.body.cell.cell_key, WATCH_CELL);
  assert.equal(veto.captured.body.cell.state, 'off');
  assert.equal(veto.captured.body.cell.user_veto, 1);

  assert.deepEqual(writeCalls[0], [
    'helperRulesSetCellState', WATCH_CELL,
    { state: 'off', user_veto: 1, reason: 'user_veto', evidence: { by: 'user' } },
  ]);
  const row = store.readCell(db, WATCH_CELL);
  assert.equal(row.state, 'off');
  assert.equal(Number(row.user_veto), 1);
  const events = db.prepare('SELECT * FROM helper_rule_events WHERE cell_key = ? ORDER BY id').all(WATCH_CELL);
  assert.equal(events.length, 1);
  assert.equal(events[0].reason, 'user_veto');
  assert.equal(events[0].to_state, 'off');
  // The value the wait request reads: a vetoed cell is off, and stays off.
  assert.equal(store.readCellState(db, WATCH_CELL), 'off');

  const enable = await call(cellPath(WATCH_CELL, 'enable'), 'POST');
  assert.equal(enable.captured.status, 200);
  assert.equal(enable.captured.body.cell.state, 'on');
  assert.equal(enable.captured.body.cell.user_veto, 0);
  assert.deepEqual(writeCalls[1], [
    'helperRulesSetCellState', WATCH_CELL,
    { state: 'on', user_veto: 0, reason: 'user_enable', evidence: { by: 'user' } },
  ]);
  assert.equal(store.readCellState(db, WATCH_CELL), 'on');
  assert.deepEqual(
    db.prepare('SELECT reason FROM helper_rule_events WHERE cell_key = ? ORDER BY id').all(WATCH_CELL).map((event) => event.reason),
    ['user_veto', 'user_enable'],
  );
});

test('the panel routes refuse the wrong verb and never answer a bare 500', async () => {
  assert.equal((await call('/api/memda/helper-rules/cells', 'POST')).captured.status, 405);
  assert.equal((await call(cellPath(EXPLORE_CELL, 'veto'), 'GET')).captured.status, 405);
  assert.equal((await call(cellPath(EXPLORE_CELL, 'outcomes'), 'POST')).captured.status, 405);
  // Anything that is not one of the five paths is not this handler's business.
  assert.equal((await call('/api/memda/helper-rules')).handled, false);
  assert.equal((await call('/api/memda/helper-rules/cells/extra')).handled, false);
});

test('a malformed cell key is answered 400 cell_key_invalid on every action route', async () => {
  const bad = ['nope|default|route-a', 'explore|default|', 'wait-watch|other|route-a', `explore|default|${'a'.repeat(121)}`];
  for (const key of bad) {
    for (const action of ['outcomes', 'veto', 'enable']) {
      const { captured } = await call(cellPath(key, action), action === 'outcomes' ? 'GET' : 'POST');
      assert.equal(captured.status, 400, `${action} ${key}`);
      assert.deepEqual(captured.body, { ok: false, error: 'cell_key_invalid' });
    }
  }
  // A malformed percent-escape is not a cell key either.
  const { captured } = await call('/api/memda/helper-rules/cells/%E0%A4%A/veto', 'POST');
  assert.equal(captured.status, 400);
  assert.deepEqual(captured.body, { ok: false, error: 'cell_key_invalid' });
});

test('an unavailable brain refuses the write with 503 and still answers the list', async () => {
  const before = writeCalls.length;
  const deps = { brain: null, ensureBrainInit: () => false };
  const veto = await call(cellPath(EXPLORE_CELL, 'veto'), 'POST', deps);
  assert.equal(veto.captured.status, 503);
  assert.deepEqual(veto.captured.body, { error: 'Brain module not available' });
  assert.equal(writeCalls.length, before, 'a refused write never reaches brainWrite');

  const list = await call('/api/memda/helper-rules/cells', 'GET', deps);
  assert.equal(list.captured.status, 200);
  assert.equal(list.captured.body.cells.length, 2);
});

test('a failed owner write is reported as 503 and never as a silent success', async () => {
  const deps = brainDeps({ brainWrite: () => Promise.reject(new Error('brain owner unavailable')) });
  const veto = await call(cellPath(WATCH_CELL, 'veto'), 'POST', deps);
  assert.equal(veto.captured.status, 503);
  assert.equal(veto.captured.body.ok, false);
  assert.equal(veto.captured.body.error, 'brain owner unavailable');
});

// The record has exactly one writer. The evaluator and the store own the SQL; the two POST
// routes reach it through brainWrite, so no other file under packages/agent/ may contain a write to the
// cells table.
test('no file outside lib/helper-rules/store.js writes helper_rule_cells', async () => {
  const ROOT = path.resolve(__dirname, '..');
  const SKIP_DIRS = new Set(['node_modules', 'tests', 'tests-integration', 'tests-e2e', 'tests-slow', 'fixtures', 'dist']);
  const WRITE_RE = /(UPDATE\s+helper_rule_cells|INSERT\s+(?:OR\s+\w+\s+)?INTO\s+helper_rule_cells)/i;

  const collect = (dirPath, out = []) => {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dirPath, entry.name);
      if (entry.isDirectory()) collect(full, out);
      else if (entry.name.endsWith('.js')) out.push(full);
    }
    return out;
  };

  const offenders = collect(ROOT)
    .filter((file) => !/(^|\/)lib\/helper-rules\/(store|evaluate)\.js$/.test(file))
    .filter((file) => WRITE_RE.test(fs.readFileSync(file, 'utf8')))
    .map((file) => path.relative(ROOT, file));
  assert.deepEqual(offenders, []);
});

// --- The panel's view fields ------------------------------
// These run last and use their own cell keys: the file shares one temp brain, and the window
// tests above already filled the shared explore cell.

const CELL_KEY_A = 'explore|default|cell-a';
const UNMEASURED_CELL_KEY = 'explore|default|cell-a-unmeasured';
const CELL_KEY_B = 'explore|default|cell-b';

// The facts the v2 hook stores for a Codex/Claude hand-off.
const FACTS_A = Object.freeze({
  terminal_status: 'report_ready',
  report_source: 'report',
  report_citation_rows: 10,
});

test('/cells carries label_version and the measurability metrics on the seed', async () => {
  // The shape, post-relabel: 17 fact-carrying hand-offs stamped v2 + 3 v1 rows that kept no
  // facts = an all-unmeasured minority of 3.
  for (let i = 0; i < 17; i += 1) {
    store.recordOutcome(db, {
      id: `cell-a-handoff-${i}`,
      cell_key: CELL_KEY_A,
      kind: 'explore',
      decision: 'handoff',
      report_rows: 10,
      label_version: 2,
      facts_json: JSON.stringify(FACTS_A),
    });
  }
  for (let i = 0; i < 3; i += 1) {
    store.recordOutcome(db, {
      id: `cell-a-factless-${i}`,
      cell_key: CELL_KEY_A,
      kind: 'explore',
      decision: 'fallback',
      report_rows: 0,
      label_version: 1,
    });
  }
  // The all-factless window: a full 20 rows and still not one measurement.
  for (let i = 0; i < 20; i += 1) {
    store.recordOutcome(db, {
      id: `cell-a-unmeasured-${i}`,
      cell_key: UNMEASURED_CELL_KEY,
      kind: 'explore',
      decision: 'fallback',
      report_rows: 0,
    });
  }

  const { captured } = await call('/api/memda/helper-rules/cells');
  assert.equal(captured.status, 200);

  const cell = captured.body.cells.find((row) => row.cell_key === CELL_KEY_A);
  assert.ok(cell, 'the seeded cell must appear in the list');
  assert.equal(cell.n_window, 20);
  assert.equal(cell.label_version, 2, 'the max label_version over the window');
  assert.equal(cell.metrics.unmeasured, 3);
  assert.equal(cell.metrics.measurable, true);
  assert.equal(cell.metrics.fallback_rate, 0);
  assert.equal(cell.collecting, false);

  const unmeasured = captured.body.cells.find((row) => row.cell_key === UNMEASURED_CELL_KEY);
  assert.ok(unmeasured, 'the all-factless cell must appear in the list');
  assert.equal(unmeasured.n_window, 20);
  assert.equal(unmeasured.metrics.measurable, false);
  assert.equal(unmeasured.metrics.unmeasured, 20);
  assert.equal(unmeasured.collecting, true, 'a window of 20 unmeasured rows is still collecting');
  assert.equal(unmeasured.label_version, 1, 'v1 rows are the only version the window carries');
});

// The panel's collecting view of a DELEGATE cell carries the grader calibration
// beside its counts — how many rows were graded and the share where the grade agreed with the
// observable label. It is reported only: no state and no threshold reads it.
test('/cells shows graded/agreement on a delegate cell and nothing about it moves the state', async () => {
  const cellKey = 'delegate|debug|route-a:model-a';
  const rows = [
    { id: 'row-a1', decision: 'accepted', label: 'accepted', grade: { sufficient: true, agrees: true } },
    { id: 'row-a2', decision: 'accepted', label: 'accepted', grade: { sufficient: true, agrees: true } },
    { id: 'row-a3', decision: 'reworked', label: 'reworked', grade: { sufficient: false, agrees: true } },
    { id: 'row-a4', decision: 'failed', label: 'failed', grade: { sufficient: true, agrees: false } },
    { id: 'row-a5', decision: 'accepted', label: 'accepted', grade: null },
    { id: 'row-a6', decision: 'accepted', label: 'accepted', grade: { unavailable: true, error: 'grade_skipped_same_family', skipped: 'grade_skipped_same_family' } },
  ];
  for (const [index, row] of rows.entries()) {
    store.recordOutcome(db, {
      id: row.id,
      cell_key: cellKey,
      kind: 'delegate',
      decision: row.decision,
      label: row.label,
      route: 'route-a',
      model: 'model-a',
      agent: 'claude',
      worker_profile: 'implementation',
      task_class: 'debug',
      helper_usd: 0.02,
      facts_json: { generation: 1, opened_at: 1770000000000 + index, terminal_at: 1770000100000 + index },
    });
    if (row.grade) {
      db.prepare('UPDATE helper_outcomes SET grade_json = ? WHERE id = ?')
        .run(JSON.stringify({ kind: 'delegate', label_at_grade: row.label, grader_model: 'judge-a', skipped: null, ...row.grade }), row.id);
    }
  }
  store.evaluateAndApply(db, cellKey);

  const { captured } = await call('/api/memda/helper-rules/cells');
  const cell = captured.body.cells.find((row) => row.cell_key === cellKey);
  assert.ok(cell, 'the delegate cell appears in the list');
  assert.equal(cell.kind, 'delegate');
  assert.equal(cell.state, 'on', 'a delegate cell never changes state');
  assert.equal(cell.metrics.n, 6);
  assert.equal(cell.metrics.graded, 4, 'the ungraded row and the skipped sample are not grades');
  assert.equal(cell.metrics.agreement, 3 / 4);
  assert.equal(cell.metrics.skipped_same_family, 1);
  assert.equal(cell.metrics.accepted, 4);
  assert.equal(cell.collecting, true, 'six delegate rows are still collecting');

  // A cell whose stored verdict predates the grader gets the same numbers derived from its window.
  db.prepare('UPDATE helper_rule_cells SET metrics_json = ? WHERE cell_key = ?')
    .run(JSON.stringify({ n: 6, accepted: 4, reworked: 1, redone: 0, failed: 1, usd_p50: 0.02 }), cellKey);
  const { captured: replayed } = await call('/api/memda/helper-rules/cells');
  const derived = replayed.body.cells.find((row) => row.cell_key === cellKey);
  assert.equal(derived.metrics.graded, 4);
  assert.equal(derived.metrics.agreement, 3 / 4);
  assert.equal(derived.metrics.skipped_same_family, 1);
});

test('/cells/:key/outcomes rows carry worker_id, label_version and exactly the five facts', async () => {
  // The stored facts also carry the delegation's paths and the wait's call arguments -- grade.js
  // reads them from the brain, but none of them may leave over this read route.
  const storedFacts = JSON.stringify({
    ...FACTS_A,
    wait_variant: 'wait_no_id',
    harness: 'claude',
    report_path: '/tmp/cell-b/report.md',
    last_message_path: '/tmp/cell-b/last-message.txt',
    brief_path: '/tmp/cell-b/brief.md',
    next_call: { tool: 'memda_worker_wait', args: { worker_id: 'secret' } },
  });
  for (let i = 0; i < 3; i += 1) {
    store.recordOutcome(db, {
      id: `cell-b-${i}`,
      cell_key: CELL_KEY_B,
      kind: 'explore',
      decision: 'handoff',
      report_rows: 10,
      worker_id: `worker-cell-b-${i}`,
      label_version: 2,
      facts_json: storedFacts,
    });
  }
  store.recordOutcome(db, {
    id: 'cell-b-factless',
    cell_key: CELL_KEY_B,
    kind: 'explore',
    decision: 'unmeasured',
    label_version: 1,
  });

  const { captured } = await call(`${cellPath(CELL_KEY_B, 'outcomes')}?limit=20`);
  assert.equal(captured.status, 200);
  const rows = captured.body.outcomes;
  assert.equal(rows.length, 4);

  const withFacts = rows.find((row) => row.worker_id === 'worker-cell-b-0');
  assert.ok(withFacts, 'the row must carry its worker_id');
  assert.equal(withFacts.label_version, 2);
  assert.deepEqual(
    Object.keys(withFacts.facts).sort(),
    ['harness', 'report_citation_rows', 'report_source', 'terminal_status', 'wait_variant'],
  );
  assert.equal(withFacts.facts.terminal_status, 'report_ready');
  assert.equal(withFacts.facts.report_source, 'report');
  assert.equal(withFacts.facts.report_citation_rows, 10);
  assert.equal(withFacts.facts.wait_variant, 'wait_no_id');
  assert.equal(withFacts.facts.harness, 'claude');

  const factless = rows.find((row) => row.id === 'cell-b-factless');
  assert.equal(factless.facts, null, 'a v1 row that kept no facts reports null, not an empty object');
  assert.equal(factless.worker_id, null);
  assert.equal(factless.label_version, 1);

  // The window is a projection, never the raw row: no path of any kind survives it.
  const blob = JSON.stringify(rows);
  for (const needle of ['report_path', 'last_message_path', 'brief_path', '/tmp/', 'next_call', 'secret']) {
    assert.ok(!blob.includes(needle), `the outcomes window must never carry ${needle}`);
  }
});

test('an unparsable facts_json reads as null facts, never as a 500', async () => {
  store.recordOutcome(db, {
    id: 'cell-b-broken',
    cell_key: CELL_KEY_B,
    kind: 'explore',
    decision: 'handoff',
    label_version: 2,
    facts_json: '{not json',
  });
  const { captured } = await call(`${cellPath(CELL_KEY_B, 'outcomes')}?limit=20`);
  assert.equal(captured.status, 200);
  const row = captured.body.outcomes.find((entry) => entry.id === 'cell-b-broken');
  assert.equal(row.facts, null);
});

// --- The wait-watch fail-open counters on the panel -------------------
// Only a wait-watch cell can fail open into a full-rate `on` watcher, so the per-reason counts
// (lib/helper-rules/lead-call-hook.js) ride that view alone; an explore view starts no watcher.

const WATCH_CELL_KEY = 'wait-watch|default|cell-c';
const EXPLORE_CELL_KEY = 'explore|default|cell-c';

test('every wait-watch view carries the three fallback counts and since, no explore view does', async () => {
  store.recordOutcome(db, { id: 'cell-c-watch', cell_key: WATCH_CELL_KEY, label: 'useful', decision: 'WAKE_LEAD', helper_usd: 0.01 });
  store.recordOutcome(db, { id: 'cell-c-explore', cell_key: EXPLORE_CELL_KEY, kind: 'explore', decision: 'handoff', helper_usd: 0.01 });
  // The panel reads the same counters the wait path increments (see worker-mcp-routing-watch.test.js).
  hook._resetForTests();
  hook.noteWatchFallback('unknown_worker', 'w-cell-c');

  const { captured } = await call('/api/memda/helper-rules/cells');
  assert.equal(captured.status, 200);

  const watchViews = captured.body.cells.filter((cell) => cell.kind === 'wait-watch');
  const exploreViews = captured.body.cells.filter((cell) => cell.kind === 'explore');
  assert.ok(watchViews.length > 0, 'the seeded wait-watch cell must appear');
  assert.ok(exploreViews.length > 0, 'the two synthetic explore rows must appear');

  for (const cell of watchViews) {
    assert.deepEqual(
      Object.keys(cell.watch_fallbacks).sort(),
      ['hook_error', 'no_lead_workers', 'since', 'unknown_worker'],
      `${cell.cell_key} carries exactly the three reasons and the window start`,
    );
    assert.ok(!Number.isNaN(Date.parse(cell.watch_fallbacks.since)), `${cell.cell_key} since is an ISO time`);
  }
  for (const cell of exploreViews) {
    assert.equal('watch_fallbacks' in cell, false, `${cell.cell_key} starts no watcher`);
  }

  const seeded = watchViews.find((cell) => cell.cell_key === WATCH_CELL_KEY);
  assert.ok(seeded, 'the wait-watch cell is in the payload');
  assert.equal(seeded.watch_fallbacks.unknown_worker, 1);
  assert.equal(seeded.watch_fallbacks.no_lead_workers, 0);
  assert.equal(seeded.watch_fallbacks.hook_error, 0);
  assert.equal(seeded.watch_fallbacks.since, hook.watchFallbackCounts().since);
});

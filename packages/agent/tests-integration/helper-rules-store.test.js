'use strict';

// The helper-rules record on a real brain database.
// The schema comes from the repo's temp-db template (baseline + ensures, i.e. migration 100's
// text) and the writes are exercised directly against the brain's handle — this is the
// lib/helper-rules/store.js contract, not the brainWrite plumbing.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const { cloneDb } = require('../tests/helpers/temp-brain-db');
const brain = require('../brain');
const store = require('../lib/helper-rules/store');
const customWrites = require('../loops/brain-custom-writes');
const { BRAIN_CALL_WHITELIST } = require('../brain/owner-call-whitelist');
const { LEAD_BURST_USD_KEY, LEAD_BURST_USD_SEED } = require('../brain/helper-rules-schema');
const { DAY_MS } = require('../lib/helper-rules/evaluate');
const { LABEL_VERSION } = require('../lib/helper-rules/label');
// The canonical ladder top, read from packages/shared/release-schema.json through its adapter, so a later
// bump does not have to touch this file (the pin below is about the CURRENT tail).
const { releaseSchemaContract } = require('@memda/shared/release-contract');

const WATCH_CELL = 'wait-watch|default|route-a';
const EXPLORE_CELL = 'explore|default|claude';

let dir;
let db;

test.before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-helper-rules-store-'));
  cloneDb(dir);
  db = brain.getDb();
});

test.after(() => {
  try { brain.closeDb(true); } catch { /* expected: the handle may already be closed by a failed initDb */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

function eventsFor(cellKey) {
  return db.prepare('SELECT * FROM helper_rule_events WHERE cell_key = ? ORDER BY id').all(cellKey);
}

test('migration 100 creates the three tables, the cell index and the lead_burst_usd seed', () => {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'helper_%' ORDER BY name")
    .all().map((row) => row.name);
  assert.deepEqual(tables, ['helper_outcomes', 'helper_rule_cells', 'helper_rule_events']);
  const index = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_helper_outcomes_cell'").get();
  assert.ok(index, 'idx_helper_outcomes_cell must exist');
  assert.equal(
    db.prepare('SELECT value FROM kv_store WHERE key = ?').get(LEAD_BURST_USD_KEY)?.value,
    LEAD_BURST_USD_SEED,
  );
  // Migration 101: the v2 columns, the worker index and the relabel watermark.
  const columns = db.prepare('PRAGMA table_info(helper_outcomes)').all().map((row) => row.name);
  for (const column of ['worker_id', 'facts_json', 'label_version']) {
    assert.ok(columns.includes(column), `${column} must exist after migration 101`);
  }
  assert.ok(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_helper_outcomes_worker'").get(),
    'idx_helper_outcomes_worker must exist',
  );
  // The ladder carries the entry: SCHEMA_VERSION is the contract's max version, which
  // assertMigrationRegistry refuses to disagree with (packages/shared/release-schema.json).
  assert.equal(brain.SCHEMA_VERSION, releaseSchemaContract().targets.memda);
});

test('the schema module is idempotent — a second run changes nothing', () => {
  const { ensureHelperRulesSchema } = require('../brain/helper-rules-schema');
  const before = db.prepare("SELECT name, sql FROM sqlite_master WHERE name LIKE 'helper_%' ORDER BY name").all();
  db.prepare('UPDATE kv_store SET value = ? WHERE key = ?').run('9.99', LEAD_BURST_USD_KEY);
  ensureHelperRulesSchema(db);
  const after = db.prepare("SELECT name, sql FROM sqlite_master WHERE name LIKE 'helper_%' ORDER BY name").all();
  assert.deepEqual(after, before);
  assert.equal(db.prepare('SELECT value FROM kv_store WHERE key = ?').get(LEAD_BURST_USD_KEY).value, '9.99', 'the seed never overwrites');
  db.prepare('UPDATE kv_store SET value = ? WHERE key = ?').run(LEAD_BURST_USD_SEED, LEAD_BURST_USD_KEY);
});

test('recordOutcome assigns per-cell sequence numbers', () => {
  const first = store.recordOutcome(db, { id: 'w1:worker-a:0', cell_key: WATCH_CELL, label: 'useful', decision: 'WAKE_LEAD' });
  const second = store.recordOutcome(db, { id: 'w1:worker-a:1', cell_key: WATCH_CELL, label: 'empty', decision: 'WAKE_LEAD' });
  const third = store.recordOutcome(db, { id: 'w1:worker-a:2', cell_key: WATCH_CELL, label: 'empty', decision: 'WAKE_LEAD' });
  assert.deepEqual([first.seq, second.seq, third.seq], [1, 2, 3]);
  assert.equal(first.cell.changed, false);
  assert.equal(first.cell.state, 'on');

  // A different cell has its own sequence.
  const explore = store.recordOutcome(db, { id: 'deleg-1', cell_key: EXPLORE_CELL, kind: 'explore', decision: 'open' });
  assert.equal(explore.seq, 1);

  // Re-labelling the same id keeps one row AND its place in the window (lead review: a relabel
  // must not push an older row out of the trailing window).
  const relabel = store.recordOutcome(db, { id: 'w1:worker-a:1', cell_key: WATCH_CELL, label: 'useful', decision: 'WAKE_LEAD' });
  assert.equal(relabel.seq, 2);
  assert.equal(db.prepare('SELECT MAX(seq) AS m FROM helper_outcomes WHERE cell_key = ?').get(WATCH_CELL).m, 3);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM helper_outcomes WHERE cell_key = ?').get(WATCH_CELL).n, 3);
  assert.equal(db.prepare('SELECT label FROM helper_outcomes WHERE id = ?').get('w1:worker-a:1').label, 'useful');
});

test('ten empty wakes flip the cell off with exactly one event', () => {
  const cell = 'wait-watch|default|route-b';
  for (let index = 0; index < 10; index += 1) {
    store.recordOutcome(db, { id: `w2:worker-b:${index}`, cell_key: cell, label: 'empty', decision: 'WAKE_LEAD' });
  }
  assert.equal(store.readCellState(db, cell), 'off');
  const events = eventsFor(cell);
  assert.equal(events.length, 1);
  assert.equal(events[0].from_state, 'on');
  assert.equal(events[0].to_state, 'off');
  assert.equal(events[0].reason, 'precision_below_0.5');
  assert.equal(JSON.parse(events[0].evidence_json).labelled, 10);
  assert.equal(JSON.parse(store.readCell(db, cell).metrics_json).precision, 0);

  // Two more empty wakes: still off, and still exactly one event.
  store.recordOutcome(db, { id: 'w2:worker-b:10', cell_key: cell, label: 'empty', decision: 'WAKE_LEAD' });
  store.recordOutcome(db, { id: 'w2:worker-b:11', cell_key: cell, label: 'empty', decision: 'WAKE_LEAD' });
  assert.equal(eventsFor(cell).length, 1);
});

test('setCellState veto writes off + user_veto 1 + a user_veto event, and readCellState agrees', () => {
  const cell = 'wait-watch|default|route-c';
  const row = store.setCellState(db, cell, { state: 'off', user_veto: 1, reason: 'user_veto', evidence: { by: 'test' } });
  assert.equal(row.state, 'off');
  assert.equal(row.user_veto, 1);
  assert.equal(row.kind, 'wait-watch');
  assert.equal(store.readCellState(db, cell), 'off');

  const events = eventsFor(cell);
  assert.equal(events.length, 1);
  assert.equal(events[0].from_state, null);
  assert.equal(events[0].to_state, 'off');
  assert.equal(events[0].reason, 'user_veto');
  assert.deepEqual(JSON.parse(events[0].evidence_json), { by: 'test' });

  // Enable: back on, veto cleared, second event.
  store.setCellState(db, cell, { state: 'on', user_veto: 0, reason: 'user_enable' });
  assert.equal(store.readCellState(db, cell), 'on');
  const after = eventsFor(cell);
  assert.equal(after.length, 2);
  assert.equal(after[1].from_state, 'off');
  assert.equal(after[1].to_state, 'on');
  assert.equal(after[1].reason, 'user_enable');
});

test('closeOutcome closes an explore row and re-evaluates its cell', () => {
  const cell = 'explore|default|codex';
  store.recordOutcome(db, { id: 'deleg-open-1', cell_key: cell, kind: 'explore', decision: 'open' });
  const closed = store.closeOutcome(db, 'deleg-open-1', {
    decision: 'handoff',
    helper_usd: 0.12,
    seconds_to_report: 42.5,
    report_rows: 3,
  });
  assert.equal(closed.closed, true);
  assert.equal(closed.cell.cell_key, cell);
  const row = db.prepare('SELECT * FROM helper_outcomes WHERE id = ?').get('deleg-open-1');
  assert.equal(row.decision, 'handoff');
  assert.equal(row.helper_usd, 0.12);
  assert.equal(row.seconds_to_report, 42.5);
  assert.equal(row.report_rows, 3);

  assert.deepEqual(store.closeOutcome(db, 'never-opened', { decision: 'fallback' }), { closed: false });
});

test('dailyTick probes an explore cell whose off state is 7 days old', async () => {
  const cell = 'explore|default|probe-me';
  store.setCellState(db, cell, { state: 'off', user_veto: 0, reason: 'test_seed' });
  assert.equal(store.readCellState(db, cell), 'off');
  db.prepare("UPDATE helper_rule_cells SET state_changed_at = datetime('now', '-8 days') WHERE cell_key = ?").run(cell);
  const result = await store.dailyTick(db);
  assert.ok(result.cells.some((entry) => entry.cell_key === cell));
  assert.equal(store.readCellState(db, cell), 'probe');
  assert.equal(eventsFor(cell).at(-1).to_state, 'probe');
});

/** SQLite's `datetime('now')` shape for a millisecond instant — what `_toMs` reads back as UTC. */
function stamp(ms) {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
}

/** Seed a cell row with no event, so a test can count the transitions the evaluator writes. */
function seedCell(cellKey, state, changedAtMs, userVeto = 0) {
  db.prepare(`
    INSERT INTO helper_rule_cells (cell_key, kind, state, user_veto, state_changed_at, updated_at)
    VALUES (?, ?, ?, ?, ?, datetime('now'))
  `).run(cellKey, 'wait-watch', state, userVeto, changedAtMs == null ? null : stamp(changedAtMs));
}

/** One outcome row with an explicit `created_at` — `recordOutcome` always writes "now". */
function seedRow(cellKey, id, label, createdAtMs) {
  db.prepare(`
    INSERT INTO helper_outcomes (id, cell_key, kind, seq, label, decision, label_version, created_at)
    VALUES (?, ?, 'wait-watch', (SELECT COALESCE(MAX(seq), 0) + 1 FROM helper_outcomes WHERE cell_key = ?), ?, 'WAKE_LEAD', 1, ?)
  `).run(id, cellKey, cellKey, label, stamp(createdAtMs));
}

test('dailyTick probes an off wait-watch cell whose off state is 8 days old', async () => {
  const cell = 'wait-watch|default|probe-me';
  seedCell(cell, 'off', Date.now() - 8 * DAY_MS);
  assert.equal(store.readCellState(db, cell), 'off');
  assert.equal(eventsFor(cell).length, 0);

  await store.dailyTick(db);
  assert.equal(store.readCellState(db, cell), 'probe');
  const events = eventsFor(cell);
  assert.equal(events.length, 1, 'the tick writes exactly one event row');
  assert.equal(events[0].from_state, 'off');
  assert.equal(events[0].to_state, 'probe');
  assert.equal(events[0].reason, 'probe_after_7_days');
});

test('meta (anti-flap): a probe cell makes exactly one terminal decision and never flaps', () => {
  // A probe that started 8 days ago; the 25 rows arrive through the same call the outcome
  // stream makes (`recordOutcome` -> `evaluateAndApply`).
  const cell = 'wait-watch|default|anti-flap';
  seedCell(cell, 'probe', Date.now() - 8 * DAY_MS);
  for (let index = 0; index < 25; index += 1) {
    const useful = index % 2 === 0;
    store.recordOutcome(db, {
      id: `flap:${index}`,
      cell_key: cell,
      label: useful ? 'useful' : 'empty',
      decision: useful ? 'WAKE_LEAD' : 'KEEP_WAITING',
    });
    if (index < 9) assert.equal(store.readCellState(db, cell), 'probe', `row ${index + 1} is still inside the probe`);
  }
  // 5 useful / 5 empty = 0.5 < 0.7: the probe fails once, and no later row moves the off cell.
  const events = eventsFor(cell);
  assert.equal(events.length, 1);
  assert.equal(events[0].from_state, 'probe');
  assert.equal(events[0].to_state, 'off');
  assert.equal(events[0].reason, 'probe_failed');
  assert.equal(store.readCellState(db, cell), 'off');
});

test('meta (lead ruling): a passing probe is not undone by the pre-probe rows still in the window', () => {
  const cell = 'wait-watch|default|ruling';
  const nowMs = Date.now();
  // The rows the cell collected while it was off — before the probe started, so outside its regime.
  for (let index = 0; index < 10; index += 1) seedRow(cell, `ruling-old:${index}`, 'empty', nowMs - 20 * DAY_MS);
  // ... then the daily clock moves it to probe.
  seedCell(cell, 'probe', nowMs - 10 * DAY_MS);

  for (let index = 0; index < 7; index += 1) {
    store.recordOutcome(db, { id: `ruling-new:u${index}`, cell_key: cell, label: 'useful', decision: 'WAKE_LEAD' });
  }
  for (let index = 0; index < 3; index += 1) {
    store.recordOutcome(db, { id: `ruling-new:e${index}`, cell_key: cell, label: 'empty', decision: 'WAKE_LEAD' });
  }
  assert.equal(store.readCellState(db, cell), 'on', '7/10 of the probe window passes');
  let events = eventsFor(cell);
  assert.equal(events.length, 1);
  assert.equal(events[0].from_state, 'probe');
  assert.equal(events[0].to_state, 'on');
  assert.equal(events[0].reason, 'probe_passed');

  // One more useful row: the on cell's own regime is 8/11, so it stays on with no second event.
  store.recordOutcome(db, { id: 'ruling-new:u7', cell_key: cell, label: 'useful', decision: 'WAKE_LEAD' });
  assert.equal(store.readCellState(db, cell), 'on');
  events = eventsFor(cell);
  assert.equal(events.length, 1);
});

test('reads fail open on a database without the helper tables', () => {
  const bare = new Database(':memory:');
  try {
    assert.equal(store.readCellState(bare, WATCH_CELL), 'on');
    assert.equal(store.readCell(bare, WATCH_CELL), null);
    assert.deepEqual(store.readTrailingOutcomes(bare, WATCH_CELL, 20), []);
    assert.deepEqual(store.listCells(bare), []);
    assert.equal(store.readLeadBurstUsd(bare), store.DEFAULT_LEAD_BURST_USD);
  } finally {
    bare.close();
  }
  assert.equal(store.readCellState(null, WATCH_CELL), 'on');
});

test('readTrailingOutcomes honours the limit, newest first, and listCells sees both cells', () => {
  const rows = store.readTrailingOutcomes(db, WATCH_CELL, 2);
  assert.equal(rows.length, 2);
  assert.ok(rows[0].seq > rows[1].seq);
  const cells = store.listCells(db).map((row) => row.cell_key);
  assert.ok(cells.includes(WATCH_CELL));
  assert.ok(cells.includes(EXPLORE_CELL));
});

test('the four writes are CUSTOM_BRAIN_CALLS entries and whitelisted owner ops', () => {
  const methods = ['helperRulesRecordOutcome', 'helperRulesCloseOutcome', 'helperRulesSetCellState', 'helperRulesDailyTick'];
  for (const method of methods) {
    assert.equal(typeof customWrites[method], 'function', `${method} must be a brain-custom-writes export`);
    assert.ok(BRAIN_CALL_WHITELIST.has(method), `${method} must be in BRAIN_CALL_WHITELIST`);
  }
});

test('closeOutcomeByWorker resolves the open row by worker id and derives the label from the facts', () => {
  const cell = 'explore|default|by-worker';
  const openedAt = Date.UTC(2026, 0, 1, 0, 0, 0);
  const opened = store.recordOutcome(db, {
    id: 'deleg-by-worker',
    cell_key: cell,
    kind: 'explore',
    decision: 'open',
    worker_id: 'w-9',
    facts_json: { opened_at: openedAt, harness: 'codex' },
  });
  assert.equal(opened.seq, 1);
  const stored = db.prepare('SELECT worker_id, facts_json, label_version FROM helper_outcomes WHERE id = ?').get('deleg-by-worker');
  assert.equal(stored.worker_id, 'w-9');
  assert.deepEqual(JSON.parse(stored.facts_json), { opened_at: openedAt, harness: 'codex' });
  assert.equal(stored.label_version, LABEL_VERSION, 'a row recorded WITH facts carries LABEL_VERSION');

  // The terminal facts name the hand-off; `opened_at: null` must NOT blank the stored one, and
  // the merged facts are what the label is derived from.
  const closed = store.closeOutcomeByWorker(db, 'w-9', {
    facts: {
      terminal_status: 'report_ready',
      report_source: 'report',
      report_citation_rows: 2,
      worker_spend_usd: 0.2,
      opened_at: null,
      terminal_at: openedAt + 10_000,
    },
  });
  assert.equal(closed.closed, true);
  assert.equal(closed.id, 'deleg-by-worker');
  assert.equal(closed.seq, 1);
  assert.equal(closed.cell.cell_key, cell);
  assert.equal(closed.labelled.decision, 'handoff');
  assert.equal(closed.labelled.report_rows, 2);
  assert.equal(closed.facts.opened_at, openedAt, 'the stored opened_at fills the incoming null');
  assert.equal(closed.facts.harness, 'codex', 'the stored facts survive the merge');

  const row = db.prepare('SELECT * FROM helper_outcomes WHERE id = ?').get('deleg-by-worker');
  assert.equal(row.decision, 'handoff');
  assert.equal(row.report_rows, 2);
  assert.equal(row.helper_usd, 0.2);
  assert.equal(row.seconds_to_report, 10, 'seconds_to_report comes from the STORED opened_at');
  assert.equal(row.label_version, LABEL_VERSION);

  // A worker with no open row is the same tolerated race closeOutcome handles.
  assert.deepEqual(store.closeOutcomeByWorker(db, 'w-9', { facts: {} }), { closed: false });
  assert.deepEqual(store.closeOutcomeByWorker(db, '', {}), { closed: false });
});

test('a wait-watch window reports the ledger spend of its OWN workers', () => {
  const cell = 'wait-watch|default|route-spend';
  const insertLedger = db.prepare(`
    INSERT INTO model_usage_ledger (id, occurred_at, source, feature, session_id, cost_usd)
    VALUES (?, datetime('now'), 'memda', ?, ?, ?)
  `);
  // Production order, minus the clock: the window's rows bracket the ticks. Three outcomes land
  // (the window's lower bound), the ledger rows below are journaled between them, and the fourth
  // outcome re-evaluates the cell with the ledger readable — so what this asserts is the read the
  // panel would do after the wait resolved.
  const outcome = (index) => store.recordOutcome(db, {
    id: `wspend:worker-7:${index}`,
    cell_key: cell,
    label: index < 2 ? 'useful' : 'empty',
    decision: 'WAKE_LEAD',
    worker_id: 'w-7',
  });
  for (let index = 0; index < 3; index += 1) outcome(index);
  // 3 rows for the watched worker of this cell.
  for (let index = 0; index < 3; index += 1) insertLedger.run(`ledger-spend-${index}`, 'lead-wait-watch', 'w-7', 0.01);
  // Two rows that must NOT be counted: another worker, and another feature for the same worker.
  insertLedger.run('ledger-other-worker', 'lead-wait-watch', 'w-8', 5);
  insertLedger.run('ledger-other-feature', 'explore-handoff-grade', 'w-7', 5);
  outcome(3);

  const metrics = JSON.parse(store.readCell(db, cell).metrics_json);
  assert.ok(Math.abs(metrics.watcher_usd_window - 0.03) < 1e-9, `expected 0.03, got ${metrics.watcher_usd_window}`);
  assert.ok(Math.abs(metrics.usd_per_useful_wake - 0.015) < 1e-9, `expected 0.015, got ${metrics.usd_per_useful_wake}`);
  assert.equal(metrics.useful, 2);

  // The +10 min tail is a real bound: a tick 11 minutes after the window's last row is outside it.
  const edge = db.prepare('SELECT MAX(created_at) AS m FROM helper_outcomes WHERE cell_key = ?').get(cell).m;
  insertLedger.run('ledger-too-late', 'lead-wait-watch', 'w-7', 5);
  db.prepare("UPDATE model_usage_ledger SET occurred_at = datetime(?, '+11 minutes') WHERE id = 'ledger-too-late'").run(edge);
  const spend = store.readWatcherUsd(db, store.readTrailingOutcomes(db, cell, 20));
  assert.ok(Math.abs(spend.usd - 0.03) < 1e-9, `the 11-minute-late row must stay outside the tail, got ${spend.usd}`);

  // A window that names no worker (the v1 rows carry no worker_id), or one whose workers
  // have no ledger row at all, reads null -- never 0.
  assert.equal(store.readWatcherUsd(db, [{ label: 'useful', created_at: '2026-10-24 00:00:00' }]), null);
  assert.equal(store.readWatcherUsd(db, [{ label: 'useful', worker_id: 'w-nobody', created_at: '2026-10-24 00:00:00' }]), null);
  assert.equal(store.readWatcherUsd(db, []), null);
  assert.equal(store.readWatcherUsd(db, [{ label: 'useful', worker_id: 'w-7' }]), null, 'no created_at is no window');
});

test('an open explore row older than the 4 h TTL is abandoned; 3 h 59 m is not', () => {
  const openedAt = Date.UTC(2026, 0, 2, 0, 0, 0);
  const TTL = 4 * 60 * 60 * 1000;
  const cell = 'explore|default|abandon-me';
  store.recordOutcome(db, {
    id: 'deleg-abandon-1', cell_key: cell, kind: 'explore', decision: 'open', worker_id: 'w-ttl-1', facts_json: { opened_at: openedAt },
  });
  store.recordOutcome(db, {
    id: 'deleg-abandon-2', cell_key: cell, kind: 'explore', decision: 'open', worker_id: 'w-ttl-2', facts_json: { opened_at: openedAt + 60_000 },
  });

  // 3 h 59 m in: both rows are still inside the TTL (injected clock, no real waiting).
  const early = store.sweepAbandoned(db, { nowMs: openedAt + TTL - 60_000 });
  assert.equal(early.abandoned, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM helper_outcomes WHERE cell_key = ? AND decision = 'open'").get(cell).n, 2);

  // 4 h + 1 s: the first row is over the TTL, the second (opened a minute later) is not.
  const late = store.sweepAbandoned(db, { nowMs: openedAt + TTL + 1000 });
  assert.equal(late.abandoned, 1);
  const abandonedRow = db.prepare('SELECT * FROM helper_outcomes WHERE id = ?').get('deleg-abandon-1');
  assert.equal(abandonedRow.decision, 'abandoned');
  assert.equal(JSON.parse(abandonedRow.facts_json).abandoned_at, openedAt + TTL + 1000);
  assert.equal(abandonedRow.label_version, LABEL_VERSION);
  assert.equal(db.prepare('SELECT decision FROM helper_outcomes WHERE id = ?').get('deleg-abandon-2').decision, 'open');

  // The sweep is idempotent: nothing left open is old enough.
  assert.equal(store.sweepAbandoned(db, { nowMs: openedAt + TTL + 1000 }).abandoned, 0);
});

'use strict';

// The route decision record -- pure decision, one row per launch, the guarded stats read,
// and the fire-and-forget seam. The table itself belongs to brain/helper-rules-schema.js
// (ensureHelperRulesSchemaV3 / migration 106), so it is built here from that real DDL, never restated.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const Database = require('better-sqlite3');

const { ensureHelperRulesSchemaV3 } = require('../brain/helper-rules-schema');
const { recordOutcome } = require('../lib/helper-rules/store');
const {
  decideRouteRecord,
  recordRouteDecision,
  readStatsSafe,
  emitRouteDecision,
} = require('../llm/delegate-router');

// --- No model id literal (and no rng/picker) in the module under test ---------------

test('delegate-router.js carries no model id literal', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'llm', 'delegate-router.js'), 'utf8');
  assert.doesNotMatch(source, /claude-|deepseek|glm-|gpt-/, 'every model name arrives as an argument');
  assert.doesNotMatch(source, /Math\.random|randomBytes/, 'no sampler, no rng');
});

// --- decideRouteRecord: pure, total, one row's worth of facts ------------------------------

test('decideRouteRecord: an explicit pair is an override and keeps the lead\'s reason', () => {
  assert.deepEqual(
    decideRouteRecord({
      champion: { route: 'route-a', model: 'model-a' },
      chosen: { route: 'route-b', model: 'model-b' },
      explicit: true,
      routeReason: 'champion is throttled',
    }),
    {
      source: 'override',
      reason: 'champion is throttled',
      chosen_reason: 'override: route-b:model-b',
      champion: { route: 'route-a', model: 'model-a' },
      chosen: { route: 'route-b', model: 'model-b' },
    },
  );
});

test('decideRouteRecord: an override without a reason is still honoured and logged as "override"', () => {
  const decision = decideRouteRecord({ champion: { route: 'route-a', model: 'model-a' }, chosen: { route: 'route-b', model: 'model-b' }, explicit: true });
  assert.equal(decision.source, 'override');
  assert.equal(decision.reason, 'override');
});

test('decideRouteRecord: the champion path is the stored pick and carries an empty reason', () => {
  const decision = decideRouteRecord({ champion: { route: 'route-a', model: 'model-a' }, chosen: { route: 'route-a', model: 'model-a' }, explicit: false, routeReason: 'ignored on the champion path' });
  assert.deepEqual(decision, {
    source: 'champion',
    reason: '',
    chosen_reason: 'champion: route-a:model-a',
    champion: { route: 'route-a', model: 'model-a' },
    chosen: { route: 'route-a', model: 'model-a' },
  });
});

test('decideRouteRecord: an identity-tier reason is KEPT, prefixed -- the sentence starts with its source', () => {
  const decision = decideRouteRecord({ champion: { route: '', model: '' }, chosen: { route: 'route-b', model: 'model-b', reason: 'pinned' }, explicit: true });
  assert.equal(decision.chosen_reason, 'override (pinned): route-b:model-b');
  assert.match(decision.chosen_reason, /^(champion|override)\b/);
});

test('decideRouteRecord: total over missing/odd input -- never throws, nulls read as empty', () => {
  for (const input of [undefined, {}, { chosen: null }, { explicit: true, chosen: { route: null, model: null } }]) {
    const decision = decideRouteRecord(input);
    assert.ok(decision.source === 'champion' || decision.source === 'override');
    assert.equal(typeof decision.reason, 'string');
    assert.equal(typeof decision.chosen_reason, 'string');
    assert.equal(typeof decision.champion.route, 'string');
    assert.equal(typeof decision.chosen.model, 'string');
  }
});

// --- the record: one row, the CHECK, the never-throws contract -----------------------------

let db;

before(() => {
  db = new Database(':memory:');
  // v1's DDL seeds kv_store, so it has to exist before the ensures run (same setup as
  // tests/helper-rules-delegate-row.test.js).
  db.exec('CREATE TABLE IF NOT EXISTS kv_store (key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT \'\', updated_at TEXT NOT NULL DEFAULT (datetime(\'now\')))');
  ensureHelperRulesSchemaV3(db);
});

after(() => {
  try { db.close(); } catch { /* expected: a setup failure may leave the handle already closed */ }
});

beforeEach(() => {
  db.exec('DELETE FROM delegate_route_decisions');
  db.exec('DELETE FROM helper_outcomes');
});

const decisionRow = {
  workerId: 'w-1',
  taskClass: 'debug',
  harness: 'claude-code',
  champion: { route: 'route-a', model: 'model-a' },
  chosen: { route: 'route-b', model: 'model-b' },
  source: 'override',
  reason: 'champion is throttled',
};

test('recordRouteDecision writes exactly one row with the pair, the source, the reason and the stats', () => {
  const stats = [{ route: 'route-a', model: 'model-a', n: 3, accepted: 2, reworked: 1, redone: 0, failed: 0, usd_p50: 0.4 }];
  const written = recordRouteDecision(db, { ...decisionRow, stats });

  assert.equal(typeof written.id, 'string');
  const rows = db.prepare('SELECT * FROM delegate_route_decisions').all();
  assert.equal(rows.length, 1, 'one launch, one decisions row');
  const row = rows[0];
  assert.equal(row.id, written.id);
  assert.equal(row.worker_id, 'w-1');
  assert.equal(row.task_class, 'debug');
  assert.equal(row.harness, 'claude-code');
  assert.equal(row.champion_route, 'route-a');
  assert.equal(row.champion_model, 'model-a');
  assert.equal(row.chosen_route, 'route-b');
  assert.equal(row.chosen_model, 'model-b');
  assert.equal(row.source, 'override');
  assert.equal(row.reason, 'champion is throttled');
  assert.deepEqual(JSON.parse(row.inputs_json), { candidates: stats });
  assert.equal(typeof row.created_at, 'string');
});

test('recordRouteDecision: absent stats still write a row ({ candidates: [] }), never NULL inputs_json', () => {
  recordRouteDecision(db, decisionRow);
  const row = db.prepare('SELECT inputs_json FROM delegate_route_decisions').get();
  assert.deepEqual(JSON.parse(row.inputs_json), { candidates: [] });
});

test('no row with a source outside {champion, override} can be inserted -- "sampled" is refused', () => {
  const written = recordRouteDecision(db, { ...decisionRow, source: 'sampled' });
  assert.equal(written.id, null, 'the refusal is reported, never thrown');
  assert.match(written.error, /CHECK/i);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM delegate_route_decisions').get().n, 0, 'nothing was written');
});

test('recordRouteDecision: a DB error never throws into the caller (no such table)', () => {
  const bare = new Database(':memory:');
  try {
    const written = recordRouteDecision(bare, decisionRow);
    assert.equal(written.id, null);
    assert.match(written.error, /no such table/i);
  } finally {
    bare.close();
  }
});

// --- readStatsSafe: the one stats query, guarded -------------------------------------------

test('readStatsSafe: reads the delegate stats for the class and harness, and is empty on any error', () => {
  // The bucket comes from the row's v3 `label` (store.js `_delegateLabelBucket`), never from
  // `decision`, so the fixture has to carry it -- a NULL label is invisible to the query.
  recordOutcome(db, {
    id: 'o-1', cell_key: 'delegate|debug|route-a:model-a', kind: 'delegate', label: 'accepted',
    worker_id: 'w-1', route: 'route-a', model: 'model-a', agent: 'claude', worker_profile: 'implementation', task_class: 'debug',
  });
  const stats = readStatsSafe(db, { harness: 'claude', taskClass: 'debug' });
  assert.equal(stats.length, 1);
  assert.deepEqual(
    { route: stats[0].route, model: stats[0].model, n: stats[0].n, accepted: stats[0].accepted, usd_p50: stats[0].usd_p50 },
    { route: 'route-a', model: 'model-a', n: 1, accepted: 1, usd_p50: null },
  );
  // Another class, another harness: no rows, and never a throw.
  assert.deepEqual(readStatsSafe(db, { harness: 'codex', taskClass: 'debug' }), []);
  assert.deepEqual(readStatsSafe(null, {}), []);
  assert.deepEqual(readStatsSafe({}, {}), []);
  const bare = new Database(':memory:');
  try {
    // A brain predating the v3 migration: no stats, never a throw (store.js's missing-schema path).
    assert.deepEqual(readStatsSafe(bare, { taskClass: 'debug' }), []);
  } finally {
    bare.close();
  }
});

// --- emitRouteDecision: fire-and-forget through the brain-write seam ------------------------

test('emitRouteDecision: writes through the seam with the worker id and the class stats, and never rejects', async () => {
  const writes = [];
  const result = emitRouteDecision({
    brainWrite: (method, payload) => { writes.push([method, payload]); return Promise.resolve({ id: 'd-1' }); },
    readDb: () => db,
    decision: decideRouteRecord({ champion: { route: 'route-a', model: 'model-a' }, chosen: { route: 'route-b', model: 'model-b' }, explicit: true, routeReason: 'why' }),
    workerId: 'w-9',
    taskClass: 'debug',
    harness: 'claude',
  });

  assert.deepEqual(result, { source: 'override', reason: 'why' });
  assert.equal(writes.length, 1);
  assert.equal(writes[0][0], 'helperRulesRecordRouteDecision');
  assert.equal(writes[0][1].workerId, 'w-9');
  assert.equal(writes[0][1].taskClass, 'debug');
  assert.equal(writes[0][1].source, 'override');
  assert.deepEqual(writes[0][1].champion, { route: 'route-a', model: 'model-a' });
  assert.ok(Array.isArray(writes[0][1].stats));
  await Promise.resolve();
});

// The caller hands over the normalized agent beside the harness alias, and the
// stats read uses it. Before this, the alias itself was used as the `agent` filter and the stored
// candidates array came back empty -- the live brain's 204 rows all read {"candidates":[]}.
test('emitRouteDecision: forwards the explicit agent to the stats read, and the harness alias to the row', async () => {
  recordOutcome(db, {
    id: 'o-agent', cell_key: 'delegate|implement|route-a:model-a', kind: 'delegate', label: 'accepted',
    worker_id: 'w-agent', route: 'route-a', model: 'model-a', agent: 'claude', worker_profile: 'implementation', task_class: 'implement',
  });
  const writes = [];
  emitRouteDecision({
    brainWrite: (method, payload) => { writes.push([method, payload]); return Promise.resolve({ id: 'd-2' }); },
    readDb: () => db,
    decision: { source: 'champion', reason: '' },
    workerId: 'w-agent',
    taskClass: 'implement',
    agent: 'claude',
    harness: 'claude-code',
  });

  assert.equal(writes.length, 1);
  assert.equal(writes[0][0], 'helperRulesRecordRouteDecision');
  assert.equal(writes[0][1].stats.length, 1, 'the claude row is one candidate');
  assert.equal(writes[0][1].stats[0].route, 'route-a');
  assert.equal(writes[0][1].stats[0].n, 1);
  assert.equal(writes[0][1].harness, 'claude-code', 'the harness column value is forwarded unchanged');
  await Promise.resolve();
});

test('emitRouteDecision: a throwing seam or unreadable handle never fails the launch', () => {
  for (const brainWrite of [() => { throw new Error('no writable brain'); }, (method) => { assert.equal(method, 'helperRulesRecordRouteDecision'); throw new Error('owner has no such method'); }]) {
    const result = emitRouteDecision({ brainWrite, readDb: () => { throw new Error('no handle'); }, decision: { source: 'champion', reason: '' }, workerId: 'w-1', taskClass: 'debug', harness: 'claude' });
    assert.deepEqual(result, { source: 'champion', reason: '' });
  }
  // A rejected promise is swallowed too (the launch already returned).
  const result = emitRouteDecision({ brainWrite: () => Promise.reject(new Error('boom')), readDb: () => db, decision: { source: 'champion', reason: '' }, workerId: null, taskClass: 'implement', harness: 'codex-cli' });
  assert.deepEqual(result, { source: 'champion', reason: '' });
  // An unknown/invalid source reads as champion rather than inventing a third value.
  assert.equal(emitRouteDecision({ brainWrite: () => Promise.resolve(), readDb: () => db, decision: { source: 'sampled', reason: '' } }).source, 'champion');
});

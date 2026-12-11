'use strict';

// The durable "restart when
// idle" intent STORE — create/replace/cancel, the deadline bounds (RangeError), a dead
// helper reading as `failed`, and the file living OUTSIDE the data dir (the data dir is left alone).
//
// Unit tier on purpose (tools/classify-test-tier.js): no child_process, no real process, no sleep. The
// one mkdtemp is `fs.mkdtempSync(path.join(os.tmpdir(), …))`, everything else is `fs.mkdirSync` beneath
// it. CTM_RESTART_INHIBITOR_DIR / CTM_DATA_DIR are set in test.before and restored in test.after.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const store = require('../lib/restart-intent');

let tmpRoot = '';
let dataDir = '';
let saved = {};

test.before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-restart-intent-'));
  dataDir = path.join(tmpRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  saved = {
    CTM_RESTART_INHIBITOR_DIR: process.env.CTM_RESTART_INHIBITOR_DIR,
    CTM_DATA_DIR: process.env.CTM_DATA_DIR,
  };
  process.env.CTM_DATA_DIR = dataDir;
});

test.after(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* expected: best-effort temp cleanup */ }
});

// A fresh intent file per test (a unique registry dir → a unique `<dirname>/restart-intent.json`).
let seq = 0;
const fresh = () => {
  seq += 1;
  const dir = path.join(tmpRoot, `reg-${seq}`, 'restart-inhibitors');
  process.env.CTM_RESTART_INHIBITOR_DIR = dir;
  return dir;
};

test('the intent file lives OUTSIDE the data dir and the data dir is untouched', () => {
  const dir = fresh();
  const env = process.env;
  const file = store.intentPath({ env });
  assert.match(path.basename(file), /^restart-intent-[^/]+\.json$/);
  // Two instances on one box (a primary and a dev instance) never share an intent file.
  const other = store.intentPath({ env: { ...env, CTM_RESTART_INHIBITOR_DIR: `${dir}-dev` } });
  assert.notEqual(other, file);
  assert.equal(path.dirname(file), path.dirname(path.resolve(dir)));
  assert.ok(!file.startsWith(path.resolve(dataDir) + path.sep), 'intent file must not be under the data dir');
  store.createOrReplace({ scope: 'ctm', requester: { source: 'test' }, env });
  // The data dir stays EMPTY — the whole point of the out-of-data-dir location.
  assert.deepEqual(fs.readdirSync(dataDir), []);
});

test('create → read, an id of the rint_ shape, default deadline 2 h', () => {
  fresh();
  const env = process.env;
  const at = 1_700_000_000_000;
  const { intent, replaced } = store.createOrReplace({ scope: 'ctm', requester: { source: 'ui', clientId: 'c1' }, env, now: () => at });
  assert.equal(replaced, false);
  assert.match(intent.id, /^rint_[0-9a-f]{16}$/);
  assert.equal(intent.state, 'waiting');
  assert.equal(intent.scope, 'ctm');
  assert.equal(intent.deadline_at, new Date(at + store.DEFAULT_DEADLINE_MS).toISOString());
  const read = store.readIntent({ env });
  assert.deepEqual(read, intent);
});

test('a second create REPLACES in place — same id, new deadline', () => {
  fresh();
  const env = process.env;
  const first = store.createOrReplace({ scope: 'ctm', deadlineMs: 60 * 60 * 1000, requester: { source: 'ui' }, env, now: () => 1_700_000_000_000 });
  const second = store.createOrReplace({ scope: 'all', deadlineMs: 6 * 60 * 60 * 1000, requester: { source: 'ui' }, env, now: () => 1_700_000_100_000 });
  assert.equal(second.replaced, true);
  assert.equal(second.intent.id, first.intent.id, 'the id is kept across a replace');
  assert.equal(second.intent.scope, 'all');
  assert.equal(second.intent.deadline_at, new Date(1_700_000_100_000 + 6 * 60 * 60 * 1000).toISOString());
  assert.equal(store.readIntent({ env }).id, first.intent.id);
});

test('cancel clears a pending intent and is idempotent-inert afterwards', () => {
  fresh();
  const env = process.env;
  store.createOrReplace({ scope: 'ctm', requester: { source: 'ui' }, env });
  const cancelled = store.cancel({ env });
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(store.readIntent({ env }).state, 'cancelled');
  assert.equal(store.cancel({ env }), null, 'a terminal intent is not cancellable again');
});

test('deadline bounds — RangeError for ≤ 0 and > 24 h', () => {
  fresh();
  const env = process.env;
  for (const bad of [0, -1, store.MAX_DEADLINE_MS + 1, Number.NaN]) {
    assert.throws(
      () => store.createOrReplace({ scope: 'ctm', deadlineMs: bad, requester: { source: 'ui' }, env }),
      RangeError,
      `deadline ${bad} must be a RangeError`,
    );
  }
  assert.equal(store.createOrReplace({ scope: 'ctm', deadlineMs: store.MAX_DEADLINE_MS, requester: { source: 'ui' }, env }).intent.scope, 'ctm');
});

test('unknown scope is refused', () => {
  fresh();
  assert.throws(() => store.createOrReplace({ scope: 'everything', requester: { source: 'ui' }, env: process.env }), TypeError);
});

test('a waiting intent whose helper pid is DEAD reads as failed', () => {
  fresh();
  const env = process.env;
  const { intent } = store.createOrReplace({ scope: 'ctm', requester: { source: 'ui' }, env });
  // A pid that cannot exist: a fresh read (the real platform seam) sees no process → `failed`.
  store.writeIntent({ ...intent, helper: { pid: 2 ** 31 - 1, start_token: 'ticks:1' } }, { env });
  const read = store.readIntent({ env });
  assert.equal(read.state, 'failed');
  assert.equal(read.verdict, 'helper_gone');
  // A LIVE helper (injected liveness) keeps the intent `waiting` — same file, different verdict.
  const live = store.readIntent({ env, isAlive: (pid, token) => pid === 2 ** 31 - 1 && token === 'ticks:1' });
  assert.equal(live.state, 'waiting');
});

test('a malformed intent file reads as null, never a throw', () => {
  fresh();
  const env = process.env;
  const file = store.intentPath({ env });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{ not json');
  assert.equal(store.readIntent({ env }), null);
  fs.writeFileSync(file, JSON.stringify({ v: 1, id: 'nope', state: 'waiting' }));
  assert.equal(store.readIntent({ env }), null);
});

test('appendIntentLedger writes a ledger row through the appender', () => {
  fresh();
  const env = process.env;
  const ledgerFile = path.join(tmpRoot, `ledger-${seq}.jsonl`);
  const wrote = store.appendIntentLedger({
    stage: 'created', intentId: 'rint_0123456789abcdef', scope: 'ctm',
    deadline_at: '2026-12-05T12:00:00.000Z', requester: { source: 'ui', label: 'owner' },
  }, { env, filePath: ledgerFile, logger: { log() {} } });
  assert.equal(wrote, true);
  const row = JSON.parse(fs.readFileSync(ledgerFile, 'utf8').trim());
  assert.equal(row.method, 'intent');
  assert.equal(row.stage, 'created');
  assert.equal(row.intentId, 'rint_0123456789abcdef');
  assert.equal(row.scope, 'ctm');
});

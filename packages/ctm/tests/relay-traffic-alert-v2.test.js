'use strict';
// @test-inputs: ../lib/relay-traffic-alert.js ../lib/owner-asks-traffic.js ../lib/api/relay-traffic-alert.js

// The alert v2 contracts that do NOT need the full replay: the
// episode fingerprint and its dismissal, the pre-cap pace steps (80/90) and the exhaustion projection,
// the ratio threshold on an interactive series, the flag gate and the budget-exhausted asks.
//
// HERMETIC: pure `evaluateRelay` inputs, an in-memory quota file reader, an in-memory dismissal store.
// No server, no port, no real filesystem, no wall clock. Synthetic names only (`box-a`, `ctm-peer-a`).

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const alert = require('../lib/relay-traffic-alert');
const api = require('../lib/api/relay-traffic-alert');
const ownerAsks = require('../lib/owner-asks');
const { trafficAsks } = require('../lib/owner-asks-traffic');

const GIB = 2 ** 30;
const HOUR_MS = 3600_000;
const hourKey = (ms) => new Date(ms).toISOString().slice(0, 13);
const store0 = () => alert.createDismissalStore({ filePath: null });

/** A tiny in-memory file map as `readRelayQuota`'s injected `readFile`/`stat`. */
function memReader(files) {
  return {
    readFile: async (filePath) => {
      if (!files.has(filePath)) { const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error; }
      return files.get(filePath);
    },
    stat: async (filePath) => {
      if (!files.has(filePath)) { const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error; }
      return { mtimeMs: 0 };
    },
  };
}

/** A rise verdict as `_relayRise` returns it, for the dismissal cases. */
function riseVerdict(fingerprint) {
  return {
    kind: 'rise', rule: 'absolute', fingerprint, bytesPerHour: 3 * GIB, threshold: GIB,
    top: [{ feature: 'box-replica', peerId: 'ctm-peer-a', bytes: 3 * GIB }], episodeStartHour: '2026-12-08T14',
  };
}

// ---------------------------------------------------------------------------------------------
// The episode fingerprint and the dismissal ledger
// ---------------------------------------------------------------------------------------------

test('dismissing a rise fingerprint removes it from trafficAsks()', () => {
  const store = store0();
  const state = { rise: riseVerdict('rise|box-replica|ctm-peer-a|2026-12-08T14'), pace: null };
  const opts = { state, store, skips: [], enabled: true, machine: 'instance-box-0001', machineName: 'box-a' };

  assert.equal(trafficAsks(opts).length, 1, 'shown before the dismissal');
  store.dismiss(state.rise.fingerprint);
  assert.equal(trafficAsks(opts).length, 0, 'hidden after the dismissal');
  // A second producer read (a later frame, same episode) stays hidden — the fingerprint is stable.
  assert.equal(trafficAsks(opts).length, 0, 'never re-raises inside the episode');
  // A DIFFERENT episode is not covered by this dismissal.
  const other = { rise: riseVerdict('rise|box-replica|ctm-peer-a|2026-12-09T03'), pace: null };
  assert.equal(trafficAsks({ ...opts, state: other }).length, 1, 'a new episode re-raises');
});

test('≥6 h below threshold opens a new episode with a new fingerprint', () => {
  // 10Z..16Z at 2 GiB/h, a six-hour lull (17Z..22Z at 0), then 23Z at 2 GiB/h.
  const series = [];
  for (let h = 10; h <= 23; h += 1) {
    series.push({ hourUtc: `2026-12-08T${String(h).padStart(2, '0')}`, bytes: (h <= 16 || h === 23) ? 2 * GIB : 0 });
  }
  const top = [{ peerId: 'ctm-peer-a', stream: 'ingress:box-replica', bytes: 2 * GIB }];
  const first = alert.evaluateRelay({ longBytes: 2 * GIB, shortBytes: GIB, relaySeries: series, topProducers: top, quota: null, nowMs: Date.parse('2026-12-08T16:30:00.000Z') });
  const second = alert.evaluateRelay({ longBytes: 2 * GIB, shortBytes: GIB, relaySeries: series, topProducers: top, quota: null, nowMs: Date.parse('2026-12-08T23:30:00.000Z') });

  assert.equal(first.rise.fingerprint, 'rise|box-replica|ctm-peer-a|2026-12-08T10');
  assert.equal(second.rise.fingerprint, 'rise|box-replica|ctm-peer-a|2026-12-08T23');
  assert.notEqual(first.rise.fingerprint, second.rise.fingerprint);

  const store = store0();
  store.dismiss(first.rise.fingerprint);
  assert.equal(trafficAsks({ state: { rise: first.rise, pace: null }, store, skips: [], enabled: true }).length, 0, 'the first episode stays hidden');
  assert.equal(trafficAsks({ state: { rise: second.rise, pace: null }, store, skips: [], enabled: true }).length, 1, 'the new episode raises');
});

test('POST /api/traffic/alert-dismiss also delegates the dismissal to the owner-asks outbox', async () => {
  const calls = [];
  ownerAsks.setActiveOutbox({ markDirty: () => {}, dismiss: (id, fp, sid) => { calls.push([id, fp, sid]); return true; } });
  const store = store0();
  alert._setDismissalStoreForTests(store);
  const fingerprint = 'rise|box-replica|ctm-peer-a|2026-12-08T14';
  const req = Readable.from([Buffer.from(JSON.stringify({ fingerprint }), 'utf8')]);
  const res = { statusCode: null, body: null, writeHead(status) { this.statusCode = status; }, end(text) { this.body = text; } };
  try {
    await api._handleDismiss(req, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(JSON.parse(res.body), { ok: true, fingerprint });
    assert.equal(store.isDismissed(fingerprint), true, 'the v1 store still records the dismissal');
    assert.deepEqual(calls, [[`traffic:${fingerprint}`, '', '']], 'the owner-asks ledger learns the ask id');
  } finally {
    alert._setDismissalStoreForTests(null);
    ownerAsks.setActiveOutbox(null);
  }
});

// ---------------------------------------------------------------------------------------------
// The pre-cap pace steps and the projection
// ---------------------------------------------------------------------------------------------

const CAP = 161061273600; // 150 GiB, the box client's `bytes_30d`

test('81% of the cap raises exactly ONE pace ask at step 80', async () => {
  const files = new Map();
  files.set('/synthetic-data-dir/relay/client/state.json', JSON.stringify({
    quota: { used_30d: Math.round(0.81 * CAP), bytes_30d: CAP, reset_at: '2026-12-16T17:00:00.000Z', state: 'ok' },
  }));
  const quota = await alert.readRelayQuota({ dataDir: '/synthetic-data-dir', ...memReader(files) });
  const verdict = alert.evaluateRelay({ quota, relaySeries: [], topProducers: [], nowMs: Date.parse('2026-12-08T00:00:00.000Z') });
  assert.equal(verdict.pace.usedPct, 81);
  assert.deepEqual(verdict.pace.steps, [80]);

  const asks = trafficAsks({ state: verdict, store: store0(), skips: [], enabled: true, machineName: 'box-a' });
  assert.equal(asks.length, 1);
  assert.equal(asks[0].id, 'traffic:pace|2026-12-16T17:00:00.000Z|80');
  assert.equal(asks[0].ref.step, 80);
  assert.match(asks[0].title, /81%/);
  assert.match(asks[0].title, /PST/, 'the reset time is rendered in Pacific time, never UTC');
});

test('91% of the cap raises a SECOND ask at step 90 (a new fingerprint)', async () => {
  const files = new Map();
  files.set('/synthetic-data-dir/relay/client/state.json', JSON.stringify({
    quota: { used_30d: Math.round(0.91 * CAP), bytes_30d: CAP, reset_at: '2026-12-16T17:00:00.000Z', state: 'ok' },
  }));
  const quota = await alert.readRelayQuota({ dataDir: '/synthetic-data-dir', ...memReader(files) });
  const verdict = alert.evaluateRelay({ quota, relaySeries: [], topProducers: [], nowMs: Date.parse('2026-12-08T00:00:00.000Z') });
  assert.equal(verdict.pace.usedPct, 91);
  assert.deepEqual(verdict.pace.steps, [80, 90]);

  const asks = trafficAsks({ state: verdict, store: store0(), skips: [], enabled: true, machineName: 'box-a' });
  assert.equal(asks.length, 2, 'both steps are live');
  assert.deepEqual(asks.map((a) => a.ref.step), [80, 90]);
  assert.notEqual(asks[0].id, asks[1].id, 'each step has its own fingerprint');
});

test('79% with a 24 h rate projecting exhaustion before the reset raises a projection ask', () => {
  const nowMs = Date.parse('2026-12-08T00:00:00.000Z');
  const series = [];
  for (let i = 0; i < 24; i += 1) series.push({ hourUtc: hourKey(nowMs - i * HOUR_MS), bytes: 2 * GIB });
  const quota = { used_30d: Math.round(0.79 * CAP), bytes_30d: CAP, reset_at: '2026-12-16T17:00:00.000Z', state: 'ok', received_at: null, mtimeMs: null };
  const verdict = alert.evaluateRelay({ quota, relaySeries: series, topProducers: [], nowMs });
  assert.equal(verdict.pace.rule, 'projection');
  assert.equal(verdict.pace.step, null);
  assert.ok(Date.parse(verdict.pace.projectedExhaustAt) < Date.parse(quota.reset_at), 'exhaustion lands before the reset');

  const asks = trafficAsks({ state: verdict, store: store0(), skips: [], enabled: true, machineName: 'box-a' });
  assert.equal(asks.length, 1);
  assert.equal(asks[0].id, 'traffic:pace|2026-12-16T17:00:00.000Z|projection');
  assert.equal(asks[0].ref.step, null);
  assert.match(asks[0].title, /projected to run out/);
  assert.match(asks[0].title, /PST/);
});

test('the box client\'s synthetic state.json shape parses (unrelated keys and all)', async () => {
  const files = new Map();
  files.set('/synthetic-data-dir/relay/client/state.json', JSON.stringify({
    quota: { used_30d: 107742945843, bytes_30d: 161061273600, reset_at: '2026-12-16T17:00:00.000Z', state: 'ok' },
    peers: [{ id: 'ctm-peer-a' }], version: 3, unrelated: 'ignored',
  }));
  const quota = await alert.readRelayQuota({ dataDir: '/synthetic-data-dir', ...memReader(files) });
  assert.equal(quota.used_30d, 107742945843);
  assert.equal(quota.bytes_30d, 161061273600);
  assert.equal(quota.reset_at, '2026-12-16T17:00:00.000Z');
  assert.equal(quota.state, 'ok');
});

// ---------------------------------------------------------------------------------------------
// The interactive series: no absolute rule, and a ratio threshold at or above 0.9 GiB/h
// ---------------------------------------------------------------------------------------------

test('a 0.3–0.9 GiB/h interactive series fires no absolute rule and implies a ≥0.9 GiB/h ratio threshold', () => {
  const nowMs = Date.parse('2026-12-08T00:00:00.000Z');
  const rates = [0.3, 0.45, 0.6, 0.75, 0.9];
  const series = [];
  for (let i = 0; i < 48; i += 1) {
    series.push({ hourUtc: hourKey(nowMs - (48 - i) * HOUR_MS), bytes: Math.round(rates[i % rates.length] * GIB) });
  }
  const threshold = alert.relayRatioThreshold({ relaySeries: series, nowMs });
  assert.ok(threshold >= 0.9 * GIB, `the ratio threshold ${threshold / GIB} GiB/h is at or above 0.9 GiB/h`);

  const verdict = alert.evaluateRelay({ longBytes: 0.9 * GIB, shortBytes: 0.3 * GIB, relaySeries: series, topProducers: [], quota: null, nowMs });
  assert.equal(verdict.rise, null, '0.9 GiB/h is under both the 1 GiB/h floor and the ratio threshold');
});

// ---------------------------------------------------------------------------------------------
// The flag gate and the budget-exhausted asks
// ---------------------------------------------------------------------------------------------

test('CTM_RELAY_TRAFFIC_ALERT=0 (injected, no process.env mutation) → no asks', () => {
  const state = {
    rise: riseVerdict('rise|box-replica|ctm-peer-a|2026-12-08T14'),
    pace: { kind: 'pace', rule: 'pct', step: 80, steps: [80], usedPct: 85, projectedExhaustAt: null, resetAt: '2026-12-16T17:00:00.000Z', fingerprint: 'pace|x|80' },
  };
  assert.deepEqual(trafficAsks({ state, skips: [], env: { CTM_RELAY_TRAFFIC_ALERT: '0' } }), []);
  assert.deepEqual(trafficAsks({ state, skips: [], enabled: false }), []);
  assert.ok(trafficAsks({ state, skips: [], env: { CTM_RELAY_TRAFFIC_ALERT: '1' } }).length >= 1, 'default/1 shows them');
});

test('a budget-exhausted feature raises one dismissible ask per UTC day', () => {
  const nowMs = Date.parse('2026-12-08T10:00:00.000Z');
  const skips = [
    { feature: 'box-replica', reason: 'relay_budget_exhausted', count: 4, lastAt: nowMs },
    { feature: 'memory-sync', reason: 'something-else', count: 9, lastAt: nowMs },
  ];
  const asks = trafficAsks({ state: { rise: null, pace: null }, skips, enabled: true, nowMs, machineName: 'box-a' });
  assert.equal(asks.length, 1, 'only the exhausted reason contributes');
  assert.equal(asks[0].id, 'traffic:budget|box-replica|2026-12-08');
  assert.equal(asks[0].kind, 'traffic');
  assert.equal(asks[0].dismissible, true);
  assert.deepEqual(asks[0].actions, ['open', 'dismiss']);
  assert.equal(asks[0].ref.rule, 'budget');
  assert.match(asks[0].title, /box-replica/);
});

test('the item shape is exactly the contract', () => {
  const state = { rise: riseVerdict('rise|box-replica|ctm-peer-a|2026-12-08T14'), pace: null };
  const [ask] = trafficAsks({ state, store: store0(), skips: [], enabled: true, nowMs: 1_800_000_000_000, machine: 'instance-box-0001', machineName: 'box-a' });
  assert.deepEqual(Object.keys(ask).sort(), [
    'actions', 'createdAt', 'detail', 'dismissible', 'expiresAt', 'id', 'kind',
    'machine', 'machineName', 'ref', 'sessionId', 'sessionLabel', 'title',
  ].sort());
  assert.equal(ask.kind, 'traffic');
  assert.equal(ask.machine, 'instance-box-0001');
  assert.equal(ask.machineName, 'box-a');
  assert.equal(ask.sessionId, '');
  assert.equal(ask.sessionLabel, '');
  assert.equal(ask.expiresAt, null);
  assert.equal(ask.dismissible, true);
  assert.deepEqual(ask.actions, ['open', 'dismiss']);
  assert.deepEqual(Object.keys(ask.ref).sort(), ['bytesPerHour', 'resetAt', 'rule', 'threshold', 'top', 'usedPct'].sort());
});

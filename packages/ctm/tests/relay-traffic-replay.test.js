'use strict';
// @test-inputs: ../lib/relay-traffic-alert.js ../lib/owner-asks-traffic.js

// The WHOLE-PIPELINE replay: the box's `via:'relay'` bytes at 5-minute
// resolution driven through the real runner, read back as a `traffic` owner-ask.
//
// Seven days of quiet history (12-01..12-07 PT) then a 12-08 PT day whose 06:00 hour jumps to
// 2.153 GiB/h. The absolute rule (long window ≥ 1 GiB) needs NO history, so the FIRST traffic ask must
// appear at or before 06:45 PT on 2026-12-08, and its title must name the top feature (`box-replica`)
// and the top peer (`ctm-peer-a`). The second case proves the absolute rule alone fires on an 8-hour
// ledger, before any 24 h ratio is even computable.
//
// HERMETIC: a synthetic ledger, a mutable fake clock and an in-memory dismissal store. No server, no
// port, no real filesystem, no wall clock. The fixture is SYNTHETIC — these magnitudes, nothing
// transcribed from a real session. Machine/peer names are synthetic (`box-a`, `ctm-peer-a`).

const test = require('node:test');
const assert = require('node:assert/strict');

const alert = require('../lib/relay-traffic-alert');
const { trafficAsks } = require('../lib/owner-asks-traffic');

const GIB = 2 ** 30;
const HOUR_MS = 3600_000;
const MIN_MS = 60_000;
const STEP_MS = 5 * MIN_MS;
// The fixture uses a synthetic fixed local zone at UTC-8. Every fixture hour is given in that local
// time and mapped to its UTC hour here, so the hourly table is transcribed literally.
const PT_OFFSET_HOURS = 8;

const hourKey = (ms) => new Date(ms).toISOString().slice(0, 13);
/** The UTC instant of a PT wall-clock hour on `date` (PT = UTC-8 in December). */
const ptHourMs = (date, hour) => Date.parse(`${date}T00:00:00.000Z`) + (hour + PT_OFFSET_HOURS) * HOUR_MS;

// The synthetic history, in GiB per PT day, spread evenly over the day's 24 hours.
const HISTORY_PT_DAYS = {
  '2026-12-01': 0.455, '2026-12-02': 0.424, '2026-12-03': 0.460, '2026-12-04': 0.259,
  '2026-12-05': 0.631, '2026-12-06': 9.061, '2026-12-07': 14.139,
};
// The 12-08 PT hours, in GiB/h (each spread evenly across the hour).
const HOURS_12_08_PT = {
  0: 0.07, 1: 0.07, 2: 0.07, 3: 0.07, 4: 0.07, 5: 0.07,
  6: 2.153, 7: 3.935, 8: 3.0, 9: 3.0, 10: 3.0, 11: 3.030, 12: 6.110, 13: 4.615,
  14: 5.678, 15: 5.918, 16: 6.077, 17: 5.972, 18: 6.074, 19: 5.051, 20: 1.076, 21: 0.043,
};

/** utcHour -> GiB/h, built from the two tables above (contiguous: 12-01T08Z .. 12-09T05Z). */
function buildRateMap() {
  const map = new Map();
  for (const [date, dayGib] of Object.entries(HISTORY_PT_DAYS)) {
    for (let h = 0; h < 24; h += 1) map.set(hourKey(ptHourMs(date, h)), dayGib / 24);
  }
  for (const [h, rate] of Object.entries(HOURS_12_08_PT)) map.set(hourKey(ptHourMs('2026-12-08', Number(h))), rate);
  return map;
}
const RATE = buildRateMap();
const FIRST_UTC_HOUR = [...RATE.keys()].sort()[0];

const rateAt = (ms) => RATE.get(hourKey(ms)) || 0;

/** The dense hourly relay series (`relaySeries()`) up to the evaluation instant. */
function relaySeries({ nowMs }) {
  const rows = [];
  const endHour = Date.parse(`${hourKey(nowMs)}:00:00.000Z`);
  for (let t = Date.parse(`${FIRST_UTC_HOUR}:00:00.000Z`); t <= endHour; t += HOUR_MS) {
    const key = hourKey(t);
    rows.push({ hourUtc: key, bytes: Math.round((RATE.get(key) || 0) * GIB) });
  }
  return rows;
}

/** The 5-minute ring integral of the rate table over the trailing window (`recentRelayBytes()`). */
function recentRelayBytes({ windowMs, nowMs }) {
  let bytes = 0;
  for (let t = nowMs - windowMs; t < nowMs; t += STEP_MS) bytes += rateAt(t + STEP_MS / 2) * GIB * (STEP_MS / HOUR_MS);
  return bytes;
}

/** The relay-only rollup rows for the long window — the top producer is `box-replica` from `ctm-peer-a`. */
function rollup(options) {
  if (!options || !Array.isArray(options.by) || !options.by.includes('via')) return [];
  const bytes = recentRelayBytes({ windowMs: Math.max(0, options.untilMs - options.sinceMs), nowMs: options.untilMs });
  return [{ peerId: 'ctm-peer-a', stream: 'ingress:box-replica', via: 'relay', bytes: Math.round(bytes) }];
}

function makeLedger() {
  return {
    relaySeries: (o) => relaySeries(o),
    recentRelayBytes: (o) => recentRelayBytes(o),
    rollup,
    hourlySeries: () => [],
  };
}

test('the 12-08 replay raises the first traffic ask at or before 06:45 PT, naming box-replica and ctm-peer-a', async () => {
  const clock = { value: ptHourMs('2026-12-08', 0) };
  const store = alert.createDismissalStore({ filePath: null });
  const runner = alert.createRunner({
    ledger: makeLedger(), store, readQuota: async () => null, now: () => clock.value, log: () => {},
  });

  const deadline = ptHourMs('2026-12-08', 6) + 45 * MIN_MS; // 06:45 PT
  const end = ptHourMs('2026-12-08', 22);
  let firstAsk = null;
  let firstAt = null;
  for (let t = clock.value; t <= end; t += STEP_MS) {
    clock.value = t;
    await runner.tick();
    const asks = trafficAsks({ state: runner.relayAlerts(), store, skips: [], enabled: true, machine: 'instance-box-0001', machineName: 'box-a' });
    if (asks.length && !firstAsk) { firstAsk = asks[0]; firstAt = t; }
  }

  assert.ok(firstAsk, 'a traffic ask was raised inside the 12-08 replay');
  assert.ok(firstAt <= deadline, `the first ask is at ${new Date(firstAt).toISOString()}, at or before 06:45 PT`);
  assert.equal(firstAsk.kind, 'traffic');
  assert.ok(firstAsk.id.startsWith('traffic:rise|'), `the id is the rise fingerprint (${firstAsk.id})`);
  assert.match(firstAsk.title, /box-replica/);
  assert.match(firstAsk.title, /ctm-peer-a/);
  assert.deepEqual(firstAsk.actions, ['open', 'dismiss']);
  assert.equal(firstAsk.ref.top[0].feature, 'box-replica');
  assert.equal(firstAsk.ref.top[0].peerId, 'ctm-peer-a');
  assert.equal(firstAsk.expiresAt, null);
});

test('no traffic ask is raised during the quiet 12-08 00:00–05:00 PT hours', async () => {
  const clock = { value: ptHourMs('2026-12-08', 4) };
  const store = alert.createDismissalStore({ filePath: null });
  const runner = alert.createRunner({
    ledger: makeLedger(), store, readQuota: async () => null, now: () => clock.value, log: () => {},
  });
  await runner.tick();
  const asks = trafficAsks({ state: runner.relayAlerts(), store, skips: [], enabled: true, machineName: 'box-a' });
  assert.deepEqual(asks, [], 'the quiet 0.07 GiB/h hours raise nothing');
});

test('at the 06:00 PT surge the ABSOLUTE rule (no history need) is what fires', async () => {
  const clock = { value: ptHourMs('2026-12-08', 6) + 30 * MIN_MS };
  const store = alert.createDismissalStore({ filePath: null });
  const runner = alert.createRunner({
    ledger: makeLedger(), store, readQuota: async () => null, now: () => clock.value, log: () => {},
  });
  await runner.tick();
  const rise = runner.relayAlerts().rise;
  assert.ok(rise, 'the surge crosses the 1 GiB/h floor');
  assert.equal(rise.rule, 'absolute');
  assert.ok(rise.bytesPerHour >= 2 ** 30, `long window ${rise.bytesPerHour} ≥ 1 GiB`);
});

test('with only 8 h of relay history the absolute rule alone fires', () => {
  const endHour = '2026-12-08T16';
  const series = [];
  for (let i = 0; i < 8; i += 1) {
    series.push({ hourUtc: hourKey(Date.parse(`${endHour}:00:00.000Z`) - i * HOUR_MS), bytes: 6 * GIB });
  }
  const verdict = alert.evaluateRelay({
    longBytes: 6 * GIB, shortBytes: 1.5 * GIB, relaySeries: series,
    topProducers: [{ peerId: 'ctm-peer-a', stream: 'ingress:box-replica', bytes: 6 * GIB }],
    quota: null, nowMs: Date.parse(`${endHour}:00:00.000Z`) + 30 * MIN_MS,
  });
  assert.ok(verdict.rise, 'the absolute rule fires with no 24 h history');
  assert.equal(verdict.rise.rule, 'absolute');
  assert.equal(verdict.rise.threshold, 2 ** 30);
  const asks = trafficAsks({ state: verdict, store: alert.createDismissalStore({ filePath: null }), skips: [], enabled: true, machineName: 'box-a' });
  assert.equal(asks.length, 1);
  assert.match(asks[0].title, /box-replica/);
});

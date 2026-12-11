'use strict';
// @test-inputs: ../lib/relay-traffic-alert.js ../lib/api/relay-traffic-alert.js ../lib/peer-traffic-accounting.js ../public/js/app/relay-traffic-card.js

// The SHARP-RISE alert, the PRE-CAP pace
// warning, the episode/dismissal store, the dismiss route and the desktop card.
//
// THE CONTRACT UNDER TEST:
//   Replaying the synthetic hourly series opens exactly these TOTAL-scope episodes — outbound
//          12-06 08Z and 12-07 01Z; inbound 12-08 14Z (15Z inside it) and 12-08 19Z — and each
//          episode logs ONE line, not one per hour.
//   `pace` fires for {used 55.4 GB, cap 107.4 GB, reset 7.9 d, rate 8.5 GB/d} and not for
//          {rate 3 GB/d}.
//   Dismissed → hidden, on the SERVER, so it stays hidden after a reload and in another
//          browser; a changed top stream, a doubled hour ratio or a new episode re-shows it.
//   The card names the peer and the top stream.
//   One log line per fingerprint.
//
// HERMETIC: no server, no port, no socket, no real filesystem, no wall clock (the runner's `now`,
// timers, log sink, ledger and quota reader are all injected; the dismissal store takes an in-memory
// fs). The replay fixture is SYNTHETIC — synthetic magnitudes, nothing transcribed from a real session.
//
// ONE FILE, deliberately: the CTM test-file-count ratchet (lint/test-file-count-baseline.json) sits at
// its `tests` ceiling, so the dismissal cases live here rather than in a second `relay-traffic-alert-*`
// file.

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const alert = require('../lib/relay-traffic-alert');
const api = require('../lib/api/relay-traffic-alert');
const card = require('../public/js/app/relay-traffic-card.js');
const accounting = require('../lib/peer-traffic-accounting');

const HOUR_MS = 3600_000;
const MB = 1e6;
const GB = 1e9;
const parseHour = (hour) => Date.parse(`${hour}:00:00.000Z`);

// --- the synthetic replay fixture ------------------------------------------------------------------
//
// The synthetic relay meter (MB per UTC hour) reads: a quiet link at ~70 MB
// in / ~22 MB out; a 559 MB outbound hour at 12-06 08Z; a sustained ~550 MB outbound regime from
// 12-07 01Z; a quiet 12-07 inbound (61..203, under the 250 MB floor); and, on 12-08, inbound bursts
// as the far machine relinks (2,312 and 4,225 MB at 14Z/15Z) and later recovers (2,887 MB at 19Z).
//
// The fixture starts at 12-05 08Z so the first burst hour has a full 24 h of history behind it (the rule:
// "no rise is evaluated with less than 24 h of history") and the later hours land the trailing median
// where the episode list requires it. `in` = peers→this machine (bytes_to_client),
// `out` = this machine→peers (bytes_to_phone).
const FIXTURE_START = '2026-12-05T08';
const FIXTURE_END = '2026-12-08T23';

// One synthetic peer and three dial purposes (`_purposeOf`'s own vocabulary). A CONSTANT split keeps
// the top stream stable through a sustained regime: each stream's growth is its share of the total's
// growth, so the busiest stream stays the busiest.
const PEER = 'ctm-peer-a-4111';
const STREAM_SHARES = [['fleet-list', 0.55], ['routed-primary', 0.30], ['machine', 0.15]];

function fixtureHourBytes(hour, indexInDay) {
  const day = hour.slice(0, 10);
  let bytesIn = 70 * MB;
  let bytesOut = 22 * MB;
  if (hour === '2026-12-06T08') bytesOut = 559 * MB;
  if (day === '2026-12-07' && hour >= '2026-12-07T01') { bytesIn = 130 * MB; bytesOut = 550 * MB; }
  if (day === '2026-12-08') {
    if (hour <= '2026-12-08T09') { bytesIn = 60 * MB; bytesOut = 938 * MB; }
    else if (hour <= '2026-12-08T13') { bytesIn = 6 * MB; bytesOut = 160 * MB; }
    else if (hour === '2026-12-08T14') { bytesIn = 2312 * MB; bytesOut = 206 * MB; }
    else if (hour === '2026-12-08T15') { bytesIn = 4225 * MB; bytesOut = 206 * MB; }
    else if (hour <= '2026-12-08T18') { bytesIn = [20, 50, 83][indexInDay - 16] * MB; bytesOut = 300 * MB; }
    else if (hour === '2026-12-08T19') { bytesIn = 2887 * MB; bytesOut = 480 * MB; }
  }
  return { bytesIn: Math.round(bytesIn), bytesOut: Math.round(bytesOut) };
}

/** The fixture as `hourlySeries()` rows plus the matching per-peer `rollup()` rows. */
function buildFixture() {
  const series = [];
  const rollup = [];
  for (let t = parseHour(FIXTURE_START); t <= parseHour(FIXTURE_END); t += HOUR_MS) {
    const hour = new Date(t).toISOString().slice(0, 13);
    const indexInDay = (t - parseHour(`${hour.slice(0, 10)}T00`)) / HOUR_MS;
    const { bytesIn, bytesOut } = fixtureHourBytes(hour, indexInDay);
    series.push({ hourUtc: hour, bytesIn, bytesOut, bytes: bytesIn + bytesOut });
    for (const [stream, share] of STREAM_SHARES) {
      rollup.push({ hourUtc: hour, peerId: PEER, stream, direction: 'in', bytes: Math.round(bytesIn * share), count: 1 });
      rollup.push({ hourUtc: hour, peerId: PEER, stream, direction: 'out', bytes: Math.round(bytesOut * share), count: 1 });
    }
  }
  return { series, rollup };
}

const FIXTURE = buildFixture();
const sliceUpTo = (rows, nowMs) => rows.filter((r) => parseHour(r.hourUtc) <= nowMs);

/** A fake ledger the runner can read: the fixture truncated to the simulated instant. */
function fixtureLedger(nowMsRef) {
  return {
    hourlySeries: () => sliceUpTo(FIXTURE.series, nowMsRef.value),
    rollup: () => sliceUpTo(FIXTURE.rollup, nowMsRef.value),
  };
}

/** Replay the fixture hour by hour through the pure `evaluate`, tallying every crossing fingerprint. */
function replayFingerprints() {
  const byFingerprint = new Map();
  for (let t = parseHour(FIXTURE_START); t <= parseHour(FIXTURE_END); t += HOUR_MS) {
    const verdict = alert.evaluate({
      series: sliceUpTo(FIXTURE.series, t), rollup: sliceUpTo(FIXTURE.rollup, t), quota: null, nowMs: t,
    });
    for (const rise of verdict.rises) {
      byFingerprint.set(rise.fingerprint, (byFingerprint.get(rise.fingerprint) || 0) + 1);
    }
  }
  return byFingerprint;
}

const TOTAL_EPISODE = (direction, hour) => `rise|total||${direction}|fleet-list|${hour}`;

/** One persisted-ledger hour: `{ "<peer>\u0000<stream>\u0000<direction>": [bytes, count] }`. */
function ledgerHourEntries(bytesIn, bytesOut) {
  const entries = {};
  for (const [stream, share] of STREAM_SHARES) {
    entries[`${PEER}\u0000${stream}\u0000in`] = [Math.round(bytesIn * share), 12];
    entries[`${PEER}\u0000${stream}\u0000out`] = [Math.round(bytesOut * share), 12];
  }
  return entries;
}

// --- The episode replay -------------------------------------------------------------------

test('the replay opens exactly the five total-scope episodes', () => {
  // RISE_RATIO changed 4 -> 3, which opens one MORE total-scope outbound episode on the
  // fixture (`2026-12-08T16`, the afternoon outbound burst) than the v1 ratio of 4 did. The four
  // episodes below are unchanged; the fifth is the change this revision introduces.
  const total = [...replayFingerprints().keys()].filter((fp) => fp.startsWith('rise|total|'));
  assert.deepEqual(total.sort(), [
    TOTAL_EPISODE('out', '2026-12-06T08'),
    TOTAL_EPISODE('out', '2026-12-07T01'),
    TOTAL_EPISODE('out', '2026-12-08T16'),
    TOTAL_EPISODE('in', '2026-12-08T14'),
    TOTAL_EPISODE('in', '2026-12-08T19'),
  ].sort());
});

test('15Z joins the 14Z inbound episode instead of opening its own', () => {
  const at15 = alert.evaluate({
    series: sliceUpTo(FIXTURE.series, parseHour('2026-12-08T15')),
    rollup: sliceUpTo(FIXTURE.rollup, parseHour('2026-12-08T15')),
    quota: null,
    nowMs: parseHour('2026-12-08T15'),
  });
  const inbound = at15.rises.find((r) => r.scope === 'total' && r.direction === 'in');
  assert.ok(inbound, 'the inbound burst crosses at 15Z');
  assert.equal(inbound.hourUtc, '2026-12-08T15');
  assert.equal(inbound.episodeStartHour, '2026-12-08T14');
  assert.equal(inbound.fingerprint, TOTAL_EPISODE('in', '2026-12-08T14'));
});

test('the sustained outbound regime is ONE episode, not one per hour', () => {
  const counts = replayFingerprints();
  // 12-07 01Z through 12-08 09Z — 33 crossing hours behind a single fingerprint.
  assert.equal(counts.get(TOTAL_EPISODE('out', '2026-12-07T01')), 33);
  assert.equal(counts.get(TOTAL_EPISODE('out', '2026-12-06T08')), 1);
});

test('no rise is evaluated with fewer than 24 h of history', () => {
  // The first 24 hours of the fixture can never fire, however loud they are.
  const early = alert.evaluate({
    series: sliceUpTo(FIXTURE.series, parseHour('2026-12-05T23')),
    rollup: [],
    quota: null,
    nowMs: parseHour('2026-12-05T23'),
  });
  assert.deepEqual(early.rises, []);
  assert.equal(alert.MIN_HISTORY_HOURS, 24);
});

test('a rise names the top three streams by growth', () => {
  const verdict = alert.evaluate({
    series: sliceUpTo(FIXTURE.series, parseHour('2026-12-06T08')),
    rollup: sliceUpTo(FIXTURE.rollup, parseHour('2026-12-06T08')),
    quota: null,
    nowMs: parseHour('2026-12-06T08'),
  });
  const rise = verdict.rises.find((r) => r.scope === 'total' && r.direction === 'out');
  assert.ok(rise);
  assert.equal(rise.topStreams.length, 3);
  assert.equal(rise.topStreams[0].stream, 'fleet-list');
  for (const entry of rise.topStreams) {
    assert.deepEqual(Object.keys(entry).sort(), ['baselineMedian', 'bytes', 'stream']);
  }
  // Sorted by growth, descending.
  assert.ok(rise.topStreams[0].bytes - rise.topStreams[0].baselineMedian
    >= rise.topStreams[1].bytes - rise.topStreams[1].baselineMedian);
});

test('the daily rule fires a UTC day above DAY_RATIO × the trailing mean, over DAY_FLOOR_BYTES', () => {
  const series = [];
  // Four quiet 0.4 GB inbound days, then a 4 GB inbound day: 4 GB > max(2 × 0.4 GB, 2 GB).
  for (let d = 1; d <= 4; d += 1) series.push({ hourUtc: `2026-11-0${d}T00`, bytesIn: 400 * MB, bytesOut: 0, bytes: 400 * MB });
  series.push({ hourUtc: '2026-11-05T00', bytesIn: 4 * GB, bytesOut: 0, bytes: 4 * GB });
  const days = alert.dayRise({ series, rollup: [], nowMs: parseHour('2026-11-05T12') });
  const inbound = days.find((d) => d.scope === 'total' && d.direction === 'in');
  assert.ok(inbound, 'the 4 GB day crosses the daily rule');
  assert.equal(inbound.dayUtc, '2026-11-05');
  assert.equal(inbound.bytes, 4 * GB);
  assert.ok(inbound.ratio > 9 && inbound.ratio < 11, `ratio ${inbound.ratio}`);
});

test('a day under the floor does not fire, however it compares to the mean', () => {
  const series = [
    { hourUtc: '2026-11-01T00', bytesIn: 1 * MB, bytesOut: 0, bytes: 1 * MB },
    { hourUtc: '2026-11-02T00', bytesIn: 1 * GB, bytesOut: 0, bytes: 1 * GB },
  ];
  assert.deepEqual(alert.dayRise({ series, rollup: [], nowMs: parseHour('2026-11-02T12') }), []);
});

// --- One log line per fingerprint ---------------------------------------------------------

test('the runner writes exactly one line per fingerprint across the whole replay', async () => {
  const lines = [];
  const nowRef = { value: parseHour(FIXTURE_START) };
  const runner = alert.createRunner({
    ledger: fixtureLedger(nowRef),
    store: alert.createDismissalStore({ filePath: null }),
    readQuota: async () => null,
    log: (line) => lines.push(line),
    now: () => nowRef.value,
    setIntervalFn: () => null,
    clearIntervalFn: () => {},
  });

  for (let t = parseHour(FIXTURE_START); t <= parseHour(FIXTURE_END); t += HOUR_MS) {
    nowRef.value = t;
    // eslint-disable-next-line no-await-in-loop -- the replay is inherently ordered
    await runner.tick();
  }

  const fingerprints = lines.map((line) => /fp=(\S+)$/.exec(line)[1]);
  assert.equal(lines.length, fingerprints.length);
  assert.equal(new Set(fingerprints).size, fingerprints.length, 'each fingerprint is spoken once');
  // The 33-hour regime produced exactly one line.
  assert.equal(fingerprints.filter((fp) => fp === TOTAL_EPISODE('out', '2026-12-07T01')).length, 1);
  for (const line of lines) {
    assert.match(line, /^\[relay-traffic\] alert kind=(rise|pace) rule=\S+ scope=\S* peer=\S* dir=\S* bytes=\d+ ratio=\S+ top=\S* fp=\S+$/);
  }
});

test('a dismissed fingerprint is never written to the log', () => {
  const lines = [];
  const store = alert.createDismissalStore({ filePath: null });
  store.dismiss(TOTAL_EPISODE('out', '2026-12-07T01'), 25, 'rise');
  const nowRef = { value: parseHour('2026-12-07T02') };
  const runner = alert.createRunner({
    ledger: fixtureLedger(nowRef),
    store,
    readQuota: async () => null,
    log: (line) => lines.push(line),
    now: () => nowRef.value,
    setIntervalFn: () => null,
    clearIntervalFn: () => {},
  });
  return runner.tick().then(() => {
    assert.equal(lines.filter((l) => l.includes(TOTAL_EPISODE('out', '2026-12-07T01'))).length, 0);
  });
});

test('the first tick awaits the ledger boot load, so a cold boot still alerts', async () => {
  // `createPeerTrafficLedger` loads the persisted file ASYNCHRONOUSLY (`ready`); the runner's first
  // tick fires at boot. Without the await it would read an empty map, publish `{rise: null}` and not
  // look again for a whole interval — the dev-instance symptom this test pins down.
  const lines = [];
  const nowRef = { value: parseHour('2026-12-07T02') };
  let loaded = false;
  const ledger = {
    ready: new Promise((resolve) => setImmediate(() => { loaded = true; resolve(); })),
    hourlySeries: () => (loaded ? sliceUpTo(FIXTURE.series, nowRef.value) : []),
    rollup: () => (loaded ? sliceUpTo(FIXTURE.rollup, nowRef.value) : []),
  };
  const runner = alert.createRunner({
    ledger,
    store: alert.createDismissalStore({ filePath: null }),
    readQuota: async () => null,
    log: (line) => lines.push(line),
    now: () => nowRef.value,
    setIntervalFn: () => null,
    clearIntervalFn: () => {},
  });
  const section = await runner.tick();
  // The same crossing is spoken once per scope (total and the single peer), so assert on the
  // total-scope fingerprint rather than the line count — before the await this array is EMPTY.
  const fingerprints = lines.map((line) => /fp=(\S+)$/.exec(line)[1]);
  assert.ok(
    fingerprints.includes('rise|total||out|fleet-list|2026-12-07T01'),
    `the boot tick logs the crossing it can only see after the load; got ${JSON.stringify(fingerprints)}`,
  );
  assert.equal(section.rise.episodeStartHour, '2026-12-07T01');
});

test('the process wiring reads the ledger through its EXPORTED surface, so startRunner() cannot no-op', async () => {
  // `createRunner({ledger})` was covered by every other test, but the PROCESS wiring was not: it
  // called `require('./peer-traffic-accounting').getProcessLedger()`, which that module does not
  // export. `startRunner()`'s best-effort catch swallowed the TypeError, so a running CTM started no
  // runner at all and `relay_traffic` stayed `{rise: null, pace: null}` forever (seen on a dev
  // instance). Pin the wiring: no throw, a well-formed section, and the real exported readers.
  alert._resetRunnerForTests();
  try {
    const runner = alert.getRunner();
    assert.ok(runner, 'getRunner() resolves over the process ledger');
    assert.equal(alert.getRunner(), runner, 'and it is the process singleton');

    const ledger = alert._processLedgerForTests();
    assert.equal(typeof ledger.hourlySeries, 'function');
    assert.equal(typeof ledger.rollup, 'function');
    assert.ok(Array.isArray(ledger.hourlySeries({ days: 1 })), 'the adapter forwards to the real reader');
    assert.ok(Array.isArray(ledger.rollup({ sinceMs: 0, untilMs: 1 })));

    const section = await runner.tick();
    assert.deepEqual(Object.keys(section).sort(), ['pace', 'rise'], 'a tick returns the section shape');
    assert.deepEqual(Object.keys(alert.getRelayTrafficSection()).sort(), ['pace', 'rise']);
  } finally {
    alert._resetRunnerForTests();
  }
});

test('the page formatter is used when present and its blank is never printed', () => {
  // plugin-access.js injects setup.js's `_formatTunnelBytes` LATE (it is '' until the access rows
  // have rendered once), so a blank answer must fall back to the card's own units rather than print
  // "undefined" or an empty cell.
  const rise = { ...RISE_VERDICT };
  const withFormatter = card.riseCardModel(rise, { formatBytes: () => 'page-units' });
  assert.ok(withFormatter.lines.some((line) => line.includes('page-units')));

  const lateBound = card.riseCardModel(rise, { formatBytes: () => '' });
  const lateText = lateBound.lines.join('\n');
  assert.match(lateText, /This hour: [\d.]+ (MB|GB) \(/, 'a blank formatter falls back to the card\'s own units');
  assert.ok(!lateText.includes('undefined'));

  const missing = card.riseCardModel(rise, { formatBytes: () => undefined });
  assert.match(missing.lines.join('\n'), /This hour: [\d.]+ (MB|GB) \(/);
});

// --- Over the REAL ledger module (the dev-instance shape) -------------------------------------

test("the median counts the hours the ledger HOLDS, never the dense window's leading zeros", () => {
  // `hourlySeries({days: 7})` is DENSE: an install younger than the window reads ~140 phantom zero
  // hours in front of its own data. A median over those collapses to 0, so the alert fires on
  // RISE_FLOOR_BYTES alone with `ratio=null` — exactly what a seeded dev instance showed. Only the
  // run BEFORE the first held byte is dropped; an interior zero hour is a real observation.
  const currentHour = '2026-12-08T21';
  const currentMs = parseHour(currentHour);
  const windowStart = currentMs - 7 * 24 * HOUR_MS;
  const series = [];
  for (let at = windowStart; at <= currentMs; at += HOUR_MS) {
    const hourUtc = new Date(at).toISOString().slice(0, 13);
    const held = at > currentMs - 30 * HOUR_MS;
    const bytesOut = hourUtc === currentHour ? 1900 * MB : (held ? 90 * MB : 0);
    series.push({ hourUtc, bytesIn: held ? 240 * MB : 0, bytesOut, bytes: (held ? 240 * MB : 0) + bytesOut });
  }
  assert.equal(series.length, 7 * 24 + 1, 'the dense window really is zero-filled');

  const rise = alert.evaluate({ series, rollup: [], quota: null, nowMs: currentMs }).rise;
  assert.equal(rise.baselineMedian, 90 * MB, 'the baseline is the held hours, not the phantom zeros');
  assert.equal(rise.ratio, 21.11);
  assert.equal(rise.hourUtc, currentHour);

  // An all-zero window holds nothing: no history, therefore no rise.
  const empty = series.map((row) => ({ ...row, bytes: 0, bytesIn: 0, bytesOut: 0 }));
  assert.equal(alert.evaluate({ series: empty, rollup: [], quota: null, nowMs: currentMs }).rise, null);
});

test('over the REAL ledger module the runner names the top stream and the peer scope', async () => {
  // The runner's `rollup()` request must carry `hourUtc` (a window-aggregated rollup has no per-hour
  // rows, so `topStream` came out empty and no per-peer rise existed at all). Driving the REAL
  // `createPeerTrafficLedger` is what makes this a regression pin rather than a restatement of the
  // runner's own stub shape.
  const currentHour = '2026-12-08T21';
  const currentMs = parseHour(currentHour);
  const hours = {};
  for (let i = 30; i >= 1; i -= 1) {
    const at = currentMs - i * HOUR_MS;
    hours[new Date(at).toISOString().slice(0, 13)] = ledgerHourEntries(240 * MB, 90 * MB);
  }
  hours[currentHour] = ledgerHourEntries(180 * MB, 1900 * MB);

  const fs = memFs();
  const filePath = '/synthetic-data-dir/peer-traffic-ledger.json';
  fs.files.set(filePath, JSON.stringify({ version: 1, hours }));
  const ledger = accounting.createPeerTrafficLedger({
    filePath, ...fs, now: () => currentMs, setIntervalFn: () => null, clearIntervalFn: () => {}, warn: () => {},
  });
  await ledger.ready;

  const lines = [];
  const runner = alert.createRunner({
    ledger,
    store: alert.createDismissalStore({ filePath: null }),
    readQuota: async () => null,
    log: (line) => lines.push(line),
    now: () => currentMs,
    setIntervalFn: () => null,
    clearIntervalFn: () => {},
  });
  const section = await runner.tick();

  assert.equal(section.rise.scope, 'total');
  assert.equal(section.rise.topStream, 'fleet-list', 'the busiest stream is named, not left blank');
  assert.deepEqual(section.rise.topStreams.map((s) => s.stream), ['fleet-list', 'routed-primary', 'machine']);
  assert.equal(section.rise.ratio, 21.11);
  assert.ok(lines.some((line) => line.includes('scope=peer peer=ctm-peer-a-4111')), 'the per-peer rise exists');
});

// --- The pre-cap pace warning -------------------------------------------------------------

/** The trailing-24 h ledger rows that add up to `bytesPerDay`. */
function paceSeries(bytesPerDay, nowMs) {
  const rows = [];
  for (let i = 23; i >= 0; i -= 1) {
    rows.push({ hourUtc: new Date(nowMs - i * HOUR_MS).toISOString().slice(0, 13), bytes: Math.round(bytesPerDay / 24) });
  }
  return rows;
}

const PACE_NOW = parseHour('2026-12-08T19');
const PACE_QUOTA = {
  used_30d: 55.4 * GB,
  bytes_30d: 107.4 * GB,
  reset_at: new Date(PACE_NOW + 7.9 * 86400_000).toISOString(),
  state: 'ok',
};

test('pace fires under the cap when the trailing rate exhausts it before the reset', () => {
  const pace = alert.evaluatePace({ series: paceSeries(8.5 * GB, PACE_NOW), quota: PACE_QUOTA, nowMs: PACE_NOW });
  assert.ok(pace, '8.5 GB/day exhausts 52 GB left in ~6.1 days, before a 7.9-day reset');
  assert.equal(pace.kind, 'pace');
  assert.ok(pace.usedPct > 51 && pace.usedPct < 52, `usedPct ${pace.usedPct}`);
  assert.ok(pace.projectedExhaustAt, 'a projection is named');
  assert.ok(Date.parse(pace.projectedExhaustAt) < Date.parse(pace.resetAt));
  assert.equal(pace.fingerprint, `pace|${PACE_QUOTA.reset_at}|5`);
});

test('pace stays silent when the trailing rate outlives the reset', () => {
  const pace = alert.evaluatePace({ series: paceSeries(3 * GB, PACE_NOW), quota: PACE_QUOTA, nowMs: PACE_NOW });
  assert.equal(pace, null, '3 GB/day needs ~17 days, well past the 7.9-day reset');
});

test('the 80% rule fires on its own, with no rate at all', () => {
  const quota = { used_30d: 90 * GB, bytes_30d: 100 * GB, reset_at: PACE_QUOTA.reset_at, state: 'ok' };
  const pace = alert.evaluatePace({ series: [], quota, nowMs: PACE_NOW });
  assert.ok(pace);
  assert.equal(pace.usedPct, 90);
  assert.equal(pace.ratePerDay, 0);
  assert.equal(pace.projectedExhaustAt, null);
});

test('no quota frame is an honest null, never a fabricated warning', () => {
  assert.equal(alert.evaluatePace({ series: paceSeries(50 * GB, PACE_NOW), quota: null, nowMs: PACE_NOW }), null);
  assert.equal(alert.evaluatePace({ series: [], quota: { used_30d: 5 * GB, bytes_30d: 0 }, nowMs: PACE_NOW }), null);
});

test('the pace fingerprint buckets used% in tens and pins the reset', () => {
  const series = paceSeries(8.5 * GB, PACE_NOW);
  const a = alert.evaluatePace({ series, quota: { ...PACE_QUOTA, used_30d: 55.4 * GB }, nowMs: PACE_NOW });
  const b = alert.evaluatePace({ series, quota: { ...PACE_QUOTA, used_30d: 59.9 * GB }, nowMs: PACE_NOW });
  const c = alert.evaluatePace({ series, quota: { ...PACE_QUOTA, used_30d: 90 * GB }, nowMs: PACE_NOW });
  assert.ok(a && b && c, 'all three fire');
  assert.equal(a.fingerprint, b.fingerprint, 'same ten-percent bucket, same fingerprint');
  assert.notEqual(a.fingerprint, c.fingerprint);
  assert.notEqual(a.fingerprint, alert.evaluatePace({
    series, quota: { ...PACE_QUOTA, used_30d: 55.4 * GB, reset_at: new Date(PACE_NOW + 7.5 * 86400_000).toISOString() }, nowMs: PACE_NOW,
  }).fingerprint, 'a new reset bucket is a new fingerprint');
});

// --- The dismissal store -----------------------------------------------------------------

/** An in-memory fs with the four functions the store injects. */
function memFs() {
  const files = new Map();
  return {
    files,
    readFile: async (filePath) => {
      if (!files.has(filePath)) { const error = new Error('ENOENT'); error.code = 'ENOENT'; throw error; }
      return files.get(filePath);
    },
    writeFile: async (filePath, body) => { files.set(filePath, String(body)); },
    mkdir: async () => {},
    rename: async (from, to) => { files.set(to, files.get(from)); files.delete(from); },
  };
}

test('a dismissal hides the fingerprint for the whole episode', () => {
  const store = alert.createDismissalStore({ filePath: null });
  const fp = TOTAL_EPISODE('out', '2026-12-07T01');
  assert.equal(store.isDismissed(fp), false);
  store.dismiss(fp, 25, 'rise');
  assert.equal(store.isDismissed(fp, 25), true);
  assert.equal(store.isDismissed(fp, 26), true, 'a flat regime stays hidden');
  assert.equal(store.isDismissed(TOTAL_EPISODE('in', '2026-12-08T19')), false, 'other episodes are untouched');
});

test('a doubled hour ratio re-shows the card', () => {
  const store = alert.createDismissalStore({ filePath: null });
  const fp = TOTAL_EPISODE('out', '2026-12-07T01');
  store.dismiss(fp, 25, 'rise');
  assert.equal(store.isDismissed(fp, 49), true);
  assert.equal(store.isDismissed(fp, 50), false, '2× the ratio at dismissal re-shows it');
  assert.equal(store.isDismissed(fp, 80), false);
});

test('a dismissal is SERVER-side — a second store (reload, another browser) still hides it', async () => {
  const fs = memFs();
  const filePath = '/synthetic-data-dir/relay-traffic-dismissals.json';
  const first = alert.createDismissalStore({ filePath, ...fs, now: () => 1_700_000_000_000 });
  const fp = TOTAL_EPISODE('out', '2026-12-07T01');
  first.dismiss(fp, 25, 'rise');
  await first.flush();
  assert.ok(fs.files.has(filePath), 'the dismissal was persisted');

  const second = alert.createDismissalStore({ filePath, ...fs });
  await second.ready;
  assert.equal(second.isDismissed(fp, 25), true, 'a fresh page load sees the server store');
});

test('a corrupt dismissal file is discarded with a warning, never a boot failure', async () => {
  const warnings = [];
  const fs = memFs();
  const filePath = '/synthetic-data-dir/relay-traffic-dismissals.json';
  fs.files.set(filePath, '{ not json');
  const store = alert.createDismissalStore({ filePath, ...fs, warn: (line) => warnings.push(line) });
  await store.ready;
  assert.equal(store.isDismissed(TOTAL_EPISODE('out', '2026-12-07T01')), false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /discarding corrupt dismissal file/);
});

test('a new episode (new start hour) is never covered by an older dismissal', () => {
  const store = alert.createDismissalStore({ filePath: null });
  store.dismiss(TOTAL_EPISODE('in', '2026-12-08T14'), 33, 'rise');
  assert.equal(store.isDismissed(TOTAL_EPISODE('in', '2026-12-08T19'), 41), false);
});

test('getRelayTrafficSection: no runner yet is a well-formed empty section', () => {
  alert._resetRunnerForTests();
  alert._setDismissalStoreForTests(alert.createDismissalStore({ filePath: null }));
  assert.deepEqual(alert.getRelayTrafficSection(), { rise: null, pace: null });
  alert._setDismissalStoreForTests(null);
});

// --- the dismiss route -------------------------------------------------------------------

/** A minimal req: a Readable so `data`/`end` fire like a real body stream. */
function request(body) {
  return Readable.from([Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')]);
}

function response() {
  const res = { statusCode: null, headers: null, body: null };
  res.writeHead = (status, headers) => { res.statusCode = status; res.headers = headers; };
  res.end = (text) => { res.body = text; };
  return res;
}

test('POST /api/traffic/alert-dismiss records the dismissal and answers ok', async () => {
  const store = alert.createDismissalStore({ filePath: null });
  alert._setDismissalStoreForTests(store);
  const res = response();
  await api._handleDismiss(request({ fingerprint: TOTAL_EPISODE('out', '2026-12-07T01') }), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(JSON.parse(res.body), { ok: true, fingerprint: TOTAL_EPISODE('out', '2026-12-07T01') });
  assert.equal(store.isDismissed(TOTAL_EPISODE('out', '2026-12-07T01')), true);
  alert._setDismissalStoreForTests(null);
});

test('the route rejects a missing fingerprint and a non-JSON body', async () => {
  alert._setDismissalStoreForTests(alert.createDismissalStore({ filePath: null }));
  const missing = response();
  await api._handleDismiss(request({}), missing);
  assert.equal(missing.statusCode, 400);
  assert.equal(JSON.parse(missing.body).error, 'fingerprint_required');

  const blank = response();
  await api._handleDismiss(request({ fingerprint: '   ' }), blank);
  assert.equal(blank.statusCode, 400);

  const broken = response();
  await api._handleDismiss(request('{oops'), broken);
  assert.equal(broken.statusCode, 400);
  assert.equal(JSON.parse(broken.body).error, 'invalid_json_body');
  alert._setDismissalStoreForTests(null);
});

test('the route refuses an oversized body without buffering it whole', async () => {
  alert._setDismissalStoreForTests(alert.createDismissalStore({ filePath: null }));
  const res = response();
  const huge = JSON.stringify({ fingerprint: 'x', pad: 'y'.repeat(8 * 1024) });
  await api._handleDismiss(request(huge), res);
  assert.equal(res.statusCode, 400);
  assert.equal(JSON.parse(res.body).error, 'request_body_too_large');
  alert._setDismissalStoreForTests(null);
});

test('a fingerprint longer than the cap is truncated, never rejected outright', async () => {
  const store = alert.createDismissalStore({ filePath: null });
  alert._setDismissalStoreForTests(store);
  const res = response();
  await api._handleDismiss(request({ fingerprint: 'f'.repeat(600) }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.body).fingerprint.length, api.MAX_FINGERPRINT_LENGTH);
  alert._setDismissalStoreForTests(null);
});

// --- The desktop card ---------------------------------------------------------------------

/** A tiny document stand-in: exactly the node API `renderCards` uses. */
function fakeDom() {
  function createElement(tagName) {
    return {
      tagName,
      className: '',
      id: '',
      type: '',
      textContent: '',
      attrs: {},
      children: [],
      listeners: {},
      parentNode: null,
      appendChild(child) { this.children.push(child); child.parentNode = this; return child; },
      remove() {
        const parent = this.parentNode;
        if (parent) parent.children = parent.children.filter((c) => c !== this);
      },
      setAttribute(name, value) { this.attrs[name] = value; },
      getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; },
      addEventListener(event, fn) { (this.listeners[event] = this.listeners[event] || []).push(fn); },
    };
  }
  return { createElement, body: createElement('body') };
}

function textOf(node) {
  return [node.textContent, ...node.children.map(textOf)].filter(Boolean).join('\n');
}

const RISE_VERDICT = {
  kind: 'rise',
  scope: 'peer',
  peerId: 'ctm-peer-a-4111',
  direction: 'out',
  hourUtc: '2026-12-07T01',
  bytes: 812 * MB,
  baselineMedian: 22 * MB,
  ratio: 36.91,
  topStreams: [{ stream: 'routed-primary', bytes: 402 * MB, baselineMedian: 6.6 * MB }],
  topStream: 'routed-primary',
  episodeStartHour: '2026-12-07T01',
  fingerprint: TOTAL_EPISODE('out', '2026-12-07T01'),
};

test('the rise card names the peer and the top stream', () => {
  const model = card.riseCardModel(RISE_VERDICT, { machineName: (id) => (id === PEER ? 'the far box' : '') });
  assert.ok(model);
  const text = [model.title, ...model.lines].join('\n');
  assert.match(text, /the far box/);
  assert.match(text, /routed-primary/);
  assert.match(text, /outbound/);
  assert.match(text, /36\.91×/);
  assert.equal(model.fingerprint, RISE_VERDICT.fingerprint);
});

test('without a display name the card falls back to the peer id, never a blank', () => {
  const model = card.riseCardModel(RISE_VERDICT, {});
  assert.match([model.title, ...model.lines].join('\n'), /ctm-peer-a-4111/);
});

test('the pace card shows used %, rate/day and a LOCAL-time exhaustion', () => {
  const pace = alert.evaluatePace({ series: paceSeries(8.5 * GB, PACE_NOW), quota: PACE_QUOTA, nowMs: PACE_NOW });
  const model = card.paceCardModel(pace, { formatTime: (d) => `LOCAL:${d.toISOString()}` });
  const text = [model.title, ...model.lines].join('\n');
  assert.match(text, /Used 51\.58% of the 30-day cap/);
  assert.match(text, /\/day/);
  assert.match(text, /Projected to run out LOCAL:/);
});

test('renderCards draws one card per visible verdict and Dismiss posts the fingerprint', () => {
  const dom = fakeDom();
  const container = dom.createElement('div');
  const posted = [];
  const health = {
    relay_traffic: {
      rise: { ...RISE_VERDICT, dismissed: false },
      pace: { ...alert.evaluatePace({ series: paceSeries(8.5 * GB, PACE_NOW), quota: PACE_QUOTA, nowMs: PACE_NOW }), dismissed: false },
    },
  };
  const drawn = card.renderCards(health, container, { document: dom, machineName: () => 'the far box', dismiss: (fp) => posted.push(fp) });
  assert.equal(drawn, 2);
  assert.equal(container.children.length, 2);
  assert.match(textOf(container), /the far box/);
  assert.match(textOf(container), /routed-primary/);

  const button = container.children[0].children.find((child) => child.className.includes('relay-traffic-dismiss'));
  assert.ok(button, 'each card carries a Dismiss control');
  assert.equal(button.textContent, 'Dismiss');
  button.listeners.click[0]();
  assert.deepEqual(posted, [RISE_VERDICT.fingerprint]);
});

test('renderCards skips a verdict the server marked dismissed', () => {
  const dom = fakeDom();
  const container = dom.createElement('div');
  const drawn = card.renderCards({
    relay_traffic: { rise: { ...RISE_VERDICT, dismissed: true }, pace: null },
  }, container, { document: dom });
  assert.equal(drawn, 0);
  assert.equal(container.children.length, 0);
});

test('an empty or absent relay_traffic section draws nothing', () => {
  const dom = fakeDom();
  for (const health of [{}, { relay_traffic: {} }, null]) {
    const container = dom.createElement('div');
    assert.equal(card.renderCards(health, container, { document: dom }), 0);
  }
});

// --- wiring ---------------------------------------------------------------------------------------

test('the auth row is exactly one owner POST on the dismiss route', () => {
  const { listHttpAuthRules } = require('../lib/auth-rules');
  const rows = listHttpAuthRules().filter((rule) => rule.path === '/api/traffic/alert-dismiss');
  assert.equal(rows.length, 1, 'the route has exactly one auth row');
  assert.equal(rows[0].method, 'POST');
  assert.equal(rows[0].exact, true);
  assert.equal(rows[0].mutation, true);
  assert.equal(rows[0].scope, 'read');
});

// --- failure paths of the added calls ------------------------------------------------------------

test('a throwing ledger and a rejecting quota read are a skipped tick, never a rejection', async () => {
  // Both readers are the runner's own injected seams; on a box whose ledger file is unreadable, or
  // whose relay client just went away, the timer must resolve quietly rather than reject into
  // `void tick()` (an unhandled rejection on the main thread).
  const lines = [];
  const runner = alert.createRunner({
    ledger: {
      hourlySeries() { throw new Error('ledger unreadable'); },
      rollup() { throw new Error('ledger unreadable'); },
    },
    store: alert.createDismissalStore({ filePath: null }),
    readQuota: async () => { throw new Error('relay client offline'); },
    log: (line) => lines.push(line),
    now: () => parseHour('2026-12-07T02'),
    setIntervalFn: () => null,
    clearIntervalFn: () => {},
  });
  const section = await runner.tick();
  assert.deepEqual(section, { rise: null, pace: null });
  assert.deepEqual(lines, [], 'nothing is spoken about traffic that could not be read');
});

test('a transient quota fault keeps the last good verdict instead of blinking the card off', async () => {
  // `readQuota()` fails on a relay restart; the previous frame is still the best truth available, and
  // a `null` here would silently drop a live pace warning for a whole interval.
  const nowRef = { value: PACE_NOW };
  let fail = false;
  const runner = alert.createRunner({
    ledger: { hourlySeries: (options) => paceSeries(8.5 * GB, options.nowMs), rollup: () => [] },
    store: alert.createDismissalStore({ filePath: null }),
    readQuota: async () => { if (fail) throw new Error('transient relay fault'); return PACE_QUOTA; },
    log: () => {},
    now: () => nowRef.value,
    setIntervalFn: () => null,
    clearIntervalFn: () => {},
  });
  const first = await runner.tick();
  assert.ok(first.pace, 'the good read fires the pace warning');
  fail = true;
  nowRef.value = PACE_NOW + HOUR_MS;
  const second = await runner.tick();
  assert.ok(second.pace, 'the fault falls back to the last quota frame');
  assert.equal(second.pace.fingerprint, first.pace.fingerprint);
});

test('an absent or unreadable relay client state is an honest null, never a fabricated warning', async () => {
  assert.equal(await alert.readRelayQuota({ filePath: '/synthetic-no-such-dir/relay/client-state.json' }), null);
  assert.equal(await alert.readRelayQuota({ filePath: __dirname }), null, 'an unreadable path is not a crash');
});

test('a request-stream error is a 400, never an unhandled rejection', async () => {
  alert._setDismissalStoreForTests(alert.createDismissalStore({ filePath: null }));
  const req = new Readable({ read() { this.destroy(new Error('socket reset mid-body')); } });
  const res = response();
  await api._handleDismiss(req, res);
  assert.equal(res.statusCode, 400);
  assert.equal(JSON.parse(res.body).error, 'invalid_json_body');
  alert._setDismissalStoreForTests(null);
});

test('a failing dismissal still hides the card it was clicked on', () => {
  const dom = fakeDom();
  const container = dom.createElement('div');
  card.renderCards(
    { relay_traffic: { rise: { ...RISE_VERDICT, dismissed: false }, pace: null } },
    container,
    { document: dom, dismiss: () => { throw new Error('offline dashboard'); } },
  );
  const button = container.children[0].children.find((child) => child.className.includes('relay-traffic-dismiss'));
  button.listeners.click[0]();
  assert.equal(container.children.length, 0, 'the dismissed card is gone even though the POST threw');
});

// --- The quota path, the history-free absolute ceiling and the quota slope ------------------
//
// Synthetic magnitudes only. The real incident (a box's relay traffic jumping from a quiet baseline
// to multi-GiB/h for hours) is reproduced here with round numbers, never a real host or account.

const GIB = 2 ** 30;

/** Per-peer rollup rows for one hour's in+out bytes, split across three dial purposes. */
function rollupRowsForHour(hourUtc, peerId, bytesIn, bytesOut) {
  const rows = [];
  for (const [stream, share] of STREAM_SHARES) {
    rows.push({ hourUtc, peerId, stream, direction: 'in', bytes: Math.round(bytesIn * share) });
    rows.push({ hourUtc, peerId, stream, direction: 'out', bytes: Math.round(bytesOut * share) });
  }
  return rows;
}

/** A fresh-ledger window of `hours` consecutive UTC hours at `bytesPerHour` TOTAL (split in/out). */
function freshSeries(startHour, hours, bytesPerHour) {
  const series = [];
  const rollup = [];
  const startMs = parseHour(startHour);
  for (let i = 0; i < hours; i += 1) {
    const hourUtc = new Date(startMs + i * HOUR_MS).toISOString().slice(0, 13);
    const bytesIn = Math.round(bytesPerHour / 2);
    const bytesOut = bytesPerHour - bytesIn;
    series.push({ hourUtc, bytesIn, bytesOut, bytes: bytesPerHour });
    rollup.push(...rollupRowsForHour(hourUtc, PEER, bytesIn, bytesOut));
  }
  return { series, rollup, lastMs: startMs + (hours - 1) * HOUR_MS };
}

test('the quota is read from relay/client/state.json, the path the box client writes', async () => {
  const fs = memFs();
  const quota = { used_30d: 5 * GIB, bytes_30d: 10 * GIB, reset_at: '2026-12-30T00:00:00.000Z', state: 'ok' };
  fs.files.set('/synthetic-data-dir/relay/client/state.json', JSON.stringify({ quota }));
  const read = await alert.readRelayQuota({ dataDir: '/synthetic-data-dir', readFile: fs.readFile });
  // The reader also carries the freshness anchor — `received_at` (the frame's stamp, null
  // here) and the file's `mtimeMs` (null: the synthetic path does not exist, so the default stat throws).
  assert.deepEqual(read, { ...quota, received_at: null, mtimeMs: null });
});

test('the legacy relay/client-state.json still resolves when the new path is absent', async () => {
  const fs = memFs();
  const quota = { used_30d: 1 * GIB, bytes_30d: 4 * GIB, reset_at: '2026-12-30T00:00:00.000Z', state: 'ok' };
  fs.files.set('/synthetic-data-dir/relay/client-state.json', JSON.stringify({ quota }));
  const read = await alert.readRelayQuota({ dataDir: '/synthetic-data-dir', readFile: fs.readFile });
  assert.deepEqual(read, { ...quota, received_at: null, mtimeMs: null });
});

test('a file with no valid quota falls through to the next candidate path', async () => {
  const fs = memFs();
  const quota = { used_30d: 2 * GIB, bytes_30d: 8 * GIB, reset_at: '2026-12-30T00:00:00.000Z', state: 'ok' };
  fs.files.set('/synthetic-data-dir/relay/client/state.json', JSON.stringify({ notQuota: true }));
  fs.files.set('/synthetic-data-dir/relay/client-state.json', JSON.stringify({ quota }));
  const read = await alert.readRelayQuota({ dataDir: '/synthetic-data-dir', readFile: fs.readFile });
  assert.deepEqual(read, { ...quota, received_at: null, mtimeMs: null });
});

test('neither quota path present is an honest null', async () => {
  const fs = memFs();
  assert.equal(await alert.readRelayQuota({ dataDir: '/synthetic-data-dir', readFile: fs.readFile }), null);
});

test('a fresh 8 h ledger with 6 GiB/h hours fires the absolute ceiling rule', () => {
  const { series, rollup, lastMs } = freshSeries('2026-12-08T00', 8, 6 * GIB);
  const verdict = alert.evaluate({ series, rollup, quota: null, nowMs: lastMs });
  assert.equal(verdict.rises.length, 1, 'no ratio rise is evaluated under 24 h of history');
  const rise = verdict.rises[0];
  assert.equal(rise.rule, 'absolute');
  assert.equal(rise.scope, 'total');
  assert.equal(rise.direction, 'both');
  assert.equal(rise.topStreams.length, 3);
  assert.equal(rise.topStreams[0].stream, 'fleet-list');
  assert.equal(rise.episodeStartHour, '2026-12-08T00', 'the whole 8 h regime is one episode');
  assert.equal(rise.fingerprint, 'rise|total||both|fleet-list|2026-12-08T00');
  assert.equal(alert.ABS_HOUR_BYTES, GIB);
});

test('below the absolute ceiling a fresh ledger stays quiet', () => {
  const { series, rollup, lastMs } = freshSeries('2026-12-08T00', 8, 0.5 * GIB);
  const verdict = alert.evaluate({ series, rollup, quota: null, nowMs: lastMs });
  assert.deepEqual(verdict.rises, []);
  assert.equal(verdict.rise, null);
});

test('an hour that crosses the ratio rule reports rule "ratio"', () => {
  const verdict = alert.evaluate({
    series: sliceUpTo(FIXTURE.series, parseHour('2026-12-06T08')),
    rollup: sliceUpTo(FIXTURE.rollup, parseHour('2026-12-06T08')),
    quota: null,
    nowMs: parseHour('2026-12-06T08'),
  });
  const rise = verdict.rises.find((r) => r.scope === 'total' && r.direction === 'out');
  assert.ok(rise);
  assert.equal(rise.rule, 'ratio');
});

test('a quota slope of 6 GiB/h fires the pace warning with no ledger history at all', () => {
  const now = parseHour('2026-12-08T19');
  const quota = { used_30d: 100 * GIB, bytes_30d: 150 * GIB, reset_at: new Date(now + 20 * 86400_000).toISOString(), state: 'ok' };
  const samples = [{ at: now - HOUR_MS, used_30d: 94 * GIB }, { at: now, used_30d: 100 * GIB }];
  const pace = alert.evaluatePace({ series: [], quota, quotaSamples: samples, nowMs: now });
  assert.ok(pace, 'the slope alone must fire the warning');
  assert.equal(pace.rule, 'slope');
  assert.ok(pace.slopePerHour > GIB);
});

test('a flat quota sample window stays quiet', () => {
  const now = parseHour('2026-12-08T19');
  const quota = { used_30d: 100 * GIB, bytes_30d: 150 * GIB, reset_at: new Date(now + 20 * 86400_000).toISOString(), state: 'ok' };
  const samples = [{ at: now - HOUR_MS, used_30d: 100 * GIB }, { at: now, used_30d: 100 * GIB }];
  assert.equal(alert.evaluatePace({ series: [], quota, quotaSamples: samples, nowMs: now }), null);
});

test('a modest slope below 1 GiB/h still fires when it projects the cap within 48 h', () => {
  const now = parseHour('2026-12-08T19');
  const quota = { used_30d: 60 * GIB, bytes_30d: 100 * GIB, reset_at: new Date(now + 40 * 86400_000).toISOString(), state: 'ok' };
  const samples = [{ at: now - HOUR_MS, used_30d: 59.1 * GIB }, { at: now, used_30d: 60 * GIB }];
  const pace = alert.evaluatePace({ series: [], quota, quotaSamples: samples, nowMs: now });
  assert.ok(pace);
  assert.equal(pace.rule, 'projection');
});

test('the runner records quota samples and fires the pace warning on their slope alone', async () => {
  let clock = parseHour('2026-12-08T18');
  let quota = { used_30d: 94 * GIB, bytes_30d: 150 * GIB, reset_at: new Date(clock + 40 * 86400_000).toISOString(), state: 'ok' };
  const lines = [];
  const runner = alert.createRunner({
    ledger: { hourlySeries: () => [], rollup: () => [] },
    store: alert.createDismissalStore({ filePath: null }),
    quotaSamples: alert.createQuotaSamples({ filePath: null, now: () => clock }),
    readQuota: async () => quota,
    log: (line) => lines.push(line),
    now: () => clock,
    setIntervalFn: () => null,
    clearIntervalFn: () => {},
  });
  await runner.tick(); // first sample at 18Z
  clock += HOUR_MS;
  quota = { ...quota, used_30d: 100 * GIB };
  const section = await runner.tick(); // 1 h later: a 6 GiB/h slope
  assert.ok(section.pace, 'the slope alone fires the pace warning');
  assert.ok(lines.some((line) => line.includes('kind=pace') && line.includes('rule=slope')));
});

test('the quota sample store keeps the last 48 samples and round-trips them', async () => {
  const fs = memFs();
  const filePath = '/synthetic-data-dir/relay-quota-samples.json';
  let clock = parseHour('2026-12-08T00');
  const store = alert.createQuotaSamples({ filePath, ...fs, now: () => clock });
  await store.ready;
  for (let i = 0; i < 60; i += 1) {
    store.record({ used_30d: i * GIB }, clock);
    clock += HOUR_MS;
  }
  assert.equal(store.list().length, 48, 'bounded to the last 48 samples');
  await store.flush();
  assert.ok(fs.files.has(filePath), 'written atomically through a temp file + rename');
  assert.equal(JSON.parse(fs.files.get(filePath)).samples.length, 48);

  const second = alert.createQuotaSamples({ filePath, ...fs });
  await second.ready;
  assert.equal(second.list().length, 48, 'a fresh store reloads what was persisted');
  assert.equal(second.list()[47].used_30d, 59 * GIB);
});

test('a corrupt quota sample file is discarded with a warning, never a boot failure', async () => {
  const warnings = [];
  const fs = memFs();
  const filePath = '/synthetic-data-dir/relay-quota-samples.json';
  fs.files.set(filePath, '{ not json');
  const store = alert.createQuotaSamples({ filePath, ...fs, warn: (line) => warnings.push(line) });
  await store.ready;
  assert.equal(store.list().length, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /discarding corrupt quota sample file/);
});

test('a sample record with no numeric used_30d is ignored, never a poisoned window', () => {
  const store = alert.createQuotaSamples({ filePath: null });
  store.record({ used_30d: 'not-a-number' }, 1000);
  store.record(null, 1000);
  store.record({ used_30d: 5 }, Number.NaN);
  assert.deepEqual(store.list(), []);
});

test('the runner ticks at most hourly and evaluates once at boot', async () => {
  const delays = [];
  let quotaReads = 0;
  const runner = alert.createRunner({
    ledger: { hourlySeries: () => [], rollup: () => [] },
    store: alert.createDismissalStore({ filePath: null }),
    readQuota: async () => { quotaReads += 1; return null; },
    log: () => {},
    now: () => parseHour('2026-12-08T19'),
    setIntervalFn: (fn, delay) => { delays.push(delay); return null; },
    clearIntervalFn: () => {},
    intervalMs: 4 * HOUR_MS,
  });
  assert.ok(alert.RUNNER_INTERVAL_MS <= HOUR_MS, 'the default cadence is never slower than hourly');
  runner.start();
  assert.equal(delays.length, 1);
  assert.ok(delays[0] <= HOUR_MS, `the interval ${delays[0]} must not exceed one hour`);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(quotaReads >= 1, 'the boot tick evaluated without waiting a whole interval');
});

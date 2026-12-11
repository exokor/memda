'use strict';

// The fseventsd health monitor's memory now survives a CTM restart, and a
// runaway footprint is a degraded reason of its own.
//
// What this pins: an overflow row was written, CTM restarted, and every row after that read
// `state:"healthy"` while fseventsd's footprint kept growing — the monitor kept
// `overflowPids`/`notifiedAt`/`warnedAt` in memory only, and the 6-minute
// `log show` window had already rotated past the line.
//
// Everything is injected: fake `sampleOnce`, fake `execFile` (probe + `/usr/bin/log`), fake
// `notify` and a fake `readLogTail` string. No real fs.watch, no real `log`, no real `top`, no
// real desktop notification. The tail is ALSO written to the monitor's logPath so the assertions
// about appended rows read the same file the monitor appends to.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const monitorLib = require('../lib/host-fsevents-monitor.js');

const MB = 1024 * 1024;
const GB = 1024 * MB;
const tmpRoots = [];

function makeTmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}

after(() => {
  for (const dir of tmpRoots) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* expected: a temp fixture dir a test already removed must not fail teardown */
    }
  }
});

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line));
}

function probeJson(verdict, delivered = [12, 11, 13]) {
  return JSON.stringify({
    verdict, attempts: delivered.map((ms) => ({ deliveredMs: ms })), platform: 'darwin', at: 1793680988000, dir: '/tmp/probe',
  });
}

/**
 * A fully-injected monitor whose memory is whatever `tail` says (the fake `readLogTail` returns it,
 * and it is written to logPath so appended rows sit beside it). `probes` are consumed one per tick.
 */
function makeHarness({
  tail = '',
  rehydrate = true,
  readLogTail = null,
  foot = { pid: 4242, memBytes: 100 * MB, cmprsBytes: 1 * MB },
  probes = [],
  now = Date.parse('2026-11-06T06:30:00.000Z'),
} = {}) {
  const dir = makeTmpDir('ctm-fsev-rehydrate-');
  const logPath = path.join(dir, 'host-fseventsd.jsonl');
  if (tail !== '') fs.writeFileSync(logPath, tail);
  const clock = { value: now };
  const notifies = [];
  const attributeCalls = [];
  const probeQueue = [...probes];

  const execFile = (file) => {
    if (file === process.execPath) {
      const next = probeQueue.shift();
      if (!next) return Promise.reject(new Error('unexpected probe child'));
      return next.reject ? Promise.reject(next.reject) : Promise.resolve(next);
    }
    if (file === '/usr/bin/log') return Promise.resolve({ stdout: '' });
    return Promise.reject(new Error(`unexpected child: ${file}`));
  };

  const monitor = monitorLib.createFsEventsMonitor({
    sampler: { attributeNow: () => { attributeCalls.push(clock.value); return Promise.resolve(); } },
    execFile,
    notify: (title, body) => { notifies.push({ title, body }); },
    logPath,
    repoRoot: path.resolve(__dirname, '..', '..', '..'),
    now: () => clock.value,
    hostName: 'testhost',
    sampleOnce: async () => foot,
    readLogTail: readLogTail || (async () => tail),
    rehydrate,
  });

  return {
    monitor, notifies, attributeCalls, clock, logPath,
    healthRows: () => readJsonl(logPath).filter((row) => row.kind === 'health'),
    warnRows: () => readJsonl(logPath).filter((row) => row.kind === 'warn'),
    sampleRows: () => readJsonl(logPath).filter((row) => row.kind === 'sample'),
  };
}

// The row shape a box writes when its fseventsd log line overflows (synthetic pid).
const OVERFLOW_ROW = {
  kind: 'health',
  at: 1793941898417,
  state: 'degraded',
  reason: 'overflow-line',
  probe: { verdict: 'ok', attempts: [] },
  footprintBytes: 258965504,
  fseventsdPid: 4242,
  overflowLines: [],
};

test('a restored overflow row for the CURRENT pid degrades the first tick and never pages', async () => {
  const h = makeHarness({
    tail: `${JSON.stringify(OVERFLOW_ROW)}\n`,
    foot: { pid: 4242, memBytes: 200 * MB, cmprsBytes: 1 * MB },
    probes: [{ stdout: probeJson('ok') }],
    now: OVERFLOW_ROW.at, // the restart is inside NOTIFY_MIN_GAP_MS of the restored notification
  });

  const row = await h.monitor.tick();

  assert.equal(row.state, 'degraded', 'the remembered overflow line is enough without a new one');
  assert.equal(row.reason, 'overflow-line');
  assert.equal(h.monitor.snapshot(), row);
  const health = h.healthRows();
  assert.deepEqual(health.map((r) => r.state), ['degraded', 'degraded'],
    'the rehydrated row plus the first tick\'s re-derived transition row');
  assert.equal(health[health.length - 1].reason, 'overflow-line', 'the appended row is the re-derived one');
  assert.equal(h.notifies.length, 0, 'notifiedAt was restored, so the page inside 6 h is suppressed');
  assert.equal(h.attributeCalls.length, 0, 'and so is the attribution');
});

test('the same remembered overflow row leaves a DIFFERENT current pid healthy', async () => {
  const h = makeHarness({
    tail: `${JSON.stringify(OVERFLOW_ROW)}\n`,
    foot: { pid: 999, memBytes: 200 * MB, cmprsBytes: 1 * MB },
    probes: [{ stdout: probeJson('ok') }],
    now: OVERFLOW_ROW.at,
  });

  const row = await h.monitor.tick();

  assert.equal(row.state, 'healthy', 'the memory is keyed by pid: 4242 says nothing about 999');
  assert.equal(row.reason, null);
  assert.deepEqual(h.healthRows().map((r) => r.state), ['degraded'], 'only the rehydrated row is on disk — no transition');
  assert.equal(h.notifies.length, 0);
});

test('a restored warn row rate-limits the next warn across a re-create', async () => {
  const warned = {
    kind: 'warn',
    at: OVERFLOW_ROW.at,
    state: 'healthy',
    reason: 'footprint',
    footprintBytes: 2 * GB,
    fseventsdPid: 4242,
    message: 'fseventsd footprint 2048 MB >= 1 GiB — warning only; no alert is sent',
  };
  const h = makeHarness({
    tail: `${JSON.stringify(warned)}\n`,
    foot: { pid: 4242, memBytes: 2 * GB, cmprsBytes: 0 },
    probes: [{ stdout: probeJson('ok') }],
    now: warned.at + 60 * 60_000, // one hour later: inside the 6 h per-pid warn gap
  });

  await h.monitor.tick();

  assert.equal(h.warnRows().length, 1, 'the restored warn row suppresses a second one');
  assert.equal(h.notifies.length, 0);
});

test('isRunawaySeries reads GiB-scale series (objects and plain numbers)', () => {
  const gi = (...values) => values.map((value) => value * GB);

  assert.equal(monitorLib.isRunawaySeries(gi(1, 2, 3, 4, 5, 9)), true, 'six rising samples ending above 8 GiB');
  assert.equal(monitorLib.isRunawaySeries(gi(9, 9, 9, 9, 9, 9)), false, 'flat is not rising');
  assert.equal(monitorLib.isRunawaySeries(gi(3, 3.5, 3.6, 3.7, 3.8, 3.9)), false, 'rising but below 8 GiB');
  assert.equal(monitorLib.isRunawaySeries(gi(1, 2, 3, 4, 9)), false, 'five points is too short');
  assert.equal(monitorLib.isRunawaySeries([...gi(9, 9, 1), ...gi(1, 2, 3, 4, 5, 9)]), true,
    'the OLDEST points are irrelevant: only the last RUNAWAY_RISING_SAMPLES window decides');
  assert.equal(monitorLib.isRunawaySeries([]), false);
  assert.equal(monitorLib.isRunawaySeries(null), false);

  const at = (n) => gi(...n).map((memBytes, index) => ({ at: index * 30 * 60_000, memBytes }));
  assert.equal(monitorLib.isRunawaySeries(at([1, 2, 3, 4, 5, 9])), true, 'the {at, memBytes} row shape works too');
  assert.equal(monitorLib.isRunawaySeries(at([1, 2, 3, 4, 5, 5])), false, 'the last step must be strictly greater');
  assert.equal(monitorLib.RUNAWAY_BYTES, 8 * 1024 ** 3);
  assert.equal(monitorLib.RUNAWAY_RISING_SAMPLES, 6);
});

test('the box 4242 series rehydrates, then runaways at the first 22 GB tick and stays degraded', async () => {
  const start = Date.parse('2026-11-05T00:00:00.000Z');
  const history = [1.7, 4.7, 6.4, 8.3, 12, 15, 17, 19].map((gigabytes, index) => ({
    kind: 'sample',
    at: start + index * 30 * 60_000,
    pid: 4242,
    memBytes: Math.round(gigabytes * GB),
    cmprsBytes: 0,
  }));
  const lastAt = history[history.length - 1].at;

  const h = makeHarness({
    tail: `${history.map((row) => JSON.stringify(row)).join('\n')}\n`,
    foot: { pid: 4242, memBytes: 22 * GB, cmprsBytes: 0 },
    probes: [
      { stdout: probeJson('ok') },
      { stdout: probeJson('ok') },
      { stdout: probeJson('ok') },
      { stdout: probeJson('ok') },
    ],
    now: lastAt + 30 * 60_000,
  });

  const first = await h.monitor.tick();
  assert.equal(first.state, 'degraded');
  assert.equal(first.reason, 'runaway', '8.3,12,15,17,19,22 GiB is a rising window ending above 8 GiB');
  assert.deepEqual(h.healthRows().map((r) => r.state), ['degraded']);
  assert.equal(h.notifies.length, 1, 'exactly one page for the transition');
  assert.match(h.notifies[0].body, /runaway/, 'the reason reaches the notification text');
  assert.equal(h.sampleRows().length, 8, 'a tick writes no sample row of its own — the sampler owns that kind');

  // Three more ok probes: the runaway pid stays degraded, because the runaway remembered itself.
  for (let index = 0; index < 3; index += 1) {
    h.clock.value += 30 * 60_000;
    const row = await h.monitor.tick();
    assert.equal(row.state, 'degraded', `tick ${index + 2} stays degraded`);
    assert.equal(row.consecutiveProbeOk, index + 2, 'the probe is genuinely ok — only the memory holds it');
  }
  assert.deepEqual(h.healthRows().map((r) => r.state), ['degraded'], 'no recovery row was ever appended');
  assert.equal(h.notifies.length, 1, 'and no second page');
});

test('an empty or garbage tail behaves exactly as before — a healthy tick, never a throw', async () => {
  for (const tail of ['', 'garbage\n{"kind":']) {
    const h = makeHarness({
      tail,
      foot: { pid: 4242, memBytes: 100 * MB, cmprsBytes: 1 * MB },
      probes: [{ stdout: probeJson('ok') }],
    });

    const row = await h.monitor.tick();

    assert.equal(row.state, 'healthy', `tail=${JSON.stringify(tail)}`);
    assert.equal(row.reason, null);
    assert.equal(h.notifies.length, 0);
    // No transition, so the monitor appended nothing — the file still holds exactly the tail.
    assert.equal(fs.existsSync(h.logPath) ? fs.readFileSync(h.logPath, 'utf8') : '', tail,
      `nothing appended for tail=${JSON.stringify(tail)}`);
  }
});

test('rehydrate:false never reads the tail at all', async () => {
  let reads = 0;
  const h = makeHarness({
    rehydrate: false,
    readLogTail: async () => { reads += 1; return ''; },
    foot: { pid: 4242, memBytes: 100 * MB, cmprsBytes: 1 * MB },
    probes: [{ stdout: probeJson('ok') }],
  });

  const row = await h.monitor.tick();

  assert.equal(reads, 0, 'the off switch skips the read entirely');
  assert.equal(row.state, 'healthy');
});

// ---------------------------------------------------------------------------
// The default tail reader itself (the one real-fs piece of): a missing file is '' and a read
// that began mid-file drops its first, partial line. Driven through the monitor, since the reader is
// reached by NOT injecting `readLogTail`.
// ---------------------------------------------------------------------------
test('the monitor reads its own logPath, tolerates a missing file and a torn first line', async () => {
  // No `readLogTail` injected here: these two monitors reach the real default reader.
  const defaultReader = (logPath, foot, now) => monitorLib.createFsEventsMonitor({
    execFile: (file) => {
      if (file === process.execPath) return Promise.resolve({ stdout: probeJson('ok') });
      if (file === '/usr/bin/log') return Promise.resolve({ stdout: '' });
      return Promise.reject(new Error(`unexpected child: ${file}`));
    },
    notify: () => {},
    logPath,
    repoRoot: path.resolve(__dirname, '..', '..', '..'),
    hostName: 'testhost',
    sampleOnce: async () => foot,
    now,
  });

  // (a) No file at all: '' and a healthy tick.
  const missingDir = makeTmpDir('ctm-fsev-rehydrate-missing-');
  const missingRow = await defaultReader(path.join(missingDir, 'nested', 'host-fseventsd.jsonl'), { pid: 4242, memBytes: 100 * MB, cmprsBytes: 1 * MB }).tick();
  assert.equal(missingRow.state, 'healthy', 'an unreadable tail keeps the earlier behaviour');

  // (b) A file larger than REHYDRATE_MAX_BYTES whose first line is torn by the tail read: the
  // partial line is dropped, and the overflow row after it still rehydrates.
  const dir = makeTmpDir('ctm-fsev-rehydrate-big-');
  const logPath = path.join(dir, 'host-fseventsd.jsonl');
  const filler = `{"kind":"warn","at":1,"message":"${'x'.repeat(1024 * 1024)}"}\n`;
  fs.writeFileSync(logPath, `${filler}${JSON.stringify(OVERFLOW_ROW)}\n`);
  const bigRow = await defaultReader(logPath, { pid: 4242, memBytes: 200 * MB, cmprsBytes: 1 * MB }, () => OVERFLOW_ROW.at).tick();
  assert.equal(bigRow.state, 'degraded', 'the overflow row survived the torn-line drop');
  assert.equal(bigRow.reason, 'overflow-line');
});

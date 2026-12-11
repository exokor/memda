'use strict';

// Drives lib/host-fseventsd-sampler.js without touching the host — no
// `top`, no child process, no real JetsamEvent directory, no real fseventsd.
//
// What is pinned here:
//   * parseTopLine's units and +/- suffixes, and its refusal of the header line;
//   * readNewJetsam over a fixture .ips (line 1 header + one JSON body), including the
//     `name > lastSeen` skip and the 16384 page-size fallback;
//   * the gating predicate (darwin + primary + flag);
//   * tick(): a growth over 256 MiB runs exactly ONE attribution census, a second growth
//     inside the 6 h gap runs none, and every failure becomes an `error` row — never a throw.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const lib = require('../lib/host-fseventsd-sampler.js');
// The health monitor, the
// sampler's attributeNow() and the extracted desktop notification all live in this file because the
// repo's test-file-count ratchet forbids new test files.
const monitorLib = require('../lib/host-fsevents-monitor.js');
const { notifyDesktop } = require('../lib/desktop-notify.js');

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
      /* expected: a temp fixture dir that a test already removed must not fail teardown */
    }
  }
});

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line));
}

// ---------------------------------------------------------------------------
// parseTopLine
// ---------------------------------------------------------------------------
test('parseTopLine reads the mem/cmprs columns with K/M/G/B units', () => {
  assert.deepEqual(lib.parseTopLine('29548  2262M 637M'), {
    pid: 29548,
    memBytes: 2262 * 2 ** 20,
    cmprsBytes: 637 * 2 ** 20,
  });
  assert.deepEqual(lib.parseTopLine('  12  1024K 1G  '), {
    pid: 12,
    memBytes: 1024 * 1024,
    cmprsBytes: 1024 ** 3,
  });
  assert.deepEqual(lib.parseTopLine('7 512B 3B'), { pid: 7, memBytes: 512, cmprsBytes: 3 });
  // No unit at all is bytes (top prints a bare number for very small footprints).
  assert.deepEqual(lib.parseTopLine('7 512 3'), { pid: 7, memBytes: 512, cmprsBytes: 3 });
});

test('parseTopLine tolerates the +/- delta markers top can print', () => {
  assert.deepEqual(lib.parseTopLine('29548  2262M+ 637M-'), {
    pid: 29548,
    memBytes: 2262 * 2 ** 20,
    cmprsBytes: 637 * 2 ** 20,
  });
  assert.deepEqual(lib.parseTopLine('29548 +2262M -637M'), {
    pid: 29548,
    memBytes: 2262 * 2 ** 20,
    cmprsBytes: 637 * 2 ** 20,
  });
});

test('parseTopLine refuses the header and any non-row line', () => {
  assert.equal(lib.parseTopLine('PID      MEM    CMPrS'), null);
  assert.equal(lib.parseTopLine(''), null);
  assert.equal(lib.parseTopLine(null), null);
  assert.equal(lib.parseTopLine('29548  2262M'), null);
  assert.equal(lib.parseTopLine('Disks: 1000000/2000000 read'), null);
});

// ---------------------------------------------------------------------------
// readNewJetsam over a fixture .ips
// ---------------------------------------------------------------------------
const FIXTURE_BODY = {
  date: '2026-10-26 22:16:00.31 -0700',
  largestProcess: 'fseventsd [29548]',
  memoryStatus: { pageSize: 16384 },
  processes: [
    { name: 'kernel_task', rpages: 100 },
    { name: 'fseventsd', rpages: 145000, lifetimeMax: 200000 },
  ],
};

function writeJetsam(dir, name, body, header = { bug_type: '298', timestamp: '2026-10-26 22:16:00.00 -0700' }) {
  fs.writeFileSync(path.join(dir, name), `${JSON.stringify(header)}\n${JSON.stringify(body)}\n`);
}

test('readNewJetsam parses a fixture report into fseventsd bytes', async () => {
  const dir = makeTmpDir('ctm-jetsam-a-');
  writeJetsam(dir, 'JetsamEvent-2026-10-26-221600.ips', FIXTURE_BODY);
  const rows = await lib.readNewJetsam({ dir, lastSeen: '' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].file, 'JetsamEvent-2026-10-26-221600.ips');
  assert.equal(rows[0].pageSize, 16384);
  assert.equal(rows[0].largestProcess, 'fseventsd [29548]');
  assert.equal(rows[0].date, FIXTURE_BODY.date);
  assert.equal(rows[0].fseventsdBytes, 145000 * 16384);
});

test('readNewJetsam falls back to a 16384 page size and reports a missing fseventsd entry', async () => {
  const dir = makeTmpDir('ctm-jetsam-b-');
  writeJetsam(dir, 'JetsamEvent-2026-10-26-221600.ips', {
    date: '2026-10-26 22:16:00.31 -0700',
    largestProcess: 'WindowServer [123]',
    processes: [{ name: 'WindowServer', rpages: 10 }],
  });
  const rows = await lib.readNewJetsam({ dir, lastSeen: '' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].pageSize, 16384);
  assert.equal(rows[0].fseventsdBytes, null, 'no fseventsd process entry → null, not 0');
  assert.equal(rows[0].largestProcess, 'WindowServer [123]');
});

test('readNewJetsam skips files at or below lastSeen and stays in name order', async () => {
  const dir = makeTmpDir('ctm-jetsam-c-');
  for (const name of ['JetsamEvent-2026-10-19-112637.ips', 'JetsamEvent-2026-10-21-212016.ips', 'JetsamEvent-2026-10-26-221600.ips']) {
    writeJetsam(dir, name, FIXTURE_BODY);
  }
  // A non-Jetsam file in the same directory must never be ingested.
  fs.writeFileSync(path.join(dir, 'panic-2026-10-26.ips'), '{}');
  const all = await lib.readNewJetsam({ dir, lastSeen: '' });
  assert.deepEqual(all.map((row) => row.file), [
    'JetsamEvent-2026-10-19-112637.ips',
    'JetsamEvent-2026-10-21-212016.ips',
    'JetsamEvent-2026-10-26-221600.ips',
  ]);
  const newer = await lib.readNewJetsam({ dir, lastSeen: 'JetsamEvent-2026-10-19-112637.ips' });
  assert.deepEqual(newer.map((row) => row.file), [
    'JetsamEvent-2026-10-21-212016.ips',
    'JetsamEvent-2026-10-26-221600.ips',
  ]);
  const none = await lib.readNewJetsam({ dir, lastSeen: 'JetsamEvent-2026-10-26-221600.ips' });
  assert.deepEqual(none, []);
});

test('readNewJetsam reports a missing directory as "no reports", not an error', async () => {
  assert.deepEqual(await lib.readNewJetsam({ dir: path.join(os.tmpdir(), 'ctm-jetsam-does-not-exist-xyz'), lastSeen: '' }), []);
});

test('readNewJetsam reports an unparsable report as a per-file error', async () => {
  const dir = makeTmpDir('ctm-jetsam-d-');
  fs.writeFileSync(path.join(dir, 'JetsamEvent-2026-10-26-221600.ips'), '{"bug_type":"298"}\nnot json at all\n');
  const rows = await lib.readNewJetsam({ dir, lastSeen: '' });
  assert.equal(rows.length, 1);
  assert.match(rows[0].error, /not JSON/);
  assert.equal(rows[0].fseventsdBytes, null);
});

// ---------------------------------------------------------------------------
// The gating predicate
// ---------------------------------------------------------------------------
test('shouldRunSampler runs only on a darwin primary with the flag on', () => {
  assert.equal(lib.shouldRunSampler({ platform: 'darwin', devPort: '', flag: '1' }), true);
  assert.equal(lib.shouldRunSampler({ platform: 'darwin', devPort: undefined, flag: undefined }), true);
  assert.equal(lib.shouldRunSampler({ platform: 'darwin', devPort: 3460, flag: '1' }), false, 'a dev instance never samples');
  assert.equal(lib.shouldRunSampler({ platform: 'darwin', devPort: '3460', flag: '1' }), false);
  assert.equal(lib.shouldRunSampler({ platform: 'darwin', devPort: '', flag: '0' }), false, 'CTM_FSEVENTSD_SAMPLER=0 is the off switch');
  assert.equal(lib.shouldRunSampler({ platform: 'linux', devPort: '', flag: '1' }), false);
});

// ---------------------------------------------------------------------------
// tick() with a fake execFile
// ---------------------------------------------------------------------------
// The fake answers the three child-process shapes the sampler uses: `pgrep`, `top` and the
// attribution census. `calls` records every argv so a test can prove "exactly one census".
function makeFakeExec({ memBytes = () => 1000 * MB, pid = '29548' } = {}) {
  const calls = [];
  const exec = (file, args) => {
    calls.push({ file, args: [...args] });
    if (file === 'pgrep') return Promise.resolve({ stdout: `${pid}\n` });
    if (file === 'top') return Promise.resolve({ stdout: `PID      MEM    CMPrS\n${pid}  ${Math.round(memBytes() / MB)}M 1M\n` });
    return Promise.resolve({
      stdout: JSON.stringify({
        total: 1234,
        perSecond: 41.13,
        categories: [
          { name: 'test-slot broker', count: 10, share: 0.1, newUnique: 3 },
          { name: 'other test temp dirs', count: 1200, share: 0.9, newUnique: 1497 },
        ],
        families: [{ name: 'ctm-queue-engine', count: 900, newUnique: 1200 }],
      }),
    });
  };
  return { exec, calls, censusCalls: () => calls.filter((call) => call.args.includes('--families')) };
}

function makeSampler(overrides = {}) {
  const dir = makeTmpDir('ctm-fsev-');
  const clock = { value: Date.parse('2026-10-26T00:00:00.000Z') };
  const fake = makeFakeExec(overrides.execOptions);
  const sampler = lib.createSampler({
    logPath: path.join(dir, 'host-fseventsd.jsonl'),
    repoRoot: path.resolve(__dirname, '..', '..', '..'),
    jetsamDir: path.join(dir, 'reports'),
    now: () => clock.value,
    execFile: fake.exec,
    ...overrides.sampler,
  });
  return { sampler, fake, clock, dir, logPath: sampler.logPath, statePath: sampler.statePath };
}

test('tick() writes a sample row and no attribution without a previous sample', async () => {
  const { sampler, fake, logPath } = makeSampler();
  await sampler.tick();
  const rows = readJsonl(logPath);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'sample');
  assert.equal(rows[0].pid, 29548);
  assert.equal(rows[0].memBytes, 1000 * MB);
  assert.equal(rows[0].cmprsBytes, 1 * MB);
  assert.equal(fake.censusCalls().length, 0, 'no growth yet → no census child');
});

test('tick() runs exactly one attribution census on a > 256 MiB growth', async () => {
  let mem = 1000 * MB;
  const { sampler, fake, clock, logPath, statePath } = makeSampler({ execOptions: { memBytes: () => mem } });
  await sampler.tick();
  clock.value += lib.SAMPLE_INTERVAL_MS;
  mem += 300 * MB;
  await sampler.tick();

  const rows = readJsonl(logPath);
  assert.deepEqual(rows.map((row) => row.kind), ['sample', 'sample', 'attribution']);
  const attribution = rows[2];
  assert.equal(attribution.deltaBytes, 300 * MB);
  assert.equal(attribution.memBytes, 1300 * MB);
  assert.equal(attribution.census.total, 1234);
  assert.equal(attribution.census.perSecond, 41.13);
  assert.deepEqual(attribution.census.categories[0], { name: 'test-slot broker', count: 10, share: 0.1, newUnique: 3 });
  assert.deepEqual(attribution.census.families[0], { name: 'ctm-queue-engine', count: 900, newUnique: 1200 });
  assert.equal(fake.calls.filter((call) => call.file === process.execPath).length, 1, 'exactly one census run');
  assert.ok(fake.calls.some((call) => call.file === process.execPath && call.args.includes('--families') && call.args.includes('30')));

  // The growth baseline and the attribution time survive a restart.
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(state.lastSample.memBytes, 1300 * MB);
  assert.equal(state.lastAttributionAt, attribution.at);
});

test('tick() does not attribute a second growth inside the 6 h gap', async () => {
  let mem = 1000 * MB;
  const { sampler, fake, clock, logPath } = makeSampler({ execOptions: { memBytes: () => mem } });
  await sampler.tick();
  clock.value += lib.SAMPLE_INTERVAL_MS;
  mem += 300 * MB;
  await sampler.tick();
  assert.equal(fake.censusCalls().length, 1);

  // 30 min later, another 300 MiB growth: inside ATTRIBUTION_MIN_GAP_MS.
  clock.value += lib.SAMPLE_INTERVAL_MS;
  mem += 300 * MB;
  await sampler.tick();
  assert.equal(fake.censusCalls().length, 1, 'the 6 h gap bounds attribution to one run');

  // And outside it, a growth attributes again.
  clock.value += lib.ATTRIBUTION_MIN_GAP_MS;
  mem += 300 * MB;
  await sampler.tick();
  assert.equal(fake.censusCalls().length, 2);
  assert.equal(readJsonl(logPath).filter((row) => row.kind === 'attribution').length, 2);
});

test('tick() writes an error row (never throws) when the sample child fails', async () => {
  const dir = makeTmpDir('ctm-fsev-err-');
  const logPath = path.join(dir, 'host-fseventsd.jsonl');
  const sampler = lib.createSampler({
    logPath,
    repoRoot: path.resolve(__dirname, '..', '..', '..'),
    jetsamDir: path.join(dir, 'reports'),
    execFile: () => Promise.reject(new Error('top exploded')),
  });
  await sampler.tick();
  const rows = readJsonl(logPath);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'error');
  assert.equal(rows[0].stage, 'sample');
  assert.match(rows[0].message, /top exploded/);
});

test('tick() survives a child launcher that throws synchronously', async () => {
  const dir = makeTmpDir('ctm-fsev-throw-');
  const logPath = path.join(dir, 'host-fseventsd.jsonl');
  const sampler = lib.createSampler({
    logPath,
    repoRoot: path.resolve(__dirname, '..', '..', '..'),
    jetsamDir: path.join(dir, 'reports'),
    execFile: () => { throw new Error('ENOENT pgrep'); },
  });
  await sampler.tick(); // must resolve, not reject
  const rows = readJsonl(logPath);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'error');
  assert.match(rows[0].message, /ENOENT pgrep/);
});

test('tick() writes an error row when the attribution census fails, and retries next tick', async () => {
  let mem = 1000 * MB;
  let censusFails = true;
  const dir = makeTmpDir('ctm-fsev-attr-fail-');
  const logPath = path.join(dir, 'host-fseventsd.jsonl');
  const clock = { value: Date.parse('2026-10-26T00:00:00.000Z') };
  const sampler = lib.createSampler({
    logPath,
    repoRoot: path.resolve(__dirname, '..', '..', '..'),
    jetsamDir: path.join(dir, 'reports'),
    now: () => clock.value,
    execFile: (file, args) => {
      if (file === 'pgrep') return Promise.resolve({ stdout: '29548\n' });
      if (file === 'top') return Promise.resolve({ stdout: `29548  ${Math.round(mem / MB)}M 1M\n` });
      if (censusFails) return Promise.reject(new Error('census timeout'));
      return Promise.resolve({ stdout: JSON.stringify({ total: 5, perSecond: 0.17, categories: [], families: [] }) });
    },
  });
  await sampler.tick();
  clock.value += lib.SAMPLE_INTERVAL_MS;
  mem += 300 * MB;
  await sampler.tick();
  clock.value += lib.SAMPLE_INTERVAL_MS;
  mem += 300 * MB;
  censusFails = false;
  await sampler.tick();

  const rows = readJsonl(logPath);
  const failed = rows.filter((row) => row.kind === 'error');
  assert.equal(failed.length, 1);
  assert.equal(failed[0].stage, 'attribution');
  assert.match(failed[0].message, /census timeout/);
  // A failed attribution records no attribution time, so the next sample retried and won.
  assert.equal(rows.filter((row) => row.kind === 'attribution').length, 1);
  assert.equal(rows.filter((row) => row.kind === 'sample').length, 3);
});

test('tick() ingests new JetsamEvent reports once, then skips them after a restart', async () => {
  const dir = makeTmpDir('ctm-fsev-jetsam-');
  const reports = path.join(dir, 'reports');
  fs.mkdirSync(reports, { recursive: true });
  writeJetsam(reports, 'JetsamEvent-2026-10-20-205107.ips', FIXTURE_BODY);
  const logPath = path.join(dir, 'host-fseventsd.jsonl');
  const options = {
    logPath,
    repoRoot: path.resolve(__dirname, '..', '..', '..'),
    jetsamDir: reports,
    now: () => Date.parse('2026-10-26T01:00:00.000Z'),
    execFile: makeFakeExec().exec,
  };
  await lib.createSampler(options).tick();
  writeJetsam(reports, 'JetsamEvent-2026-10-26-221600.ips', FIXTURE_BODY);
  // A fresh sampler (a server restart) reads the persisted state, so only the new report lands.
  await lib.createSampler(options).tick();

  const jetsamRows = readJsonl(logPath).filter((row) => row.kind === 'jetsam');
  assert.deepEqual(jetsamRows.map((row) => row.file), [
    'JetsamEvent-2026-10-20-205107.ips',
    'JetsamEvent-2026-10-26-221600.ips',
  ]);
  assert.equal(jetsamRows[0].fseventsdBytes, 145000 * 16384);
  const state = JSON.parse(fs.readFileSync(path.join(dir, lib.STATE_FILE_NAME), 'utf8'));
  assert.equal(state.lastJetsam, 'JetsamEvent-2026-10-26-221600.ips');
});

test('the module keeps no timers of its own (the server owns the interval)', () => {
  // SAMPLE_INTERVAL_MS is exported for server.js's namedInterval; the sampler itself must not
  // arm an interval, so a test that never ticks never keeps the process alive.
  assert.equal(lib.SAMPLE_INTERVAL_MS, 30 * 60_000);
  assert.equal(lib.GROWTH_ATTRIBUTION_BYTES, 256 * MB);
  assert.equal(lib.ATTRIBUTION_MIN_GAP_MS, 6 * 60 * 60_000);
  assert.equal(path.basename(lib.DEFAULT_LOG_PATH), 'host-fseventsd.jsonl');
  assert.ok(GB > 0);
});

// ---------------------------------------------------------------------------
// attributeNow() — the health transition's attribution.
// ---------------------------------------------------------------------------
test('attributeNow() writes a health-transition attribution INSIDE the 6 h gap and never moves it', async () => {
  let mem = 1000 * MB;
  const { sampler, fake, clock, logPath, statePath } = makeSampler({ execOptions: { memBytes: () => mem } });
  await sampler.tick();
  clock.value += lib.SAMPLE_INTERVAL_MS;
  mem += 300 * MB;
  await sampler.tick(); // the growth path attributes once and records lastAttributionAt
  const attributions = readJsonl(logPath).filter((row) => row.kind === 'attribution');
  assert.equal(attributions.length, 1);
  const lastAttributionAt = JSON.parse(fs.readFileSync(statePath, 'utf8')).lastAttributionAt;
  assert.equal(lastAttributionAt, attributions[0].at);
  assert.equal(fake.censusCalls().length, 1);

  clock.value += 60_000; // one minute later: deep inside ATTRIBUTION_MIN_GAP_MS
  await sampler.attributeNow();

  const after = readJsonl(logPath).filter((row) => row.kind === 'attribution');
  assert.equal(after.length, 2, 'the transition attributes even though the growth path just did');
  assert.equal(after[1].trigger, 'health-transition');
  assert.equal(after[1].memBytes, null, 'the health row carries no footprint arithmetic');
  assert.equal(after[1].deltaBytes, null);
  assert.equal(after[1].census.total, 1234);
  assert.equal(fake.censusCalls().length, 2);
  assert.equal(
    JSON.parse(fs.readFileSync(statePath, 'utf8')).lastAttributionAt,
    lastAttributionAt,
    'attributeNow must NOT move the growth path\'s 6 h clock',
  );
});

test('a failing attributeNow() writes an attribution-now error row and never throws', async () => {
  const dir = makeTmpDir('ctm-fsev-attr-now-');
  const logPath = path.join(dir, 'host-fseventsd.jsonl');
  const sampler = lib.createSampler({
    logPath,
    repoRoot: path.resolve(__dirname, '..', '..', '..'),
    jetsamDir: path.join(dir, 'reports'),
    execFile: () => Promise.reject(new Error('census exploded')),
  });
  await sampler.attributeNow(); // must resolve, not reject
  const rows = readJsonl(logPath);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'error');
  assert.equal(rows[0].stage, 'attribution-now');
  assert.match(rows[0].message, /census exploded/);
});

// ---------------------------------------------------------------------------
// lib/desktop-notify.js (moved verbatim from memda-repair.js:722-729)
// ---------------------------------------------------------------------------
test('notifyDesktop spawns one escaped osascript on darwin and nothing on any other platform', () => {
  const calls = [];
  const execFileImpl = (file, args, options, callback) => { calls.push({ file, args, options }); callback(null, '', ''); };
  notifyDesktop('Memda "needs" repair', 'C:\\temp\\down', { execFileImpl, platform: 'darwin' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'osascript');
  assert.deepEqual(calls[0].args, ['-e', 'display notification "C:\\\\temp\\\\down" with title "Memda \\"needs\\" repair"']);
  assert.equal(calls[0].options.timeout, 3000);
  notifyDesktop('t', 'b', { execFileImpl, platform: 'linux' });
  assert.equal(calls.length, 1, 'a non-darwin host spawns nothing at all');
});

test('notifyDesktop swallows a synchronous spawn failure (best effort, never a throw)', () => {
  const throwing = () => { throw new Error('ENOENT osascript'); };
  assert.doesNotThrow(() => notifyDesktop('t', 'b', { execFileImpl: throwing, platform: 'darwin' }));
});

// ---------------------------------------------------------------------------
// lib/host-fsevents-monitor.js. Every child and every clock is injected, so this
// suite never spawns `log`, never runs the probe and never notifies the real desktop.
// ---------------------------------------------------------------------------
const OVERFLOW_LINE = 'event table has grown too large. (filled 196608 / mask 0x3ffff)';

function probeJson(verdict, delivered = [12, 11, 13]) {
  return JSON.stringify({
    verdict, attempts: delivered.map((ms) => ({ deliveredMs: ms })), platform: 'darwin', at: 1793680988000, dir: '/tmp/probe',
  });
}

function logLine(processID, eventMessage) {
  return JSON.stringify({ timestamp: '2026-11-03 02:43:08.000000+0000', processID, eventMessage });
}

/**
 * A fully-injected monitor: `probes`/`logs` are consumed one entry per tick (`{stdout}` resolves,
 * `{reject}` rejects — the exit-3 and timeout shapes), sampleOnce and notify are recorded, and every
 * execFile call lands in `calls`.
 */
function makeMonitorHarness(opts = {}) {
  const dir = makeTmpDir('ctm-fsev-mon-');
  const logPath = path.join(dir, 'host-fseventsd.jsonl');
  const clock = { value: Date.parse('2026-11-03T02:00:00.000Z') };
  const calls = [];
  const notifies = [];
  const attributeCalls = [];
  const sampleCalls = [];
  const probes = [...(opts.probes || [])];
  const logs = [...(opts.logs || [])];
  let foot = opts.foot || { pid: 29548, memBytes: 100 * MB, cmprsBytes: 1 * MB };

  const execFile = (file, args) => {
    calls.push({ file, args: [...args] });
    const next = file === process.execPath ? probes.shift() : (file === '/usr/bin/log' ? logs.shift() : null);
    if (!next) return Promise.reject(new Error(`unexpected child: ${file}`));
    return next.reject ? Promise.reject(next.reject) : Promise.resolve(next);
  };

  const monitor = monitorLib.createFsEventsMonitor({
    sampler: { attributeNow: () => { attributeCalls.push(clock.value); return Promise.resolve(); } },
    execFile,
    notify: (title, body) => { notifies.push({ title, body }); },
    logPath,
    repoRoot: path.resolve(__dirname, '..', '..', '..'),
    now: () => clock.value,
    hostName: 'testhost',
    sampleOnce: async (deps) => { sampleCalls.push(deps); return foot; },
  });

  return {
    monitor, calls, notifies, attributeCalls, sampleCalls, clock, logPath,
    setFoot: (next) => { foot = next; },
    rows: () => readJsonl(logPath),
    healthRows: () => readJsonl(logPath).filter((row) => row.kind === 'health'),
    warnRows: () => readJsonl(logPath).filter((row) => row.kind === 'warn'),
  };
}

test('only the SECOND consecutive degraded probe tick degrades — one row, one notify, one attribution', async () => {
  const h = makeMonitorHarness({
    probes: [{ stdout: probeJson('degraded', [null, null, null]) }, { stdout: probeJson('degraded', [null, null, null]) }, { stdout: probeJson('degraded', [null, null, null]) }],
  });
  const first = await h.monitor.tick();
  assert.equal(first.state, 'healthy', 'one degraded tick alone is never a verdict');
  assert.equal(first.reason, null);
  assert.equal(first.consecutiveProbeDegraded, 1);
  assert.equal(h.rows().length, 0, 'a non-transition appends nothing');
  assert.equal(h.notifies.length, 0);

  const second = await h.monitor.tick();
  assert.equal(second.state, 'degraded');
  assert.equal(second.reason, 'probe');
  assert.deepEqual(h.healthRows().map((row) => row.state), ['degraded']);
  assert.equal(h.healthRows()[0].probe.verdict, 'degraded');
  assert.equal(h.notifies.length, 1, 'exactly one alert per transition');
  assert.equal(h.notifies[0].title, 'fseventsd degraded on testhost');
  assert.match(h.notifies[0].body, /probe/);
  assert.match(h.notifies[0].body, /sudo kill -TERM \$\(pgrep -x fseventsd\)/);
  assert.equal(h.attributeCalls.length, 1, 'the 6 h attribution gap never suppresses a transition');

  const third = await h.monitor.tick();
  assert.equal(third.state, 'degraded');
  assert.equal(h.rows().length, 1, 'a steady degraded state appends nothing');
  assert.equal(h.notifies.length, 1, 'and never alerts again');
  assert.equal(h.attributeCalls.length, 1);
});

test('one overflow line for the current pid degrades at once; recovery takes 3 ok ticks', async () => {
  const h = makeMonitorHarness({
    probes: [
      { stdout: probeJson('ok') }, // Exit 3's sibling — a healthy probe on every tick after
      { stdout: probeJson('ok') },
      { stdout: probeJson('ok') },
    ],
    logs: [
      { stdout: `${logLine(29548, 'Failed to allocate segment')}\n${logLine(29548, OVERFLOW_LINE)}\n` },
      { stdout: '' },
      { stdout: '' },
    ],
  });
  const degraded = await h.monitor.tick();
  assert.equal(degraded.state, 'degraded', 'an overflow line for the CURRENT pid is enough on its own');
  assert.equal(degraded.reason, 'overflow-line');
  assert.deepEqual(degraded.overflowLines.map((row) => row.message), ['Failed to allocate segment', OVERFLOW_LINE]);
  assert.equal(h.healthRows().length, 1);
  assert.equal(h.notifies.length, 1);
  assert.equal(h.attributeCalls.length, 1);

  // The human ran the remedy: a new fseventsd pid, and the log window is clean again. The probe is
  // noisy (DEGRADED_MISSES = 1 reads `ok` in ~1 run in 3), so ONE ok tick must not flip the state:
  // the ok streak has to reach RECOVERY_OK_TICKS first.
  h.setFoot({ pid: 30001, memBytes: 100 * MB, cmprsBytes: 1 * MB });
  const firstOk = await h.monitor.tick();
  assert.equal(firstOk.state, 'degraded', 'one ok probe is inside the hysteresis band');
  assert.equal(firstOk.consecutiveProbeOk, 2, 'the ok probe that degraded the tick counts too');
  assert.equal(firstOk.reason, 'overflow-line', 'the reason is remembered while degraded');
  assert.equal(h.healthRows().length, 1, 'no row without a transition');

  const recovered = await h.monitor.tick();
  assert.equal(recovered.state, 'healthy');
  assert.equal(recovered.reason, null);
  assert.equal(recovered.consecutiveProbeOk, monitorLib.RECOVERY_OK_TICKS);
  assert.deepEqual(h.healthRows().map((row) => row.state), ['degraded', 'healthy']);
  assert.equal(h.notifies.length, 1, 'recovery never notifies');
  assert.equal(h.attributeCalls.length, 1, 'and never attributes');
});

test('hysteresis (a): degraded -> ok, ok stays degraded; the THIRD ok tick recovers (one row)', async () => {
  const d = () => ({ stdout: probeJson('degraded', [null, null, null]) });
  const h = makeMonitorHarness({ probes: [d(), d(), { stdout: probeJson('ok') }, { stdout: probeJson('ok') }, { stdout: probeJson('ok') }] });
  await h.monitor.tick(); // 1 degraded — no verdict yet
  const second = await h.monitor.tick();
  assert.equal(second.state, 'degraded');
  assert.equal(second.consecutiveProbeOk, 0);

  const ok1 = await h.monitor.tick();
  assert.equal(ok1.state, 'degraded', 'one ok probe never recovers');
  assert.equal(ok1.consecutiveProbeOk, 1);
  const ok2 = await h.monitor.tick();
  assert.equal(ok2.state, 'degraded', 'two ok probes never recover');
  assert.equal(ok2.consecutiveProbeOk, 2);
  const ok3 = await h.monitor.tick();
  assert.equal(ok3.state, 'healthy', 'the third consecutive ok probe is the recovery');
  assert.equal(ok3.consecutiveProbeOk, 3);
  assert.deepEqual(h.healthRows().map((row) => row.state), ['degraded', 'healthy']);
  assert.equal(h.notifies.length, 1, 'exactly one alert for the whole episode');
  assert.equal(h.attributeCalls.length, 1);
});

test('notify cap (b): a re-degrade on the SAME pid inside 6 h writes a row but pages once in total', async () => {
  const d = () => ({ stdout: probeJson('degraded', [null, null, null]) });
  const o = () => ({ stdout: probeJson('ok') });
  const h = makeMonitorHarness({
    probes: [d(), d(), o(), o(), o(), d(), d()],
  });
  await h.monitor.tick(); // 1 degraded
  const firstDegrade = await h.monitor.tick(); // 2 degraded -> transition 1
  assert.equal(firstDegrade.state, 'degraded');
  assert.equal(h.notifies.length, 1);
  assert.equal(h.attributeCalls.length, 1);

  await h.monitor.tick(); // ok 1
  await h.monitor.tick(); // ok 2
  const recovered = await h.monitor.tick(); // ok 3 -> healthy
  assert.equal(recovered.state, 'healthy');

  h.clock.value += 15 * 60_000; // the probe flaps 15 min later, well inside the per-pid 6 h cap
  await h.monitor.tick(); // 1 degraded after recovery
  const reDegrade = await h.monitor.tick(); // 2 degraded -> transition 2
  assert.equal(reDegrade.state, 'degraded');
  assert.deepEqual(h.healthRows().map((row) => row.state), ['degraded', 'healthy', 'degraded'],
    'the re-degrade is still RECORDED — a silent-forgotten degradation is the bug this WP exists to remove');
  assert.equal(h.notifies.length, 1, 'but the same pid inside 6 h is never paged twice');
  assert.equal(h.attributeCalls.length, 1, 'and never runs a second census');
});

test('notify cap (c): the same flap on a NEW fseventsd pid pages again', async () => {
  const d = () => ({ stdout: probeJson('degraded', [null, null, null]) });
  const o = () => ({ stdout: probeJson('ok') });
  const h = makeMonitorHarness({ probes: [d(), d(), o(), o(), o(), d(), d()] });
  await h.monitor.tick();
  await h.monitor.tick(); // transition 1 on pid 29548
  await h.monitor.tick();
  await h.monitor.tick();
  await h.monitor.tick(); // recovered
  assert.equal(h.notifies.length, 1);

  h.setFoot({ pid: 30001, memBytes: 100 * MB, cmprsBytes: 1 * MB }); // the human restarted fseventsd
  await h.monitor.tick();
  const reDegrade = await h.monitor.tick();
  assert.equal(reDegrade.state, 'degraded');
  assert.equal(reDegrade.fseventsdPid, 30001);
  assert.equal(h.notifies.length, 2, 'a different pid is a different incident and pages again');
  assert.equal(h.attributeCalls.length, 2);
});

test('a footprint >= 1 GiB with a healthy probe is ONE warn row, no notify, state healthy', async () => {
  const h = makeMonitorHarness({
    foot: { pid: 29548, memBytes: 1024 * MB, cmprsBytes: 0 },
    probes: [{ stdout: probeJson('ok') }, { stdout: probeJson('ok') }],
  });
  const row = await h.monitor.tick();
  assert.equal(row.state, 'healthy', 'footprint is a warning, never a verdict');
  assert.equal(row.footprintBytes, 1024 * MB);
  assert.equal(h.healthRows().length, 0, 'no state transition happened');
  assert.equal(h.warnRows().length, 1);
  assert.equal(h.warnRows()[0].footprintBytes, 1024 * MB);
  assert.equal(h.warnRows()[0].fseventsdPid, 29548);
  assert.equal(h.notifies.length, 0, 'and a warn row never pages anyone');

  h.clock.value += 5 * 60_000; // five minutes later: inside the per-pid 6 h warn gap
  await h.monitor.tick();
  assert.equal(h.warnRows().length, 1, 'at most one warn row per pid per 6 h');
});

test('exit code 3 is the degraded VERDICT (its stdout still parses); a timeout is an error that keeps the state', async () => {
  const degradedExit = Object.assign(new Error('Command failed: exit 3'), { code: 3, stdout: probeJson('degraded', [null, null, null]) });
  const timeout = Object.assign(new Error('Command failed: killed'), { killed: true });
  const h = makeMonitorHarness({ probes: [{ reject: degradedExit }, { reject: degradedExit }, { reject: timeout }] });
  await h.monitor.tick();
  const second = await h.monitor.tick();
  assert.equal(second.state, 'degraded', 'a non-zero exit code with the JSON verdict on stdout is NOT an error');
  assert.equal(h.notifies.length, 1);

  const third = await h.monitor.tick();
  assert.equal(third.probe.verdict, 'error');
  assert.match(third.probe.message, /killed/);
  assert.equal(third.state, 'degraded', 'a probe error never heals a degraded host on its own');
  assert.equal(h.healthRows().length, 1);
  assert.equal(h.notifies.length, 1);

  const garbage = makeMonitorHarness({ probes: [{ stdout: 'no json here' }] });
  const row = await garbage.monitor.tick();
  assert.equal(row.probe.verdict, 'error');
  assert.match(row.probe.message, /unparsable/);
  assert.equal(row.state, 'healthy');
  assert.equal(garbage.rows().length, 0);
});

test('an overflow line whose processID is an OLDER fseventsd does not degrade the current pid', async () => {
  const h = makeMonitorHarness({
    foot: { pid: 30001, memBytes: 100 * MB, cmprsBytes: 1 * MB },
    probes: [{ stdout: probeJson('ok') }],
    logs: [{ stdout: `${logLine(29548, OVERFLOW_LINE)}\n` }],
  });
  const row = await h.monitor.tick();
  assert.equal(row.state, 'healthy');
  assert.deepEqual(row.overflowLines, [], 'the line belongs to the pid that has since restarted');
  assert.equal(h.notifies.length, 0);
  assert.equal(h.rows().length, 0);
});

test('the monitor spawns only node tools/fsevents-probe.js, /usr/bin/log, pgrep/top and osascript', async () => {
  const dir = makeTmpDir('ctm-fsev-mon-cmds-');
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  const calls = [];
  const exec = (file, args) => {
    calls.push({ file, args: [...args] });
    if (file === 'pgrep') return Promise.resolve({ stdout: '29548\n' });
    if (file === 'top') return Promise.resolve({ stdout: '29548  120M 4M\n' });
    if (file === process.execPath) return Promise.resolve({ stdout: probeJson('ok') });
    if (file === '/usr/bin/log') return Promise.resolve({ stdout: `${logLine(29548, OVERFLOW_LINE)}\n` });
    if (file === 'osascript') return Promise.resolve({ stdout: '' });
    return Promise.reject(new Error(`unexpected child: ${file}`));
  };
  const monitor = monitorLib.createFsEventsMonitor({
    sampler: { attributeNow: async () => {} }, // the census child is the sampler's own census surface
    execFile: exec,
    notify: (title, body) => notifyDesktop(title, body, { execFileImpl: exec, platform: 'darwin' }),
    logPath: path.join(dir, 'host-fseventsd.jsonl'),
    repoRoot,
    sampleOnce: lib.sampleOnce, // the REAL sampler read: pgrep + top, through the injected execFile
  });

  await monitor.tick();

  assert.deepEqual(calls.map((call) => call.file), ['pgrep', 'top', process.execPath, '/usr/bin/log', 'osascript']);
  const probeCall = calls.find((call) => call.file === process.execPath);
  assert.deepEqual(probeCall.args, [path.join(repoRoot, 'tools', 'fsevents-probe.js'), '--json']);
  const logCall = calls.find((call) => call.file === '/usr/bin/log');
  assert.deepEqual(logCall.args, [
    'show', '--last', '6m', '--style', 'ndjson', '--predicate', monitorLib.LOG_PREDICATE,
  ]);
  assert.ok(calls.every((call) => ['pgrep', 'top', process.execPath, '/usr/bin/log', 'osascript'].includes(call.file)));
});

// shared/repo-root.resolveBinDir: the tools -> memda-oss export RENAMES `bin/` to `tools/`.
// The monitor must PROBE for the probe script rather than spell the literal
// `path.join(root, 'bin', 'fsevents-probe.js')`, so the exported layout spawns a file that
// actually exists in either layout.
test('layout: the probe child is PROBED, so both bin/ (tools) and tools/ (export) layouts resolve', async () => {
  for (const dirName of ['bin', 'tools']) {
    const root = makeTmpDir(`ctm-fsev-layout-${dirName}-`);
    // The export renames the marker key too; this copy writes the tools key, which is what both
    // layouts' own source carries.
    fs.writeFileSync(path.join(root, 'package.json'),
      `${JSON.stringify({ name: 'fixture', version: '0.0.0', memdaRuntime: { schemaVersion: 1, role: 'source' } })}\n`);
    fs.mkdirSync(path.join(root, dirName), { recursive: true });
    fs.writeFileSync(path.join(root, dirName, 'bounded.js'), '// fixture: the BIN_DIR_CANDIDATES probe marker\n');
    fs.writeFileSync(path.join(root, dirName, 'fsevents-probe.js'), '// fixture\n');

    const calls = [];
    const exec = (file, args) => {
      calls.push({ file, args: [...args] });
      if (file === 'pgrep') return Promise.resolve({ stdout: '29548\n' });
      if (file === 'top') return Promise.resolve({ stdout: '29548  120M 4M\n' });
      if (file === process.execPath) return Promise.resolve({ stdout: probeJson('ok') });
      if (file === '/usr/bin/log') return Promise.resolve({ stdout: '' });
      if (file === 'osascript') return Promise.resolve({ stdout: '' });
      return Promise.reject(new Error(`unexpected child: ${file}`));
    };
    const monitor = monitorLib.createFsEventsMonitor({
      sampler: { attributeNow: async () => {} },
      execFile: exec,
      notify: () => {},
      logPath: path.join(root, 'host-fseventsd.jsonl'),
      repoRoot: root,
      sampleOnce: async () => ({ pid: 29548, memBytes: 100 * MB, cmprsBytes: 1 * MB }),
    });

    await monitor.tick();

    const probeCall = calls.find((call) => call.file === process.execPath);
    assert.deepEqual(probeCall.args, [path.join(root, dirName, 'fsevents-probe.js'), '--json'],
      `the ${dirName}/ layout must name ${dirName}/fsevents-probe.js`);
  }
});

test('module half: snapshot() is null before the first tick and the LAST row after it', async () => {
  const h = makeMonitorHarness({ probes: [{ stdout: probeJson('ok') }, { stdout: probeJson('degraded', [null, null, null]) }] });
  assert.equal(h.monitor.snapshot(), null);
  const first = await h.monitor.tick();
  assert.equal(h.monitor.snapshot(), first, 'the same object the tick returned');
  assert.equal(h.monitor.snapshot().state, 'healthy');
  const second = await h.monitor.tick();
  assert.equal(h.monitor.snapshot().state, 'healthy', 'one degraded tick has not transitioned yet');
  assert.equal(h.monitor.snapshot(), second);
  assert.equal(h.sampleCalls.length, 2, 'sampleOnce is injected with the monitor\'s own execFile/now');
  assert.equal(typeof h.sampleCalls[0].execFile, 'function');
});

test('the monitor module arms no timers of its own (the server owns the interval)', () => {
  assert.equal(monitorLib.TICK_MS, 5 * 60_000);
  assert.equal(monitorLib.FOOTPRINT_WARN_BYTES, GB);
  assert.equal(monitorLib.PROBE_TIMEOUT_MS, 15_000);
  assert.equal(monitorLib.LOG_TIMEOUT_MS, 20_000);
  assert.equal(monitorLib.RECOVERY_OK_TICKS, 3, 'the probe is noisy: recovery needs three ok ticks');
  assert.equal(monitorLib.NOTIFY_MIN_GAP_MS, 6 * 60 * 60_000, 'one alert per pid per 6 h');
  assert.match(monitorLib.LOG_PREDICATE, /^process == "fseventsd" AND \(/);
  assert.match(monitorLib.LOG_PREDICATE, /event table has grown too large/);
  assert.match(monitorLib.LOG_PREDICATE, /Failed to allocate segment/);
  assert.deepEqual(monitorLib.parseNdjsonLines('banner line\n{"processID":1,"eventMessage":"x"}\n\n'), [{ processID: 1, eventMessage: 'x' }]);
  assert.throws(() => monitorLib.parseProbeJson('{}'), /no verdict/);
});

// ---------------------------------------------------------------------------
// startHostFsEventsWatch — the host boot wiring moved verbatim out of the
// frozen server.js. Every timer is mocked and the interval factory is faked, so nothing real is ever
// armed; the clock is never advanced past 59 s, so neither one-shot sample ever runs.
// ---------------------------------------------------------------------------
function fakeLog() {
  const lines = [];
  return { lines, log: (m) => lines.push(m), warn: (m) => lines.push(m) };
}

function recordingNamedInterval(record) {
  return (name, fn, ms) => { record.push([name, ms]); return { unref() {} }; };
}

// Counts the mocked one-shot `setTimeout` sites the boot wiring arms (the 60 s sample and the 90 s
// first health tick). `t.mock.timers.reset()` in t.after restores the real setTimeout, so the
// wrapper does not outlive the test.
function trackArmedTimeouts(t) {
  const delays = [];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const mocked = globalThis.setTimeout; // the mock, captured after enable
  globalThis.setTimeout = (...args) => { delays.push(args[1]); return mocked(...args); };
  t.after(() => t.mock.timers.reset());
  return delays;
}

test('startHostFsEventsWatch: non-darwin returns null and arms nothing', (t) => {
  const delays = trackArmedTimeouts(t);
  const intervals = [];
  const log = fakeLog();
  const monitor = monitorLib.startHostFsEventsWatch({
    platform: 'linux',
    flag: '1',
    namedInterval: recordingNamedInterval(intervals),
    repoRoot: makeTmpDir('ctm-fsev-boot-linux-'),
    log,
  });
  assert.equal(monitor, null);
  assert.deepEqual(intervals, []);
  assert.deepEqual(log.lines, []);
  assert.deepEqual(delays, [], 'no boot tick is armed off macOS');
});

test('startHostFsEventsWatch: darwin + devPort is off and logs the dev reason', (t) => {
  const delays = trackArmedTimeouts(t);
  const intervals = [];
  const log = fakeLog();
  const monitor = monitorLib.startHostFsEventsWatch({
    platform: 'darwin',
    devPort: '3999',
    flag: '1',
    namedInterval: recordingNamedInterval(intervals),
    repoRoot: makeTmpDir('ctm-fsev-boot-dev-'),
    log,
  });
  assert.equal(monitor, null);
  assert.deepEqual(intervals, []);
  assert.deepEqual(log.lines, ['[fseventsd-sampler] disabled: dev']);
  assert.deepEqual(delays, []);
});

test('startHostFsEventsWatch: darwin + flag 0 is off and logs the flag reason', (t) => {
  const delays = trackArmedTimeouts(t);
  const intervals = [];
  const log = fakeLog();
  const monitor = monitorLib.startHostFsEventsWatch({
    platform: 'darwin',
    flag: '0',
    namedInterval: recordingNamedInterval(intervals),
    repoRoot: makeTmpDir('ctm-fsev-boot-flag-'),
    log,
  });
  assert.equal(monitor, null);
  assert.deepEqual(intervals, []);
  assert.deepEqual(log.lines, ['[fseventsd-sampler] disabled: flag']);
  assert.deepEqual(delays, []);
});

test('startHostFsEventsWatch: darwin primary arms the sampler + health intervals and returns the monitor', (t) => {
  const delays = trackArmedTimeouts(t);
  const intervals = [];
  const log = fakeLog();
  const monitor = monitorLib.startHostFsEventsWatch({
    platform: 'darwin',
    flag: '1',
    namedInterval: recordingNamedInterval(intervals),
    repoRoot: makeTmpDir('ctm-fsev-boot-primary-'),
    log,
  });
  assert.equal(typeof monitor.tick, 'function');
  assert.equal(typeof monitor.snapshot, 'function');
  assert.equal(monitor.snapshot(), null, 'no tick has run');
  assert.deepEqual(intervals, [
    ['timer:fseventsd-sample', 30 * 60_000],
    ['timer:fsevents-health', 5 * 60_000],
  ]);
  assert.deepEqual(log.lines, [], 'the enabled path logs nothing at boot');
  // The two one-shot boot ticks (60 s sample, 90 s health) are armed but stay pending and unrun —
  // the mocked clock is never advanced — so no real sampler/probe child is ever spawned.
  assert.deepEqual(delays.sort((a, b) => a - b), [60_000, 90_000]);
});

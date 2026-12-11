'use strict';
const assert = require('assert');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ch = require('../lib/connection-health');
// --- the tunnel egress ledger.
// Folded into this file from tests/tunnel-egress-ledger.test.js per the test-file-count
// house rule (new tests go into existing files). The ledger core is fully
// dependency-injected — no real timers, no live tunnel; fs injections write to a
// per-test tmpdir. The boot load is async (ledger.ready), so tests that assert loaded
// state await `ready` first. ---------------------------------------------------------------

const {
  createTunnelEgressLedger,
  majorityHostSeen,
  routeClass,
  formatTunnelBytes,
  TUNNEL_BANDWIDTH_QUOTA_BYTES,
  LEDGER_FLUSH_MS,
  LEDGER_RETENTION_HOURS,
  WITNESS_MAX,
  WS_SAMPLE_MS,
} = require('../lib/tunnel-egress-ledger');
const HOUR_MS = 3600_000;
// 2026-10-12T00:00:00Z — a stable hour boundary so hour keys are predictable.
const BASE_MS = Date.UTC(2026, 9, 12, 0, 0, 0);
function fakeReqRes({ url = '/m/', startBytes = 0, host = 'abc123-3456.usw2.devtunnels.ms' } = {}) {
  const req = new EventEmitter();
  req.url = url;
  req.headers = { host };
  req.socket = { bytesWritten: startBytes };
  const res = new EventEmitter();
  return { req, res };
}
function fakeWs({ startBytes = 0 } = {}) {
  const ws = new EventEmitter();
  ws._socket = { bytesWritten: startBytes };
  return ws;
}
// A manual interval harness: every setIntervalFn call is recorded and tickable on demand.
function fakeTimers() {
  const timers = [];
  const cleared = new Set();
  const setIntervalFn = (fn, ms) => {
    const handle = { fn, ms, unref() { this.unrefd = true; } };
    timers.push(handle);
    return handle;
  };
  const clearIntervalFn = (handle) => cleared.add(handle);
  const tickAll = () => { for (const t of timers) t.fn(); };
  const tick = (index) => timers[index].fn();
  return { timers, cleared, setIntervalFn, clearIntervalFn, tickAll, tick };
}
// --- the per-boot header witness ---------
//
// "What does Dev Tunnels actually deliver?" was unanswerable: the deployed tunnel rewrites
// Host to localhost:<port> and names itself only in x-forwarded-host, and nothing recorded
// that. The first WITNESS_MAX tracked requests of each boot are now kept as
// `{ at, kind, hostSeen, xfh, proto, cls }` — the CLASS of the arriving Host, never its
// value — and `snapshot().host_header_observed` is their majority class.

function witnessLedger(options = {}) {
  const timers = fakeTimers();
  const ledger = createTunnelEgressLedger({
    filePath: null,
    now: () => BASE_MS,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
    ...options,
  });
  return { ledger, timers };
}
function tunnelShapedHttp(ledger, url, classification, extraHeaders = {}) {
  const { req, res } = fakeReqRes({ url });
  Object.assign(req.headers, extraHeaders);
  ledger.trackHttp(req, res, classification);
  res.emit('finish'); // counters land on finish/close; the witness is recorded at track time
  return { req, res };
}
// --- the vendor meter, the vendor quota window, the pace projection, and the
// reconciliation of Microsoft's own number against this ledger. Pure + injected:
// no CLI, no timers, no filesystem. --------------------------------------------------------------

const {
  ACCOUNT_QUOTA_BYTES,
  QUOTA_WINDOW_FALLBACK_MS,
  parseDevtunnelShow,
  quotaWindow,
  quotaPace,
} = require('../lib/devtunnel-edge-limit');
// A synthetic `devtunnel show -j` sample, including the
// human-rate strings the parser must skip over.
const EXAMPLE_SHOW_JSON = '{"tunnel":{"tunnelId":"ctm-0a1b2c3d4e5f.usw2","hostConnections":1,'
  + '"clientConnections":0,"labels":[],"tunnelExpiration":"30 days","description":"",'
  + '"currentUploadRate":"0 MB/s (limit: 0 MB/s)","currentDownloadRate":"0 MB/s (limit: 0 MB/s)",'
  + '"uploadTotal":"12 MB","downloadTotal":"345 MB","ports":[{"portNumber":3456,"protocol":"http",'
  + '"portUri":"https://a-3456.usw2.devtunnels.ms/","status":"0 client connections"}],"accessControl":[]}}';
test('hours older than 35 days are dropped on load and on flush', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-egress-'));
  const filePath = path.join(dir, 'egress-ledger.json');
  const nowMs = BASE_MS;
  const oldKey = new Date(nowMs - (LEDGER_RETENTION_HOURS + 2) * HOUR_MS).toISOString().slice(0, 13);
  const freshKey = new Date(nowMs - 24 * HOUR_MS).toISOString().slice(0, 13);
  fs.writeFileSync(filePath, `${JSON.stringify({
    version: 1,
    hours: {
      [oldKey]: { static: [111, 1] },
      [freshKey]: { static: [222, 2] },
    },
  })}\n`);
  const timers = fakeTimers();
  const warns = [];
  const ledger = createTunnelEgressLedger({
    filePath,
    now: () => nowMs,
    writeFile: async (file, body) => fs.writeFileSync(file, body),
    rename: async (from, to) => fs.renameSync(from, to),
    mkdir: async (target) => fs.mkdirSync(target, { recursive: true }),
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
    warn: (message) => warns.push(message),
  });
  await ledger.ready; // the load prunes the 37-day-old hour before we assert on it
  const snap = ledger.snapshot({});
  assert.equal(snap.period_bytes, 222, 'the 37-day-old hour was dropped on load');
  assert.equal(snap.by_class.static.requests, 2);
  // Loading alone is not "new data" (dirty stays false): a clean flush is a no-op and
  // must NOT rewrite the file.
  await ledger.flush();
  const loadedRaw = fs.readFileSync(filePath, 'utf8');
  assert.ok(loadedRaw.includes(oldKey), 'a clean flush leaves the file untouched');
  // New traffic arms dirty; the flush then persists the pruned hours.
  const { req, res } = fakeReqRes({ url: '/m/', startBytes: 0 });
  ledger.trackHttp(req, res);
  req.socket.bytesWritten = 10;
  res.emit('finish');
  await ledger.flush();
  const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.deepEqual(Object.keys(onDisk.hours), [freshKey, new Date(nowMs).toISOString().slice(0, 13)],
    'flush drops the old hour (the new request lands in its own current-hour bucket)');
  assert.equal(warns.length, 0, 'a valid ledger with an old hour is not a corruption');
  ledger.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});
test('a corrupt ledger file yields an empty ledger plus exactly one warn', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-egress-'));
  const filePath = path.join(dir, 'egress-ledger.json');
  fs.writeFileSync(filePath, '{not json at all');
  const timers = fakeTimers();
  const warns = [];
  const ledger = createTunnelEgressLedger({
    filePath,
    now: () => BASE_MS,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
    warn: (message) => warns.push(message),
  });
  await ledger.ready; // the discard + warn happen when the load resolves, not at construction
  const snap = ledger.snapshot({});
  assert.equal(snap.period_bytes, 0);
  assert.equal(snap.period_requests, 0);
  assert.deepEqual(snap.by_class, {});
  assert.equal(warns.length, 1);
  assert.match(warns[0], /corrupt egress ledger/);
  ledger.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});
test('a missing ledger file is an empty ledger with no warn', async () => {
  const timers = fakeTimers();
  const warns = [];
  const ledger = createTunnelEgressLedger({
    filePath: '/nonexistent/ctm-test-egress/egress-ledger.json',
    now: () => BASE_MS,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
    warn: (message) => warns.push(message),
  });
  await ledger.ready; // first boot: readFile rejects inside the load, silently
  assert.deepEqual(ledger.snapshot({}).by_class, {});
  assert.equal(warns.length, 0);
  ledger.stop();
});
test('counts recorded before the async boot load completes are merged, not lost', async () => {
  // The load is async and traffic may land before it resolves: those counts must be
  // ADDED to the persisted counts in the same hour bucket, never overwritten.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-egress-'));
  const filePath = path.join(dir, 'egress-ledger.json');
  const hourKey = new Date(BASE_MS).toISOString().slice(0, 13);
  fs.writeFileSync(filePath, `${JSON.stringify({
    version: 1,
    hours: { [hourKey]: { static: [1000, 2] } },
  })}\n`);
  const timers = fakeTimers();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const ledger = createTunnelEgressLedger({
    filePath,
    now: () => BASE_MS,
    readFile: async (file, enc) => { await gate; return fs.readFileSync(file, enc); },
    writeFile: async (file, body) => fs.writeFileSync(file, body),
    rename: async (from, to) => fs.renameSync(from, to),
    mkdir: async (target) => fs.mkdirSync(target, { recursive: true }),
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });
  const { req, res } = fakeReqRes({ url: '/js/app.js', startBytes: 0 });
  ledger.trackHttp(req, res); // recorded BEFORE the load resolves
  req.socket.bytesWritten = 500;
  res.emit('finish');
  const preLoad = ledger.snapshot({});
  assert.equal(preLoad.by_class.static.bytes, 500, 'pre-load traffic is already in memory');
  release(); // now the file's hours (1000 bytes / 2 requests) merge in
  await ledger.ready;
  const merged = ledger.snapshot({});
  assert.equal(merged.by_class.static.bytes, 1500, '500 live + 1000 persisted = 1500, summed');
  assert.equal(merged.by_class.static.requests, 3, '1 live + 2 persisted = 3, summed');
  assert.equal(merged.period_bytes, 1500);
  // And a flush after the merge persists the SUM (not the pre-load-only counts).
  await ledger.flush();
  const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.deepEqual(onDisk.hours, { [hourKey]: { static: [1500, 3] } });
  ledger.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});
test('flush coalesces: two concurrent flushes resolve with one write in flight', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-egress-'));
  const filePath = path.join(dir, 'egress-ledger.json');
  const timers = fakeTimers();
  let writes = 0;
  let resolveFirst;
  const gate = new Promise((resolve) => { resolveFirst = resolve; });
  const ledger = createTunnelEgressLedger({
    filePath,
    now: () => BASE_MS,
    writeFile: async (file, body) => {
      writes += 1;
      if (writes === 1) await gate; // hold the first write until both flushes are in flight
      fs.writeFileSync(file, body);
    },
    rename: async (from, to) => fs.renameSync(from, to),
    mkdir: async (target) => fs.mkdirSync(target, { recursive: true }),
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });
  const { req, res } = fakeReqRes({ url: '/m/', startBytes: 0 });
  ledger.trackHttp(req, res);
  req.socket.bytesWritten = 100;
  res.emit('finish');
  await ledger.ready; // the load resolves first; a flush always awaits it anyway
  const first = ledger.flush();
  const second = ledger.flush();
  await new Promise((resolve) => setImmediate(resolve)); // let the in-flight write reach writeFile
  assert.equal(writes, 1, 'both flushes share ONE in-flight write');
  resolveFirst();
  await Promise.all([first, second]);
  assert.equal(writes, 1, 'no second write was started');
  assert.ok(fs.existsSync(filePath));
  ledger.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});
test('a failed flush reports once per distinct message, never throws, and does not wedge', async () => {
  const timers = fakeTimers();
  const warns = [];
  let mkdirCalls = 0;
  const ledger = createTunnelEgressLedger({
    filePath: '/nonexistent/ctm-test-egress/egress-ledger.json',
    now: () => BASE_MS,
    writeFile: async () => { throw new Error('disk on fire'); },
    rename: async () => { throw new Error('disk on fire'); },
    mkdir: async () => { mkdirCalls += 1; throw new Error('disk on fire'); },
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
    warn: (message) => warns.push(message),
  });
  const { req, res } = fakeReqRes({ url: '/m/' });
  ledger.trackHttp(req, res);
  req.socket.bytesWritten = 42;
  res.emit('finish');
  await ledger.flush(); // must not throw
  await ledger.flush(); // dirty re-armed -> retries, but the message is the same distinct one
  assert.equal(mkdirCalls, 2, 'the failed write was retried (dirty re-armed)');
  assert.equal(warns.length, 1, 'one distinct message -> one warn');
  assert.match(warns[0], /disk on fire/);
  const snap = ledger.snapshot({});
  assert.equal(snap.period_bytes, 42, 'in-memory truth survives a failed flush');
  ledger.stop();
});
test('snapshot sums only hours at/after sinceMs', () => {
  const timers = fakeTimers();
  let clock = BASE_MS - 26 * HOUR_MS;
  const ledger = createTunnelEgressLedger({
    filePath: null,
    now: () => clock,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });
  const yesterday = fakeReqRes({ url: '/js/app.js' });
  ledger.trackHttp(yesterday.req, yesterday.res);
  yesterday.req.socket.bytesWritten = 1000;
  yesterday.res.emit('finish');
  clock = BASE_MS; // next request lands in a later hour bucket
  const today = fakeReqRes({ url: '/api/phone/health' });
  ledger.trackHttp(today.req, today.res);
  today.req.socket.bytesWritten = 300;
  today.res.emit('finish');
  const all = ledger.snapshot({});
  assert.equal(all.period_bytes, 1300);
  assert.equal(all.period_requests, 2);
  const month = ledger.snapshot({ sinceMs: BASE_MS - 24 * HOUR_MS });
  assert.equal(month.period_bytes, 300, 'only the hour at/after sinceMs counts');
  assert.equal(month.period_requests, 1);
  assert.deepEqual(Object.keys(month.by_class), ['api:phone']);
  assert.equal(month.period_start, `${new Date(BASE_MS).toISOString().slice(0, 13)}:00:00.000Z`);
  assert.equal(month.quota_bytes, 5368709120);
  const nothing = ledger.snapshot({ sinceMs: BASE_MS + HOUR_MS });
  assert.equal(nothing.period_bytes, 0);
  assert.equal(nothing.period_start, '', 'no matching hours -> empty period_start');
  ledger.stop();
});
test('the flush interval fires at most every LEDGER_FLUSH_MS while there are changes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-egress-'));
  const filePath = path.join(dir, 'egress-ledger.json');
  const timers = fakeTimers();
  let writes = 0;
  const ledger = createTunnelEgressLedger({
    filePath,
    now: () => BASE_MS,
    writeFile: async (file, body) => { writes += 1; fs.writeFileSync(file, body); },
    rename: async (from, to) => fs.renameSync(from, to),
    mkdir: async (target) => fs.mkdirSync(target, { recursive: true }),
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });
  const { req, res } = fakeReqRes({ url: '/m/' });
  ledger.trackHttp(req, res);
  req.socket.bytesWritten = 64;
  res.emit('finish');
  await ledger.ready; // the load resolves first; a flush always awaits it anyway
  timers.tickAll(); // the periodic flush tick
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(writes, 1, 'the interval tick flushed once');
  timers.tickAll();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(writes, 1, 'a clean tick with nothing new is a no-op (dirty flag)');
  const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const hourKey = new Date(BASE_MS).toISOString().slice(0, 13);
  assert.deepEqual(onDisk.hours, { [hourKey]: { 'm-html': [64, 1] } });
  ledger.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});
test('an idle interval never writes: a flush with no new data does no fs work', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-egress-'));
  const filePath = path.join(dir, 'egress-ledger.json');
  const timers = fakeTimers();
  const calls = [];
  const ledger = createTunnelEgressLedger({
    filePath,
    now: () => BASE_MS,
    mkdir: async (target) => { calls.push('mkdir'); fs.mkdirSync(target, { recursive: true }); },
    writeFile: async (file, body) => { calls.push('write'); fs.writeFileSync(file, body); },
    rename: async (from, to) => { calls.push('rename'); fs.renameSync(from, to); },
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });
  // Fresh ledger, nothing tracked -> every interval tick AND an explicit flush are no-ops.
  for (let i = 0; i < 5; i++) timers.tickAll();
  await ledger.flush();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [], 'no mkdir, no write, no rename');
  assert.equal(fs.existsSync(filePath), false, 'no ledger file was created');
  // The explicit clean flush resolves without starting anything async.
  const before = process.getActiveResourcesInfo ? process.getActiveResourcesInfo().length : -1;
  await ledger.flush();
  assert.equal(before, process.getActiveResourcesInfo ? process.getActiveResourcesInfo().length : -1,
    'a clean flush starts no new work');
  ledger.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});
test('a failed write re-arms dirty and retries on the next flush', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-egress-'));
  const filePath = path.join(dir, 'egress-ledger.json');
  const timers = fakeTimers();
  const warns = [];
  let attempts = 0;
  const ledger = createTunnelEgressLedger({
    filePath,
    now: () => BASE_MS,
    mkdir: async (target) => fs.mkdirSync(target, { recursive: true }),
    writeFile: async (file, body) => {
      attempts += 1;
      if (attempts === 1) throw new Error('ephemeral write failure');
      fs.writeFileSync(file, body);
    },
    rename: async (from, to) => fs.renameSync(from, to),
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
    warn: (message) => warns.push(message),
  });
  const { req, res } = fakeReqRes({ url: '/m/' });
  ledger.trackHttp(req, res);
  req.socket.bytesWritten = 128;
  res.emit('finish');
  await ledger.flush(); // fails
  assert.equal(attempts, 1);
  assert.equal(warns.length, 1, 'the failure was REPORTed once');
  assert.equal(fs.existsSync(filePath), false, 'nothing landed');
  // No new data between the two flushes — the RETRY must still happen because the
  // failed write re-armed the dirty flag.
  await ledger.flush();
  assert.equal(attempts, 2, 'the next flush retried without new traffic');
  assert.equal(warns.length, 1, 'the retry succeeded: no second warn');
  const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const hourKey = new Date(BASE_MS).toISOString().slice(0, 13);
  assert.deepEqual(onDisk.hours, { [hourKey]: { 'm-html': [128, 1] } }, 'the retried write landed');
  // And a flush after the successful write is a no-op again.
  const before = attempts;
  await ledger.flush();
  assert.equal(attempts, before, 'success cleared dirty — no further writes');
  ledger.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});
test('the write is atomic: body goes to a pid-suffixed tmp file, then rename over filePath', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-egress-'));
  const filePath = path.join(dir, 'egress-ledger.json');
  const timers = fakeTimers();
  const writePaths = [];
  const renames = [];
  const ledger = createTunnelEgressLedger({
    filePath,
    now: () => BASE_MS,
    mkdir: async (target) => fs.mkdirSync(target, { recursive: true }),
    writeFile: async (file, body) => { writePaths.push(file); fs.writeFileSync(file, body); },
    rename: async (from, to) => { renames.push({ from, to }); fs.renameSync(from, to); },
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });
  const { req, res } = fakeReqRes({ url: '/js/app.js', startBytes: 0 });
  ledger.trackHttp(req, res);
  req.socket.bytesWritten = 2048;
  res.emit('finish');
  await ledger.flush();
  const tmpPath = `${filePath}.tmp-${process.pid}`;
  assert.deepEqual(writePaths, [tmpPath], 'writeFile targets the tmp path only');
  assert.deepEqual(renames, [{ from: tmpPath, to: filePath }], 'rename swaps the tmp file over the ledger');
  assert.equal(fs.existsSync(tmpPath), false, 'the tmp file is gone');
  assert.equal(fs.existsSync(filePath), true);
  const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const hourKey = new Date(BASE_MS).toISOString().slice(0, 13);
  assert.deepEqual(onDisk.hours, { [hourKey]: { static: [2048, 1] } });
  ledger.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});
test('stop clears the timers and does not flush synchronously', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-egress-'));
  const filePath = path.join(dir, 'egress-ledger.json');
  const timers = fakeTimers();
  let writes = 0;
  const ledger = createTunnelEgressLedger({
    filePath,
    now: () => BASE_MS,
    writeFile: async (file, body) => { writes += 1; fs.writeFileSync(file, body); },
    mkdir: async (target) => fs.mkdirSync(target, { recursive: true }),
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });
  const { req, res } = fakeReqRes({ url: '/m/' });
  ledger.trackHttp(req, res);
  req.socket.bytesWritten = 32;
  res.emit('finish');
  ledger.stop();
  assert.equal(timers.cleared.has(timers.timers[0]), true, 'stop cleared the flush interval');
  assert.equal(writes, 0, 'stop does NOT flush synchronously (keep it simple)');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(writes, 0, 'nothing async started either');
  fs.rmSync(dir, { recursive: true, force: true });
});
test('the witness records the first 16 tracked requests and skips the 17th', () => {
  const { ledger } = witnessLedger();
  for (let i = 0; i < WITNESS_MAX; i += 1) {
    tunnelShapedHttp(ledger, `/api/sessions/${i}`, { kind: 'tunnel', hostSeen: 'loopback' }, {
      'x-forwarded-host': 'a-3456.usw2.devtunnels.ms',
      'x-forwarded-proto': 'https',
    });
  }
  assert.equal(WITNESS_MAX, 16, 'the cap is a fixed constant');
  assert.equal(ledger.snapshot({}).witness.length, WITNESS_MAX);
  // The 17th is counted, but not witnessed — so it cannot move the observed majority.
  tunnelShapedHttp(ledger, '/api/late', { kind: 'tunnel', hostSeen: 'public' });
  const snap = ledger.snapshot({});
  assert.equal(snap.witness.length, WITNESS_MAX, 'the 17th request is counted, not witnessed');
  assert.equal(snap.host_header_observed, 'loopback');
  assert.equal(snap.by_class['api:late'].requests, 1, 'counters are unaffected by the witness cap');
  assert.equal(snap.by_class['api:sessions'].requests, WITNESS_MAX);
  // Every witness entry is exactly the six design fields — no raw Host value can hide here.
  for (const entry of snap.witness) {
    assert.deepEqual(Object.keys(entry).sort(), ['at', 'cls', 'hostSeen', 'kind', 'proto', 'xfh']);
    assert.equal(entry.at, new Date(BASE_MS).toISOString());
    assert.equal(entry.xfh, true);
    assert.equal(entry.proto, 'https');
    assert.equal(entry.cls, 'api:sessions');
  }
  // The snapshot hands out copies: mutating it cannot corrupt the ledger.
  snap.witness[0].kind = 'local';
  assert.equal(ledger.snapshot({}).witness[0].kind, 'tunnel');
  ledger.stop();
});
test('host_header_observed is the majority class, "none" when empty and "other" on a tie', () => {
  assert.equal(majorityHostSeen([]), 'none');
  assert.equal(majorityHostSeen(undefined), 'none');
  assert.equal(majorityHostSeen([{ hostSeen: 'loopback' }, { hostSeen: 'loopback' }, { hostSeen: 'public' }]), 'loopback');
  assert.equal(majorityHostSeen([{ hostSeen: 'public' }, { hostSeen: 'public' }, { hostSeen: 'loopback' }]), 'public');
  assert.equal(majorityHostSeen([{ hostSeen: 'other' }, { hostSeen: 'other' }]), 'other');
  // A 1-1-1 tie has no majority: 'other', never a coin flip between the two tunnel shapes.
  assert.equal(majorityHostSeen([{ hostSeen: 'loopback' }, { hostSeen: 'public' }, { hostSeen: 'other' }]), 'other');
  // Junk rows cannot flip the answer.
  assert.equal(majorityHostSeen([{ hostSeen: 'loopback' }, {}, null, { hostSeen: 'nonsense' }]), 'loopback');

  const { ledger } = witnessLedger();
  assert.equal(ledger.snapshot({}).host_header_observed, 'none', 'a boot that tracked nothing');
  tunnelShapedHttp(ledger, '/m/', { kind: 'forwarded', hostSeen: 'loopback' });
  tunnelShapedHttp(ledger, '/m/', { kind: 'forwarded', hostSeen: 'loopback' });
  tunnelShapedHttp(ledger, '/m/', { kind: 'tunnel', hostSeen: 'public' });
  const snap = ledger.snapshot({});
  assert.equal(snap.host_header_observed, 'loopback');
  assert.deepEqual(snap.by_class, { 'fwd:m-html': { bytes: 0, requests: 2 }, 'm-html': { bytes: 0, requests: 1 } });
  ledger.stop();
});
test('the flushed file carries the witness beside hours, and a reload ignores it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-egress-witness-'));
  const filePath = path.join(dir, 'egress-ledger.json');
  const timers = fakeTimers();
  const ledger = createTunnelEgressLedger({
    filePath,
    now: () => BASE_MS,
    mkdir: async (target) => fs.mkdirSync(target, { recursive: true }),
    writeFile: async (file, body) => fs.writeFileSync(file, body),
    rename: async (from, to) => fs.renameSync(from, to),
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });
  tunnelShapedHttp(ledger, '/js/app.js', { kind: 'tunnel', hostSeen: 'loopback' }, {
    'x-forwarded-host': 'a-3456.usw2.devtunnels.ms', 'x-forwarded-proto': 'https',
  });
  await ledger.flush();
  const onDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(onDisk.version, 1);
  assert.equal(onDisk.witness.length, 1, '`witness` is written beside `hours`');
  assert.deepEqual(onDisk.witness[0], {
    at: new Date(BASE_MS).toISOString(),
    kind: 'tunnel',
    hostSeen: 'loopback',
    xfh: true,
    proto: 'https',
    cls: 'static',
  });
  assert.deepEqual(Object.keys(onDisk.hours), [new Date(BASE_MS).toISOString().slice(0, 13)]);
  assert.equal(JSON.stringify(onDisk).includes('a-3456.usw2.devtunnels.ms'), false,
    'the raw Host value is never persisted — only its class');

  // The witness is PER BOOT: a new boot ignores the file's copy and starts empty even though
  // the hours (and their counters) load normally.
  const reloaded = createTunnelEgressLedger({
    filePath,
    now: () => BASE_MS + 1000,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });
  await reloaded.ready;
  const reloadedSnap = reloaded.snapshot({});
  assert.deepEqual(reloadedSnap.witness, []);
  assert.equal(reloadedSnap.host_header_observed, 'none');
  assert.equal(reloadedSnap.period_requests, 1, 'the hours still load');
  ledger.stop();
  reloaded.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});
test('a legacy ledger file with no witness field loads clean', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-egress-legacy-'));
  const filePath = path.join(dir, 'egress-ledger.json');
  const hourKey = new Date(BASE_MS).toISOString().slice(0, 13);
  fs.writeFileSync(filePath, `${JSON.stringify({ version: 1, hours: { [hourKey]: { static: [4096, 3] } } })}\n`);
  const timers = fakeTimers();
  const warns = [];
  const ledger = createTunnelEgressLedger({
    filePath,
    now: () => BASE_MS,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
    warn: (message) => warns.push(message),
  });
  await ledger.ready;
  const snap = ledger.snapshot({});
  assert.deepEqual(warns, [], 'a file without `witness` is not a corruption');
  assert.equal(snap.period_requests, 3);
  assert.deepEqual(snap.witness, []);
  assert.equal(snap.host_header_observed, 'none');
  ledger.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});
test('self-probe, fwd: prefix and the ws classes follow the classification', () => {
  const { ledger } = witnessLedger();
  // CTM's own probe keeps its own class whatever transport carried it.
  tunnelShapedHttp(ledger, '/m/manifest.json', { kind: 'forwarded', hostSeen: 'loopback' }, { 'x-ctm-self-probe': '1' });
  // A forwarded-shaped request that is not a managed tunnel is visibly distinct.
  tunnelShapedHttp(ledger, '/m/manifest.json', { kind: 'forwarded', hostSeen: 'loopback' });
  // A direct managed-tunnel Host keeps the unprefixed class.
  tunnelShapedHttp(ledger, '/m/manifest.json', { kind: 'tunnel', hostSeen: 'public' });
  // Older callers (no classification) mean "tunnel", exactly as before.
  tunnelShapedHttp(ledger, '/m/manifest.json', undefined);
  ledger.trackWs(fakeWs(), { headers: { host: 'localhost:3456' } }, { kind: 'tunnel', hostSeen: 'loopback' });
  ledger.trackWs(fakeWs(), { headers: { host: 'localhost:3456' } }, { kind: 'forwarded', hostSeen: 'loopback' });
  const snap = ledger.snapshot({});
  assert.deepEqual(snap.by_class, {
    'self-probe': { bytes: 0, requests: 1 },
    'fwd:static': { bytes: 0, requests: 1 },
    static: { bytes: 0, requests: 2 },
    ws: { bytes: 0, requests: 1 },
    'fwd:ws': { bytes: 0, requests: 1 },
  });
  assert.equal('fwd:self-probe' in snap.by_class, false, 'the probe class is never prefixed');
  // The witness mirrors the same classification truth.
  assert.deepEqual(snap.witness.map((entry) => [entry.kind, entry.cls]), [
    ['forwarded', 'self-probe'],
    ['forwarded', 'fwd:static'],
    ['tunnel', 'static'],
    ['tunnel', 'static'],
    ['tunnel', 'ws'],
    ['forwarded', 'fwd:ws'],
  ]);
  ledger.stop();
});
// Display: both surfaces consume the ONE payload server.js builds, so the wording lives in
// lib/phone-access-health.js and setup.js renders the server-built string. The natural home for
// the full phone/desktop parity test is tests/phone-access-health.test.js, which is outside this
// change's file list — these cases cover the lib side here and assert the client carries no copy.
test('display: the tunnel section carries the Host-mode advisory only on a loopback witness', () => {
  const { buildPhoneAccessHealth, TUNNEL_HOST_HEADER_NOTE } = require('../lib/phone-access-health');
  const healthFor = (connection) => buildPhoneAccessHealth({
    auth: {
      authenticated: true,
      isLoopback: false,
      deviceId: 'device-1',
      source: 'device-token',
      scopes: ['read'],
      stepUpFresh: true,
      credentialOrigins: ['https://ctm.example.test'],
      originRegistered: true,
    },
    remote: {
      ok: true,
      configured: true,
      connected: false,
      relay: { connected: false, status: 'local_ready', mobile_url: '' },
      capabilities: {},
      connection_health: {
        methods: [],
        recommended_origin: '', // nothing pairable: the advisory must not change the verdict
        tunnel_block: null,
        tunnel_account_usage: null,
        ...connection,
      },
    },
    push: { settings: { enabled: true }, subscriptions: [] },
    origin: 'https://ctm.example.test',
  });
  const mismatch = healthFor({
    tunnel_egress: { period_bytes: 0, period_requests: 1, quota_bytes: TUNNEL_BANDWIDTH_QUOTA_BYTES, host_header_observed: 'loopback', witness: [] },
    tunnel_host_header_mismatch: true,
    tunnel_host_header_note: TUNNEL_HOST_HEADER_NOTE,
  });
  const section = mismatch.sections.find((s) => s.id === 'tunnel_quota');
  assert.ok(section, 'the tunnel section is rendered');
  assert.ok(section.detail.endsWith(TUNNEL_HOST_HEADER_NOTE), section.detail);
  assert.equal(section.message, section.detail, 'phone renderer shows the same string');
  assert.equal(section.meta.tunnel_host_header_mismatch, true);
  assert.equal(section.meta.host_header_observed, 'loopback');
  assert.equal(mismatch.tunnel_host_header_mismatch, true, 'hoisted for clients that do not walk sections');

  // The advisory is ADVISORY: the same bytes with a public Host observe nothing and the
  // section's level/state are untouched (it never blocks pairing).
  const clean = healthFor({
    tunnel_egress: { period_bytes: 0, period_requests: 1, quota_bytes: TUNNEL_BANDWIDTH_QUOTA_BYTES, host_header_observed: 'public', witness: [] },
    tunnel_host_header_mismatch: false,
  });
  const cleanSection = clean.sections.find((s) => s.id === 'tunnel_quota');
  assert.equal(cleanSection.detail.includes(TUNNEL_HOST_HEADER_NOTE), false, cleanSection.detail);
  assert.equal(cleanSection.meta.tunnel_host_header_mismatch, false);
  assert.equal(cleanSection.meta.host_header_observed, 'public');
  assert.equal(clean.tunnel_host_header_mismatch, false);
  assert.equal(cleanSection.level, section.level, 'the line never changes the level');
  assert.equal(cleanSection.status, section.status);
});
test('display: setup.js renders the server-built note and keeps no second wording', () => {
  const { TUNNEL_HOST_HEADER_NOTE } = require('../lib/phone-access-health');
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'setup.js'), 'utf8');
  assert.ok(source.includes('function _renderTunnelHostHeaderLine(health)'), 'the desktop renders the note line');
  assert.ok(source.includes('health.tunnel_host_header_note'), 'the string comes from the payload');
  assert.ok(source.includes("'setup-ms-host-header'"), 'the line has its own element id');
  assert.equal(source.includes(TUNNEL_HOST_HEADER_NOTE), false, 'the wording is not duplicated client-side');
});
test('parseDevtunnelShow reads an example CLI meter with decimal MB (1e6)', () => {
  const at = Date.parse('2026-10-19T02:00:00Z');
  const meter = parseDevtunnelShow(EXAMPLE_SHOW_JSON, at);
  assert.deepEqual(meter, {
    download_bytes: 345000000, // "345 MB" — MB is 1e6, the CLI's own rounding
    upload_bytes: 12000000,    // "12 MB"
    checked_at: new Date(at).toISOString(),
  });
  // The CLI may print human lines before the JSON (parseDevtunnelLimits' tolerant slice).
  assert.deepEqual(parseDevtunnelShow(`Logged in as owner@example.com\n\n${EXAMPLE_SHOW_JSON}`, at), meter);
  // GB scales by 1e9, KB by 1e3, a bare number means bytes.
  assert.equal(parseDevtunnelShow('{"tunnel":{"downloadTotal":"1.5 GB","uploadTotal":"2 KB"}}', at).download_bytes, 1.5e9);
  assert.equal(parseDevtunnelShow('{"tunnel":{"downloadTotal":"2 KB","uploadTotal":"0 B"}}', at).download_bytes, 2e3);
  assert.equal(parseDevtunnelShow('{"tunnel":{"downloadTotal":"7","uploadTotal":"0 B"}}', at).download_bytes, 7);
  // Any parse failure is null — never a partial meter, never a throw.
  assert.equal(parseDevtunnelShow('garbage', at), null);
  assert.equal(parseDevtunnelShow('{"name":"Other"}', at), null, 'missing `tunnel`');
  assert.equal(parseDevtunnelShow('{"tunnel":{"downloadTotal":"n/a","uploadTotal":"0 B"}}', at), null);
  assert.equal(parseDevtunnelShow('{"tunnel":{"uploadTotal":"0 B"}}', at), null, 'missing downloadTotal');
  assert.equal(parseDevtunnelShow('', at), null);
  assert.equal(parseDevtunnelShow(null, at), null);
});
test('quotaWindow is [resets_at − 1 calendar month, resets_at) in UTC', () => {
  const now = Date.parse('2026-11-01T00:00:00Z');
  const window = quotaWindow({ resets_at: '2026-11-16T03:37:00.000Z' }, now);
  assert.equal(window.start_ms, Date.UTC(2026, 9, 16, 3, 37));
  assert.equal(window.end_ms, Date.UTC(2026, 10, 16, 3, 37));
  assert.equal(new Date(window.start_ms).toISOString(), '2026-10-16T03:37:00.000Z');
  // A January reset rolls back into the previous year (Date.UTC month −1 = December).
  const january = quotaWindow({ resets_at: '2026-01-16T03:37:00.000Z' }, now);
  assert.equal(new Date(january.start_ms).toISOString(), '2025-12-16T03:37:00.000Z');
  // No account meter at all → the trailing 30 days ending now (never a UTC month start).
  for (const account of [null, undefined, {}, { resets_at: '' }, { resets_at: 'not-a-date' }]) {
    const fallback = quotaWindow(account, now);
    assert.equal(fallback.end_ms, now, `end is now for ${JSON.stringify(account)}`);
    assert.equal(fallback.start_ms, now - QUOTA_WINDOW_FALLBACK_MS);
    assert.equal(QUOTA_WINDOW_FALLBACK_MS, 30 * 24 * 60 * 60_000);
  }
});
test('reconcile flags a vendor delta the ledger never counted', () => {
  const timers = fakeTimers();
  const T0 = Date.UTC(2026, 9, 12, 0, 0, 0);
  const ledger = createTunnelEgressLedger({
    filePath: null,
    now: () => T0,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });
  assert.equal(ledger.reconcile({ nowMs: T0 }), null, 'no samples → nothing to compare');
  ledger.recordVendorSample({ atMs: T0, downloadBytes: 0, uploadBytes: 0 });
  assert.equal(ledger.reconcile({ nowMs: T0 + 3 * HOUR_MS }), null, 'one sample → nothing to compare');
  ledger.recordVendorSample({ atMs: T0 + HOUR_MS, downloadBytes: 40e6, uploadBytes: 0 });
  assert.equal(ledger.reconcile({ nowMs: T0 + 2 * HOUR_MS }), null, 'a 1 h span proves nothing (min 2 h)');
  ledger.recordVendorSample({ atMs: T0 + 3 * HOUR_MS, downloadBytes: 300e6, uploadBytes: 0 });
  const flagged = ledger.reconcile({ nowMs: T0 + 3 * HOUR_MS });
  assert.equal(flagged.vendor_delta_bytes, 300e6, 'the meter moved 300 MB');
  assert.equal(flagged.ledger_bytes, 0, 'the ledger counted nothing');
  assert.equal(flagged.unaccounted_bytes, 300e6);
  assert.equal(flagged.ratio, 0);
  assert.equal(flagged.samples, 3);
  assert.equal(flagged.span_ms, 3 * HOUR_MS);
  assert.equal(flagged.flagged, true, '300 MB unaccounted > max(20 MiB, 25% of 300 MB)');
  // The snapshot exposes the same verdict as `tunnel_egress.reconcile` (the payload field the
  // connection-health section and the phone renderer read).
  assert.equal(ledger.snapshot({ nowMs: T0 + 3 * HOUR_MS }).reconcile.flagged, true);
  assert.equal(ledger.snapshot({ nowMs: T0 + 3 * HOUR_MS }).reconcile.unaccounted_bytes, 300e6);
  // Null before two samples, and a sample older than the window does not count.
  assert.equal(ledger.reconcile({ nowMs: T0 + 3 * HOUR_MS, windowMs: 90 * 60_000 }), null,
    'only samples inside the trailing window participate — one of them is not enough');
  ledger.stop();
});
test('a ledger that counted the traffic is not flagged', () => {
  const timers = fakeTimers();
  const T0 = Date.UTC(2026, 9, 12, 0, 0, 0);
  const ledger = createTunnelEgressLedger({
    filePath: null,
    now: () => T0,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });
  ledger.recordVendorSample({ atMs: T0, downloadBytes: 0, uploadBytes: 0 });
  ledger.recordVendorSample({ atMs: T0 + 3 * HOUR_MS, downloadBytes: 300e6, uploadBytes: 0 });
  // The ledger counted 250 MB of that 300 MB in the same window.
  const { req, res } = fakeReqRes({ url: '/m/app.js', startBytes: 0 });
  ledger.trackHttp(req, res);
  req.socket.bytesWritten = 250e6;
  res.emit('finish');
  const result = ledger.reconcile({ nowMs: T0 + 3 * HOUR_MS });
  assert.equal(result.vendor_delta_bytes, 300e6);
  assert.equal(result.ledger_bytes, 250e6);
  assert.equal(result.unaccounted_bytes, 50e6);
  assert.equal(result.flagged, false, '50 MB unaccounted < 25% of 300 MB');
  ledger.stop();
});
test('vendor samples round-trip through the ledger file and are pruned at retention', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-egress-vendor-'));
  const filePath = path.join(dir, 'egress-ledger.json');
  const T0 = Date.UTC(2026, 9, 12, 0, 0, 0);
  const timers = fakeTimers();
  let clock = T0;
  const ledger = createTunnelEgressLedger({
    filePath,
    now: () => clock,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  });
  await ledger.ready;
  const stored = ledger.recordVendorSample({ atMs: T0, downloadBytes: 1000, uploadBytes: 500 });
  assert.deepEqual(stored, { at: new Date(T0).toISOString(), download_bytes: 1000, upload_bytes: 500 });
  // Idempotent on the read's own timestamp — the same read recorded twice is one sample.
  assert.deepEqual(ledger.recordVendorSample({ atMs: T0, downloadBytes: 1000, uploadBytes: 500 }), stored);
  assert.equal(ledger.snapshot({}).vendor_samples, 1);
  await ledger.flush();
  ledger.stop();

  const reloaded = createTunnelEgressLedger({
    filePath,
    now: () => clock,
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => {},
  });
  await reloaded.ready;
  assert.equal(reloaded.snapshot({}).vendor_samples, 1, 'the sample survives a restart');
  assert.deepEqual(reloaded.reconcile({ nowMs: T0 }), null, 'still one sample → no verdict');
  reloaded.stop();

  // 36 days later the old sample is beyond the 35-day retention and can no longer reconcile.
  clock = T0 + 36 * 24 * HOUR_MS;
  const aged = createTunnelEgressLedger({
    filePath,
    now: () => clock,
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => {},
  });
  await aged.ready;
  aged.recordVendorSample({ atMs: clock, downloadBytes: 9e9, uploadBytes: 0 });
  assert.equal(aged.snapshot({}).vendor_samples, 1, 'the stale sample was pruned');
  assert.equal(aged.reconcile({ nowMs: clock }), null, 'one fresh sample is still not a verdict');
  aged.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});
test('quotaPace projects the window and only names an exhaustion date when over quota', () => {
  const start = Date.UTC(2026, 9, 16, 3, 37);     // 2026-10-16T03:37Z
  const end = Date.UTC(2026, 10, 16, 3, 37);      // 2026-11-16T03:37Z (31 days)
  const windowMs = end - start;
  const tenDays = Math.round(windowMs * (10 / 31));
  assert.equal(quotaPace({ usedBytes: 0, windowStartMs: start, windowEndMs: end, nowMs: start }).exhaust_at_ms, null,
    'no usage yet → nothing to project');
  // 60% after 10 of 31 days → well past the quota at this rate.
  const over = quotaPace({ usedBytes: 0.6 * ACCOUNT_QUOTA_BYTES, windowStartMs: start, windowEndMs: end, nowMs: start + tenDays });
  assert.ok(over.projected_bytes > ACCOUNT_QUOTA_BYTES, `${over.projected_bytes} > ${ACCOUNT_QUOTA_BYTES}`);
  assert.ok(over.exhaust_at_ms > start + tenDays && over.exhaust_at_ms <= end,
    `exhaust ${new Date(over.exhaust_at_ms).toISOString()} lands inside the window`);
  assert.equal(over.budget_bytes_per_day, Math.round(ACCOUNT_QUOTA_BYTES * 24 * 3600_000 / windowMs));
  // 20% after the same 10 days → on pace, no date, no line.
  const under = quotaPace({ usedBytes: 0.2 * ACCOUNT_QUOTA_BYTES, windowStartMs: start, windowEndMs: end, nowMs: start + tenDays });
  assert.ok(under.projected_bytes < ACCOUNT_QUOTA_BYTES);
  assert.equal(under.exhaust_at_ms, null);
  assert.equal(ACCOUNT_QUOTA_BYTES, 5 * 1024 ** 3);
  assert.equal(ACCOUNT_QUOTA_BYTES, TUNNEL_BANDWIDTH_QUOTA_BYTES, 'one quota constant, not two');
});
test('connection-health derives the pace from the account meter and the ledger window', () => {
  const start = Date.UTC(2026, 9, 16, 3, 37);
  const end = Date.UTC(2026, 10, 16, 3, 37);
  const tenDays = Math.round((end - start) * (10 / 31));
  const egress = { period_bytes: 0, last_24h_bytes: 500e6, quota_bytes: TUNNEL_BANDWIDTH_QUOTA_BYTES };
  const over = ch.tunnelEgressPace({
    accountLimits: { percent: 60, resets_at: new Date(end).toISOString() },
    egress,
    nowMs: start + tenDays,
  });
  assert.ok(over.projected_bytes > ACCOUNT_QUOTA_BYTES);
  assert.ok(Number.isFinite(over.exhaust_at_ms));
  assert.equal(over.last24h_bytes, 500e6);
  const under = ch.tunnelEgressPace({
    accountLimits: { percent: 20, resets_at: new Date(end).toISOString() },
    egress,
    nowMs: start + tenDays,
  });
  assert.ok(under.projected_bytes < ACCOUNT_QUOTA_BYTES);
  assert.equal(under.exhaust_at_ms, null);
  // No account meter → the ledger's own period bytes drive the projection. The window is then the
  // trailing 30 days ENDING NOW, so elapsed == window and the projection is the period total.
  const ledgerOnly = ch.tunnelEgressPace({
    accountLimits: null,
    egress: { period_bytes: 6e9, last_24h_bytes: 0, quota_bytes: TUNNEL_BANDWIDTH_QUOTA_BYTES },
    nowMs: start + tenDays,
  });
  assert.equal(ledgerOnly.projected_bytes, 6e9);
  assert.ok(ledgerOnly.projected_bytes > ACCOUNT_QUOTA_BYTES, 'the ledger period bytes drive the projection');
});
test('connection-health carries the unaccounted section only when flagged', () => {
  const flagged = ch.tunnelEgressUnaccounted({
    flagged: true, vendor_delta_bytes: 300e6, ledger_bytes: 0, unaccounted_bytes: 300e6,
    ratio: 0, samples: 2, span_ms: 3 * HOUR_MS, window_ms: 6 * HOUR_MS,
  });
  assert.equal(flagged.id, 'tunnel_egress_unaccounted');
  assert.equal(flagged.level, 'warning'); // the phone section scale's warn level
  assert.equal(flagged.vendor_delta_bytes, 300e6);
  assert.equal(flagged.ledger_bytes, 0);
  assert.equal(ch.tunnelEgressUnaccounted({ flagged: false }), null);
  assert.equal(ch.tunnelEgressUnaccounted(null), null);
  // The vendor meter rides the connection-health payload beside the account meter.
  assert.equal(typeof ch._internal._managedVendorMeter, 'function');
  assert.equal(ch._internal._managedVendorMeter({}), null);
  assert.equal(ch._internal._managedVendorMeter({ vendor_meter: { download_bytes: 1, upload_bytes: 2 } }), null,
    'a meter with no checked_at is not a reading');
  assert.deepEqual(
    ch._internal._managedVendorMeter({ vendor_meter: { download_bytes: 11, upload_bytes: 22, checked_at: 'T' } }),
    { download_bytes: 11, upload_bytes: 22, checked_at: 'T' },
  );
});
test('setup.js renders the server-built pace and reconciliation lines verbatim', () => {
  const { tunnelPaceNote, tunnelUnaccountedNote } = require('../lib/phone-access-health');
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'setup.js'), 'utf8');
  // The desktop renders the payload strings (one wording, built server-side) — never its own copy.
  assert.ok(source.includes('function _renderTunnelPaceLine(health)'), 'the desktop pace line exists');
  assert.ok(source.includes('function _renderTunnelUnaccountedLine(health)'), 'the desktop reconciliation line exists');
  assert.ok(source.includes('health.tunnel_egress_pace_note'), 'the pace string comes from the payload');
  assert.ok(source.includes('health.tunnel_egress_unaccounted_note'), 'the reconciliation string comes from the payload');
  assert.ok(source.includes("'setup-ms-egress-pace'"), 'the pace line has its own element id');
  assert.ok(source.includes("'setup-ms-egress-unaccounted'"), 'the reconciliation line has its own element id');
  assert.ok(source.includes('_renderTunnelPaceLine(health);'), 'the pace line is rendered on every health refresh');
  assert.ok(source.includes('_renderTunnelUnaccountedLine(health);'), 'the reconciliation line is rendered on every health refresh');
  assert.equal(source.includes('On pace to exhaust on'), false, 'the wording is not duplicated client-side');
  assert.equal(source.includes("CTM's ledger did not count"), false, 'the wording is not duplicated client-side');
  const pace = tunnelPaceNote({ exhaust_at_ms: Date.UTC(2026, 10, 1), budget_bytes_per_day: 173184165, last24h_bytes: 500e6 });
  assert.equal(pace, 'On pace to exhaust on 2026-11-01; budget 165 MB/day, last 24 h 476 MB.');
  assert.equal(tunnelPaceNote({ exhaust_at_ms: null }), '');
  assert.equal(tunnelPaceNote(null), '');
  const note = tunnelUnaccountedNote({ vendor_delta_bytes: 300e6, ledger_bytes: 0 });
  assert.equal(note, "Microsoft reports 286 MB of tunnel data CTM's ledger did not count (0 MB recorded).");
  assert.equal(tunnelUnaccountedNote(null), '');
});

'use strict';

/*
 * Acceptance tests for
 * lib/db-sidecar-watch.js and for the probe wiring that arms it.
 *
 * probeDomainFileIntegrity arms the watch unless CTM_DB_SIDECAR_WATCH=0, and a second
 *        call replaces (stops) the first watch.
 * A replaced/removed sidecar logs exactly ONE line and ONE runtime event per transition,
 *        a steady state logs nothing, and the module reaches NOTHING on its fs implementation
 *        except (promises.)stat — the whole point of the module.
 * The interval is unref()'d and stop() clears it (idempotently).
 *
 * Timers: the transition tests drive a real interval of a few ms and poll with the repo's
 * tools/wait-for helper (no sleep-as-synchronization); the stop()/unref test replaces the global
 * timer functions with hand-driven fakes so it is deterministic with no waiting at all.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, describe, it } = require('node:test');
const { waitFor } = require('../../../tools/wait-for');
const {
  SIDECAR_WATCH_FLAG,
  sidecarWatchEnabled,
  startSidecarWatch,
} = require('../lib/db-sidecar-watch');
const probe = require('../lib/db-integrity-probe');

// Every fs entry point the watch must never reach. An open/read/copy/unlink/rename of a LIVE
// SQLite sidecar is exactly what drops this process's POSIX locks; stat(2) opens no fd.
const FORBIDDEN_FS_ENTRY_POINTS = [
  'open', 'openSync', 'read', 'readSync', 'readFile', 'readFileSync', 'readdir', 'readdirSync',
  'createReadStream', 'createWriteStream', 'copyFile', 'copyFileSync', 'unlink', 'unlinkSync',
  'rename', 'renameSync', 'writeFile', 'writeFileSync', 'truncate', 'truncateSync',
  'watch', 'watchFile', 'rm', 'rmSync', 'mkdir', 'mkdirSync', 'chmod', 'chmodSync',
  'access', 'accessSync', 'realpath', 'realpathSync', 'statSync', 'lstat', 'lstatSync',
];

// A fake fs whose inode identities are data, not disk state: entries maps `<path>` -> ino, or
// `<path>` -> { error: 'EACCES' } for a stat that fails with that code. Anything not in the map
// is ENOENT. Only `promises.stat` exists on it; every forbidden entry point is a recording spy
// that throws if it is ever reached.
function makeFakeFs(entries = {}) {
  const state = new Map(Object.entries(entries));
  const statCalls = [];
  const forbidden = [];
  const fake = {
    promises: {
      async stat(filePath) {
        statCalls.push(filePath);
        const value = state.get(filePath);
        if (value === undefined) {
          const err = new Error(`ENOENT: no such file or directory, stat '${filePath}'`);
          err.code = 'ENOENT';
          throw err;
        }
        if (value && typeof value === 'object' && value.error) {
          const err = new Error(`${value.error}: permission denied, stat '${filePath}'`);
          err.code = value.error;
          throw err;
        }
        return { ino: value };
      },
    },
  };
  for (const name of FORBIDDEN_FS_ENTRY_POINTS) {
    fake[name] = (...args) => {
      forbidden.push({ name, args });
      throw new Error(`the sidecar watch must never call fs.${name}()`);
    };
  }
  return { fake, state, statCalls, forbidden };
}

// Browser-free microtask flush for the hand-driven-timer test: each await lets the async sample
// chain advance one step, and the chain is a handful of awaits deep.
async function flushMicrotasks(times = 12) {
  for (let index = 0; index < times; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.resolve();
  }
}

function watchTargetKeys(watch) {
  return watch.targets.map((target) => `${target.domain}:${target.suffix}`);
}

describe('lib/db-sidecar-watch — sidecar identity watch', () => {
  it('a steady state logs nothing, and only fs.promises.stat is reached', async () => {
    const dbPath = path.join(os.tmpdir(), 'ctm-sidecar-steady', 'task-manager.db');
    const h = makeFakeFs({ [`${dbPath}-wal`]: 1001, [`${dbPath}-shm`]: 2002 });
    const lines = [];
    const events = [];
    const watch = startSidecarWatch({
      files: [{ domain: 'base', dbPath }],
      intervalMs: 5,
      fsImpl: h.fake,
      log: (line) => lines.push(line),
      recordRuntimeEvent: (...args) => events.push(args),
    });
    try {
      await watch.ready;
      assert.equal(h.statCalls.length, 2, 'the start pass stats -wal and -shm once each');
      await waitFor(() => h.statCalls.length >= 8, { label: 'the watch keeps polling the sidecars' });
      assert.deepEqual(lines, [], 'an unchanged sidecar pair must log nothing');
      assert.deepEqual(events, [], 'an unchanged sidecar pair must emit no runtime event');
      assert.deepEqual(h.forbidden, [], 'no fs entry point other than promises.stat may be reached');
    } finally {
      watch.stop();
    }
  });

  it('a replaced -wal ino logs exactly one line and one runtime event, and does not repeat', async () => {
    const dbPath = path.join(os.tmpdir(), 'ctm-sidecar-replaced', 'task-manager.db');
    const h = makeFakeFs({ [`${dbPath}-wal`]: 1001, [`${dbPath}-shm`]: 2002 });
    const lines = [];
    const events = [];
    const watch = startSidecarWatch({
      files: [{ domain: 'base', dbPath }],
      intervalMs: 5,
      fsImpl: h.fake,
      log: (line) => lines.push(line),
      recordRuntimeEvent: (...args) => events.push(args),
    });
    try {
      await watch.ready;
      h.state.set(`${dbPath}-wal`, 1002);
      await waitFor(() => lines.length === 1, { label: 'the replacement is reported' });
      assert.match(
        lines[0],
        new RegExp(`^\\[db-sidecar\\] replaced domain=base file=-wal was=1001 now=1002 pid=${process.pid} uptimeS=\\d+$`),
      );
      assert.deepEqual(events, [
        ['db-sidecar-replaced', { domain: 'base', file: '-wal', was: 1001, now: '1002', pid: process.pid }],
      ]);
      const seen = h.statCalls.length;
      await waitFor(() => h.statCalls.length >= seen + 8, { label: 'further ticks sample the new baseline' });
      assert.equal(lines.length, 1, 'the new inode is adopted as the baseline: no repeat line');
      assert.equal(events.length, 1, 'the new inode is adopted as the baseline: no repeat event');
      assert.deepEqual(h.forbidden, []);
    } finally {
      watch.stop();
    }
  });

  it('a removed -shm reports now=missing exactly once', async () => {
    const dbPath = path.join(os.tmpdir(), 'ctm-sidecar-missing', 'task-manager.db');
    const h = makeFakeFs({ [`${dbPath}-wal`]: 1001, [`${dbPath}-shm`]: 2002 });
    const lines = [];
    const events = [];
    const watch = startSidecarWatch({
      files: [{ domain: 'telemetry', dbPath }],
      intervalMs: 5,
      fsImpl: h.fake,
      log: (line) => lines.push(line),
      recordRuntimeEvent: (...args) => events.push(args),
    });
    try {
      await watch.ready;
      h.state.delete(`${dbPath}-shm`);
      await waitFor(() => lines.length === 1, { label: 'the removal is reported' });
      assert.match(
        lines[0],
        new RegExp(`^\\[db-sidecar\\] replaced domain=telemetry file=-shm was=2002 now=missing pid=${process.pid} uptimeS=\\d+$`),
      );
      assert.deepEqual(events, [
        ['db-sidecar-replaced', { domain: 'telemetry', file: '-shm', was: 2002, now: 'missing', pid: process.pid }],
      ]);
      const seen = h.statCalls.length;
      await waitFor(() => h.statCalls.length >= seen + 8, { label: 'further ticks keep sampling' });
      assert.equal(lines.length, 1, 'a still-missing sidecar is not re-reported');
    } finally {
      watch.stop();
    }
  });

  it('a start-time miss is a null baseline, not an event, and a later appearance is not a replacement', async () => {
    const dbPath = path.join(os.tmpdir(), 'ctm-sidecar-absent', 'task-manager.db');
    const h = makeFakeFs({});
    const lines = [];
    const watch = startSidecarWatch({
      files: [{ domain: 'base', dbPath }],
      intervalMs: 5,
      fsImpl: h.fake,
      log: (line) => lines.push(line),
    });
    try {
      await watch.ready;
      assert.deepEqual(lines, [], 'a sidecar that is missing at start is recorded as null, silently');
      h.state.set(`${dbPath}-wal`, 3003);
      const seen = h.statCalls.length;
      await waitFor(() => h.statCalls.length >= seen + 8, { label: 'the watch samples the appearing sidecar' });
      assert.deepEqual(lines, [], 'null -> ino is SQLite opening a WAL, never an incident');
    } finally {
      watch.stop();
    }
  });

  it('a non-ENOENT stat failure logs one line per (domain, suffix, code) and never throws', async () => {
    const dbPath = path.join(os.tmpdir(), 'ctm-sidecar-eacces', 'task-manager.db');
    const h = makeFakeFs({ [`${dbPath}-wal`]: { error: 'EACCES' } });
    const lines = [];
    const watch = startSidecarWatch({
      files: [{ domain: 'core', dbPath }],
      intervalMs: 5,
      fsImpl: h.fake,
      log: (line) => lines.push(line),
    });
    try {
      await watch.ready;
      assert.deepEqual(lines, ['[db-sidecar] stat failed domain=core file=-wal code=EACCES']);
      const seen = h.statCalls.length;
      await waitFor(() => h.statCalls.length >= seen + 8, { label: 'the watch keeps sampling through the failure' });
      assert.deepEqual(lines, ['[db-sidecar] stat failed domain=core file=-wal code=EACCES'], 'one line per (domain, suffix, code)');
      assert.deepEqual(h.forbidden, []);
    } finally {
      watch.stop();
    }
  });

  it('a sidecar replaced by REAL files on disk is reported once each', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sidecar-real-'));
    const dbPath = path.join(dir, 'telemetry.db');
    fs.writeFileSync(`${dbPath}-wal`, 'wal-v1');
    fs.writeFileSync(`${dbPath}-shm`, 'shm-v1');
    const replacement = path.join(dir, 'replacement.wal');
    fs.writeFileSync(replacement, 'wal-v2');
    const walBefore = fs.statSync(`${dbPath}-wal`).ino;
    const walAfter = fs.statSync(replacement).ino;
    assert.notEqual(walAfter, walBefore, 'the fixture must produce a genuinely different inode');
    const lines = [];
    const events = [];
    // A counting wrapper over the REAL fs: the watch still stats real files, but the test can
    // prove further ticks happened without sleeping.
    let stats = 0;
    const countingFs = { promises: { stat: (filePath) => { stats += 1; return fs.promises.stat(filePath); } } };
    const watch = startSidecarWatch({
      files: [{ domain: 'telemetry', dbPath }],
      intervalMs: 5,
      fsImpl: countingFs,
      log: (line) => lines.push(line),
      recordRuntimeEvent: (...args) => events.push(args),
    });
    try {
      await watch.ready;
      // The pair is replaced the way a real lock-drop leaves it: the old -wal goes away and a
      // same-named file appears in its place while the process keeps its fd.
      fs.renameSync(replacement, `${dbPath}-wal`);
      await waitFor(() => lines.length === 1, { label: 'the replaced -wal is reported' });
      assert.match(
        lines[0],
        new RegExp(`^\\[db-sidecar\\] replaced domain=telemetry file=-wal was=${walBefore} now=${walAfter} pid=${process.pid} uptimeS=\\d+$`),
      );
      fs.rmSync(`${dbPath}-shm`);
      await waitFor(() => lines.length === 2, { label: 'the removed -shm is reported' });
      assert.match(
        lines[1],
        new RegExp(`^\\[db-sidecar\\] replaced domain=telemetry file=-shm was=\\d+ now=missing pid=${process.pid} uptimeS=\\d+$`),
      );
      assert.deepEqual(events.map(([type]) => type), ['db-sidecar-replaced', 'db-sidecar-replaced']);
      const seen = lines.length;
      const statsSeen = stats;
      await waitFor(() => stats >= statsSeen + 8, { label: 'further ticks keep sampling the replaced pair' });
      assert.equal(lines.length, seen, 'each transition is reported exactly once');
    } finally {
      watch.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an fs spy over node:fs records promises.stat as the only entry point reached', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-sidecar-spy-'));
    const dbPath = path.join(dir, 'task-manager.db');
    fs.writeFileSync(`${dbPath}-wal`, 'not a real wal');
    fs.writeFileSync(`${dbPath}-shm`, 'not a real shm');
    const accessed = [];
    const spy = new Proxy(fs, {
      get(target, prop) {
        if (typeof prop === 'string') accessed.push(prop);
        return target[prop];
      },
    });
    const lines = [];
    const watch = startSidecarWatch({
      files: [{ domain: 'base', dbPath }],
      intervalMs: 5,
      fsImpl: spy,
      log: (line) => lines.push(line),
    });
    try {
      await watch.ready;
      await waitFor(() => accessed.length >= 4, { label: 'the watch samples the real files through the spy' });
      assert.deepEqual([...new Set(accessed)], ['promises'], 'only fs.promises is reached — no open/read/copy/unlink/rename');
      assert.deepEqual(lines, [], 'two real files with real inodes are a steady state');
    } finally {
      watch.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the interval is unref()\'d, and stop() clears it (idempotently)', async () => {
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    const timers = [];
    const cleared = [];
    let unrefCalls = 0;
    globalThis.setInterval = (fn, ms) => {
      const timer = { fn, ms, unref() { unrefCalls += 1; } };
      timers.push(timer);
      return timer;
    };
    globalThis.clearInterval = (timer) => { cleared.push(timer); };
    try {
      let stats = 0;
      const fsImpl = { promises: { async stat() { stats += 1; return { ino: 7 }; } } };
      const watch = startSidecarWatch({
        files: [{ domain: 'base', dbPath: path.join(os.tmpdir(), 'ctm-sidecar-stop.db') }],
        intervalMs: 60_000,
        fsImpl,
        log: () => {},
      });
      await watch.ready;
      assert.equal(unrefCalls, 1, 'the interval must be unref\'d so an armed watch never holds a process open');
      assert.equal(timers.length, 1, 'one interval, not one per target');
      assert.equal(stats, 2, 'the start pass sampled both sidecars');
      timers[0].fn();
      await flushMicrotasks();
      assert.equal(stats, 4, 'a tick samples both sidecars');
      watch.stop();
      assert.deepEqual(cleared, [timers[0]], 'stop() clears the interval it created');
      timers[0].fn();
      await flushMicrotasks();
      assert.equal(stats, 4, 'a stopped watch never samples again');
      watch.stop();
      assert.deepEqual(cleared, [timers[0]], 'stop() is idempotent');
    } finally {
      globalThis.setInterval = realSetInterval;
      globalThis.clearInterval = realClearInterval;
    }
  });

  it('the flag is read through lib/env-flags.js and is opt-out (default ON)', () => {
    const previous = process.env[SIDECAR_WATCH_FLAG];
    try {
      delete process.env[SIDECAR_WATCH_FLAG];
      assert.equal(sidecarWatchEnabled(), true, 'unset means ON');
      process.env[SIDECAR_WATCH_FLAG] = '1';
      assert.equal(sidecarWatchEnabled(), true);
      process.env[SIDECAR_WATCH_FLAG] = '0';
      assert.equal(sidecarWatchEnabled(), false, 'CTM_DB_SIDECAR_WATCH=0 is the kill switch');
      process.env[SIDECAR_WATCH_FLAG] = 'false';
      assert.equal(sidecarWatchEnabled(), false);
    } finally {
      if (previous === undefined) delete process.env[SIDECAR_WATCH_FLAG];
      else process.env[SIDECAR_WATCH_FLAG] = previous;
    }
  });
});

describe('lib/db-integrity-probe — sidecar watch wiring', () => {
  const tempDirs = [];
  let previousFlag;

  function makeTempDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-probe-sidecar-'));
    tempDirs.push(dir);
    return dir;
  }

  // A probe log sink that collects the probe's own schema lines (and its errors) verbatim.
  function makeSink() {
    const logged = [];
    const errors = [];
    return { logged, errors, log: (line) => logged.push(line), error: (line) => errors.push(line) };
  }

  before(() => {
    previousFlag = process.env[SIDECAR_WATCH_FLAG];
  });

  after(() => {
    probe.stopSidecarWatch();
    for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
    if (previousFlag === undefined) delete process.env[SIDECAR_WATCH_FLAG];
    else process.env[SIDECAR_WATCH_FLAG] = previousFlag;
  });

  it('arms the watch for the base file when the flag is unset, and changes no result', async () => {
    delete process.env[SIDECAR_WATCH_FLAG];
    probe.stopSidecarWatch();
    const sink = makeSink();
    const baseDbPath = path.join(makeTempDir(), 'task-manager.db');
    const results = await probe.probeDomainFileIntegrity({
      runMaintenanceOp: () => { throw new Error('no domain may be probed in this test'); },
      baseDbPath,
      domains: [],
      prevDbClose: 'clean',
      log: sink,
    });
    assert.deepEqual(results, [], 'the returned results array is exactly what the domain loop produced');
    assert.deepEqual(sink.logged, [], 'the watch must not write into the probe\'s own log schema');
    const watch = probe.getSidecarWatch();
    assert.ok(watch, 'the watch is armed when CTM_DB_SIDECAR_WATCH is unset');
    assert.deepEqual(watchTargetKeys(watch), ['base:-wal', 'base:-shm']);
    await watch.ready;
    probe.stopSidecarWatch();
    assert.equal(probe.getSidecarWatch(), null);
  });

  it('does not arm the watch when CTM_DB_SIDECAR_WATCH=0', async () => {
    process.env[SIDECAR_WATCH_FLAG] = '0';
    probe.stopSidecarWatch();
    const sink = makeSink();
    const baseDbPath = path.join(makeTempDir(), 'task-manager.db');
    const results = await probe.probeDomainFileIntegrity({
      runMaintenanceOp: () => { throw new Error('no domain may be probed in this test'); },
      baseDbPath,
      domains: [],
      prevDbClose: 'clean',
      log: sink,
    });
    assert.deepEqual(results, []);
    assert.deepEqual(sink.logged, []);
    assert.equal(probe.getSidecarWatch(), null, 'CTM_DB_SIDECAR_WATCH=0 means no watcher');
  });

  it('watches a domain only when its sibling file exists', async () => {
    delete process.env[SIDECAR_WATCH_FLAG];
    probe.stopSidecarWatch();
    const dir = makeTempDir();
    // core.db exists; telemetry.db does not — the split fixture of a real lock-drop.
    fs.writeFileSync(path.join(dir, 'core.db'), '');
    const sink = makeSink();
    const results = await probe.probeDomainFileIntegrity({
      runMaintenanceOp: () => { throw new Error('an unflipped domain must not be probed'); },
      baseDbPath: path.join(dir, 'task-manager.db'),
      isDomainFlipped: () => false,
      log: sink,
    });
    assert.deepEqual(results.map((r) => r.domain), ['telemetry', 'core']);
    assert.deepEqual(sink.logged, [
      '[db-integrity] file=telemetry.db result=skipped reason=not_split',
      '[db-integrity] file=core.db result=skipped reason=not_flipped',
    ], 'the probe\'s own schema is untouched by the watch wiring');
    const watch = probe.getSidecarWatch();
    assert.ok(watch);
    assert.deepEqual(watchTargetKeys(watch), ['base:-wal', 'base:-shm', 'core:-wal', 'core:-shm']);
    await watch.ready;
    probe.stopSidecarWatch();
  });

  it('a second probe call replaces (stops) the previous watch', async () => {
    delete process.env[SIDECAR_WATCH_FLAG];
    probe.stopSidecarWatch();
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    const timers = [];
    const cleared = [];
    globalThis.setInterval = (fn, ms) => {
      const timer = { fn, ms, unref() {} };
      timers.push(timer);
      return timer;
    };
    globalThis.clearInterval = (timer) => { cleared.push(timer); };
    try {
      const dir = makeTempDir();
      const probeOnce = () => probe.probeDomainFileIntegrity({
        runMaintenanceOp: () => { throw new Error('no domain may be probed in this test'); },
        baseDbPath: path.join(dir, 'task-manager.db'),
        domains: [],
        prevDbClose: 'clean',
        log: makeSink(),
      });
      await probeOnce();
      const first = probe.getSidecarWatch();
      assert.ok(first);
      await probeOnce();
      const second = probe.getSidecarWatch();
      assert.notEqual(second, first, 'the handle is replaced, never stacked');
      assert.equal(timers.length, 2, 'one interval per probe call');
      assert.deepEqual(cleared, [timers[0]], 'the previous watch is stopped, not leaked');
    } finally {
      probe.stopSidecarWatch();
      globalThis.setInterval = realSetInterval;
      globalThis.clearInterval = realClearInterval;
    }
  });
});

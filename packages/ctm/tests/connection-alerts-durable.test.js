'use strict';

// A connection-broken alert fires once per broken STATE, not once per process.
//
// Failure shape: a CTM primary restarting many times gets the same desktop notice + phone push on
// every boot — `tailscale connection is down / certificate expired`. The state had not changed; the
// dedupe key had. It was
// `connection-broken:<method>:<since>`, and `lib/connection-health.js#_applyTransitions` restamps
// `since` whenever its per-consumer cache is empty, i.e. on every process start.
//
// These cases drive the REAL watcher with the health payload, both notifiers, the logger and the
// clock functions injected, and a tmp `configDir` for the durable map (nothing is written
// inside the repository). No case starts a real timer or sleeps.

const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createConnectionAlerts, STATE_FILE_NAME } = require('../lib/connection-alerts');

const DETAIL = 'Tailscale is not connected — run “tailscale up”.';

// --- tmp configDirs (removed at the end of the file) ------------------------

const tmpDirs = [];
function tmpConfigDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-connection-alerts-durable-'));
  tmpDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function stateFile(configDir) { return path.join(configDir, STATE_FILE_NAME); }
function readState(configDir) { return JSON.parse(fs.readFileSync(stateFile(configDir), 'utf8')); }

// --- the payloads a real probe produces -------------------------------------

/**
 * One `lib/connection-health.js` record. `since` is the probe's stamp, which a fresh process
 * restamps — that is the field whose changing value used to defeat the dedupe.
 */
function record({
  method = 'tailscale',
  state = 'expired',
  pairing_block_reason = 'certificate_expired',
  since = '2026-11-16T15:20:00.000Z',
  detail = DETAIL,
} = {}) {
  return { method, state, pairing_block_reason, detail, origin: 'https://hub.example.ts.net', since, checked_at: since };
}

function payloadFor(...records) {
  return { ok: true, checked_at: records[0] && records[0].checked_at, methods: records, transitions: [] };
}

/** A fake timer: `start()` installs the real production callback, a case fires it on demand. */
function makeIntervals() {
  let nextId = 1;
  const handles = new Map();
  return {
    setInterval(fn, ms) { const id = nextId++; handles.set(id, { fn, ms }); return id; },
    clearInterval(id) { handles.delete(id); },
    size: () => handles.size,
    fire(id) {
      const handle = handles.get(id);
      if (!handle) throw new Error(`no interval registered for handle ${id}`);
      handle.fn();
    },
  };
}

/** Let an already-fired tick's promises drain (a fired interval callback returns nothing). */
async function settle() {
  for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * The watcher with every effect injected. `start()` is NOT called — a case ticks directly unless it
 * is exercising the timer. `deps` overrides the persistence seam (`loadAlerted`/`saveAlerted`).
 */
function makeWatcher({ configDir, payloads, deps = {} }) {
  const intervals = makeIntervals();
  const pushes = [];
  const desktops = [];
  const warnings = [];
  let index = 0;
  const alerts = createConnectionAlerts({
    // One payload per tick, the last one repeating once the list runs out (what a still-broken
    // connection looks like on the next tick).
    getHealth: async () => payloads[Math.min(index++, payloads.length - 1)],
    dispatchMobile: (notification) => pushes.push(notification),
    notifyDesktop: (title, body) => desktops.push({ title, body }),
    setInterval: intervals.setInterval,
    clearInterval: intervals.clearInterval,
    intervalMs: 60_000,
    log: { warn: (...args) => warnings.push(args.map(String).join(' ')) },
    configDir,
    ...deps,
  });
  return { alerts, intervals, pushes, desktops, warnings };
}

async function tick(watcher, times = 1) {
  for (let i = 0; i < times; i += 1) await watcher.alerts.tick();
}

describe('a broken state is alerted once, not once per process', () => {
  test('a restart on the same configDir re-sends nothing for an unchanged broken state', async () => {
    const configDir = tmpConfigDir();

    // Watcher A — the boot that alerts, and therefore remembers what it alerted about.
    const A = makeWatcher({ configDir, payloads: [payloadFor(record({ since: '2026-11-16T15:20:00.000Z' }))] });
    await tick(A);

    assert.strictEqual(A.pushes.length, 1, 'the first boot pushes once');
    assert.strictEqual(A.desktops.length, 1, 'and shows one desktop notice');
    assert.deepStrictEqual(A.warnings, [], 'a first run with no state file warns about nothing');

    const saved = readState(configDir);
    assert.deepStrictEqual(Object.keys(saved), ['tailscale'], 'one row per method');
    assert.strictEqual(saved.tailscale.key, 'tailscale|expired|certificate_expired',
      'the durable key is what the state IS: method | state | pairing block');
    assert.ok(!/since|checked_at/.test(JSON.stringify(saved)),
      `never when this process first saw the state: ${JSON.stringify(saved)}`);
    assert.strictEqual(typeof saved.tailscale.alertedAt, 'string');
    assert.deepStrictEqual(fs.readdirSync(configDir), [STATE_FILE_NAME],
      'the write is tmp+rename — no leftover temp file');

    // Watcher B — the next boot. Same method, same state, same pairing block, and a FRESH `since`,
    // exactly what `_applyTransitions` produces against an empty cache on a new process.
    const B = makeWatcher({ configDir, payloads: [payloadFor(record({ since: '2026-11-16T15:21:35.000Z' }))] });
    await tick(B, 2);

    assert.deepStrictEqual(B.pushes, [], 'no push for a state that has not changed');
    assert.deepStrictEqual(B.desktops, [], 'no desktop notice either');
    assert.deepStrictEqual(B.warnings, [], 'a suppressed repeat logs nothing');
    assert.deepStrictEqual(readState(configDir), saved, 'and leaves the record alone');
  });

  test('the 60 s timer drives the same durable tick (injected setInterval)', async () => {
    const configDir = tmpConfigDir();
    const seed = makeWatcher({ configDir, payloads: [payloadFor(record())] });
    await tick(seed);
    assert.strictEqual(seed.pushes.length, 1);

    const B = makeWatcher({ configDir, payloads: [payloadFor(record({ since: '2026-11-16T16:00:00.000Z' }))] });
    B.alerts.start();
    assert.strictEqual(B.intervals.size(), 1, 'start() installs exactly one timer');
    B.intervals.fire(1);
    await settle();
    assert.deepStrictEqual(B.pushes, [], 'the timer tick is suppressed by the persisted state too');
    B.alerts.stop();
    assert.strictEqual(B.intervals.size(), 0);
  });
});

describe('recovery and re-break', () => {
  test('a healthy tick clears the method, so the next break is exactly one new alert', async () => {
    const configDir = tmpConfigDir();
    const seed = makeWatcher({ configDir, payloads: [payloadFor(record({ since: '2026-11-16T15:20:00.000Z' }))] });
    await tick(seed);
    assert.strictEqual(seed.pushes.length, 1);

    // The next process sees the connection recover, then break again.
    const B = makeWatcher({
      configDir,
      payloads: [
        payloadFor(record({ state: 'ok', pairing_block_reason: '', since: '2026-11-16T15:30:00.000Z', detail: 'Reachable.' })),
        payloadFor(record({ since: '2026-11-16T18:05:00.000Z' })),
      ],
    });
    await tick(B);                       // healthy
    assert.deepStrictEqual(B.pushes, [], 'a healthy record alerts nothing');
    assert.deepStrictEqual(readState(configDir), {}, 'and clears the persisted row');

    await tick(B, 2);                    // broken again, then still broken
    assert.strictEqual(B.pushes.length, 1, 'the re-break is exactly one new alert');
    assert.strictEqual(B.desktops.length, 1);
    assert.strictEqual(readState(configDir).tailscale.key, 'tailscale|expired|certificate_expired',
      'and the row is back for the restarts that follow');
  });
});

describe('a changed broken state or reason', () => {
  for (const next of [
    { label: 'the pairing block changes (certificate_expired → shared_tailnet)',
      rec: () => record({ pairing_block_reason: 'shared_tailnet', since: '2026-11-16T16:00:00.000Z' }) },
    { label: 'the state changes (expired → offline)',
      rec: () => record({ state: 'offline', pairing_block_reason: 'tailscale_offline', since: '2026-11-16T16:00:00.000Z' }) },
  ]) {
    test(`${next.label} is a new alert`, async () => {
      const configDir = tmpConfigDir();
      const seed = makeWatcher({ configDir, payloads: [payloadFor(record({ since: '2026-11-16T15:20:00.000Z' }))] });
      await tick(seed);
      assert.strictEqual(seed.pushes.length, 1);

      const nextRecord = next.rec();
      const B = makeWatcher({ configDir, payloads: [payloadFor(nextRecord)] });
      await tick(B);

      assert.strictEqual(B.pushes.length, 1, 'a different broken state is a new alert');
      assert.strictEqual(B.desktops.length, 1);
      assert.strictEqual(readState(configDir)[nextRecord.method].key,
        `${nextRecord.method}|${nextRecord.state}|${nextRecord.pairing_block_reason}`);
    });
  }
});

describe('the state file fails open', () => {
  test('a corrupt file warns ONCE, alerts as today, and is rewritten valid', async () => {
    const configDir = tmpConfigDir();
    fs.writeFileSync(stateFile(configDir), '{ this is not JSON');
    fs.writeFileSync(`${stateFile(configDir)}.stale.tmp`, 'leftover');

    const w = makeWatcher({
      configDir,
      payloads: [
        payloadFor(record({ since: '2026-11-16T15:20:00.000Z' })),
        payloadFor(record({ since: '2026-11-16T15:21:00.000Z' })),
      ],
    });
    await tick(w, 2);

    assert.strictEqual(w.pushes.length, 1, 'the broken state still alerts (fail open, not fail closed)');
    assert.strictEqual(w.desktops.length, 1);
    const lines = w.warnings.filter((line) => line.includes('[connection-alerts]'));
    assert.strictEqual(lines.length, 1, `exactly one warn line, not one per tick: ${w.warnings.join(' | ')}`);
    assert.ok(lines[0].includes('alert state unreadable'), lines[0]);
    assert.strictEqual(readState(configDir).tailscale.key, 'tailscale|expired|certificate_expired',
      'the file is rewritten valid');
  });

  test('an unreadable file (EACCES-style) also fails open', async () => {
    const configDir = tmpConfigDir();
    // A directory where the state file belongs: readFileSync throws EISDIR, never ENOENT.
    fs.mkdirSync(stateFile(configDir));

    const w = makeWatcher({ configDir, payloads: [payloadFor(record())] });
    await tick(w);

    assert.strictEqual(w.pushes.length, 1, 'alerts as today');
    assert.strictEqual(w.warnings.filter((line) => line.includes('alert state unreadable')).length, 1);
  });
});

describe('the persistence seam and per-tick guard', () => {
  // The store is ASYNC (the watcher runs on CTM's main thread, so no sync fs may block the event
  // loop): the seed read is one cached promise awaited before the first decision, and writes are
  // serialized so two ticks can never interleave tmp/rename. These three cases pin that down.
  test('two overlapping ticks serialize their writes — the state file is never torn', async () => {
    const configDir = tmpConfigDir();
    const w = makeWatcher({
      configDir,
      payloads: [payloadFor(
        record({ method: 'memda', state: 'error', pairing_block_reason: '' }),
        record(),
      )],
    });

    // Two ticks in flight at once, deliberately not awaited one after the other.
    await Promise.all([w.alerts.tick(), w.alerts.tick()]);

    assert.strictEqual(w.pushes.length, 2, 'each broken method alerts exactly once across both ticks');
    assert.strictEqual(w.desktops.length, 2);
    assert.deepStrictEqual(Object.keys(readState(configDir)).sort(), ['tailscale', 'memda'].sort(),
      'the file is complete and valid JSON, never a half-written tmp');
    assert.deepStrictEqual(fs.readdirSync(configDir), [STATE_FILE_NAME], 'no tmp file survives');
  });

  test('a rejecting saveAlerted is reported once and never escapes the tick', async () => {
    const rejections = [];
    const record_ = (reason) => rejections.push(reason);
    process.on('unhandledRejection', record_);
    try {
      const w = makeWatcher({
        payloads: [payloadFor(record())],
        deps: { loadAlerted: () => ({}), saveAlerted: async () => { throw new Error('disk full'); } },
      });

      await w.alerts.tick();
      await settle();

      assert.strictEqual(w.pushes.length, 1, 'the alert itself still fires');
      assert.deepStrictEqual(rejections, [], 'no unhandled rejection reaches the process');
      const lines = w.warnings.filter((line) => line.includes('alert state save failed'));
      assert.strictEqual(lines.length, 1, `one warn line: ${w.warnings.join(' | ')}`);
      assert.ok(lines[0].includes('disk full'), lines[0]);
    } finally {
      process.removeListener('unhandledRejection', record_);
    }
  });

  test('a rejecting loadAlerted fails open, once, and never escapes the tick', async () => {
    const rejections = [];
    const record_ = (reason) => rejections.push(reason);
    process.on('unhandledRejection', record_);
    try {
      const w = makeWatcher({
        payloads: [payloadFor(record()), payloadFor(record({ since: '2026-11-16T19:00:00.000Z' }))],
        deps: { loadAlerted: async () => { throw new Error('state unreadable'); }, saveAlerted: () => {} },
      });

      await tick(w, 2);
      await settle();

      assert.strictEqual(w.pushes.length, 1, 'the broken state still alerts (fail open)');
      assert.deepStrictEqual(rejections, [], 'no unhandled rejection reaches the process');
      const lines = w.warnings.filter((line) => line.includes('alert state unreadable'));
      assert.strictEqual(lines.length, 1, `one warn line: ${w.warnings.join(' | ')}`);
      assert.ok(lines[0].includes('state unreadable'), lines[0]);
    } finally {
      process.removeListener('unhandledRejection', record_);
    }
  });

  test('loadAlerted/saveAlerted replace the file, and nothing is written when nothing changed', async () => {
    const seeded = { tailscale: { key: 'tailscale|expired|certificate_expired', alertedAt: '2026-11-16T00:00:00.000Z' } };
    const writes = [];
    const deps = { loadAlerted: () => seeded, saveAlerted: (map) => writes.push(map) };

    const unchanged = makeWatcher({ payloads: [payloadFor(record())], deps });
    await tick(unchanged);
    assert.deepStrictEqual(unchanged.pushes, [], 'the injected map silences an unchanged state');
    assert.deepStrictEqual(writes, [], 'and a no-op tick writes nothing');

    const changed = makeWatcher({ payloads: [payloadFor(record({ state: 'offline', pairing_block_reason: 'tailscale_offline' }))], deps });
    await tick(changed);
    assert.strictEqual(changed.pushes.length, 1, 'a changed state alerts');
    assert.strictEqual(writes.length, 1, 'and is written through the injected saver');
    assert.strictEqual(writes[0].tailscale.key, 'tailscale|offline|tailscale_offline');
    assert.strictEqual(typeof writes[0].tailscale.alertedAt, 'string');
  });

  test('one tick never alerts the same method twice, however many records it carries', async () => {
    const configDir = tmpConfigDir();
    const w = makeWatcher({
      configDir,
      payloads: [payloadFor(
        record({ state: 'expired', pairing_block_reason: 'certificate_expired' }),
        record({ state: 'offline', pairing_block_reason: 'tailscale_offline' }),
      )],
    });
    await tick(w);

    assert.strictEqual(w.pushes.length, 1, 'one method, one alert per tick');
    assert.strictEqual(w.desktops.length, 1);
  });

  test('two methods keep their own rows', async () => {
    const configDir = tmpConfigDir();
    const w = makeWatcher({
      configDir,
      payloads: [payloadFor(
        record({ method: 'memda', state: 'error', pairing_block_reason: '' }),
        record({ method: 'tailscale' }),
      )],
    });
    await tick(w);

    assert.strictEqual(w.pushes.length, 2, 'each broken method alerts once');
    assert.deepStrictEqual(Object.keys(readState(configDir)).sort(), ['tailscale', 'memda'].sort());

    // A restart sees both records again: no alerts at all.
    const B = makeWatcher({ configDir, payloads: [payloadFor(
      record({ method: 'memda', state: 'error', pairing_block_reason: '', since: '2026-11-16T17:00:00.000Z' }),
      record({ method: 'tailscale', since: '2026-11-16T17:00:00.000Z' }),
    )] });
    await tick(B);
    assert.deepStrictEqual(B.pushes, []);
  });
});

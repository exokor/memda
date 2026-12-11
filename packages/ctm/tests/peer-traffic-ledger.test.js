'use strict';

// The PERSISTED per-peer × stream × direction byte ledger
// (lib/peer-traffic-accounting.js). Unit tier: the ledger's fs/timer functions are injected,
// so nothing here touches the real filesystem, a real timer or a port. Every peer id, stream and path
// below is SYNTHETIC.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const {
  createPeerTrafficLedger,
  _setPeerTrafficLedgerForTests,
  _resetPeerTrafficLedgerForTests,
  LEDGER_FLUSH_MS,
  LEDGER_RETENTION_DAYS,
  LEDGER_MAX_KEYS_PER_HOUR,
  LEDGER_OVERFLOW_STREAM,
} = require('../lib/peer-traffic-accounting');
const { _handlePeerLedger, MAX_HOURS } = require('../lib/api/peer-traffic-ledger');

const HOUR_MS = 3600_000;
// A fixed synthetic instant (2026-01-05T07:00:00Z) — the hour bucket all the tests below land in.
const T0 = Date.UTC(2026, 0, 5, 7, 0, 0);
const LEDGER_PATH = '/synthetic-data-dir/peer-traffic-ledger.json';

/** An in-memory fs with the four functions the ledger injects (write/read/mkdir/rename). */
function memFs() {
  const files = new Map();
  return {
    files,
    writeFile: async (file, data, options) => { files.set(file, { data, options }); },
    readFile: async (file) => {
      if (!files.has(file)) {
        const error = new Error(`ENOENT: ${file}`);
        error.code = 'ENOENT';
        throw error;
      }
      return files.get(file).data;
    },
    mkdir: async () => {},
    rename: async (from, to) => { files.set(to, files.get(from)); files.delete(from); },
  };
}

// `setIntervalFn: () => null` is the "no timer" seam: the factory only arms a flush timer when the
// call returns a truthy handle. clearIntervalFn is a no-op for the same reason.
function makeLedger(fs, overrides = {}) {
  return createPeerTrafficLedger({
    filePath: LEDGER_PATH,
    now: () => T0,
    writeFile: fs.writeFile,
    readFile: fs.readFile,
    mkdir: fs.mkdir,
    rename: fs.rename,
    setIntervalFn: () => null,
    clearIntervalFn: () => {},
    warn: () => {},
    ...overrides,
  });
}

const totalBytes = (rows) => rows.reduce((sum, row) => sum + row.bytes, 0);

describe('peer traffic ledger — bounded keys and persistence', () => {
  test('10,000 notes across 600 keys in one hour stay within the cap and reload byte for byte', async () => {
    const fs = memFs();
    const ledger = makeLedger(fs);
    for (let i = 0; i < 10000; i += 1) {
      const recorded = ledger.noteBytes({ peerId: `peer-${i % 600}`, stream: 'unit', direction: 'in', bytes: 1, nowMs: T0 });
      assert.equal(recorded, true);
    }
    await ledger.flush();
    ledger.stop();

    assert.equal(fs.files.has(LEDGER_PATH), true, 'the ledger was written');
    assert.equal([...fs.files.keys()].some((file) => file.includes('.tmp-')), false, 'an atomic write leaves no temp file behind');

    const rows = ledger.rollup({ sinceMs: T0, untilMs: T0, by: ['peerId', 'stream'] });
    assert.ok(rows.length <= LEDGER_MAX_KEYS_PER_HOUR, `${rows.length} keys <= ${LEDGER_MAX_KEYS_PER_HOUR}`);
    assert.equal(totalBytes(rows), 10000, 'totals are preserved through the overflow fold');
    const overflow = rows.filter((row) => row.stream === LEDGER_OVERFLOW_STREAM);
    assert.equal(overflow.length, 1, "the 600th..Nth keys fold into exactly one '_other' row");
    assert.ok(overflow[0].bytes > 0, "the overflow row carries the folded bytes");
    assert.ok(rows.some((row) => row.stream === 'unit'), 'the within-cap keys keep their real stream');

    // Flush + reload, byte for byte.
    const reloaded = makeLedger(fs);
    await reloaded.ready;
    const rowsAgain = reloaded.rollup({ sinceMs: T0, untilMs: T0, by: ['peerId', 'stream'] });
    assert.deepEqual(rowsAgain, rows, 'the reloaded ledger equals the flushed one, byte for byte');
    reloaded.stop();
  });

  test('a load never grows an hour past the cap', async () => {
    const fs = memFs();
    const entries = {};
    for (let i = 0; i < LEDGER_MAX_KEYS_PER_HOUR + 50; i += 1) entries[`peer-${i}\u0000unit\u0000in`] = [1, 1];
    fs.files.set(LEDGER_PATH, JSON.stringify({ version: 1, hours: { [new Date(T0).toISOString().slice(0, 13)]: entries } }));

    const ledger = makeLedger(fs);
    await ledger.ready;
    const rows = ledger.rollup({ sinceMs: T0, untilMs: T0, by: ['peerId', 'stream'] });
    assert.ok(rows.length <= LEDGER_MAX_KEYS_PER_HOUR, `${rows.length} <= ${LEDGER_MAX_KEYS_PER_HOUR}`);
    ledger.stop();
  });

  test('noteBytes refuses a bad direction, a negative byte count and an empty peer, and never throws', () => {
    const fs = memFs();
    const ledger = makeLedger(fs);
    assert.equal(ledger.noteBytes({ peerId: 'p', stream: 's', direction: 'sideways', bytes: 1 }), false);
    assert.equal(ledger.noteBytes({ peerId: 'p', stream: 's', direction: 'in', bytes: -1 }), false);
    assert.equal(ledger.noteBytes({ peerId: '', stream: 's', direction: 'in', bytes: 1 }), false);
    assert.equal(ledger.noteBytes({ peerId: 'p', stream: '', direction: 'in', bytes: 1 }), false);
    assert.equal(ledger.noteBytes(null), false);
    assert.equal(ledger.noteBytes('nope'), false);
    assert.equal(ledger.noteBytes({ peerId: 'p', stream: 's', direction: 'in', bytes: 0, count: 0 }), false, 'an empty note is a no-op');
    assert.equal(totalBytes(ledger.rollup({ sinceMs: T0, untilMs: T0 })), 0, 'a refused note changed nothing');
    ledger.stop();
  });

  test('a disabled ledger records nothing and writes no file', async () => {
    const fs = memFs();
    const ledger = makeLedger(fs, { enabled: false });
    assert.equal(ledger.noteBytes({ peerId: 'p', stream: 's', direction: 'in', bytes: 9, nowMs: T0 }), false);
    await ledger.flush();
    assert.equal(fs.files.size, 0, 'nothing was written');
    assert.deepEqual(ledger.rollup({ sinceMs: T0, untilMs: T0 }), []);
    ledger.stop();
  });
});

describe('peer traffic ledger — reporting and fault tolerance', () => {
  test('a throwing persistence layer never fails a note and reports once per hour', async () => {
    const warns = [];
    let clock = T0;
    const ledger = createPeerTrafficLedger({
      filePath: LEDGER_PATH,
      now: () => clock,
      readFile: async () => { throw new Error('read boom'); },
      writeFile: async () => { throw new Error('disk full'); },
      mkdir: async () => { throw new Error('mkdir boom'); },
      rename: async () => { throw new Error('rename boom'); },
      setIntervalFn: () => null,
      clearIntervalFn: () => {},
      warn: (message) => warns.push(String(message)),
    });

    assert.equal(ledger.noteBytes({ peerId: 'peer-a', stream: 'unit', direction: 'in', bytes: 5, nowMs: clock }), true);
    await ledger.flush();
    await ledger.flush(); // dirty was re-armed by the failure; the SAME hour must not report twice
    assert.equal(warns.length, 1, 'one report for the hour');
    assert.match(warns[0], /failed to write peer traffic ledger/);
    assert.equal(totalBytes(ledger.rollup({ sinceMs: clock, untilMs: clock, by: ['peerId', 'stream'] })), 5,
      'the in-memory count survives the failed write');

    clock += HOUR_MS;
    ledger.noteBytes({ peerId: 'peer-a', stream: 'unit', direction: 'in', bytes: 7, nowMs: clock });
    await ledger.flush();
    assert.equal(warns.length, 2, 'the next hour reports again');
    assert.equal(totalBytes(ledger.rollup({ sinceMs: T0, untilMs: clock, by: ['peerId', 'stream'] })), 12,
      'both hours are still counted');
    ledger.stop();
  });

  test('a corrupt ledger file is discarded with one report while this boot keeps counting', async () => {
    const fs = memFs();
    fs.files.set(LEDGER_PATH, '{not json');
    const warns = [];
    const ledger = makeLedger(fs, { warn: (message) => warns.push(String(message)) });
    await ledger.ready;
    assert.equal(warns.length, 1);
    assert.match(warns[0], /discarding corrupt peer traffic ledger/);
    ledger.noteBytes({ peerId: 'peer-a', stream: 'unit', direction: 'in', bytes: 3, nowMs: T0 });
    assert.equal(totalBytes(ledger.rollup({ sinceMs: T0, untilMs: T0, by: ['peerId', 'stream'] })), 3);
    ledger.stop();
  });

  test('a success writes no report', async () => {
    const fs = memFs();
    const warns = [];
    const ledger = makeLedger(fs, { warn: (message) => warns.push(String(message)) });
    ledger.noteBytes({ peerId: 'peer-a', stream: 'unit', direction: 'in', bytes: 3, nowMs: T0 });
    await ledger.flush();
    assert.deepEqual(warns, []);
    ledger.stop();
  });
});

describe('peer traffic ledger — rollup and hourlySeries', () => {
  test('rollup windows by hour and groups by the requested dimensions', () => {
    const fs = memFs();
    const ledger = makeLedger(fs);
    ledger.noteBytes({ peerId: 'peer-a', stream: 'dial', direction: 'out', bytes: 10, nowMs: T0 });
    ledger.noteBytes({ peerId: 'peer-a', stream: 'dial', direction: 'in', bytes: 20, nowMs: T0 });
    ledger.noteBytes({ peerId: 'peer-b', stream: 'dial', direction: 'in', bytes: 30, nowMs: T0 });
    ledger.noteBytes({ peerId: 'peer-a', stream: 'dial', direction: 'in', bytes: 40, nowMs: T0 - 3 * HOUR_MS });

    const oneHour = ledger.rollup({ sinceMs: T0, untilMs: T0, by: ['peerId', 'stream'] });
    assert.equal(totalBytes(oneHour), 60, 'only the requested hour is served');
    assert.deepEqual(
      oneHour.map((row) => `${row.peerId}|${row.stream}|${row.direction}`).sort(),
      ['peer-a|dial|in', 'peer-a|dial|out', 'peer-b|dial|in'],
    );

    const byHour = ledger.rollup({ sinceMs: T0 - 4 * HOUR_MS, untilMs: T0, by: ['hourUtc'] });
    // `direction` is ALWAYS a key (the API contract), so the T0 hour yields two rows (in, out).
    assert.equal(byHour.length, 3, 'two hours have data; direction is always a key');
    assert.equal(totalBytes(byHour), 100);

    const unfiltered = ledger.rollup({ by: ['peerId'] });
    assert.equal(totalBytes(unfiltered), 100, 'no window serves the whole retained ledger');
    ledger.stop();
  });

  test('rollup falls back to peerId,stream for an unknown or empty `by`', () => {
    const fs = memFs();
    const ledger = makeLedger(fs);
    ledger.noteBytes({ peerId: 'peer-a', stream: 'dial', direction: 'in', bytes: 2, nowMs: T0 });
    for (const by of [[], ['bogus'], null]) {
      const rows = ledger.rollup({ sinceMs: T0, untilMs: T0, by: by || [] });
      assert.equal(rows.length, 1);
      assert.equal(rows[0].peerId, 'peer-a');
      assert.equal(rows[0].stream, 'dial');
      assert.equal(rows[0].direction, 'in');
    }
    ledger.stop();
  });

  test('hourlySeries is dense, sums both directions and filters by peer', () => {
    const fs = memFs();
    const ledger = makeLedger(fs);
    ledger.noteBytes({ peerId: 'peer-a', stream: 'dial', direction: 'in', bytes: 3, nowMs: T0 });
    ledger.noteBytes({ peerId: 'peer-a', stream: 'dial', direction: 'out', bytes: 4, nowMs: T0 });
    ledger.noteBytes({ peerId: 'peer-b', stream: 'dial', direction: 'in', bytes: 100, nowMs: T0 });

    const series = ledger.hourlySeries({ days: 1, nowMs: T0 });
    assert.equal(series.length, 25, 'one dense row per hour, inclusive of the current hour');
    const last = series[series.length - 1];
    assert.equal(last.hourUtc, new Date(T0).toISOString().slice(0, 13));
    assert.equal(last.bytes, 107);
    assert.equal(last.bytesIn, 103);
    assert.equal(last.bytesOut, 4);
    assert.equal(series[0].bytes, 0, 'an hour with no data is a zero row, not a gap');

    const onlyA = ledger.hourlySeries({ peerId: 'peer-a', days: 1, nowMs: T0 });
    assert.equal(onlyA[onlyA.length - 1].bytes, 7);
    ledger.stop();
  });

  test('a bucket older than the retention window is pruned on flush', async () => {
    const fs = memFs();
    const ledger = makeLedger(fs);
    const ancient = T0 - (LEDGER_RETENTION_DAYS + 2) * 24 * HOUR_MS;
    ledger.noteBytes({ peerId: 'peer-old', stream: 'dial', direction: 'in', bytes: 1, nowMs: ancient });
    ledger.noteBytes({ peerId: 'peer-new', stream: 'dial', direction: 'in', bytes: 2, nowMs: T0 });
    await ledger.flush();
    const rows = ledger.rollup({ by: ['peerId'] });
    assert.deepEqual(rows.map((row) => row.peerId), ['peer-new'], 'the 35-day-old hour is gone');
    ledger.stop();
  });
});

describe('peer traffic ledger — constants', () => {
  test('the contract constants match the brief', () => {
    assert.equal(LEDGER_FLUSH_MS, 60_000);
    assert.equal(LEDGER_RETENTION_DAYS, 35);
    assert.equal(LEDGER_MAX_KEYS_PER_HOUR, 512);
    assert.equal(LEDGER_OVERFLOW_STREAM, '_other');
  });
});

describe('peer traffic ledger — the read route (GET /api/traffic/peer-ledger)', () => {
  test('a note recorded while a flush is in flight is persisted, not lost', async () => {
    const fs = memFs();
    const ledger = makeLedger(fs);
    ledger.noteBytes({ peerId: 'peer-a', stream: 'unit', direction: 'in', bytes: 1, nowMs: T0 });
    const inFlight = ledger.flush();
    ledger.noteBytes({ peerId: 'peer-a', stream: 'unit', direction: 'in', bytes: 2, nowMs: T0 }); // during the write
    await inFlight;
    await ledger.flush();

    const reloaded = makeLedger(fs);
    await reloaded.ready;
    assert.equal(totalBytes(reloaded.rollup({ sinceMs: T0, untilMs: T0, by: ['peerId', 'stream'] })), 3,
      'both the pre-flush and the mid-flush byte counts survived');
    reloaded.stop();
    ledger.stop();
  });

  test('a peer/stream id longer than the key budget is truncated, not refused', () => {
    const fs = memFs();
    const ledger = makeLedger(fs);
    assert.equal(ledger.noteBytes({ peerId: 'p'.repeat(500), stream: 's'.repeat(500), direction: 'in', bytes: 1, nowMs: T0 }), true);
    const rows = ledger.rollup({ sinceMs: T0, untilMs: T0, by: ['peerId', 'stream'] });
    assert.equal(rows.length, 1);
    assert.ok(rows[0].peerId.length <= 200 && rows[0].stream.length <= 64, 'both ids are capped');
    ledger.stop();
  });

  test('the route serves the rollup, clamps hours to the ledger retention and reports relay: null', async () => {
    const ledger = makeLedger(memFs());
    _setPeerTrafficLedgerForTests(ledger);
    try {
      let observed = null;
      const note = (entry) => observed === null && ledger.noteBytes(entry);
      note({ peerId: 'peer-a', stream: 'dial', direction: 'in', bytes: 10, nowMs: Date.now() });
      note({ peerId: 'peer-a', stream: 'dial', direction: 'out', bytes: 4, nowMs: Date.now() });

      const res = fakeRes();
      await _handlePeerLedger({ url: '/api/traffic/peer-ledger?hours=24&by=peerId,stream' }, res);
      assert.equal(res.out.status, 200);
      assert.equal(res.out.headers['Cache-Control'], 'no-store');
      const payload = JSON.parse(res.out.body);
      assert.equal(payload.ok, true);
      assert.equal(payload.relay, null, 'no core reader of the relay quota exists, so the field is an honest null');
      assert.equal(payload.window.untilMs - payload.window.sinceMs, 24 * 3600_000);
      assert.deepEqual(
        payload.rows.map((row) => `${row.peerId}|${row.stream}|${row.direction}|${row.bytes}`),
        ['peer-a|dial|in|10', 'peer-a|dial|out|4'],
      );

      const wide = fakeRes();
      await _handlePeerLedger({ url: '/api/traffic/peer-ledger?hours=99999' }, wide);
      assert.equal(JSON.parse(wide.out.body).window.untilMs - JSON.parse(wide.out.body).window.sinceMs, MAX_HOURS * 3600_000);

      const junk = fakeRes();
      await _handlePeerLedger({ url: '/api/traffic/peer-ledger?hours=not-a-number&by=' }, junk);
      const junkPayload = JSON.parse(junk.out.body);
      assert.equal(junkPayload.window.untilMs - junkPayload.window.sinceMs, 24 * 3600_000, 'a junk hours falls back to 24');
      assert.deepEqual(junkPayload.rows.map((row) => row.peerId), ['peer-a', 'peer-a'], 'an empty by falls back to peerId,stream');
    } finally {
      _resetPeerTrafficLedgerForTests();
    }
  });
});

function fakeRes() {
  const out = { status: 0, headers: null, body: '' };
  return { out, writeHead(status, headers) { out.status = status; out.headers = headers; }, end(text) { out.body = text; } };
}

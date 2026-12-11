'use strict';

// @test-inputs: ../lib/peer-traffic-accounting.js ../lib/api/peer-traffic-ledger.js
//
// The `via` axis of the persisted per-peer × stream × direction byte
// ledger: the key gains a 4th part, legacy 3-part files load as `via:'unknown'`, and the two new
// relay readers (`relaySeries`, `recentRelayBytes`) answer from the same store. Unit tier: fs/timers
// are injected, so nothing here touches the real filesystem, a real timer or a port. Every peer id,
// stream and path below is SYNTHETIC.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const {
  createPeerTrafficLedger,
  _setPeerTrafficLedgerForTests,
  _resetPeerTrafficLedgerForTests,
  LEDGER_VIAS,
  RELAY_BUCKET_MS,
  RELAY_RING_BUCKETS,
} = require('../lib/peer-traffic-accounting');
const { _handlePeerLedger } = require('../lib/api/peer-traffic-ledger');

const HOUR_MS = 3600_000;
// A fixed synthetic instant (2026-01-05T07:00:00Z) — the hour bucket all the tests below land in.
const T0 = Date.UTC(2026, 0, 5, 7, 0, 0);
const LEDGER_PATH = '/synthetic-data-dir/peer-traffic-ledger.json';
const SEP = '\u0000';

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

function fakeRes() {
  const out = { status: 0, headers: null, body: '' };
  return { out, writeHead(status, headers) { out.status = status; out.headers = headers; }, end(text) { out.body = text; } };
}

/** The stored hour map's key list for one hour key, read straight off the flushed JSON. */
function storedKeys(fs, hourKey = '2026-01-05T07') {
  const body = JSON.parse(fs.files.get(LEDGER_PATH).data);
  return Object.keys(body.hours[hourKey] || {});
}

describe('peer traffic ledger — the via axis', () => {
  test('the via vocabulary is the closed set lan|relay|direct|unknown', () => {
    assert.deepEqual(LEDGER_VIAS, ['lan', 'relay', 'direct', 'unknown']);
  });

  test('a note without via records unknown; a recognised via is kept; a bogus via folds to unknown', () => {
    const ledger = makeLedger(memFs());
    assert.equal(ledger.noteBytes({ peerId: 'peer-a', stream: 'dial', direction: 'in', bytes: 1, nowMs: T0 }), true);
    assert.equal(ledger.noteBytes({ peerId: 'peer-a', stream: 'dial', direction: 'in', bytes: 2, via: 'relay', nowMs: T0 }), true);
    assert.equal(ledger.noteBytes({ peerId: 'peer-a', stream: 'dial', direction: 'in', bytes: 4, via: 'carrier-pigeon', nowMs: T0 }), true);

    const rows = ledger.rollup({ sinceMs: T0, untilMs: T0, by: ['peerId', 'stream'] });
    assert.deepEqual(
      rows.map((row) => `${row.via}|${row.bytes}`).sort(),
      ['relay|2', 'unknown|5'],
      'the invented via was recorded as unknown, never invented',
    );
    ledger.stop();
  });

  test('rollup keeps via as an always-on key, so a relay leg never blends into a LAN one', () => {
    const fs = memFs();
    const ledger = makeLedger(fs);
    ledger.noteBytes({ peerId: 'peer-a', stream: 'dial', direction: 'in', bytes: 10, via: 'lan', nowMs: T0 });
    ledger.noteBytes({ peerId: 'peer-a', stream: 'dial', direction: 'in', bytes: 20, via: 'relay', nowMs: T0 });

    const rows = ledger.rollup({ sinceMs: T0, untilMs: T0, by: ['peerId', 'stream'] });
    assert.equal(rows.length, 2, 'two vias are two rows even under the same peer/stream/direction');
    assert.deepEqual(rows.map((row) => row.via).sort(), ['lan', 'relay']);
    assert.deepEqual(rows.map((row) => row.bytes).sort((a, b) => a - b), [10, 20]);
    ledger.stop();
  });

  test('hourlySeries emits one dense row per via present and a single zero row for an empty hour', () => {
    const ledger = makeLedger(memFs());
    ledger.noteBytes({ peerId: 'peer-a', stream: 'dial', direction: 'in', bytes: 3, via: 'lan', nowMs: T0 });
    ledger.noteBytes({ peerId: 'peer-a', stream: 'dial', direction: 'out', bytes: 4, via: 'lan', nowMs: T0 });
    ledger.noteBytes({ peerId: 'peer-a', stream: 'dial', direction: 'in', bytes: 100, via: 'relay', nowMs: T0 });

    const series = ledger.hourlySeries({ days: 1, nowMs: T0 });
    // 24 empty hours + the current hour's two via rows.
    assert.equal(series.length, 26, 'one dense row per hour per via present');
    const current = series.filter((row) => row.hourUtc === '2026-01-05T07');
    assert.deepEqual(current.map((row) => `${row.via}|${row.bytesIn}|${row.bytesOut}`).sort(), ['lan|3|4', 'relay|100|0']);
    assert.equal(series[0].via, null, 'an hour with no data is a single via:null zero row');
    assert.equal(series[0].bytes, 0);
    ledger.stop();
  });

  test('relaySeries counts only via:relay bytes, densely, with per-direction in/out fields', () => {
    const ledger = makeLedger(memFs());
    ledger.noteBytes({ peerId: 'peer-a', stream: 'dial', direction: 'in', bytes: 7, via: 'lan', nowMs: T0 });
    ledger.noteBytes({ peerId: 'peer-a', stream: 'dial', direction: 'in', bytes: 11, via: 'relay', nowMs: T0 });
    ledger.noteBytes({ peerId: 'peer-a', stream: 'dial', direction: 'out', bytes: 13, via: 'relay', nowMs: T0 });
    ledger.noteBytes({ peerId: 'peer-b', stream: 'dial', direction: 'in', bytes: 17, via: 'direct', nowMs: T0 - 2 * HOUR_MS });

    const series = ledger.relaySeries({ days: 1, nowMs: T0 });
    assert.equal(series.length, 25, 'dense: one row per hour, inclusive of the current hour');
    const last = series[series.length - 1];
    assert.deepEqual(last, { hourUtc: '2026-01-05T07', in: 11, out: 13, bytes: 24 });
    assert.equal(series[0].bytes, 0, 'an hour with no relay data is a zero row');
    assert.equal(series.reduce((sum, row) => sum + row.bytes, 0), 24, 'lan and direct bytes are excluded');
    ledger.stop();
  });

  test('recentRelayBytes reads the 5-minute ring and honours the window', () => {
    const ledger = makeLedger(memFs());
    assert.equal(RELAY_BUCKET_MS, 300_000);
    assert.equal(RELAY_RING_BUCKETS, 12);
    ledger.noteBytes({ peerId: 'peer-a', stream: 'dial', direction: 'in', bytes: 5, via: 'relay', nowMs: T0 });
    ledger.noteBytes({ peerId: 'peer-a', stream: 'dial', direction: 'in', bytes: 6, via: 'lan', nowMs: T0 });
    ledger.noteBytes({ peerId: 'peer-a', stream: 'dial', direction: 'out', bytes: 9, via: 'relay', nowMs: T0 - 10 * 60_000 });

    assert.equal(ledger.recentRelayBytes({ nowMs: T0 }), 14, 'both relay notes are inside the default 60-minute window');
    assert.equal(ledger.recentRelayBytes({ windowMs: 5 * 60_000, nowMs: T0 }), 5, 'only the newest bucket is inside a 5-minute window');
    assert.equal(ledger.recentRelayBytes({ windowMs: 5 * 60_000, nowMs: T0 + 2 * HOUR_MS }), 0, 'a stale ring reads zero');
    ledger.stop();
  });

  test('the ring is bounded: a note far outside the ring drops the oldest bucket', () => {
    const ledger = makeLedger(memFs());
    ledger.noteBytes({ peerId: 'peer-a', stream: 'dial', direction: 'in', bytes: 1, via: 'relay', nowMs: T0 });
    ledger.noteBytes({ peerId: 'peer-a', stream: 'dial', direction: 'in', bytes: 2, via: 'relay', nowMs: T0 + RELAY_RING_BUCKETS * RELAY_BUCKET_MS });
    assert.equal(ledger.recentRelayBytes({ nowMs: T0 + RELAY_RING_BUCKETS * RELAY_BUCKET_MS }), 2,
      'the bucket older than the ring was evicted, so it no longer counts');
    ledger.stop();
  });

  test('a legacy 3-part file loads as unknown and the next flush writes 4-part keys', async () => {
    const fs = memFs();
    // A legacy file: keys are `peerId␀stream␀direction`, no via part.
    fs.files.set(LEDGER_PATH, {
      data: `${JSON.stringify({
        version: 1,
        hours: {
          '2026-01-05T07': {
            [`peer-old${SEP}unit${SEP}in`]: [1234, 7],
            [`peer-old${SEP}unit${SEP}out`]: [56, 2],
          },
        },
      })}\n`,
      options: null,
    });

    const ledger = makeLedger(fs);
    await ledger.ready;
    const loaded = ledger.rollup({ sinceMs: T0, untilMs: T0, by: ['peerId', 'stream'] });
    assert.deepEqual(
      loaded.map((row) => `${row.peerId}|${row.stream}|${row.direction}|${row.via}|${row.bytes}`),
      ['peer-old|unit|in|unknown|1234', 'peer-old|unit|out|unknown|56'],
      'a legacy row reads as via:unknown',
    );

    // The next flush re-spells every key with the via part.
    ledger.noteBytes({ peerId: 'peer-new', stream: 'unit', direction: 'in', bytes: 1, via: 'relay', nowMs: T0 });
    await ledger.flush();
    assert.deepEqual(storedKeys(fs).sort(), [
      `peer-new${SEP}unit${SEP}in${SEP}relay`,
      `peer-old${SEP}unit${SEP}in${SEP}unknown`,
      `peer-old${SEP}unit${SEP}out${SEP}unknown`,
    ].sort(), 'every stored key now carries its via part');

    // And the reload agrees (direction is always a key, so peer-old yields two rows).
    const reloaded = makeLedger(fs);
    await reloaded.ready;
    assert.deepEqual(
      reloaded.rollup({ sinceMs: T0, untilMs: T0, by: ['peerId'] })
        .map((row) => `${row.peerId}|${row.direction}|${row.via}|${row.bytes}`).sort(),
      ['peer-new|in|relay|1', 'peer-old|in|unknown|1234', 'peer-old|out|unknown|56'],
    );
    ledger.stop();
    reloaded.stop();
  });

  test('a 4-part key with an unknown via word still loads, folded to unknown', async () => {
    const fs = memFs();
    fs.files.set(LEDGER_PATH, {
      data: `${JSON.stringify({
        version: 1,
        hours: { '2026-01-05T07': { [`peer-a${SEP}unit${SEP}in${SEP}teleport`]: [5, 1] } },
      })}\n`,
      options: null,
    });
    const ledger = makeLedger(fs);
    await ledger.ready;
    const rows = ledger.rollup({ sinceMs: T0, untilMs: T0, by: ['peerId'] });
    assert.deepEqual(rows.map((row) => `${row.via}|${row.bytes}`), ['unknown|5']);
    ledger.stop();
  });

  test('a 2-part or unknown-direction key is dropped on load rather than mis-read', async () => {
    const fs = memFs();
    fs.files.set(LEDGER_PATH, {
      data: `${JSON.stringify({
        version: 1,
        hours: {
          '2026-01-05T07': {
            [`peer-a${SEP}unit`]: [9, 1],
            [`peer-a${SEP}unit${SEP}sideways`]: [9, 1],
            [`peer-ok${SEP}unit${SEP}in${SEP}lan`]: [3, 1],
          },
        },
      })}\n`,
      options: null,
    });
    const ledger = makeLedger(fs);
    await ledger.ready;
    const rows = ledger.rollup({ sinceMs: T0, untilMs: T0, by: ['peerId'] });
    assert.deepEqual(rows.map((row) => `${row.peerId}|${row.via}|${row.bytes}`), ['peer-ok|lan|3']);
    ledger.stop();
  });

  test('the read route serves rows that carry via', async () => {
    const ledger = makeLedger(memFs());
    _setPeerTrafficLedgerForTests(ledger);
    try {
      ledger.noteBytes({ peerId: 'peer-a', stream: 'dial', direction: 'in', bytes: 10, via: 'relay', nowMs: Date.now() });
      ledger.noteBytes({ peerId: 'peer-a', stream: 'dial', direction: 'out', bytes: 4, via: 'lan', nowMs: Date.now() });

      const res = fakeRes();
      await _handlePeerLedger({ url: '/api/traffic/peer-ledger?hours=24&by=peerId,stream' }, res);
      assert.equal(res.out.status, 200);
      const payload = JSON.parse(res.out.body);
      assert.deepEqual(
        payload.rows.map((row) => `${row.peerId}|${row.stream}|${row.direction}|${row.via}|${row.bytes}`),
        ['peer-a|dial|in|relay|10', 'peer-a|dial|out|lan|4'],
      );
    } finally {
      _resetPeerTrafficLedgerForTests();
    }
  });
});

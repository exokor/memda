'use strict';
// @test-inputs: ../lib/landing/port-census.js ../lib/landing/verifier-hold-probe.js
//
//   the ephemeral range is READ from the running host (/proc/sys/net/ipv4/ip_local_port_range)
//          and `total === last - first + 1`; no number is written into source or assertion (the host's
//          own value is computed from the file here and compared).
//   `starved` flips on LAND_PORT_STARVED_FRACTION of the range, on both sides of the boundary,
//          driven by an INJECTED probe — no real socket table, and no test binds a port.
//   ONE `port_census` row per verify, carrying `ephemeral.total`, `estab`, `headroom`,
//          `starved` — appended through the queue's own metrics appender by `runPortPreflight`, which
//          `verifier-hold-probe.js#holdBeforeGate` (the verify's preflight site) calls.
//   a probe that THROWS degrades to "census unavailable" and the verify proceeds: nothing here
//          may fail a run by itself.
//
// Every world is a scratch directory under os.tmpdir() (no in-tree writes); nothing is spawned.

const { test, describe, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const portCensus = require('../lib/landing/port-census');
const holdProbe = require('../lib/landing/verifier-hold-probe');
const { projectDirs } = require('../../../tools/lib-repo-layout');
const { readLogicalSource } = require('./helpers/source-slice');

// The project directory comes from the tree's own layout table (never a literal — tools/layout-literal-lint.js).
const CTM_DIR = projectDirs().ctm;

const roots = [];
function mkRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'port-census-'));
  roots.push(root);
  return root;
}
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

// The metrics rows a root holds, as the queue's own appender writes them (one JSON object per line).
function metricRows(root) {
  const dir = path.join(root, 'metrics');
  if (!fs.existsSync(dir)) return [];
  const rows = [];
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    if (!file.endsWith('.jsonl')) continue;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (line.trim()) rows.push(JSON.parse(line));
    }
  }
  return rows;
}

// The switch is read per call (`boolFlag`/`intFlag`), so a case saves and restores it itself. A
// module-top-level write is what is forbidden; this is one case's own scope.
async function withEnv(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return await fn();
  } finally {
    if (saved === null) delete process.env[name]; else process.env[name] = saved;
  }
}

// A probe with a SYNTHETIC range: the census arithmetic is asserted against it, never against a number
// this host happens to have (the rule that the real total is computed, not spelled).
const SYNTHETIC_TOTAL = 1000;
function probeWith(estab) {
  return () => ({ ephemeral: { first: 1, last: SYNTHETIC_TOTAL, total: SYNTHETIC_TOTAL }, estab });
}

// ================================================================================================
// the range is read from the host, and `total` is the arithmetic, never a constant
// ================================================================================================

describe('the ephemeral range comes from the running host', () => {
  test('readEphemeralRange reads /proc/sys/net/ipv4/ip_local_port_range and totals last - first + 1', (t) => {
    let text = null;
    try {
      text = fs.readFileSync(portCensus.EPHEMERAL_RANGE_PATH, 'utf8');
    } catch {
      /* expected: a host with no procfs (macOS) -- the skip below is the loud path for it */
    }
    if (text === null) {
      t.skip(`no ${portCensus.EPHEMERAL_RANGE_PATH} on this host — the census is unavailable here, and nothing may assert a macOS number on it`);
      return;
    }
    const [first, last] = text.trim().split(/\s+/).map(Number);
    const range = portCensus.readEphemeralRange();
    assert.ok(range, 'the real host read answers');
    assert.strictEqual(range.first, first, 'the first port is the file’s own first integer');
    assert.strictEqual(range.last, last, 'the last port is the file’s own second integer');
    assert.strictEqual(range.total, last - first + 1, 'total === last - first + 1');
    assert.ok(range.total > 0 && Number.isInteger(range.total));
  });

  test('the module never spells a range total (28,232 is computed here, never asserted as a literal)', () => {
    const source = readLogicalSource(`${CTM_DIR}/lib/landing/port-census.js`);
    // The host's measured total; if this ever appears in the source the read has become a constant.
    // A host with no procfs (macOS) has no measured total; the Linux default range's total
    // (60999 - 32768 + 1, computed here) stands in, so the guard still runs there.
    const range = portCensus.readEphemeralRange();
    const total = range ? range.total : 60999 - 32768 + 1;
    assert.ok(!source.includes(String(total)), `port-census.js must not hardcode the range total (${total})`);
    assert.ok(source.includes(portCensus.EPHEMERAL_RANGE_PATH), 'and it must name the kernel file it reads');
  });

  test('an unreadable or malformed file is `unavailable`, never an error', () => {
    assert.strictEqual(portCensus.readEphemeralRange({ readFile: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } }), null);
    assert.strictEqual(portCensus.readEphemeralRange({ readFile: () => 'not a range' }), null);
    assert.strictEqual(portCensus.readEphemeralRange({ readFile: () => '60999 32768' }), null, 'a reversed range is refused');
    assert.deepStrictEqual(portCensus.readEphemeralRange({ readFile: () => '32768\t60999\n' }), { first: 32768, last: 60999, total: 60999 - 32768 + 1 });
  });

  test('the production probe counts this host’s own table', async () => {
    const census = await portCensus.portCensus();
    const range = portCensus.readEphemeralRange();
    if (!range) {
      assert.strictEqual(census.unavailable, true, 'no procfs: unavailable, and starved is false');
      assert.strictEqual(census.starved, false);
      return;
    }
    assert.strictEqual(census.ephemeral.total, range.total, 'the census carries the host’s own total');
    assert.ok(Number.isInteger(census.estab) && census.estab >= 0, `estab is a count, got ${census.estab}`);
    assert.strictEqual(census.headroom, range.total - census.estab, 'headroom === total - estab');
    assert.strictEqual(census.starved, false, 'an idle box is not starved');
  });
});

// ================================================================================================
// the starvation line
// ================================================================================================

describe('starved flips on the fraction, both sides of the boundary', () => {
  test('at the default line the boundary itself is NOT starved, and one more socket IS', async () => {
    assert.strictEqual(portCensus.STARVED_FRACTION_DEFAULT, 0.5);
    const line = SYNTHETIC_TOTAL * portCensus.STARVED_FRACTION_DEFAULT;
    const half = await portCensus.portCensus({ probe: probeWith(line) });
    assert.strictEqual(half.starved, false, 'estab === total * fraction is not yet starvation');
    assert.strictEqual(half.headroom, SYNTHETIC_TOTAL - line);
    const over = await portCensus.portCensus({ probe: probeWith(line + 1) });
    assert.strictEqual(over.starved, true, 'one socket past the line is starvation');
    const way = await portCensus.portCensus({ probe: probeWith(SYNTHETIC_TOTAL) });
    assert.strictEqual(way.starved, true);
  });

  test('the line is read per call from LAND_PORT_STARVED_FRACTION', async () => {
    const quarter = SYNTHETIC_TOTAL * 0.25;
    // Same census, two lines: 30% is starved at a 25% line and clear at the 50% default.
    await withEnv('LAND_PORT_STARVED_FRACTION', '0.25', async () => {
      assert.strictEqual(portCensus.starvedFraction(), 0.25);
      assert.strictEqual((await portCensus.portCensus({ probe: probeWith(quarter + 1) })).starved, true);
    });
    await withEnv('LAND_PORT_STARVED_FRACTION', null, async () => {
      assert.strictEqual(portCensus.starvedFraction(), portCensus.STARVED_FRACTION_DEFAULT);
      assert.strictEqual((await portCensus.portCensus({ probe: probeWith(quarter + 1) })).starved, false);
    });
    // A value that would disable the line is never honoured (the cap is a safety net).
    for (const bad of ['0', '-1', '', 'abc', '2']) {
      await withEnv('LAND_PORT_STARVED_FRACTION', bad, async () => {
        assert.strictEqual(portCensus.starvedFraction(), portCensus.STARVED_FRACTION_DEFAULT, `${JSON.stringify(bad)} falls back`);
      });
    }
  });

  test('an explicit fraction overrides the flag, and an unavailable census is never starved', async () => {
    const census = await portCensus.portCensus({ probe: probeWith(10), fraction: 0.001 });
    assert.strictEqual(census.starved, true, '10 of 1000 is past a 0.1% line');
    assert.strictEqual(portCensus.isStarved(census, 0.5), false, 'and clear at the default');
    const unavailable = await portCensus.portCensus({ probe: () => ({ ephemeral: null, estab: null }) });
    assert.strictEqual(unavailable.unavailable, true);
    assert.strictEqual(unavailable.starved, false, 'a measurement nobody made is never a starvation claim');
    assert.strictEqual(unavailable.estab, null);
    assert.strictEqual(unavailable.headroom, null);
  });
});

// ================================================================================================
// the parser — what "established loopback sockets" means, and the kernel's own state codes
// ================================================================================================

// /proc/net/tcp{,6} rows, in the kernel's format: `<sl>: <local> <rem> <st> …`. States are hex —
// 01 ESTABLISHED, 06 TIME_WAIT, 0A LISTEN (include/net/tcp_states.h; the mirror is
// /usr/include/netinet/tcp.h's `TCP_ESTABLISHED = 1` … `TCP_LISTEN = 10`).
const TCP_TABLE = [
  '  sl  local_address rem_address   st tx_queue rx_queue',
  '   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000', // LISTEN on 127.0.0.1 — not established
  '   1: 0100007F:C001 0100007F:1F90 01 00000000:00000000', // ESTABLISHED loopback — counted
  '   2: 0200007F:C002 0100007F:1F90 01 00000000:00000000', // ESTABLISHED 127.0.0.2 — counted
  '   3: 4A0200C0:C003 14A8454F:01BB 01 00000000:00000000', // ESTABLISHED to a foreign peer (192.0.2.74, RFC 5737) — not loopback
  '   4: 0100007F:C004 0100007F:1F90 06 00000000:00000000', // TIME_WAIT — not established
].join('\n');
const TCP6_TABLE = [
  '  sl  local_address                         remote_address                        st',
  '   0: 00000000000000000000000000000000:1494 00000000000000000000000000000000:0000 0A 00000000:00000000', // LISTEN [::]
  '   1: 00000000000000000000000001000000:9C40 00000000000000000000000001000000:9C41 01 00000000:00000000', // ::1 — counted
  '   2: 0000000000000000FFFF00000100007F:9C42 0000000000000000FFFF00000100007F:9C43 01 00000000:00000000', // ::ffff:127.0.0.1 — counted
  '   3: 0000000000000000FFFF00004A0200C0:9C44 0000000000000000FFFF00005B4F4514:01BB 01 00000000:00000000', // ::ffff:192.0.2.74 — not loopback
].join('\n');

describe('the socket table reader', () => {
  test('counts ESTABLISHED LOOPBACK rows only — LISTEN, TIME_WAIT and foreign peers are not headroom', () => {
    assert.strictEqual(portCensus.countEstablishedLoopback(TCP_TABLE, ''), 2);
    assert.strictEqual(portCensus.countEstablishedLoopback('', TCP6_TABLE), 2);
    assert.strictEqual(portCensus.countEstablishedLoopback(TCP_TABLE, TCP6_TABLE), 4);
    assert.strictEqual(portCensus.countEstablishedLoopback(null, undefined), 0, 'an unreadable table is zero rows');
    assert.strictEqual(portCensus.countEstablishedLoopback('', ''), 0);
  });

  test('the loopback test reads the kernel’s byte-reversed address form', () => {
    assert.strictEqual(portCensus.isLoopbackHex('0100007F:1F90', '4'), true, '127.0.0.1');
    assert.strictEqual(portCensus.isLoopbackHex('0200007F:1F90', '4'), true, '127.0.0.2');
    assert.strictEqual(portCensus.isLoopbackHex('4A0200C0:1F90', '4'), false, '192.0.2.74');
    // The naive big-endian spelling is a DIFFERENT address (1.0.0.127) — the byte order is not free.
    assert.strictEqual(portCensus.isLoopbackHex('7F000001:1F90', '4'), false, '1.0.0.127 is not loopback');
    assert.strictEqual(portCensus.isLoopbackHex('00000000000000000000000001000000:1F90', '6'), true, '::1');
    assert.strictEqual(portCensus.isLoopbackHex('0000000000000000FFFF00000100007F:1F90', '6'), true, '::ffff:127.0.0.1');
    assert.strictEqual(portCensus.isLoopbackHex('0000000000000000FFFF00004A0200C0:1F90', '6'), false, '::ffff:192.0.2.74');
    assert.strictEqual(portCensus.isLoopbackHex('00000000000000000000000000000000:1F90', '6'), false, '[::] is not loopback');
  });

  test('the production probe agrees with an independent count over the same bytes', async () => {
    const range = portCensus.readEphemeralRange();
    if (!range) {
      assert.strictEqual((await portCensus.portCensus()).unavailable, true);
      return;
    }
    // The socket table of a LIVE box changes between two reads — this is a scratch cache, not a second
    // measurement, so the cross-check below counts exactly the bytes the probe counted (a flaky test is
    // not evidence about the parser).
    const bytes = new Map();
    const readFile = (file) => {
      if (!bytes.has(file)) bytes.set(file, fs.readFileSync(file, 'utf8'));
      return bytes.get(file);
    };
    const probe = portCensus.defaultProbe({ readFile });
    assert.strictEqual(probe.ephemeral.total, range.total);
    // An independent count of the same two tables: every row whose state is exactly `01` and whose local
    // address is loopback. Restating the rule here is the point — it is the cross-check.
    let expected = 0;
    for (const [file, family] of [[portCensus.TCP_PATH, '4'], [portCensus.TCP6_PATH, '6']]) {
      const text = bytes.get(file);
      if (text === undefined) continue; // the v6 table may be absent on a v4-only host
      for (const line of text.split('\n')) {
        const columns = line.trim().split(/\s+/);
        if (columns.length >= 4 && columns[3] === '01' && portCensus.isLoopbackHex(columns[1], family)) expected += 1;
      }
    }
    assert.strictEqual(probe.estab, expected, 'the census counts exactly the established loopback rows');
    assert.ok(expected > 0, 'this host has loopback sockets — the count is not vacuous');
  });
});

// ================================================================================================
// one `port_census` row per verify
// ================================================================================================

// A runner context over a scratch root (the census needs only `root`).
function ctxFor(root) {
  return { root, cwd: root };
}

describe('one port_census row per verify', () => {
  test('holdBeforeGate writes exactly one row, with the four census facts', async () => {
    const root = mkRoot();
    const censusProbe = probeWith(3);
    const held = await holdProbe.holdBeforeGate({
      ctx: ctxFor(root),
      due: { target: 'main', tip: 'a'.repeat(40), validated: 'b'.repeat(40) },
      base: 'c'.repeat(40),
      jobId: `verify-main-${'a'.repeat(12)}`,
      deps: { censusProbe },
    });
    assert.strictEqual(held, null, 'the preflight never holds a run by itself');
    const rows = metricRows(root).filter((row) => row.event === 'port_census');
    assert.strictEqual(rows.length, 1, `exactly one port_census row per verify: ${JSON.stringify(metricRows(root))}`);
    const [row] = rows;
    assert.strictEqual(row.contract, 2, 'an EVENT row carries the metrics contract');
    assert.strictEqual(row.ephemeral.total, SYNTHETIC_TOTAL, 'ephemeral.total');
    assert.strictEqual(row.estab, 3, 'estab');
    assert.strictEqual(row.headroom, SYNTHETIC_TOTAL - 3, 'headroom');
    assert.strictEqual(row.starved, false, 'starved');
    assert.strictEqual(row.jobId, `verify-main-${'a'.repeat(12)}`, 'the row names the run it measured');
    assert.strictEqual(row.target, 'main');
    assert.strictEqual(row.tip, 'a'.repeat(40));
    assert.ok(!('verdict' in row) && !('identities' in row), 'it is its own row type, not a field on the verify row');
  });

  test('a starved census is recorded as starved and sets the run-level flag', async () => {
    const root = mkRoot();
    const job = { id: 'verify-main-1', target: 'main', tip: 'd'.repeat(40) };
    const census = await portCensus.runPortPreflight(root, job, { probe: probeWith(SYNTHETIC_TOTAL) });
    assert.strictEqual(census.starved, true);
    assert.strictEqual(job.portStarved, true, 'the flag rides on the run record failure-identity reads');
    const rows = metricRows(root).filter((row) => row.event === 'port_census');
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].starved, true);
    assert.strictEqual(rows[0].estab, SYNTHETIC_TOTAL);
    assert.strictEqual(rows[0].headroom, 0);
  });

  test('two verifies write two rows — the row is per run, not per process', async () => {
    const root = mkRoot();
    await portCensus.runPortPreflight(root, { id: 'verify-main-1' }, { probe: probeWith(1) });
    await portCensus.runPortPreflight(root, { id: 'verify-main-2' }, { probe: probeWith(2) });
    const rows = metricRows(root).filter((row) => row.event === 'port_census');
    assert.deepStrictEqual(rows.map((row) => row.jobId), ['verify-main-1', 'verify-main-2']);
    assert.deepStrictEqual(rows.map((row) => row.estab), [1, 2]);
  });
});

// ================================================================================================
// the preflight never fails a run by itself
// ================================================================================================

describe('a probe that throws degrades to "census unavailable"', () => {
  test('portCensus resolves `unavailable` for a throwing probe', async () => {
    for (const probe of [
      () => { throw new Error('boom'); },
      async () => { throw new Error('boom later'); },
      () => ({}),
      () => null,
      () => ({ ephemeral: { first: 1, last: 0, total: -1 }, estab: 5 }),
      () => ({ ephemeral: { first: 1, last: 100, total: 100 }, estab: null }),
    ]) {
      const census = await portCensus.portCensus({ probe });
      assert.strictEqual(census.unavailable, true, `${probe} measured nothing`);
      assert.strictEqual(census.starved, false, 'nothing is starved unless it was measured');
      assert.strictEqual(census.estab, null);
      assert.strictEqual(census.headroom, null);
    }
  });

  test('a probe that is not a function falls back to the production probe', async () => {
    const census = await portCensus.portCensus({ probe: 'not a function' });
    if (portCensus.readEphemeralRange() === null) {
      assert.strictEqual(census.unavailable, true);
      return;
    }
    assert.ok(Number.isInteger(census.estab), 'the host’s own table answered');
  });

  test('the verify proceeds: a throwing probe yields no hold and one `unavailable` row', async () => {
    const root = mkRoot();
    const deps = { censusProbe: () => { throw new Error('no procfs'); } };
    const held = await holdProbe.holdBeforeGate({
      ctx: ctxFor(root),
      due: { target: 'main', tip: 'e'.repeat(40), validated: 'f'.repeat(40) },
      base: 'f'.repeat(40),
      jobId: 'verify-main-throw',
      deps,
    });
    assert.strictEqual(held, null, 'the run proceeds unchanged');
    assert.strictEqual(deps.portStarved, false, 'and the run is not marked starved by a failed probe');
    const rows = metricRows(root).filter((row) => row.event === 'port_census');
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].unavailable, true);
    assert.strictEqual(rows[0].starved, false);
    assert.strictEqual(rows[0].estab, null);
    assert.strictEqual(rows[0].headroom, null);
  });

  test('an unwritable metrics directory cannot fail the verify either', async () => {
    const root = mkRoot();
    // `metricsDir(root)` is `<root>/metrics`; a regular file there makes the appender throw. The census
    // still answers, and `portPreflight` still resolves.
    fs.writeFileSync(path.join(root, 'metrics'), 'not a directory\n');
    const census = await holdProbe.portPreflight({
      ctx: ctxFor(root),
      due: { target: 'main', tip: 'a'.repeat(40) },
      jobId: 'verify-main-metrics',
      deps: { censusProbe: probeWith(0) },
    });
    assert.ok(census, 'the census is still returned');
    assert.strictEqual(census.estab, 0);
    assert.strictEqual(census.starved, false);
  });

  test('portPreflight reports a preflight that could not run at all, without throwing', async () => {
    const census = await holdProbe.portPreflight({
      ctx: { root: null, cwd: null },
      due: { target: 'main', tip: 'b'.repeat(40) },
      jobId: 'verify-main-nullroot',
      deps: { censusProbe: probeWith(0) },
    });
    // `appendMetric(null, …)` throws (path.join(null) is a TypeError) — swallowed, census returned.
    assert.ok(census && typeof census.starved === 'boolean');
  });
});

'use strict';

// Tests for bin/stall-waits-report.js.
//
// The report folds stall rows into one ranked table so the top blocking site can be named from
// data. Everything here is pure file I/O: fixtures are written under os.tmpdir() (hygiene --
// no in-tree writes) and removed at the end. `aggregate()` takes an injected `now` so the
// `--hours` window is deterministic -- no wall clock, no flake.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { aggregate, main } = require('../bin/stall-waits-report');

const T0 = 1_800_000_000_000; // fixed fake epoch
const HOUR_MS = 3600000;

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stall-waits-report-'));

function writeFixture(name, lines) {
  const file = path.join(tmpRoot, name);
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

/** Runs main() with a captured stdout, returning { code, text }. */
async function runMain(argv) {
  let text = '';
  const out = { write: (chunk) => { text += String(chunk); return true; } };
  const code = await main(argv, { stdout: out });
  return { code, text };
}

test.after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

// ------------------------------------------------------------------------------------------
// A fixture of 4 lines (2 rows with waits, 1 row without, 1 bad line) gives the expected
// table/totals, and --json gives the same numbers.
// ------------------------------------------------------------------------------------------

// Row A: 10 s blocked, 80 samples -> fdatasync 60/80 (7.5 s), read 20/80 (2.5 s).
// Row B: 4 s blocked, 40 samples -> fdatasync 10/40 (1.0 s), epoll_pwait 30/40 (3.0 s).
// Row C: 5 s blocked, no waits -> rowsWithoutWaits.
// Line 4: not JSON -> badLines.
const FIXTURE_A = [
  JSON.stringify({
    role: 'ctm-server',
    instance: 'primary',
    startedAt: T0 - 1000,
    blockedMs: 10000,
    class: 'io-wait',
    linux: {
      state: 'D',
      wchan: '0',
      waits: [
        { syscall: 'fdatasync', target: '/tmp/ctm-test/a.db', wchan: 'jbd2_log_wait_commit', state: 'D', samples: 60 },
        { syscall: 'read', wchan: 'anon_pipe_read', state: 'D', samples: 20 },
      ],
      waitSamples: 80,
      otherSamples: 0,
    },
  }),
  JSON.stringify({
    role: 'ctm-server',
    instance: 'primary',
    startedAt: T0 - 2000,
    blockedMs: 4000,
    class: 'syscall-other',
    linux: {
      state: 'D',
      waits: [
        { syscall: 'fdatasync', target: '/tmp/ctm-test/a.db', wchan: 'jbd2_log_wait_commit', state: 'D', samples: 10 },
        { syscall: 'epoll_pwait', wchan: 'ep_poll', state: 'D', samples: 30 },
      ],
      waitSamples: 40,
    },
  }),
  JSON.stringify({ role: 'ctm-server', instance: 'primary', startedAt: T0 - 3000, blockedMs: 5000, class: 'page-in', linux: { state: 'D', wchan: '0' } }),
  '{ this is not json',
];

test('aggregate() folds the 4-line fixture into the expected table', async () => {
  const file = writeFixture('four-lines.jsonl', FIXTURE_A);
  const report = await aggregate({ file, now: T0, hours: 24, minMs: 1000 });

  assert.deepEqual(report.totals, {
    rowsConsidered: 3,
    rowsWithWaits: 2,
    rowsWithoutWaits: 1,
    badLines: 1,
    blockedMsConsidered: 19000,
  });

  // Sorted by est. blocked ms desc: fdatasync 8,500 · epoll_pwait 3,000 · read 2,500.
  assert.deepEqual(report.waits, [
    { syscall: 'fdatasync', target: '/tmp/ctm-test/a.db', wchan: 'jbd2_log_wait_commit', rows: 2, samples: 70, estMs: 8500 },
    { syscall: 'epoll_pwait', target: '', wchan: 'ep_poll', rows: 1, samples: 30, estMs: 3000 },
    { syscall: 'read', target: '', wchan: 'anon_pipe_read', rows: 1, samples: 20, estMs: 2500 },
  ]);
});

test('the table prints the ranked rows and the totals line', async () => {
  const file = writeFixture('four-lines-table.jsonl', FIXTURE_A);
  const { code, text } = await runMain(['--file', file, '--hours', '24', '--min-ms', '1000']);

  assert.equal(code, 0);
  const lines = text.trimEnd().split('\n');
  assert.match(lines[0], /syscall\s+target\s+wchan\s+rows\s+samples\s+est\. blocked ms/, 'header');
  // The first data row is the top site by est. blocked ms.
  assert.match(lines[1], /^fdatasync\s+\/tmp\/ctm-test\/a\.db\s+jbd2_log_wait_commit\s+2\s+70\s+8,500$/);
  assert.match(lines[2], /^epoll_pwait\s+ep_poll\s+1\s+30\s+3,000$/);
  assert.match(lines[3], /^read\s+anon_pipe_read\s+1\s+20\s+2,500$/);
  assert.match(lines[4], /rows considered 3 · with waits 2 · without waits 1 · bad lines 1 · blocked ms considered 19,000/);
});

test('--json prints { totals, waits } with the same numbers as the table', async () => {
  const file = writeFixture('four-lines-json.jsonl', FIXTURE_A);
  const direct = await aggregate({ file, now: T0, hours: 24, minMs: 1000 });
  const { code, text } = await runMain(['--file', file, '--hours', '24', '--min-ms', '1000', '--json']);

  assert.equal(code, 0);
  const parsed = JSON.parse(text);
  assert.deepEqual(parsed, direct);
  assert.deepEqual(Object.keys(parsed).sort(), ['totals', 'waits']);
  // The table's numbers and the JSON's numbers are the same figures.
  assert.equal(parsed.waits[0].estMs, 8500);
  assert.equal(parsed.totals.blockedMsConsidered, 19000);
});

test('a bad line is counted, never thrown', async () => {
  const file = writeFixture('bad-lines.jsonl', ['not json at all', '{ "role": ', '', JSON.stringify({ role: 'ctm-server', instance: 'primary', startedAt: T0 - 1, blockedMs: 2000, linux: null })]);
  const report = await aggregate({ file, now: T0 });
  assert.equal(report.totals.badLines, 2, 'two unparsable lines');
  assert.equal(report.totals.rowsConsidered, 1, 'the one good row (no waits) still counts');
  assert.equal(report.totals.rowsWithoutWaits, 1);
  assert.deepEqual(report.waits, []);
});

test('rows without a usable linux.waits array count as without waits; string samples coerce', async () => {
  // Shapes a real append-only log can hold that the 4-line fixture does not: a missing `linux`
  // key, an empty `waits`, a non-array `waits`, a non-object JSON line, and numeric strings.
  const file = writeFixture('odd-shapes.jsonl', [
    JSON.stringify({ role: 'ctm-server', instance: 'primary', startedAt: T0 - 1, blockedMs: 9000 }),
    JSON.stringify({ role: 'ctm-server', instance: 'primary', startedAt: T0 - 2, blockedMs: 8000, linux: { waits: [] } }),
    JSON.stringify({ role: 'ctm-server', instance: 'primary', startedAt: T0 - 3, blockedMs: 7000, linux: { waits: { nope: 1 } } }),
    '42',
    JSON.stringify({ role: 'ctm-server', instance: 'primary', startedAt: T0 - 4, blockedMs: 5000, linux: { waits: [{ syscall: 'read', samples: '20' }], waitSamples: '40' } }),
  ]);
  const report = await aggregate({ file, now: T0 });
  assert.equal(report.totals.rowsConsidered, 4, 'three without waits + the one string-sample row');
  assert.equal(report.totals.rowsWithoutWaits, 3);
  assert.equal(report.totals.rowsWithWaits, 1);
  assert.equal(report.totals.badLines, 1, 'a JSON scalar is not a row object');
  assert.deepEqual(report.waits, [{ syscall: 'read', target: '', wchan: '', rows: 1, samples: 20, estMs: 2500 }], '5000 * 20 / 40');
});

test('a zero-sample entry contributes no time but the row still counts as with-waits', async () => {
  const file = writeFixture('zero-samples.jsonl', [
    JSON.stringify({ role: 'ctm-server', instance: 'primary', startedAt: T0 - 1, blockedMs: 4000, linux: { waits: [{ syscall: 'read', samples: 0 }, { wchan: 'ep_poll', samples: 10 }], waitSamples: 10 } }),
  ]);
  const report = await aggregate({ file, now: T0 });
  assert.equal(report.totals.rowsWithWaits, 1);
  assert.deepEqual(report.waits, [{ syscall: '', target: '', wchan: 'ep_poll', rows: 1, samples: 10, estMs: 4000 }]);
});

test('otherSamples stays in the denominator (a window that spilled past the cap is not over-attributed)', async () => {
  // 9000 ms blocked, 160 total samples but only the top-5 entry (131) is in `waits`: the key's
  // share is 131/160, NOT 131/131.
  const file = writeFixture('other-samples.jsonl', [
    JSON.stringify({ role: 'ctm-server', instance: 'primary', startedAt: T0 - 1, blockedMs: 9000, linux: { waits: [{ syscall: 'fdatasync', samples: 131 }], waitSamples: 160, otherSamples: 29 } }),
  ]);
  const report = await aggregate({ file, now: T0 });
  assert.equal(report.waits[0].estMs, 7369, 'round(9000 * 131 / 160)');
});

// ------------------------------------------------------------------------------------------
// --hours filters by startedAt, --min-ms filters by blockedMs.
// ------------------------------------------------------------------------------------------

// now = T0. Recent rows sit 1 s/2 s ago; the two stale rows sit 25 h and 48 h ago, so a 24 h
// window keeps the recent pair only. blockedMs splits at the default 1,000 ms floor.
const FIXTURE_B = [
  JSON.stringify({ role: 'ctm-server', instance: 'primary', startedAt: T0 - 1000, blockedMs: 3000, linux: { waits: [{ syscall: 'read', wchan: 'anon_pipe_read', samples: 3 }], waitSamples: 3 } }),
  JSON.stringify({ role: 'ctm-server', instance: 'primary', startedAt: T0 - 2000, blockedMs: 500, linux: { waits: [{ syscall: 'write', wchan: 'sock_alloc_send_pskb', samples: 5 }], waitSamples: 5 } }),
  JSON.stringify({ role: 'ctm-server', instance: 'primary', startedAt: T0 - 25 * HOUR_MS, blockedMs: 9000, linux: { waits: [{ syscall: 'fsync', wchan: 'jbd2_log_wait_commit', samples: 40 }], waitSamples: 40 } }),
  JSON.stringify({ role: 'ctm-server', instance: 'primary', startedAt: T0 - 48 * HOUR_MS, blockedMs: 8000, linux: { waits: [{ syscall: 'munmap', wchan: '', samples: 30 }], waitSamples: 30 } }),
];

test('--hours keeps only rows inside the window; --min-ms drops short rows', async () => {
  const file = writeFixture('filters.jsonl', FIXTURE_B);

  // 24 h window, 1,000 ms floor: the 3 s row in, the 500 ms row out, both stale rows out.
  const windowed = await aggregate({ file, now: T0, hours: 24, minMs: 1000 });
  assert.equal(windowed.totals.rowsConsidered, 1);
  assert.equal(windowed.totals.rowsWithWaits, 1);
  assert.equal(windowed.totals.blockedMsConsidered, 3000);
  assert.deepEqual(windowed.waits.map((w) => w.syscall), ['read']);

  // Widen the window to 72 h and the floor to 500 ms: all four rows are considered now.
  const wide = await aggregate({ file, now: T0, hours: 72, minMs: 500 });
  assert.equal(wide.totals.rowsConsidered, 4);
  assert.equal(wide.totals.rowsWithWaits, 4);
  assert.equal(wide.totals.blockedMsConsidered, 3000 + 500 + 9000 + 8000);

  // A 1 h window with no floor
  const recent = await aggregate({ file, now: T0, hours: 1, minMs: 0 });
  assert.equal(recent.totals.rowsConsidered, 2, 'both rows within the last hour, however short');
  assert.deepEqual(recent.waits.map((w) => w.syscall).sort(), ['read', 'write']);
});

test('--hours/--min-ms reached through main() filter the same way', async () => {
  // main() has no injected clock, so this fixture is anchored to the real clock: only the row of
  // the last hour survives a 1 h window, and only the 3 s row survives the 1,000 ms floor.
  const now = Date.now();
  const file = writeFixture('filters-main.jsonl', [
    JSON.stringify({ role: 'ctm-server', instance: 'primary', startedAt: now - 1000, blockedMs: 3000, linux: { waits: [{ syscall: 'read', samples: 3 }], waitSamples: 3 } }),
    JSON.stringify({ role: 'ctm-server', instance: 'primary', startedAt: now - 2000, blockedMs: 500, linux: { waits: [{ syscall: 'write', samples: 5 }], waitSamples: 5 } }),
    JSON.stringify({ role: 'ctm-server', instance: 'primary', startedAt: now - 90 * 60 * 1000, blockedMs: 9000, linux: { waits: [{ syscall: 'fsync', samples: 40 }], waitSamples: 40 } }),
  ]);
  const { text } = await runMain(['--file', file, '--hours', '1', '--min-ms', '1000', '--json']);
  const parsed = JSON.parse(text);
  assert.equal(parsed.totals.rowsConsidered, 1);
  assert.deepEqual(parsed.waits.map((w) => w.syscall), ['read']);
});

// ------------------------------------------------------------------------------------------
// role/instance filters, and the failure paths of the calls added here.
// ------------------------------------------------------------------------------------------

test('--role and --instance filter by exact match', async () => {
  const file = writeFixture('role-instance.jsonl', [
    JSON.stringify({ role: 'ctm-server', instance: 'primary', startedAt: T0 - 1, blockedMs: 2000, linux: { waits: [{ syscall: 'read', samples: 1 }], waitSamples: 1 } }),
    JSON.stringify({ role: 'watchdog', instance: 'primary', startedAt: T0 - 1, blockedMs: 2000, linux: { waits: [{ syscall: 'write', samples: 1 }], waitSamples: 1 } }),
    JSON.stringify({ role: 'ctm-server', instance: 'dev', startedAt: T0 - 1, blockedMs: 2000, linux: { waits: [{ syscall: 'fsync', samples: 1 }], waitSamples: 1 } }),
  ]);
  const byRole = await aggregate({ file, now: T0, role: 'ctm-server' });
  assert.deepEqual(byRole.waits.map((w) => w.syscall).sort(), ['fsync', 'read']);
  const byInstance = await aggregate({ file, now: T0, instance: 'primary' });
  assert.deepEqual(byInstance.waits.map((w) => w.syscall).sort(), ['read', 'write']);
  const both = await aggregate({ file, now: T0, role: 'ctm-server', instance: 'dev' });
  assert.deepEqual(both.waits.map((w) => w.syscall), ['fsync']);
});

test('a wait entry with a missing/zero waitSamples falls back to the entry sum, never NaN', async () => {
  const file = writeFixture('no-denominator.jsonl', [
    JSON.stringify({ role: 'ctm-server', instance: 'primary', startedAt: T0 - 1, blockedMs: 4000, linux: { waits: [{ syscall: 'read', samples: 3 }, { syscall: 'write', samples: 1 }] } }),
  ]);
  const report = await aggregate({ file, now: T0 });
  assert.deepEqual(report.waits, [
    { syscall: 'read', target: '', wchan: '', rows: 1, samples: 3, estMs: 3000 },
    { syscall: 'write', target: '', wchan: '', rows: 1, samples: 1, estMs: 1000 },
  ]);
  assert.ok(report.waits.every((w) => Number.isFinite(w.estMs)));
});

test('main() rejects on a missing file (failure path)', async () => {
  await assert.rejects(main(['--file', path.join(tmpRoot, 'does-not-exist.jsonl')], { stdout: { write() { return true; } } }));
});

test('main() rejects a non-numeric --hours instead of silently reading no rows (failure path)', async () => {
  const file = writeFixture('bad-hours.jsonl', FIXTURE_B);
  await assert.rejects(main(['--file', file, '--hours', 'soon'], { stdout: { write() { return true; } } }), /--hours needs a non-negative number/);
});

test('main() rejects an unknown option (failure path)', async () => {
  await assert.rejects(main(['--nope'], { stdout: { write() { return true; } } }), /unknown option --nope/);
});

test('--help prints usage and reads nothing', async () => {
  const { code, text } = await runMain(['--help']);
  assert.equal(code, 0);
  assert.match(text, /usage: node bin\/stall-waits-report\.js/);
});

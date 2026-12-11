'use strict';

/**
 * Read-only running-facts baseline (bin/running-facts-baseline.js + lib/running-facts-baseline.js).
 *
 *   `--days N` and `--json` are parsed; the report prints the two proxies over the fixture rows.
 *   Over a throwaway SQLite fixture seeded with rows, the two aggregates are exact and the
 *          EXCLUDED rows are ignored:
 *            - memory_read_member_outcomes: member `box-a` with two unreachable codes (calls sum 2),
 *              one code outside the unreachable set (loopback_required) and one row outside the window;
 *            - mcp_tool_outcomes: two `hub_exec` errors (calls sum 2), one `hub_exec` ok row, one
 *              non-hub error row.
 *   Read-only: the fixture is opened with {readonly:true} and a write through that handle is refused.
 *   Degraded: a null source reads as `unavailable: 'missing'`, a non-database file as `'table_missing'`,
 *          both exit 0 — never a throw.
 *
 * Unit tier, deliberately narrow: the fixture is a throwaway SQLite file under os.tmpdir() built with
 * better-sqlite3 DIRECTLY (only the two tables the queries read), so this file pulls no production
 * module in beyond the two under test — no tests/helpers/temp-brain-db.js, no brain.js (that edge is
 * what tools/test-reach-lint.js's hubFilesOver25Pct counts). Nothing here opens, or writes, a live
 * ~/.memda database, and nothing touches a network port.
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const lib = require('../lib/running-facts-baseline');
const cli = require('../bin/running-facts-baseline');

// One fixed instant for the window: with `--days 14` the window is 2026-11-07 .. 2026-11-20 inclusive.
const NOW = new Date(Date.UTC(2026, 10, 20, 12, 0, 0));
const IN_DAY = '2026-11-18';
const OUT_DAY = '2026-10-01'; // before the window: must be ignored by both sections

// Only the columns the two queries read (and the real primary keys), nothing else.
const FIXTURE_DDL = `
  CREATE TABLE memory_read_member_outcomes (
    day TEXT NOT NULL, operation TEXT NOT NULL, member TEXT NOT NULL, role TEXT NOT NULL,
    outcome TEXT NOT NULL, code TEXT NOT NULL DEFAULT '',
    calls INTEGER NOT NULL DEFAULT 0, total_ms INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, operation, member, role, outcome, code));
  CREATE TABLE mcp_tool_outcomes (
    day TEXT NOT NULL, tool TEXT NOT NULL, client TEXT NOT NULL,
    surface TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '',
    calls INTEGER NOT NULL DEFAULT 0, total_ms INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, tool, client, surface, outcome, reason));
`;

let dir = null;
let db = null;
let dbPath = null;

function emptyIo() {
  const out = [];
  const err = [];
  return { io: { out: { write: (s) => out.push(s) }, err: { write: (s) => err.push(s) } }, out, err };
}

function seedMember(handle, { day, member, code, calls, totalMs }) {
  handle.prepare(`
    INSERT INTO memory_read_member_outcomes (day,operation,member,role,outcome,code,calls,total_ms)
    VALUES (?,?,?,?,?,?,?,?)
  `).run(day, 'memory.search', member, 'peer', 'error', code, calls, totalMs);
}

function seedHubTool(handle, { day, tool, outcome, calls, totalMs, reason = 'exception' }) {
  handle.prepare(`
    INSERT INTO mcp_tool_outcomes (day,tool,client,surface,outcome,reason,calls,total_ms)
    VALUES (?,?,?,?,?,?,?,?)
  `).run(day, tool, 'claude', 'explicit', outcome, reason, calls, totalMs);
}

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-baseline-'));
  dbPath = path.join(dir, 'fixture.db');
  db = new Database(dbPath);
  db.exec(FIXTURE_DDL);

  // Proxy 1 (memory-read fan-out leg): two INCLUDED codes for box-a, one EXCLUDED code, one out-of-window row.
  seedMember(db, { day: IN_DAY, member: 'box-a', code: 'hub_unreachable', calls: 1, totalMs: 100 });
  seedMember(db, { day: IN_DAY, member: 'box-a', code: 'member_deadline', calls: 1, totalMs: 300 });
  seedMember(db, { day: IN_DAY, member: 'box-a', code: 'loopback_required', calls: 5, totalMs: 999 }); // excluded
  seedMember(db, { day: OUT_DAY, member: 'box-a', code: 'hub_unreachable', calls: 4, totalMs: 400 }); // out of window

  // Proxy 2 (hub tool errors): two hub_exec errors, one hub_exec ok row (excluded), one non-hub error (excluded).
  seedHubTool(db, { day: IN_DAY, tool: 'hub_exec', outcome: 'error', calls: 1, totalMs: 200, reason: 'exception' });
  seedHubTool(db, { day: IN_DAY, tool: 'hub_exec', outcome: 'error', calls: 1, totalMs: 600, reason: 'other' });
  seedHubTool(db, { day: IN_DAY, tool: 'hub_exec', outcome: 'ok', calls: 1, totalMs: 100, reason: '' });
  seedHubTool(db, { day: IN_DAY, tool: 'hub_read_file', outcome: 'error', calls: 3, totalMs: 90 });
  seedHubTool(db, { day: IN_DAY, tool: 'search_memories', outcome: 'error', calls: 7, totalMs: 7 });
  seedHubTool(db, { day: OUT_DAY, tool: 'hub_exec', outcome: 'error', calls: 9, totalMs: 900 }); // out of window
});

after(() => {
  if (db) db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

function readFixture(handle) {
  return lib.readBaseline(handle, { days: 14, now: NOW });
}

describe('lib/running-facts-baseline — the two proxies', () => {
  test('memory-read fan-out proxy counts only the unreachable codes, per day and per member', () => {
    const report = readFixture(db);
    assert.equal(report.days, 14);
    assert.equal(report.since, '2026-11-07');
    assert.deepEqual(report.member_fanout_proxy.codes, lib.MEMBER_UNREACHABLE_CODES);
    // Exactly one row: box-a on IN_DAY. The excluded code and the out-of-window row contribute nothing.
    assert.deepEqual(report.member_fanout_proxy.rows, [
      { day: IN_DAY, member: 'box-a', calls: 2, mean_ms: 200 },
    ]);
    assert.deepEqual(report.member_fanout_proxy.total, { calls: 2, mean_ms: 200 });
    assert.equal(report.member_fanout_proxy.label, 'memory-read fan-out leg (proxy)');
  });

  test('hub tool error proxy counts hub_% error rows only, per tool per day', () => {
    const report = readFixture(db);
    assert.deepEqual(report.hub_tool_errors_proxy.rows, [
      { day: IN_DAY, tool: 'hub_exec', calls: 2, mean_ms: 400 },
      { day: IN_DAY, tool: 'hub_read_file', calls: 3, mean_ms: 30 },
    ]);
    assert.deepEqual(report.hub_tool_errors_proxy.total, { calls: 5, mean_ms: 178 });
    assert.match(report.hub_tool_errors_proxy.label, /any cause/);
  });

  test('the report names the three unmeasured dimensions with a field-level reason each', () => {
    const report = readFixture(db);
    assert.equal(report.unmeasured.length, 3);
    const dims = report.unmeasured.map((entry) => entry.dimension);
    assert.deepEqual(dims, [
      'per-machine hub_* failures',
      'the specific unreachable code on hub_* errors',
      'sessions per day',
    ]);
    for (const entry of report.unmeasured) {
      assert.ok(entry.reason.length > 40, `reason should be a real sentence: ${entry.dimension}`);
      assert.match(entry.reason, /packages\/agent\//, 'a reason names the file:line that would have to change');
    }
  });

  test('renderBaseline prints both labels and every unmeasured dimension', () => {
    const text = lib.renderBaseline(readFixture(db));
    assert.match(text, /memory-read fan-out leg \(proxy\)/);
    assert.match(text, /hub tool errors, any cause \(proxy; machine and session not recorded\)/);
    assert.match(text, /unmeasured dimensions/);
    assert.match(text, /box-a/);
    assert.match(text, /hub_exec/);
  });

  test('a null source degrades both sections to unavailable, never a throw', () => {
    const report = lib.readBaseline(null, { days: 14, now: NOW });
    assert.equal(report.member_fanout_proxy.unavailable, 'missing');
    assert.equal(report.hub_tool_errors_proxy.unavailable, 'missing');
  });
});

describe('bin/running-facts-baseline — CLI', () => {
  test('--json prints a parseable report with the two proxies and the unmeasured list', async () => {
    const cap = emptyIo();
    const code = await cli.main(['--brain', dbPath, '--days', '14', '--json'], cap.io, { now: NOW });
    assert.equal(code, 0);
    const report = JSON.parse(cap.out.join(''));
    assert.equal(report.brain_path, dbPath);
    assert.equal(report.days, 14);
    assert.deepEqual(report.member_fanout_proxy.total, { calls: 2, mean_ms: 200 });
    assert.deepEqual(report.hub_tool_errors_proxy.total, { calls: 5, mean_ms: 178 });
    assert.equal(report.unmeasured.length, 3);
  });

  test('--days narrows the window: a 2-day window excludes the fixture day', async () => {
    const cap = emptyIo();
    // 2026-11-20 minus 1 = 2026-11-19, so a 2-day window (since 2026-11-19) excludes IN_DAY.
    const code = await cli.main(['--brain', dbPath, '--days', '2', '--json'], cap.io, { now: NOW });
    assert.equal(code, 0);
    const report = JSON.parse(cap.out.join(''));
    assert.equal(report.since, '2026-11-19');
    assert.deepEqual(report.member_fanout_proxy.rows, []);
    assert.deepEqual(report.hub_tool_errors_proxy.rows, []);
  });

  test('text output exits 0 and prints the labels', async () => {
    const cap = emptyIo();
    const code = await cli.main(['--brain', dbPath], cap.io, { now: NOW });
    assert.equal(code, 0);
    const text = cap.out.join('');
    assert.match(text, /memory-read fan-out leg \(proxy\)/);
    assert.match(text, /unmeasured dimensions/);
  });

  test('a malformed flag is a usage error (exit 2), never a partial run', async () => {
    for (const argv of [['--days', 'zero'], ['--days'], ['--nope']]) {
      const cap = emptyIo();
      const code = await cli.main(['--brain', dbPath, ...argv], cap.io, { now: NOW });
      assert.equal(code, 2, `argv ${argv.join(' ')} should be a usage error`);
      assert.match(cap.err.join(''), /usage:/);
    }
  });

  test('parseArgv accepts --days/--json and rejects a bad --days', () => {
    assert.deepEqual(lib.parseArgv(['--days', '7', '--json']), { days: 7, json: true, brain: null, help: false });
    assert.equal(lib.parseArgv([]).days, lib.DEFAULT_DAYS);
    assert.throws(() => lib.parseArgv(['--days', '-1']), lib.UsageError);
    assert.throws(() => lib.parseArgv(['--days', 'x']), lib.UsageError);
  });

  test('the fixture is opened read-only and a write through that handle is refused', () => {
    const handle = cli.openReadonly(dbPath);
    try {
      assert.equal(handle.readonly, true);
      assert.throws(() => handle.prepare(
        'INSERT INTO mcp_tool_outcomes (day,tool,client,surface,outcome,reason,calls,total_ms) VALUES (?,?,?,?,?,?,?,?)',
      ).run(IN_DAY, 'hub_exec', 'claude', 'explicit', 'error', 'exception', 1, 1));
    } finally {
      handle.close();
    }
  });

  test('a non-database file degrades both sections to table_missing and exits 0', async () => {
    const junk = path.join(dir, 'not-a-database.txt');
    fs.writeFileSync(junk, 'this is not a sqlite database\n');
    const cap = emptyIo();
    const code = await cli.main(['--brain', junk, '--json'], cap.io, { now: NOW });
    assert.equal(code, 0);
    const report = JSON.parse(cap.out.join(''));
    assert.equal(report.member_fanout_proxy.unavailable, 'table_missing');
    assert.equal(report.hub_tool_errors_proxy.unavailable, 'table_missing');
  });
});

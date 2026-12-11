'use strict';

// Part of the backup-retention-days-setting design.
// Pure module: no fs, no ports, no clock.

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_BACKUP_RETENTION_DAYS,
  normalizeRetentionDays,
  parseRetentionDaysInput,
  selectExpiredBackups,
} = require('../backup-retention');

const row = (name, createdAt) => ({ name, createdAt });
const names = (rows) => rows.map((r) => r.name);

function dailyRows(count, lastDay = '2026-11-01') {
  const out = [];
  const last = Date.parse(`${lastDay}T00:20:00.000Z`);
  for (let i = 0; i < count; i += 1) {
    const at = new Date(last - i * 86400000).toISOString();
    out.push(row(`d${i}`, at));
  }
  return out; // d0 newest
}

test('N most recent daily backups are kept; the rest expire, newest first', () => {
  assert.equal(DEFAULT_BACKUP_RETENTION_DAYS, 3);
  const rows = dailyRows(7);
  assert.deepEqual(names(selectExpiredBackups(rows, 3)), ['d3', 'd4', 'd5', 'd6']);
  assert.deepEqual(selectExpiredBackups(rows, 365), []);
  assert.deepEqual(names(selectExpiredBackups([...rows].reverse(), 3)), ['d3', 'd4', 'd5', 'd6'], 'input order does not matter');
});

test('days without a backup do not count', () => {
  const rows = [row('a', '2026-10-01T01:00:00Z'), row('b', '2026-10-02T01:00:00Z'), row('c', '2026-10-20T01:00:00Z')];
  assert.deepEqual(selectExpiredBackups(rows, 3), []);
  assert.deepEqual(names(selectExpiredBackups(rows, 2)), ['a']);
});

test('a kept day keeps every backup in it', () => {
  const rows = [
    row('today-daily', '2026-11-01T00:20:00Z'),
    row('today-manual-1', '2026-11-01T09:00:00Z'),
    row('today-pre-restore', '2026-11-01T23:00:00Z'),
    ...dailyRows(3, '2026-10-31'),
  ];
  const expired = names(selectExpiredBackups(rows, 1));
  assert.deepEqual(expired, ['d0', 'd1', 'd2']);
});

test('the day boundary is UTC', () => {
  const rows = [row('late', '2026-10-31T23:59:59Z'), row('early', '2026-11-01T00:00:01Z')];
  assert.deepEqual(names(selectExpiredBackups(rows, 1)), ['late']);
});

test('unparseable timestamps are never expired and use no slot', () => {
  const rows = [row('bad', 'garbage'), row('none', undefined), row('new', '2026-11-01T00:00:00Z'), row('old', '2026-10-30T00:00:00Z')];
  assert.deepEqual(names(selectExpiredBackups(rows, 1)), ['old']);
  assert.deepEqual(selectExpiredBackups(rows, 2), []);
  assert.deepEqual(selectExpiredBackups(null, 3), []);
});

test('normalizeRetentionDays reads anything invalid as the default', () => {
  for (const bad of [undefined, null, '', 0, -1, 1.5, 366, 'abc', NaN, Infinity, '1.5', {}, [], true]) {
    assert.equal(normalizeRetentionDays(bad), 3, `normalize(${String(bad)})`);
  }
  assert.equal(normalizeRetentionDays('7'), 7);
  assert.equal(normalizeRetentionDays(1), 1);
  assert.equal(normalizeRetentionDays(365), 365);
  assert.equal(selectExpiredBackups(dailyRows(5), 0).length, 2, 'days=0 means the default 3, never delete-all');
});

test('parseRetentionDaysInput is strict', () => {
  assert.deepEqual(parseRetentionDaysInput(5), { ok: true, days: 5 });
  assert.deepEqual(parseRetentionDaysInput('5'), { ok: true, days: 5 });
  assert.deepEqual(parseRetentionDaysInput(1), { ok: true, days: 1 });
  assert.deepEqual(parseRetentionDaysInput(365), { ok: true, days: 365 });
  for (const bad of [0, 366, 1.5, '1.5', ' 5', '', null, undefined, true, '5d', NaN, {}, [5]]) {
    assert.deepEqual(parseRetentionDaysInput(bad), { ok: false, error: 'retention_days_invalid', min: 1, max: 365 }, `parse(${JSON.stringify(bad)})`);
  }
});

test('the input is not mutated and rows are returned by reference', () => {
  const rows = dailyRows(5);
  const snapshot = JSON.stringify(rows);
  const expired = selectExpiredBackups(rows, 2);
  assert.equal(JSON.stringify(rows), snapshot);
  assert.ok(expired.every((r) => rows.includes(r)));
  assert.ok(selectExpiredBackups([row('x', new Date('2026-01-01T00:00:00Z')), row('y', Date.parse('2026-01-03T00:00:00Z'))], 1)[0].name === 'x', 'Date and epoch-ms createdAt accepted');
});

test('(meta): kept/expired partition holds for 10,000 random rows', () => {
  let seed = 42;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const base = Date.parse('2026-11-01T00:00:00Z');
  for (let trial = 0; trial < 5; trial += 1) {
    const rows = [];
    for (let i = 0; i < 10000; i += 1) {
      rows.push(row(`r${trial}-${i}`, rand() < 0.01 ? 'not-a-date' : new Date(base - Math.floor(rand() * 400 * 86400000)).toISOString()));
    }
    const n = 1 + Math.floor(rand() * 365);
    const expired = new Set(selectExpiredBackups(rows, n));
    const kept = rows.filter((r) => !expired.has(r));
    assert.equal(kept.length + expired.size, rows.length);
    const day = (r) => new Date(r.createdAt).toISOString().slice(0, 10);
    const datedKept = kept.filter((r) => r.createdAt !== 'not-a-date');
    const allDays = new Set(rows.filter((r) => r.createdAt !== 'not-a-date').map(day));
    const keptDays = new Set(datedKept.map(day));
    assert.equal(keptDays.size, Math.min(n, allDays.size), `trial ${trial} n=${n}`);
    const oldestKept = [...keptDays].sort()[0];
    for (const r of expired) {
      assert.notEqual(r.createdAt, 'not-a-date');
      assert.ok(day(r) < oldestKept, 'every expired day is older than every kept day');
    }
  }
});

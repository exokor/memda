'use strict';

//
// The banner used to say only "the daily backup is not landing" — it never named WHY the last daily run
// failed nor what CTM was doing about it. `computeCoreBackupHealth` now reads today's ledger and returns
// `last_attempt` + `next_try`; `coreBackupOverdueBannerText(ageMs, health)` renders the exact cause
// sentence; the `core_backup_overdue` banner item carries no owner step (`action: null`).
//
// UNIT tier: pure functions + the cached provider with injected IO. No server boot, no ports, no ~/.memda.

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  computeCoreBackupHealth,
  coreBackupOverdueBannerText,
  createCoreBackupHealthProvider,
  formatAgeMs,
  DEFAULT_OVERDUE_MS,
} = require('../lib/backup-overdue');
const { computeGoldenSignals } = require('../lib/golden-signals');

const NOW = Date.parse('2026-12-05T12:00:00.000Z');
const AGE_31H = 31 * 3_600_000;

// A `ledger.read()`-shaped state with one `daily` row of `status` (+ extras).
function ledgerState(status, extra = {}) {
  return {
    schema: 1,
    day: '2026-12-05',
    attempts: [{ ts: 'T', tag: '-daily', label: 'daily', status, endedAt: NOW - 3_600_000, ...extra }],
    measured: null,
  };
}

// A health verdict with no complete core backup (overdue), so `core_backup_overdue` is active.
function overdueHealth(state) {
  return computeCoreBackupHealth({ backups: [], now: NOW, thresholdMs: DEFAULT_OVERDUE_MS, ledgerState: state });
}

// ---------------------------------------------------------------------------------------------
// every sentence, pinned exactly
// ---------------------------------------------------------------------------------------------

test('formatAgeMs reads hours and minutes, and never rounds an age down to zero', () => {
  assert.equal(formatAgeMs(AGE_31H), '31h');
  assert.equal(formatAgeMs(29 * 60_000), '29m');
  assert.equal(formatAgeMs(30_000), '1m', 'a sub-minute age is never "0m"');
  assert.equal(formatAgeMs(null), '', 'no age renders as empty — the caller owns the sentence');
  assert.equal(formatAgeMs('nonsense'), '');
});

test('skipped insufficient_space names free/needed GB and the hourly retry', () => {
  const health = overdueHealth(ledgerState('skipped', {
    reason: 'insufficient_space', freeBytes: 50_000_000_000, threshold: 60_000_000_000,
  }));
  assert.equal(health.last_attempt.status, 'skipped');
  assert.equal(health.last_attempt.reason, 'insufficient_space');
  assert.equal(health.last_attempt.freeBytes, 50_000_000_000);
  assert.equal(health.last_attempt.threshold, 60_000_000_000);
  assert.equal(health.next_try, 'hourly');
  assert.equal(
    coreBackupOverdueBannerText(AGE_31H, health),
    'No complete core backup for 31h — the last daily run was skipped: 50 GB free on the backup disk, 60 GB needed. CTM prunes old sets and retries every hour.',
  );
});

test('GB in the skip sentence is bytes/1e9 rounded', () => {
  // 49.6 GB rounds to 50; 1.4 GB rounds to 1 — never a fractional or truncated display.
  const health = overdueHealth(ledgerState('skipped', {
    reason: 'insufficient_space', freeBytes: 49_600_000_000, threshold: 1_400_000_000,
  }));
  assert.equal(
    coreBackupOverdueBannerText(AGE_31H, health),
    'No complete core backup for 31h — the last daily run was skipped: 50 GB free on the backup disk, 1 GB needed. CTM prunes old sets and retries every hour.',
  );
});

test('a skipped run with another (or missing) reason uses the reason-only sentence', () => {
  const other = overdueHealth(ledgerState('skipped', { reason: 'disk_full' }));
  assert.equal(
    coreBackupOverdueBannerText(AGE_31H, other),
    'No complete core backup for 31h — the last daily run was skipped (disk_full). CTM retries every hour.',
  );
  // An insufficient_space row with no usable numbers must never print "null GB" — it degrades to reason-only.
  const noNumbers = overdueHealth(ledgerState('skipped', { reason: 'insufficient_space' }));
  assert.equal(
    coreBackupOverdueBannerText(AGE_31H, noNumbers),
    'No complete core backup for 31h — the last daily run was skipped (insufficient_space). CTM retries every hour.',
  );
  assert.doesNotMatch(coreBackupOverdueBannerText(AGE_31H, noNumbers), /null GB/);
});

test('killed and abandoned share the restart sentence', () => {
  const expected = 'No complete core backup for 31h — the last daily run was cut short by a restart. CTM retries from the next hourly check.';
  assert.equal(coreBackupOverdueBannerText(AGE_31H, overdueHealth(ledgerState('killed'))), expected);
  assert.equal(coreBackupOverdueBannerText(AGE_31H, overdueHealth(ledgerState('abandoned'))), expected);
});

// the verdict carries next_try_at, the wall-clock time the driver will next try.
test('next_try_at is the driver’s next due time, and null when nothing is scheduled', () => {
  // A killed row still inside its 60-min wait: due at endedAt + 60 min.
  const waiting = overdueHealth(ledgerState('killed', { endedAt: NOW - 60_000 }));
  assert.equal(waiting.next_try_at, new Date(NOW - 60_000 + 3_600_000).toISOString());
  // A killed row past the delay starts on the next tick -> no scheduled time.
  assert.equal(overdueHealth(ledgerState('killed', { endedAt: NOW - 3_600_000 })).next_try_at, null);
  // A run in flight -> null (nothing scheduled until it settles).
  assert.equal(overdueHealth(ledgerState('running')).next_try_at, null);
  // A closed day (timeout) re-arms for the next UTC midnight, clamped by the driver — here it is the
  // next midnight, which is what the pure function reports.
  assert.equal(overdueHealth(ledgerState('timeout')).next_try_at, new Date('2026-12-06T00:00:00.000Z').toISOString());
  // No ledger / no row -> null.
  assert.equal(overdueHealth(null).next_try_at, null);
});

// a `ts:null` killed row never announced a set, so it reads "interrupted before it
// started copying"; a row WITH a ts keeps "cut short by a restart".
test('a killed/abandoned row with ts:null names the interrupted-before-copying cause', () => {
  for (const status of ['killed', 'abandoned']) {
    const health = overdueHealth(ledgerState(status, { ts: null, endedAt: NOW - 3_600_000 }));
    assert.equal(health.last_attempt.ts, null);
    assert.equal(
      coreBackupOverdueBannerText(AGE_31H, health, NOW),
      `No complete core backup for 31h — the last daily run was interrupted before it started copying. CTM retries from the next hourly check.`,
      `${status}: ts:null reads as interrupted-before-copying`,
    );
  }
});

// when next_try_at is in the future, both causes name the retry time in minutes.
test('a future next_try_at names "CTM retries in about N min"', () => {
  assert.equal(
    coreBackupOverdueBannerText(AGE_31H, overdueHealth(ledgerState('killed', { endedAt: NOW - 60_000 })), NOW),
    'No complete core backup for 31h — the last daily run was cut short by a restart. CTM retries in about 59m.',
  );
  assert.equal(
    coreBackupOverdueBannerText(AGE_31H, overdueHealth(ledgerState('killed', { ts: null, endedAt: NOW - 60_000 })), NOW),
    'No complete core backup for 31h — the last daily run was interrupted before it started copying. CTM retries in about 59m.',
  );
});

// the failure path of the retry tail — an unparseable next_try_at is never "in the future",
// so the sentence degrades to today's wording instead of printing "in about NaNm".
test('an unparseable next_try_at keeps the hourly wording', () => {
  const health = overdueHealth(ledgerState('killed'));
  health.next_try_at = 'not-a-date';
  assert.equal(
    coreBackupOverdueBannerText(AGE_31H, health, NOW),
    'No complete core backup for 31h — the last daily run was cut short by a restart. CTM retries from the next hourly check.',
  );
  // A next_try_at exactly at the killed-delay boundary means the retry is due NOW (decide starts it),
  // so there is no future time to name: the pure function reports null and the sentence stays hourly.
  const atBoundary = overdueHealth(ledgerState('killed', { endedAt: NOW - 3_600_000 }));
  assert.equal(atBoundary.next_try_at, null);
  assert.equal(
    coreBackupOverdueBannerText(AGE_31H, atBoundary, NOW),
    'No complete core backup for 31h — the last daily run was cut short by a restart. CTM retries from the next hourly check.',
  );
  // One millisecond inside the wait, the tail names the (sub-minute) time — never "in about 0m".
  const oneMs = overdueHealth(ledgerState('killed', { endedAt: NOW - 3_600_000 + 1 }));
  assert.equal(oneMs.next_try_at, new Date(NOW + 1).toISOString());
  assert.equal(
    coreBackupOverdueBannerText(AGE_31H, oneMs, NOW),
    'No complete core backup for 31h — the last daily run was cut short by a restart. CTM retries in about 1m.',
  );
});

test('timeout names tomorrow\'s budget and next_try is next_day', () => {
  const health = overdueHealth(ledgerState('timeout', { reason: 'timeout' }));
  assert.equal(health.next_try, 'next_day');
  assert.equal(
    coreBackupOverdueBannerText(AGE_31H, health),
    'No complete core backup for 31h — the last daily run ran past its time budget. CTM tries again tomorrow with a budget sized from the measured copy rate.',
  );
});

test('running names an in-flight backup and next_try is running', () => {
  const health = overdueHealth(ledgerState('running'));
  assert.equal(health.next_try, 'running');
  assert.equal(coreBackupOverdueBannerText(AGE_31H, health), 'No complete core backup for 31h — a backup is running now.');
});

test('no ledger (or an unknown status) keeps today\'s sentence, and next_try is null / hourly', () => {
  const noLedger = overdueHealth(null);
  assert.equal(noLedger.last_attempt, null);
  assert.equal(noLedger.next_try, null);
  assert.equal(coreBackupOverdueBannerText(AGE_31H, noLedger), 'No complete core backup for 31h — the daily backup is not landing');

  // An unknown/terminal status (e.g. `failed`) has no sentence: keep today's, but a non-complete row
  // still retries from the hourly tick.
  const failed = overdueHealth(ledgerState('failed', { reason: 'boom' }));
  assert.equal(failed.next_try, 'hourly');
  assert.equal(coreBackupOverdueBannerText(AGE_31H, failed), 'No complete core backup for 31h — the daily backup is not landing');

  // And a missing age reads as the no-timestamp clause, never "for 0h".
  assert.equal(
    coreBackupOverdueBannerText(null, noLedger),
    'No complete core backup has been written — the daily backup is not landing',
  );
  // No health at all is unchanged from before.
  assert.equal(coreBackupOverdueBannerText(AGE_31H), 'No complete core backup for 31h — the daily backup is not landing');
});

test('next_try is next_day once the heavy-starts budget is spent or the day completed', () => {
  const twoHeavy = {
    schema: 1, day: '2026-12-05',
    attempts: [
      { label: 'daily', status: 'killed', ts: 'T1', endedAt: NOW - 2 * 3_600_000 },
      { label: 'daily', status: 'skipped', ts: null, endedAt: NOW - 3_600_000, reason: 'insufficient_space' },
    ],
    measured: null,
  };
  // The killed row spent one heavy start; the skip spent none — still under the cap of 2…
  assert.equal(overdueHealth(twoHeavy).next_try, 'hourly');
  // …but two HEAVY rows (ts set) spend the cap, so nothing more today.
  const twoAnnounced = {
    schema: 1, day: '2026-12-05',
    attempts: [
      { label: 'daily', status: 'killed', ts: 'T1', endedAt: NOW - 2 * 3_600_000 },
      { label: 'daily', status: 'killed', ts: 'T2', endedAt: NOW - 3_600_000 },
    ],
    measured: null,
  };
  assert.equal(overdueHealth(twoAnnounced).next_try, 'next_day');
  // A completed day is done, whatever the heavy count.
  assert.equal(overdueHealth(ledgerState('complete')).next_try, 'next_day');
});

test('the golden-signals core_backup_overdue item carries the cause sentence and action:null', () => {
  const health = overdueHealth(ledgerState('killed'));
  const result = computeGoldenSignals({
    coreBackupOverdue: true,
    coreBackupAgeMs: AGE_31H,
    coreBackupHealth: health,
  });
  const item = result.global_banner.items.find((i) => i.key === 'core_backup_overdue');
  assert.ok(item, 'the alarm produces a banner item');
  assert.equal(item.action, null, 'the sentence names what CTM is doing — there is no owner step');
  assert.equal(item.what, 'No complete core backup for 31h — the last daily run was cut short by a restart. CTM retries from the next hourly check.');
  assert.equal(item.clears, 'when a backup completes');
  assert.match(result.global_banner.text, /the last daily run was cut short by a restart/);
});

test('without a health object the item keeps today\'s sentence (existing callers unchanged)', () => {
  const result = computeGoldenSignals({ coreBackupOverdue: true, coreBackupAgeMs: AGE_31H });
  const item = result.global_banner.items.find((i) => i.key === 'core_backup_overdue');
  assert.equal(item.action, null);
  assert.equal(item.what, 'No complete core backup for 31h — the daily backup is not landing');
});

// ---------------------------------------------------------------------------------------------
// the provider reads the ledger inside its cache, and a read failure never throws
// ---------------------------------------------------------------------------------------------

test('the provider reads the ledger once per cache window, inside the same refresh', async () => {
  let ledgerReads = 0;
  let listings = 0;
  const provider = createCoreBackupHealthProvider({
    listBackupsAsync: async () => { listings += 1; return []; },
    readLedger: async () => { ledgerReads += 1; return ledgerState('killed'); },
    thresholdMs: DEFAULT_OVERDUE_MS,
    ttlMs: 60_000,
    now: () => NOW,
    report: () => {},
  });

  const first = await provider.get();
  assert.equal(first.last_attempt.status, 'killed');
  assert.equal(ledgerReads, 1);
  assert.equal(listings, 1);

  const second = await provider.get();
  assert.equal(second, first, 'the cache serves the same value');
  assert.equal(ledgerReads, 1, 'no extra ledger read inside the cache window');
  assert.equal(listings, 1, 'and no extra listing');

  provider._reset();
  await provider.get();
  assert.equal(ledgerReads, 2, 'a cache reset re-reads the ledger');
});

test('a ledger read failure falls back to today\'s sentence and never throws into the poll', async () => {
  const reports = [];
  const provider = createCoreBackupHealthProvider({
    listBackupsAsync: async () => [],
    readLedger: async () => { throw new Error('ledger unreadable'); },
    thresholdMs: DEFAULT_OVERDUE_MS,
    ttlMs: 0,
    now: () => NOW,
    report: (e) => reports.push(e),
  });

  const value = await provider.get();
  assert.equal(value.last_attempt, null, 'an unreadable ledger is "no reason known"');
  assert.equal(value.next_try, null);
  assert.equal(value.core_backup_overdue, true, 'the alarm itself is unaffected');
  assert.equal(coreBackupOverdueBannerText(value.age_ms, value), 'No complete core backup has been written — the daily backup is not landing');
  assert.equal(reports.length, 1, 'the failure is reported, not swallowed');
  assert.match(String(reports[0].message), /ledger unreadable/);
});

test('concurrent get() calls share one refresh (single-flight)', async () => {
  let listings = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const provider = createCoreBackupHealthProvider({
    listBackupsAsync: async () => { listings += 1; await gate; return []; },
    readLedger: async () => ledgerState('running'),
    now: () => NOW,
    ttlMs: 60_000,
    report: () => {},
  });
  const a = provider.get();
  const b = provider.get();
  release();
  const [va, vb] = await Promise.all([a, b]);
  assert.equal(va, vb, 'both callers get the one in-flight result');
  assert.equal(listings, 1, 'one listing for the concurrent pair');
  assert.equal(va.last_attempt.status, 'running');
});

'use strict';

// The hub's durable
// dismissal ledger — the (ask id, evidenceKey) tombstone set a hub keeps so a dismissed card stays
// hidden here until POSITIVE evidence retires it. DI only (no fs, no clock): every rule is driven with
// plain objects.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createDismissalLedger, DISMISSAL_LEDGER_FILE } = require('../lib/owner-ask-dismissal-ledger');

function ledgerAt(clock, extra = {}) {
  return createDismissalLedger({ now: () => clock.ms, ...extra });
}

test('record/isDismissed match on the (id, evidenceKey) pair; only question: ids are recorded', () => {
  const clock = { ms: 1000 };
  const ledger = ledgerAt(clock);
  assert.deepEqual(ledger.record({ machine: 'A', id: 'approval:x', evidenceKey: 'k1' }), { ok: false, created: false });
  assert.equal(ledger.record({ machine: 'A', id: 'question:x', evidenceKey: 'k1' }).created, true);
  assert.equal(ledger.isDismissed({ id: 'question:x', evidenceKey: 'k1' }), true);
  // A DIFFERENT evidenceKey is a different card — the old one is not a match.
  assert.equal(ledger.isDismissed({ id: 'question:x', evidenceKey: 'k2' }), false);
  assert.equal(ledger.isDismissed({ id: 'question:y', evidenceKey: 'k1' }), false);
});

test('record is idempotent per pair; a changed key replaces the entry and clears deliveredAt', () => {
  const clock = { ms: 1000 };
  const ledger = ledgerAt(clock);
  ledger.record({ machine: 'A', id: 'question:x', evidenceKey: 'k1' });
  ledger.markDelivered('question:x', 'k1', 1200);
  assert.equal(ledger.record({ machine: 'A', id: 'question:x', evidenceKey: 'k1' }).created, false);
  assert.equal(ledger.entries()[0].deliveredAt, 1200);
  // A new evidenceKey for the same id is a NEW dismissal: the entry is replaced, undelivered again.
  assert.equal(ledger.record({ machine: 'A', id: 'question:x', evidenceKey: 'k2' }).created, true);
  assert.equal(ledger.entries().length, 1);
  assert.equal(ledger.entries()[0].evidenceKey, 'k2');
  assert.equal(ledger.entries()[0].deliveredAt, null);
});

test('markDelivered only settles the pair it names; undeliveredFor lists a machine\'s open dismissals', () => {
  const clock = { ms: 1000 };
  const ledger = ledgerAt(clock);
  ledger.record({ machine: 'A', id: 'question:a', evidenceKey: 'k1' });
  ledger.record({ machine: 'A', id: 'question:b', evidenceKey: 'k2' });
  ledger.record({ machine: 'B', id: 'question:c', evidenceKey: 'k3' });
  // A mismatched evidenceKey is refused — the delivered pair must be the recorded one.
  assert.deepEqual(ledger.markDelivered('question:a', 'wrong', 1500), { ok: false });
  assert.deepEqual(ledger.markDelivered('question:a', 'k1', 1500), { ok: true });
  assert.deepEqual(ledger.undeliveredFor('A').map((e) => e.id), ['question:b']);
  assert.deepEqual(ledger.undeliveredFor('B').map((e) => e.id), ['question:c']);
  assert.deepEqual(ledger.undeliveredFor('C'), []);
});

test('a live frame that omits a DELIVERED id retires it; an omission while UNDELIVERED keeps it', () => {
  const clock = { ms: 1000 };
  const ledger = ledgerAt(clock);
  ledger.record({ machine: 'A', id: 'question:delivered', evidenceKey: 'k1', at: 1000 });
  ledger.markDelivered('question:delivered', 'k1', 1100);
  ledger.record({ machine: 'A', id: 'question:pending', evidenceKey: 'k2', at: 1000 });
  // A live frame after delivery that lists neither: the delivered one retires, the pending one is kept.
  const { retired } = ledger.noteLiveFrame('A', { asks: [], at: 1200 });
  assert.equal(retired, 1);
  assert.deepEqual(ledger.entries().map((e) => e.id), ['question:pending']);
  // An undelivered entry is never retired by an omission, however many stale frames are seen.
  ledger.noteLiveFrame('A', { asks: [], at: 5000 });
  assert.deepEqual(ledger.entries().map((e) => e.id), ['question:pending']);
});

test('the same id framed with a DIFFERENT evidenceKey retires the entry (the card changed)', () => {
  const clock = { ms: 1000 };
  const ledger = ledgerAt(clock);
  ledger.record({ machine: 'A', id: 'question:x', evidenceKey: 'k1' });
  const { retired } = ledger.noteLiveFrame('A', { asks: [{ id: 'question:x', evidenceKey: 'k2' }], at: 2000 });
  assert.equal(retired, 1);
  assert.equal(ledger.isDismissed({ id: 'question:x', evidenceKey: 'k1' }), false);
  // A frame that lists the SAME key keeps the tombstone (same evidence is not new evidence).
  ledger.record({ machine: 'A', id: 'question:y', evidenceKey: 'k1' });
  assert.equal(ledger.noteLiveFrame('A', { asks: [{ id: 'question:y', evidenceKey: 'k1' }], at: 2100 }).retired, 0);
  assert.equal(ledger.isDismissed({ id: 'question:y', evidenceKey: 'k1' }), true);
});

test('an entry older than the age bound is pruned; the cap evicts oldest-delivered first', () => {
  const clock = { ms: 10_000_000 };
  const aged = ledgerAt(clock, { maxAgeMs: 1000 });
  aged.record({ machine: 'A', id: 'question:old', evidenceKey: 'k1', at: 1000 });
  aged.record({ machine: 'A', id: 'question:new', evidenceKey: 'k1', at: 10_000_000 });
  aged.noteLiveFrame('A', { asks: [{ id: 'question:new', evidenceKey: 'k1' }], at: 10_000_000 });
  assert.deepEqual(aged.entries().map((e) => e.id), ['question:new']);

  const capped = ledgerAt(clock, { maxEntries: 2 });
  capped.record({ machine: 'A', id: 'question:1', evidenceKey: 'k', at: 10 });
  capped.record({ machine: 'A', id: 'question:2', evidenceKey: 'k', at: 20 });
  capped.markDelivered('question:1', 'k', 30);
  capped.record({ machine: 'A', id: 'question:3', evidenceKey: 'k', at: 40 });
  // Over the cap: the oldest DELIVERED entry goes first, even though it is newer than an undelivered one.
  assert.deepEqual(capped.entries().map((e) => e.id).sort(), ['question:2', 'question:3']);
});

test('the ledger persists to the owner-only file and hydrates back on the next boot', async () => {
  const clock = { ms: 1000 };
  const files = new Map();
  const deps = {
    dataDir: '/data', fileMode: 0o600,
    writeFileAtomic: async (file, data, opts) => { files.set(file, { data, opts }); },
    readFile: async (file) => files.get(file)?.data ?? null,
  };
  const first = ledgerAt(clock, deps);
  first.record({ machine: 'A', id: 'question:x', evidenceKey: 'k1', at: 1000, ownerAssert: 'assert-x', by: 'browser:cors' });
  await first.flush();
  const written = files.get(`/data/${DISMISSAL_LEDGER_FILE}`);
  assert.ok(written, 'the ledger file was written');
  assert.equal(written.opts.mode, 0o600);

  // A fresh ledger over the SAME file (a hub restart) reads the dismissal back — durability — and
  // keeps the click's owner-assert with it, so the delivery can still be enqueued after the restart.
  const second = ledgerAt(clock, deps);
  await second.ready();
  assert.equal(second.isDismissed({ id: 'question:x', evidenceKey: 'k1' }), true);
  assert.deepEqual(second.undeliveredFor('A'), [{ id: 'question:x', evidenceKey: 'k1', at: 1000, ownerAssert: 'assert-x', by: 'browser:cors' }]);
});

test('a corrupt/absent ledger file is an empty ledger, never a boot failure', async () => {
  const clock = { ms: 1000 };
  const logged = [];
  const ledger = ledgerAt(clock, {
    dataDir: '/data', log: (m) => logged.push(m),
    writeFileAtomic: async () => {}, readFile: async () => '{not json',
  });
  await ledger.ready();
  assert.deepEqual(ledger.entries(), []);
  assert.equal(logged.length, 1);
});

'use strict';

// Regression for the input-hang freeze: the transcript auto-import must back off a file whose
// slices keep consuming bytes without inserting rows (many non-message lines re-sliced on
// consecutive ticks, each claiming the db-owner write lock).
// Zero-yield slices earn an exponentially growing cooldown; productive slices reset it.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createIngestCooldown } = require('../lib/ingest-cooldown');

function makeClock(start = 1_000_000) {
  let t = start;
  const now = () => t;
  now.advance = (ms) => { t += ms; };
  return now;
}

const FILE = '/tmp/rollout-giant.jsonl';

test('zero-yield slice triggers a cooldown; the file is skipped until it elapses', () => {
  const now = makeClock();
  const cd = createIngestCooldown({ baseMs: 1000, maxMs: 8000, now });
  assert.equal(cd.shouldSkip(FILE), false, 'no history → no skip');

  const decision = cd.recordResult(FILE, { inserted: 0, bytesRead: 2 * 1024 * 1024 });
  assert.deepEqual(decision, { cooling: true, strikes: 1, cooldownMs: 1000 });
  assert.equal(cd.shouldSkip(FILE), true, 'cooling down');

  now.advance(999);
  assert.equal(cd.shouldSkip(FILE), true, 'still inside the window');
  now.advance(2);
  assert.equal(cd.shouldSkip(FILE), false, 'window elapsed → eligible again');
});

test('consecutive zero-yield slices grow the cooldown exponentially up to the cap', () => {
  const now = makeClock();
  const cd = createIngestCooldown({ baseMs: 1000, maxMs: 8000, now });
  const cooldowns = [];
  for (let i = 0; i < 6; i++) {
    const d = cd.recordResult(FILE, { inserted: 0, bytesRead: 1024 });
    cooldowns.push(d.cooldownMs);
    now.advance(d.cooldownMs + 1);
  }
  assert.deepEqual(cooldowns, [1000, 2000, 4000, 8000, 8000, 8000], 'doubles then caps at maxMs');
});

test('a productive slice resets the backoff to full speed', () => {
  const now = makeClock();
  const cd = createIngestCooldown({ baseMs: 1000, maxMs: 8000, now });
  cd.recordResult(FILE, { inserted: 0, bytesRead: 1024 });
  cd.recordResult(FILE, { inserted: 0, bytesRead: 1024 });

  const reset = cd.recordResult(FILE, { inserted: 5, bytesRead: 1024 });
  assert.deepEqual(reset, { cooling: false, strikes: 0, cooldownMs: 0 });
  assert.equal(cd.shouldSkip(FILE), false);

  // The next zero-yield slice starts from strike 1 again, not strike 3.
  const after = cd.recordResult(FILE, { inserted: 0, bytesRead: 1024 });
  assert.equal(after.strikes, 1);
  assert.equal(after.cooldownMs, 1000);
});

test('a fully caught-up slice (no bytes read) never cools down', () => {
  const now = makeClock();
  const cd = createIngestCooldown({ baseMs: 1000, maxMs: 8000, now });
  const d = cd.recordResult(FILE, { inserted: 0, bytesRead: 0 });
  assert.equal(d.cooling, false);
  assert.equal(cd.shouldSkip(FILE), false, 'an idle, caught-up file stays at full speed');
});

test('a changed file generation bypasses an active zero-yield cooldown', () => {
  const now = makeClock();
  const cd = createIngestCooldown({ baseMs: 1000, maxMs: 8000, now });
  const before = { size: 1024, mtimeMs: 100, dev: 1, ino: 2 };
  const after = { ...before, size: 2048, mtimeMs: 200 };

  cd.recordResult(FILE, { inserted: 0, bytesRead: 1024 }, before);
  assert.equal(cd.shouldSkip(FILE, before), true, 'unchanged zero-yield source remains cooled');
  assert.equal(cd.shouldSkip(FILE, after), false, 'new bytes immediately re-enable ingest');
  assert.equal(cd.shouldSkip(FILE, before), false, 'generation change clears the old strike');
});

test('a partial JSONL line does not cool down because the cursor is still making progress', () => {
  const now = makeClock();
  const cd = createIngestCooldown({ baseMs: 1000, maxMs: 8000, now });
  const d = cd.recordResult(FILE, {
    inserted: 0,
    bytesRead: 2 * 1024 * 1024,
    partialLine: '{"type":"assistant","message":{"content":"front half',
  });
  assert.deepEqual(d, { cooling: false, strikes: 0, cooldownMs: 0 });
  assert.equal(cd.shouldSkip(FILE), false);

  const after = cd.recordResult(FILE, { inserted: 0, bytesRead: 1024 });
  assert.equal(after.cooling, true);
  assert.equal(after.strikes, 1, 'partial-line progress must not count as a prior strike');
});

test('tracked-file map stays bounded', () => {
  const now = makeClock();
  const cd = createIngestCooldown({ baseMs: 1000, maxMs: 8000, now });
  for (let i = 0; i < 700; i++) {
    cd.recordResult(`/tmp/file-${i}.jsonl`, { inserted: 0, bytesRead: 1 });
  }
  assert.ok(cd.size() <= 500, `map bounded (size=${cd.size()})`);
});

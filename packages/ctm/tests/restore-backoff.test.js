'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { createRestoreBackoff } = require('../lib/resume-admission');

test('first attempt for an unknown session is always allowed', () => {
  const b = createRestoreBackoff();
  const g = b.shouldAttempt('s1', 1000);
  assert.equal(g.allow, true);
  assert.equal(g.reason, 'first');
});

test('cooldown grows exponentially and blocks repeated attempts within the window', () => {
  const b = createRestoreBackoff({ baseCooldownMs: 1000, maxCooldownMs: 30000, maxAutoAttempts: 10 });
  b.recordAttempt('s1', 0);                              // count 1 -> next at 0+1000
  assert.equal(b.shouldAttempt('s1', 500).allow, false);
  assert.equal(b.shouldAttempt('s1', 500).reason, 'cooldown');
  assert.equal(b.shouldAttempt('s1', 1000).allow, true); // cooldown elapsed
  b.recordAttempt('s1', 1000);                           // count 2 -> next at 1000+2000=3000
  assert.equal(b.shouldAttempt('s1', 2999).allow, false);
  assert.equal(b.shouldAttempt('s1', 3000).allow, true);
  b.recordAttempt('s1', 3000);                           // count 3 -> next at 3000+4000=7000
  assert.equal(b.shouldAttempt('s1', 6999).allow, false);
  assert.equal(b.shouldAttempt('s1', 7000).allow, true);
});

test('delay sequence is pinned across the retry-policy migration (1000, 2000, 4000, 8000, capped at 10000)', () => {
  const b = createRestoreBackoff({ baseCooldownMs: 1000, maxCooldownMs: 10000, maxAutoAttempts: 100 });
  const observedDelays = [];
  let now = 0;
  for (let i = 0; i < 5; i++) {
    b.recordAttempt('s1', now);
    const peek = b.peek('s1');
    observedDelays.push(peek.nextAllowedAt - now);
    now = peek.nextAllowedAt; // advance exactly to the boundary for the next attempt
  }
  assert.deepEqual(observedDelays, [1000, 2000, 4000, 8000, 10000]);
});

test('cooldown is capped at maxCooldownMs', () => {
  const b = createRestoreBackoff({ baseCooldownMs: 1000, maxCooldownMs: 5000, maxAutoAttempts: 100 });
  for (let i = 0; i < 10; i++) b.recordAttempt('s1', 0);
  assert.equal(b.peek('s1').nextAllowedAt, 5000); // 1000*2^9 capped to 5000
});

test('background auto-resume stops after maxAutoAttempts (auto-ceiling)', () => {
  const b = createRestoreBackoff({ baseCooldownMs: 0, maxCooldownMs: 0, maxAutoAttempts: 3 });
  b.recordAttempt('s1', 0);
  b.recordAttempt('s1', 0);
  b.recordAttempt('s1', 0);
  const bg = b.shouldAttempt('s1', 0, { userInitiated: false });
  assert.equal(bg.allow, false);
  assert.equal(bg.reason, 'auto-ceiling');
  // an explicit user activation can still force through past the ceiling.
  assert.equal(b.shouldAttempt('s1', 0, { userInitiated: true }).allow, true);
});

test('user-initiated still respects the cooldown', () => {
  const b = createRestoreBackoff({ baseCooldownMs: 2000, maxAutoAttempts: 1 });
  b.recordAttempt('s1', 0); // next at 2000
  const user = b.shouldAttempt('s1', 100, { userInitiated: true });
  assert.equal(user.allow, false);
  assert.equal(user.reason, 'cooldown');
});

test('recordSuccess clears the breaker so a stable session resumes normally next time', () => {
  const b = createRestoreBackoff({ baseCooldownMs: 1000, maxAutoAttempts: 1 });
  b.recordAttempt('s1', 0);
  b.recordAttempt('s1', 5000);
  b.recordSuccess('s1');
  const g = b.shouldAttempt('s1', 6000);
  assert.equal(g.allow, true);
  assert.equal(g.reason, 'first');
  assert.equal(b.size(), 0);
});

test('state is per-session id', () => {
  const b = createRestoreBackoff({ baseCooldownMs: 1000, maxAutoAttempts: 1 });
  b.recordAttempt('s1', 0);
  assert.equal(b.shouldAttempt('s2', 0).allow, true);  // unrelated session unaffected
  assert.equal(b.shouldAttempt('s1', 0).allow, false);
});

test('entries are LRU-bounded', () => {
  const b = createRestoreBackoff({ maxEntries: 3 });
  b.recordAttempt('a', 0);
  b.recordAttempt('b', 0);
  b.recordAttempt('c', 0);
  b.recordAttempt('d', 0); // evicts 'a'
  assert.ok(b.size() <= 3, `size ${b.size()} should be <= 3`);
  assert.equal(b.peek('a'), null);  // oldest evicted
  assert.ok(b.peek('d'));           // newest kept
});

test('re-attempting an MRU-touched entry does not evict it', () => {
  const b = createRestoreBackoff({ maxEntries: 2 });
  b.recordAttempt('a', 0);
  b.recordAttempt('b', 0);
  b.recordAttempt('a', 10); // touch 'a' -> now MRU
  b.recordAttempt('c', 20); // evicts 'b' (LRU), keeps 'a'
  assert.ok(b.peek('a'));
  assert.equal(b.peek('b'), null);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const PromptOutbox = require('../public/js/prompt-outbox');
function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: key => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
    values,
  };
}
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function fencedOutbox(options = {}) {
  const accesses = [];
  const values = new Map();
  const storage = options.storage || {
    getItem(key) { accesses.push(['get', key]); if (options.onRead) options.onRead(); return values.get(key) || null; },
    setItem(key, value) { accesses.push(['set', key]); if (options.onWrite) options.onWrite(); values.set(key, String(value)); },
    removeItem(key) { accesses.push(['remove', key]); values.delete(key); },
  };
  const timers = new Map();
  const cleared = [];
  let nextTimerId = options.timerId === undefined ? 0 : options.timerId;
  const outbox = PromptOutbox.createPromptOutbox({
    storage,
    isCurrent: options.isCurrent,
    setTimer(fn, delay) { const id = nextTimerId++; timers.set(id, { fn, delay }); return id; },
    clearTimer(id) { cleared.push(id); timers.delete(id); },
    createId: () => 'fenced-message',
    now: () => 1_000,
    truthEnabled: () => false,
    processEpoch: 'fenced-epoch',
  });
  return { outbox, accesses, values, timers, cleared, storage };
}
test('disposal remains terminal while clearing timer handle zero', () => {
  let current = true;
  const fixture = fencedOutbox({ isCurrent: () => { if (current === 'throw') throw new Error('scope unavailable'); return current; } });
  assert.ok(fixture.outbox.append('s', 'text'));
  assert.equal(fixture.outbox.markInflight('s', 'fenced-message'), true);
  assert.ok(fixture.timers.has(0));
  fixture.values.set('ctm.promptOutbox.s', JSON.stringify([
    { clientMessageId: 'fenced-message', state: 'inflight', attemptEpoch: 'fenced-epoch' },
    { clientMessageId: 'pending-message', state: 'pending', createdAt: 1_000 },
  ]));
  assert.equal(fixture.outbox.scheduleRetry('s', { send() {} }), true);
  assert.deepEqual(Array.from(fixture.timers.keys()), [0, 1]);
  fixture.outbox.dispose();
  fixture.outbox.dispose();
  assert.deepEqual(fixture.cleared.slice().sort((a, b) => a - b), [0, 1], 'both own timer handles, including zero, are cleared');
  const accessesBefore = fixture.accesses.length;
  current = true;
  assert.deepEqual(fixture.outbox.list('s'), []);
  assert.equal(fixture.outbox.append('s', 'later'), null);
  assert.equal(fixture.accesses.length, accessesBefore);
  current = 'throw';
  assert.equal(fixture.outbox.dismiss('s', 'fenced-message'), false);
  assert.equal(fixture.accesses.length, accessesBefore);
});
test('a nondisposed throwing predicate is invoked and denies all private effects', async () => {
  let shouldThrow = false;
  let predicateCalls = 0;
  const fixture = fencedOutbox({ isCurrent: () => {
    predicateCalls += 1;
    if (shouldThrow) throw new Error('scope unavailable');
    return true;
  } });
  assert.ok(fixture.outbox.append('s', 'text'));
  fixture.accesses.length = 0;
  shouldThrow = true;
  predicateCalls = 0;
  let sends = 0;
  let notifications = 0;
  fixture.outbox.onChange(() => { notifications += 1; });

  assert.deepEqual(fixture.outbox.list('s'), []);
  assert.equal(fixture.outbox.append('s', 'later'), null);
  assert.equal(fixture.outbox.scheduleRetry('s', { send() { sends += 1; } }), false);
  assert.deepEqual(await fixture.outbox.drain('s', { send() { sends += 1; } }), []);
  assert.ok(predicateCalls > 0, 'the throwing predicate must actually run while the outbox is active');
  assert.deepEqual(fixture.accesses, []);
  assert.equal(fixture.timers.size, 0);
  assert.equal(sends, 0);
  assert.equal(notifications, 0);
});
test('scope lost while send is held suppresses completion work after resolution or rejection', async () => {
  for (const reject of [false, true]) {
    let current = true;
    const held = deferred();
    const fixture = fencedOutbox({ isCurrent: () => current, timerId: 0 });
    assert.ok(fixture.outbox.append('s', 'text'));
    fixture.accesses.length = 0;
    let changes = 0;
    fixture.outbox.onChange(() => { changes += 1; });
    const draining = fixture.outbox.drain('s', { send: () => held.promise });
    changes = 0;
    current = false;
    const readsAtInvalidation = fixture.accesses.filter(row => row[0] === 'get').length;
    if (reject) held.reject(new Error('transport failed'));
    else held.resolve({ ok: false, error: 'transport failed' });
    assert.deepEqual(await draining, []);
    assert.equal(fixture.accesses.filter(row => row[0] === 'get').length, readsAtInvalidation);
    assert.equal(changes, 0);
    assert.equal(fixture.timers.size, 1, 'the already-armed deadline is left for disposal');
    fixture.outbox.dispose();
    assert.equal(fixture.timers.size, 0);
  }
});
test('failed inflight persistence prevents transport and retry scheduling', async () => {
  let failWrites = false;
  let current = true;
  const storage = memoryStorage();
  const baseSet = storage.setItem;
  storage.setItem = (key, value) => { if (failWrites) throw new Error('quota'); baseSet(key, value); };
  const fixture = fencedOutbox({ isCurrent: () => current, storage, timerId: 0 });
  assert.ok(fixture.outbox.append('s', 'text'));
  failWrites = true;
  let sends = 0;
  assert.deepEqual(await fixture.outbox.drain('s', { send: async () => { sends += 1; return { ok: false }; } }), []);
  assert.equal(sends, 0);
  assert.equal(fixture.timers.size, 0);
});
test('synchronous invalidation during storage read does not publish stale rows', () => {
  let current = true;
  let invalidateOnRead = false;
  const values = new Map([['ctm.promptOutbox.s', JSON.stringify([{ clientMessageId: 'id', state: 'pending' }])]]);
  const storage = {
    getItem(key) { if (invalidateOnRead) current = false; return values.get(key) || null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); },
  };
  const fixture = fencedOutbox({ storage, isCurrent: () => current });
  invalidateOnRead = true;
  assert.deepEqual(fixture.outbox.list('s'), []);
});
test('synchronous invalidation during storage write suppresses completion notifications', () => {
  let current = true;
  const storage = memoryStorage();
  const baseSetItem = storage.setItem;
  storage.setItem = (key, value) => { baseSetItem(key, value); current = false; };
  const outbox = PromptOutbox.createPromptOutbox({
    storage, isCurrent: () => current, createId: () => 'written-before-invalidation',
  });
  let notifications = 0;
  outbox.onChange(() => { notifications += 1; });
  assert.equal(outbox.append('s', 'text'), null);
  assert.ok(storage.getItem('ctm.promptOutbox.s'), 'the completed write is not rolled back');
  assert.equal(notifications, 0);
});
test('disposing from one listener prevents later listeners and onChange notifications', () => {
  const fixture = fencedOutbox({ isCurrent: () => true });
  let laterListener = 0;
  let onChange = 0;
  fixture.outbox.onChange(() => fixture.outbox.dispose());
  fixture.outbox.onChange(() => { laterListener += 1; });
  const disposable = PromptOutbox.createPromptOutbox({
    storage: fixture.storage,
    isCurrent: () => true,
    onChange: () => { onChange += 1; },
    setTimer: () => 1,
    clearTimer() {},
    createId: () => 'other',
  });
  // The outbox's own listeners are isolated; this callback verifies onChange can dispose it.
  disposable.onChange(() => disposable.dispose());
  disposable.append('s', 'text');
  assert.equal(onChange, 0);
  assert.equal(fixture.outbox.append('s', 'text'), null);
  assert.equal(laterListener, 0);
});
test('a captured retry callback invoked after disposal performs no storage access', () => {
  const fixture = fencedOutbox({ isCurrent: () => true });
  assert.ok(fixture.outbox.append('s', 'text'));
  assert.equal(fixture.outbox.scheduleRetry('s', { send: async () => assert.fail('stale timer transport') }), true);
  const captured = fixture.timers.get(0).fn;
  fixture.outbox.dispose();
  fixture.accesses.length = 0;
  captured();
  assert.deepEqual(fixture.accesses, []);
  assert.equal(fixture.timers.size, 0);
});

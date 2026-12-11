'use strict';

// The client half of the
// overloaded-box design. This suite pins the verdict (threshold, hysteresis, stale), the
// honest send (the words change and nothing else does) and the one-GET-per-box-per-minute
// budget. The session-row chip was retired -- see the last test.
const test = require('node:test');
const assert = require('node:assert/strict');
const BoxLoad = require('../public/js/core/box-load');
const PromptSubmissionClient = require('../public/js/prompt-submission-client');

const T0 = 1_700_000_000_000;
const BOX = 'box-aaaa-1111';
const BOX_NAME = 'box-a';
const OVERLOAD_SENTENCE = 'box-a is overloaded (load 94 on 20 cores) — delivery is slow. The prompt is kept and safe to retry.';

function sample(over) {
  return Object.assign({ at: T0, cpuPct: 97, load1: 94, load5: 90, load15: 80, cores: 20, tasks: {} }, over || {});
}

function row(over) {
  return Object.assign({ sessionId: 'sess-1', name: 'worker 1', meta: { machine: BOX, machineName: BOX_NAME } }, over || {});
}

function countingFetch(body) {
  const calls = [];
  const impl = (url) => { calls.push(String(url)); return Promise.resolve({ ok: true, json: () => Promise.resolve(body) }); };
  impl.calls = calls;
  return impl;
}

function baseDeps(over) {
  return Object.assign({ now: () => T0, token: () => 'tok', rows: () => [row()] }, over || {});
}

// A macrotask boundary: every pending microtask (the fetch chain, publish) has run by the time this
// resolves, so an async decoration is observable without any per-tick choreography.
function tick() { return new Promise((resolve) => setImmediate(resolve)); }

// ── the verdict ───────────────────────────────────────────────────────────────────────────

test('the verdict: 2 per core is overloaded, 1.5 clears, 3 min is stale', () => {
  const verdict = (over, was, now) => BoxLoad.boxLoadVerdict(sample(over), now === undefined ? T0 : now, was);
  assert.equal(verdict({ load1: 94, cores: 20 }).overloaded, true);
  assert.equal(verdict({ load1: 94, cores: 20 }).text, 'load 94 on 20 cores');
  assert.equal(verdict({ load1: 40, cores: 20 }).overloaded, true, 'exactly 2 per core is overloaded');
  assert.equal(verdict({ load1: 25, cores: 20 }).overloaded, false, '1.25 per core is calm');
  assert.equal(verdict({ load1: 35, cores: 20 }, true).overloaded, true, 'hysteresis: stays overloaded inside the band');
  assert.equal(verdict({ load1: 30, cores: 20 }, true).overloaded, true, 'hysteresis: exactly 1.5 still reads overloaded');
  assert.equal(verdict({ load1: 29, cores: 20 }, true).overloaded, false, 'hysteresis: below 1.5 clears');
  assert.notEqual(verdict({}, false, T0 + BoxLoad.BOX_LOAD_STALE_MS), null, 'exactly 3 min is still fresh');
  assert.equal(verdict({}, false, T0 + BoxLoad.BOX_LOAD_STALE_MS + 1), null, 'older than 3 min is unknown');
  assert.equal(BoxLoad.boxLoadVerdict(null, T0, false), null, 'no sample is never "overloaded"');
  assert.equal(BoxLoad.boxLoadVerdict({ at: T0 }, T0, false), null, 'a sample with no load reading is unknown');
  assert.equal(BoxLoad.boxLoadVerdict(sample({ cores: 0, load1: 3 }), T0, false).overloaded, true, 'a missing core count reads as 1 core');
  assert.equal(BoxLoad.BOX_OVERLOADED_PER_CORE, 2);
  assert.equal(BoxLoad.BOX_OVERLOAD_CLEAR_PER_CORE, 1.5);
});

// ── the honest send ───────────────────────────────────────────────────────────────────────

test('a remote-owned session on an overloaded box gets the overload sentence', async () => {
  BoxLoad.resetCache();
  const fetchImpl = countingFetch({ ok: true, latest: sample() });
  const decorated = await BoxLoad.decorateSubmission({ sessionId: 'sess-1' },
    baseDeps({ fetchImpl, ownedElsewhere: () => true }));
  assert.deepEqual(decorated, {
    message: OVERLOAD_SENTENCE,
    boxOverloaded: { machine: BOX, name: BOX_NAME, load1: 94, cores: 20 },
  });
  assert.equal(fetchImpl.calls.length, 1, 'one host sample read per decoration');
  assert.match(fetchImpl.calls[0], /^\/api\/host\/stats\?latest=1&machine=box-aaaa-1111&token=tok$/);
});

test('a local session, a calm box and an unreadable box keep today\'s text (null)', async () => {
  BoxLoad.resetCache();
  const localRow = { sessionId: 'sess-local', name: 'local', meta: {} };
  assert.equal(await BoxLoad.decorateSubmission({ sessionId: 'sess-local' },
    baseDeps({ rows: () => [localRow], fetchImpl: countingFetch({ latest: sample() }) })), null, 'a local session has no box to blame');
  assert.equal(await BoxLoad.decorateSubmission({ sessionId: 'sess-1' },
    baseDeps({ fetchImpl: countingFetch({ latest: sample() }), ownedElsewhere: () => false })), null, 'a session this page owns is never decorated');
  BoxLoad.resetCache();
  assert.equal(await BoxLoad.decorateSubmission({ sessionId: 'sess-1' },
    baseDeps({ fetchImpl: countingFetch({ latest: sample({ load1: 4, cores: 20 }) }), ownedElsewhere: () => true })), null, 'a calm box keeps today\'s text');
  BoxLoad.resetCache();
  assert.equal(await BoxLoad.decorateSubmission({ sessionId: 'sess-1' },
    baseDeps({ fetchImpl: () => Promise.reject(new Error('offline')), ownedElsewhere: () => true })), null, 'an unreadable box never rejects and never decorates');
  BoxLoad.resetCache();
  assert.equal(await BoxLoad.decorateSubmission({ sessionId: 'sess-1' },
    baseDeps({ fetchImpl: () => Promise.resolve({ ok: true, json: () => Promise.reject(new Error('bad json')) }), ownedElsewhere: () => true })), null, 'a non-JSON answer is unknown load');
});

test('a parked submission changes words only: status, retransmits and frames are untouched', async () => {
  BoxLoad.resetCache();
  const clock = fakeClock();
  const frames = [];
  const manager = PromptSubmissionClient.createManager({
    timeoutMs: 20000,
    attentionMs: 600000,
    maxRetransmits: 0,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    isAckTruthEnabled: () => true,
    createId: () => 'm-1',
    transport: (frame) => { frames.push(frame); return true; },
    getSessionType: () => 'claude',
    decorateOverload: (record) => BoxLoad.decorateSubmission(record,
      baseDeps({ fetchImpl: countingFetch({ latest: sample() }), ownedElsewhere: () => true })),
  });
  const promise = manager.submit('sess-1', 'hello', { clientMessageId: 'm-1' });
  await clock.advance(20000);
  const parked = manager.records.get('m-1');
  assert.equal(parked.status, 'unconfirmed', 'the park is unchanged');
  assert.equal(parked.reason, 'no_signal');
  assert.equal(parked.message, OVERLOAD_SENTENCE, 'the words are the honest sentence');
  assert.deepEqual(parked.boxOverloaded, { machine: BOX, name: BOX_NAME, load1: 94, cores: 20 }, 'the record carries the flag the queue chip reads');
  assert.equal(parked.retransmits, 0, 'no retransmit was spent on a word change');
  assert.equal(frames.length, 1, 'no extra frame reached transport');
  globalThis.CTMPromptSubmission = manager;
  try {
    assert.equal(BoxLoad.submissionChipText({ _submissionClientMessageId: 'm-1' }), 'box overloaded');
    assert.equal(BoxLoad.submissionChipText({ _submissionClientMessageId: 'other' }), '', 'an unknown record keeps "confirming..."');
    assert.equal(BoxLoad.submissionChipText({}), '', 'an item with no submission id keeps "confirming..."');
  } finally {
    delete globalThis.CTMPromptSubmission;
  }
  await clock.advance(600000 - 20000);
  const settled = manager.records.get('m-1');
  assert.equal(settled.status, 'needs_attention', 'the absolute attention cap still settles the record');
  assert.equal(settled.retryable, true);
  assert.equal(settled.recoveryAction, 'retry', 'the recovery policy is unchanged');
  assert.equal(settled.message, OVERLOAD_SENTENCE);
  assert.equal((await promise).status, 'needs_attention');
});

test('a throwing or absent decorator leaves today\'s text and cannot break the ladder', async () => {
  const clock = fakeClock();
  const manager = PromptSubmissionClient.createManager({
    timeoutMs: 20000,
    attentionMs: 600000,
    maxRetransmits: 0,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    isAckTruthEnabled: () => true,
    createId: () => 'm-2',
    transport: () => true,
    getSessionType: () => 'claude',
    decorateOverload: () => { throw new Error('boom'); },
  });
  const promise = manager.submit('sess-1', 'hi', { clientMessageId: 'm-2' });
  await clock.advance(20000);
  const parked = manager.records.get('m-2');
  assert.equal(parked.message, 'Still confirming...');
  assert.equal(parked.boxOverloaded, undefined);
  await clock.advance(600000 - 20000);
  assert.equal((await promise).status, 'needs_attention');
  assert.equal(manager.records.get('m-2').message, 'Delivery could not be confirmed. The prompt is preserved and safe to retry.');
});

// ── the host-stats budget ───────────────────────────────────────

test('one host-stats GET per box per 60 s, however many callers ask', async () => {
  BoxLoad.resetCache();
  const fetchImpl = countingFetch({ latest: sample() });
  for (let i = 0; i < 5; i += 1) BoxLoad.fetchBoxLoad(BOX, baseDeps({ fetchImpl }));
  await tick();
  assert.equal(fetchImpl.calls.length, 1, 'five callers, one read');
  BoxLoad.fetchBoxLoad(BOX, baseDeps({ fetchImpl, now: () => T0 + 59000 }));
  await tick();
  assert.equal(fetchImpl.calls.length, 1, 'inside the 60 s window the cached sample is reused');
  BoxLoad.fetchBoxLoad(BOX, baseDeps({ fetchImpl, now: () => T0 + 60001 }));
  await tick();
  assert.equal(fetchImpl.calls.length, 2, 'a new window is one new read');
});

test('the session-row chip was retired: no sessionChipHtml export', () => {
  assert.equal(BoxLoad.sessionChipHtml, undefined, 'the chip cannot come back without a test change');
});

// ── fixtures ─────────────────────────────────────────────────────────────────────────────────────

// A clock the submission ladder can be driven by: timers fire in order, each on its own tick, so the
// async decoration is observable between rungs.
function fakeClock() {
  let now = T0;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimer(callback, delay) {
      const timer = { id: (seq += 1), at: now + Math.max(0, Number(delay) || 0), callback };
      timers.set(timer.id, timer);
      return timer;
    },
    clearTimer(timer) { if (timer && timer.id) timers.delete(timer.id); },
    async advance(ms) {
      const target = now + ms;
      for (;;) {
        let next = null;
        timers.forEach((timer) => { if (timer.at <= target && (!next || timer.at < next.at)) next = timer; });
        if (!next) break;
        timers.delete(next.id);
        now = next.at;
        next.callback();
        await tick();
      }
      now = target;
      await tick();
    },
  };
}

'use strict';

// pure/unit coverage of
// the client quiet-retry policy for a session-surface-preference save. Fake timers, no browser —
// createSurfaceSaveRetry() takes its send/toast/setTimeout/clearTimeout by injection.
//
// Covered: (machine_unreachable -> 3 quiet retries at 2/8/30 s then one toast naming the
// machine), (10 s no-reply counts transient), (ok after a retry clears pending, no
// toast), (a newer toggle cancels the pending retry; only the newest surface is sent),
// (session_not_found -> immediate toast, no retry; unsupported -> unchanged text).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SurfaceSaveRetry = require('../public/js/surface-save-retry');

// A minimal deterministic scheduler over the injected setTimeout/clearTimeout.
function makeClock() {
  let now = 0;
  let seq = 0;
  const timers = new Map(); // handle -> { due, fn }
  function setTimeoutFn(fn, ms) {
    const handle = ++seq;
    timers.set(handle, { due: now + Number(ms || 0), fn });
    return handle;
  }
  function clearTimeoutFn(handle) { timers.delete(handle); }
  function advance(ms) {
    const target = now + Number(ms || 0);
    for (let guard = 0; guard < 10000; guard += 1) {
      let chosen = null;
      for (const [handle, timer] of timers) {
        if (timer.due > target) continue;
        if (!chosen || timer.due < chosen.timer.due || (timer.due === chosen.timer.due && handle < chosen.handle)) {
          chosen = { handle, timer };
        }
      }
      if (!chosen) break;
      timers.delete(chosen.handle);
      now = chosen.timer.due;
      chosen.timer.fn();
    }
    now = target;
  }
  return { setTimeout: setTimeoutFn, clearTimeout: clearTimeoutFn, advance, get now() { return now; } };
}

function makeHarness() {
  const sent = [];
  const toasts = [];
  const clock = makeClock();
  const retry = SurfaceSaveRetry.createSurfaceSaveRetry({
    send: (message) => sent.push({ surface: message.surface, source: message.source, id: message.id, at: clock.now }),
    toast: (text, opts) => toasts.push({ text, opts }),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  return { retry, sent, toasts, clock };
}

test('machine_unreachable retries at 2/8/30 s with no toast, then one toast naming the machine', () => {
  const { retry, sent, toasts, clock } = makeHarness();
  retry.request({ type: 'session-surface-preference', id: 's1', surface: 'conv', source: 'user' }, 'box-a');
  assert.equal(sent.length, 1, 'the first frame is sent immediately');

  const unreachable = () => ({ type: 'session-surface-preference', id: 's1', ok: false, code: 'machine_unreachable', machineName: 'box-a' });

  assert.equal(retry.onReply(unreachable()), 'retrying', 'a transient refusal schedules a retry');
  assert.equal(toasts.length, 0, 'no toast while a retry is pending');
  clock.advance(2000);
  assert.equal(sent.length, 2, 're-sent after 2 s');

  retry.onReply(unreachable());
  clock.advance(8000);
  assert.equal(sent.length, 3, 're-sent after 8 s');
  assert.equal(toasts.length, 0);

  retry.onReply(unreachable());
  clock.advance(30000);
  assert.equal(sent.length, 4, 're-sent after 30 s');
  assert.equal(toasts.length, 0);

  assert.equal(retry.onReply(unreachable()), 'toasted', 'the 4th failure exhausts the retries');
  assert.equal(sent.length, 4, 'no 5th send');
  assert.equal(toasts.length, 1, 'exactly one toast');
  assert.equal(
    toasts[0].text,
    'Term/Conv choice not saved: box-a did not answer. This session will open in its previous view next time; switch again once box-a is back.',
  );
  assert.deepEqual(toasts[0].opts, { type: 'warning', key: 'surface-pref:s1', rateLimitMs: 30000 });
  assert.equal(retry.pendingCount(), 0, 'pending is cleared once the toast is shown');
});

test('no reply within 10 s counts as transient no_reply and re-sends', () => {
  const { retry, sent, toasts, clock } = makeHarness();
  retry.request({ type: 'session-surface-preference', id: 's2', surface: 'conv', source: 'user' }, 'box-7');
  clock.advance(10000);
  assert.equal(sent.length, 1, 'the timeout alone does not re-send; it schedules the retry');
  assert.equal(toasts.length, 0);
  clock.advance(2000);
  assert.equal(sent.length, 2, 'the retry lands 2 s after the 10 s timeout');
  assert.equal(toasts.length, 0);
});

test('an ok:true after a retry clears pending and shows no toast', () => {
  const { retry, sent, toasts, clock } = makeHarness();
  retry.request({ type: 'session-surface-preference', id: 's3', surface: 'conv', source: 'user' }, 'box-7');
  assert.equal(retry.onReply({ id: 's3', ok: false, code: 'machine_unreachable', machineName: 'box-7' }), 'retrying');
  clock.advance(2000);
  assert.equal(sent.length, 2);
  assert.equal(retry.onReply({ id: 's3', ok: true, surface: 'conv' }), 'success');
  assert.equal(retry.pendingCount(), 0, 'success clears pending');
  clock.advance(120000);
  assert.equal(toasts.length, 0, 'a success never toasts');
  assert.equal(sent.length, 2, 'no further retry after success');
});

test('a newer toggle cancels the pending retry; only the newest surface is sent', () => {
  const { retry, sent, toasts, clock } = makeHarness();
  retry.request({ type: 'session-surface-preference', id: 's4', surface: 'conv', source: 'user' }, 'box-7');
  assert.equal(retry.onReply({ id: 's4', ok: false, code: 'machine_unreachable', machineName: 'box-7' }), 'retrying');
  retry.request({ type: 'session-surface-preference', id: 's4', surface: 'cli', source: 'user' }, 'box-7');
  clock.advance(2000); // the cancelled conv retry would have fired here
  assert.deepEqual(sent.map((m) => m.surface), ['conv', 'cli'], 'the superseded conv retry never re-sends');
  assert.equal(retry.pendingCount(), 1, 'only the newest entry is pending');
  clock.advance(0);
  assert.deepEqual(sent.map((m) => m.surface), ['conv', 'cli']);
  assert.equal(toasts.length, 0);
});

test('session_not_found toasts at once with no retry; unsupported keeps its text', () => {
  const { retry, sent, toasts, clock } = makeHarness();
  retry.request({ type: 'session-surface-preference', id: 's5', surface: 'conv', source: 'user' }, 'box-7');
  assert.equal(retry.onReply({ id: 's5', ok: false, code: 'session_not_found' }), 'toasted');
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].text, 'Term/Conv choice not saved: this session no longer exists.');
  assert.equal(retry.pendingCount(), 0);
  clock.advance(120000);
  assert.equal(sent.length, 1, 'a lasting refusal is never retried');

  retry.request({ type: 'session-surface-preference', id: 's6', surface: 'conv', source: 'user' }, 'box-7');
  assert.equal(retry.onReply({ id: 's6', ok: false, code: 'unsupported_session_surface', surface: 'conv' }), 'toasted');
  assert.equal(toasts[1].text, 'That surface is not available for this session.', 'unchanged text');
  clock.advance(120000);
  assert.equal(sent.length, 2);
});

// --- unlisted shapes ---

test('surface_preference_failed is transient: 3 quiet retries, then the <message> toast', () => {
  const { retry, sent, toasts, clock } = makeHarness();
  retry.request({ type: 'session-surface-preference', id: 'p1', surface: 'conv', source: 'user' }, 'box-7');
  const failed = () => ({ id: 'p1', ok: false, code: 'surface_preference_failed', message: 'database is locked' });
  assert.equal(retry.onReply(failed()), 'retrying');
  clock.advance(2000); assert.equal(sent.length, 2);
  retry.onReply(failed());
  clock.advance(8000); assert.equal(sent.length, 3);
  retry.onReply(failed());
  clock.advance(30000); assert.equal(sent.length, 4);
  assert.equal(retry.onReply(failed()), 'toasted');
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].text, 'Term/Conv choice not saved: database is locked. Switch again to retry.');
});

test('a stale refusal with no pending entry is surfaced but never retried', () => {
  const { retry, sent, toasts, clock } = makeHarness();
  assert.equal(retry.onReply({ id: 'stale', ok: false, code: 'machine_unreachable', machineName: 'ghost' }), 'toasted');
  assert.equal(toasts.length, 1);
  assert.equal(
    toasts[0].text,
    'Term/Conv choice not saved: ghost did not answer. This session will open in its previous view next time; switch again once ghost is back.',
  );
  assert.equal(retry.pendingCount(), 0, 'a stale reply creates no pending entry');
  clock.advance(120000);
  assert.equal(sent.length, 0, 'a stale reply never sends');
});

test('a no_reply exhaustion with no machine name falls back to "its machine"', () => {
  const { retry, sent, toasts, clock } = makeHarness();
  retry.request({ type: 'session-surface-preference', id: 'anon', surface: 'conv', source: 'user' });
  // Four full no-reply windows (10 s each) with the 2/8/30 s ladders between them.
  clock.advance(10000 + 2000);
  clock.advance(10000 + 8000);
  clock.advance(10000 + 30000);
  clock.advance(10000);
  assert.equal(sent.length, 4);
  assert.equal(toasts.length, 1);
  assert.equal(
    toasts[0].text,
    'Term/Conv choice not saved: its machine did not answer. This session will open in its previous view next time; switch again once its machine is back.',
  );
});

test('an unknown lasting code keeps the generic sentence and is never retried', () => {
  const { retry, sent, toasts, clock } = makeHarness();
  retry.request({ type: 'session-surface-preference', id: 'u1', surface: 'conv', source: 'user' }, 'box-7');
  assert.equal(retry.onReply({ id: 'u1', ok: false, code: 'weird_new_code' }), 'toasted');
  assert.equal(toasts[0].text, 'Could not save the session surface.');
  clock.advance(120000);
  assert.equal(sent.length, 1);
});

test('ok:true with no pending entry is a pass-through (no toast, no pending row)', () => {
  const { retry, toasts } = makeHarness();
  assert.equal(retry.onReply({ id: 'nope', ok: true, surface: 'conv' }), 'orphan');
  assert.equal(retry.pendingCount(), 0);
  assert.equal(toasts.length, 0);
});

test('a reply that is not an explicit ok:false is a success, exactly as today', () => {
  const { retry, sent, toasts, clock } = makeHarness();
  retry.request({ type: 'session-surface-preference', id: 'nof', surface: 'conv', source: 'user' }, 'box-7');
  assert.equal(retry.onReply({ id: 'nof', surface: 'conv' }), 'success', 'an ok-less frame is not a refusal');
  assert.equal(retry.pendingCount(), 0);
  clock.advance(120000);
  assert.equal(toasts.length, 0);
  assert.equal(sent.length, 1);
});

test('request() ignores a message without an id', () => {
  const { retry, sent } = makeHarness();
  assert.equal(retry.request({ surface: 'conv' }), null);
  assert.equal(retry.request(null), null);
  assert.equal(sent.length, 0);
});

test('the browser global and the constants are exported, and the script loads before stream-view.js', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'surface-save-retry.js'), 'utf8');
  const sandbox = {};
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox, { filename: 'surface-save-retry.js' });
  assert.equal(typeof sandbox.CtmSurfaceSaveRetry.createSurfaceSaveRetry, 'function');
  assert.equal(typeof sandbox.CtmSurfaceSaveRetry.request, 'function');
  assert.equal(typeof sandbox.CtmSurfaceSaveRetry.onReply, 'function');
  assert.deepEqual([...sandbox.CtmSurfaceSaveRetry.SURFACE_SAVE_RETRY_DELAYS_MS], [2000, 8000, 30000]);
  assert.equal(sandbox.CtmSurfaceSaveRetry.SURFACE_SAVE_REPLY_TIMEOUT_MS, 10000);
  assert.ok(sandbox.CtmSurfaceSaveRetry.SURFACE_SAVE_TRANSIENT_CODES.has('machine_unreachable'));

  const indexSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.ok(
    indexSource.indexOf('js/surface-save-retry.js') < indexSource.indexOf('js/stream-view.js'),
    'surface-save-retry.js must load before stream-view.js',
  );
});

test('the page singleton sends and toasts through the page globals (no injected deps)', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'surface-save-retry.js'), 'utf8');
  const sent = [];
  const toasts = [];
  const timers = [];
  const sandbox = {
    send: (m) => sent.push(m),
    toast: (text, opts) => toasts.push({ text, opts }),
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox, { filename: 'surface-save-retry.js' });
  const api = sandbox.CtmSurfaceSaveRetry;
  api.request({ type: 'session-surface-preference', id: 'g1', surface: 'conv', source: 'user' }, 'box-a');
  assert.equal(sent.length, 1, 'the default send reaches the page global');
  assert.equal(api.onReply({ type: 'session-surface-preference', id: 'g1', ok: false, code: 'session_not_found' }), 'toasted');
  assert.equal(toasts.length, 1, 'the default toast reaches the page global');
  assert.equal(toasts[0].text, 'Term/Conv choice not saved: this session no longer exists.');
});

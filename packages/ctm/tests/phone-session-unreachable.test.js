'use strict';

// The phone SESSION VIEW's machine-refusal banner and
// its cached-transcript block, client half.
//
// The defect: the phone showed the raw 503 sentence ("Machine box-alpha is unreachable") over an EMPTY
// transcript, with no time, no path, no action, and no hint that the hub holds a saved copy.
//
// The module is a classic script (window.CTMSessionUnreachable), so the browser-global half is loaded
// the way a <script src> loads it (a fake `window`, no CommonJS on the global) and the pure-function
// half is also exercised through its own module export — the same shape as tests/reachability-notice.test.js.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MODULE_PATH = path.join(__dirname, '..', 'public', 'm', 'session-unreachable.js');
const SOURCE = fs.readFileSync(MODULE_PATH, 'utf8');
const api = require('../public/m/session-unreachable');

/** The module as a page sees it: one classic script into a realm that only has `window`. */
function loadAsClassicScript() {
  const sandbox = { console };
  sandbox.window = sandbox;
  vm.runInContext(SOURCE, vm.createContext(sandbox), { filename: 'session-unreachable.js' });
  return sandbox.CTMSessionUnreachable;
}

/** The app's own escaper's contract, reduced to what this module must route every value through. */
function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// The refusal the hub writes for a machine that is asleep (its TLS handshake timed out).
function refusalBody(overrides = {}) {
  return {
    code: 'machine_unreachable',
    machineName: 'box-alpha',
    machine: 'box-instance-boxalpha',
    since: '2026-11-24T18:08:00.000Z',
    last_error: 'machine_tls_handshake_timeout',
    path: 'health_probe',
    hint: 'box-alpha has not answered since 2026-11-24T18:08:00.000Z (TLS handshake timed out). It may be asleep or off the network.',
    cached: {
      served_from: 'hub_replica',
      as_of: '2026-11-24T17:58:00.000Z',
      hub: 'hub-instance-hub',
      hubName: 'hub-alpha',
      machine: 'box-instance-boxalpha',
      machineName: 'box-alpha',
      messages: [
        { role: 'user', text: 'run the tests' },
        { role: 'assistant', text: 'all green' },
      ],
    },
    ...overrides,
  };
}

function refusalError(overrides = {}) {
  const body = refusalBody(overrides);
  return { status: 503, code: body.code, body, message: body.error || `Machine ${body.machineName} is unreachable` };
}

test('public/m/session-unreachable.js attaches window.CTMSessionUnreachable as a classic script', () => {
  assert.ok(fs.existsSync(MODULE_PATH), 'public/m/session-unreachable.js exists');
  const global = loadAsClassicScript();
  assert.equal(typeof global, 'object', 'the script defines the page global');
  for (const fn of ['noticeOf', 'renderNotice', 'renderCached', 'formatClock', 'plainReason', 'pathLabel']) {
    assert.equal(typeof global[fn], 'function', `${fn} is exported`);
  }
});

test('noticeOf classifies a machine refusal and reads the hub-written fields', () => {
  const notice = api.noticeOf(refusalError());
  assert.equal(notice.code, 'machine_unreachable');
  assert.equal(notice.machineName, 'box-alpha');
  assert.equal(notice.since, '2026-11-24T18:08:00.000Z');
  assert.equal(notice.last_error, 'machine_tls_handshake_timeout');
  assert.equal(notice.path, 'health_probe');
  assert.equal(notice.cached.served_from, 'hub_replica');
  // Not a machine refusal → null (the caller keeps its own error copy).
  assert.equal(api.noticeOf({ status: 500, code: 'internal_error', message: 'boom' }), null);
  assert.equal(api.noticeOf(new Error('network')), null);
  assert.equal(api.noticeOf(null), null);
});

test('the banner renders the machine NAME, the TIME, the failed PATH and the ACTION', () => {
  const html = api.renderNotice({ refusal: api.noticeOf(refusalError()), error: 'Machine box-alpha is unreachable', esc });
  assert.ok(html.includes('box-alpha'), 'the machine name is rendered');
  assert.ok(/has not answered/.test(html), 'states the machine has not answered');
  assert.ok(/TLS handshake timed out/.test(html), 'the failure is put in plain words');
  // the time: formatClock renders the LOCAL wall clock, so assert against the same formatter
  const localTime = api.formatClock('2026-11-24T18:08:00.000Z');
  assert.ok(localTime && html.includes(localTime), `the local time (${localTime}) is rendered`);
  // the failed path
  assert.ok(html.includes('data-failed-path="health_probe"'), 'the failed path is carried as data');
  assert.ok(/Looked via the health probe/.test(html), 'the failed path is stated in words');
  // the action + Retry
  assert.ok(/Retry when the machine is back/.test(html), 'the action is stated');
  assert.ok(html.includes('data-detail-retry-messages'), 'the existing Retry hook is the one entry point');
  assert.ok(html.includes('Showing the last copy saved on hub-alpha'), 'names the hub the copy came from');
});

test('the banner says plainly when the hub holds NO copy', () => {
  const err = refusalError({ cached: undefined });
  const html = api.renderNotice({ refusal: api.noticeOf(err), error: 'Machine box-alpha is unreachable', esc });
  assert.ok(html.includes('No saved copy on this hub'), 'the absence of a cache is stated, never an empty transcript');
  assert.ok(!html.includes('Showing the last copy'), 'nothing is claimed to be shown');
});

test('a RESTARTING box reads as a retry, not a death', () => {
  const err = refusalError({ code: 'machine_restarting', error: 'box-alpha is restarting — try again in a few seconds' });
  const html = api.renderNotice({ refusal: api.noticeOf(err), esc });
  assert.ok(/is restarting/.test(html));
  assert.ok(/Retry in a few seconds/.test(html));
});

test('every other session error keeps today\'s exact one-line banner (no regression)', () => {
  const html = api.renderNotice({ refusal: null, error: 'Conversation loading timed out.', esc });
  assert.equal(html, '<div class="timeline-history-error" role="alert"><span>Conversation loading timed out.</span><button type="button" data-detail-retry-messages>Retry</button></div>');
});

test('renderCached renders the saved rows under a "Saved copy from …" label, in both views', () => {
  const notice = api.noticeOf(refusalError());
  const html = api.renderCached({ refusal: notice, esc });
  assert.ok(html.includes('data-cached-transcript="1"'), 'the block is one labelled row (drawn in By prompt and Full log alike)');
  assert.ok(html.includes('Saved copy from hub-alpha, as of '), 'the label names the hub');
  assert.ok(html.includes('run the tests'), 'the cached prompt row is rendered');
  assert.ok(html.includes('all green'), 'the cached reply row is rendered');
  assert.equal((html.match(/data-cached-row=/g) || []).length, 2, 'one row per cached message');
  // no cached copy ⇒ no block at all
  assert.equal(api.renderCached({ refusal: api.noticeOf(refusalError({ cached: undefined })), esc }), '');
  assert.equal(api.renderCached({ refusal: null, esc }), '');
});

test('hostile machine/message text is escaped — the banner and rows never inject markup', () => {
  const evil = '<img src=x onerror=alert(1)>';
  const err = refusalError({
    machineName: evil,
    cached: { served_from: 'hub_replica', as_of: '2026-11-24T17:58:00.000Z', hubName: 'h', messages: [{ role: 'user', text: evil }] },
  });
  const notice = api.noticeOf(err);
  const banner = api.renderNotice({ refusal: notice, error: 'x', esc });
  const rows = api.renderCached({ refusal: notice, esc });
  assert.ok(!banner.includes('<img src=x'), 'the banner escapes the machine name');
  assert.ok(!rows.includes('<img src=x'), 'the cached rows escape the message text');
  assert.ok(banner.includes('&lt;img'), 'the escaped form is what is rendered');
});

test('the classic-script global and the module export agree (one implementation)', () => {
  const global = loadAsClassicScript();
  const err = refusalError();
  assert.equal(global.renderNotice({ refusal: global.noticeOf(err), esc }), api.renderNotice({ refusal: api.noticeOf(err), esc }));
});

test('formatClock is total — a bad or missing stamp omits the line, never throws', () => {
  assert.equal(api.formatClock(''), '');
  assert.equal(api.formatClock('not-a-date'), '');
  assert.equal(api.formatClock(undefined), '');
  assert.ok(api.formatClock('2026-11-24T18:08:00.000Z'));
});

// ---------------------------------------------------------------------------------------------
// An `unknown` reach path never claims a path the hub did not dial
// ---------------------------------------------------------------------------------------------

test('pathLabel renders `unknown` (and anything unrecognised) as nothing', () => {
  assert.equal(api.pathLabel('unknown'), '', 'an unknown path is stated as nothing');
  assert.equal(api.pathLabel(''), '');
  assert.equal(api.pathLabel('a-nonsense-kind'), '');
  // The known paths still render.
  assert.equal(api.pathLabel('lan'), 'the local network');
  assert.equal(api.pathLabel('relay'), 'the relay');
  assert.equal(api.pathLabel('link'), 'its box link');
  assert.equal(api.pathLabel('health_probe'), 'the health probe');
});

test('the banner does not claim "the local network" for an unknown path', () => {
  const err = refusalError({ path: 'unknown' });
  const html = api.renderNotice({ refusal: api.noticeOf(err), esc });
  assert.ok(!html.includes('the local network'), 'the hub dialled nothing it can name — never claim the LAN');
  assert.ok(!html.includes('Looked via the local network'), 'never a fabricated path');
});

// ---------------------------------------------------------------------------------------------
// No `esc` option still escapes (a caller that forgets must not inject markup)
// ---------------------------------------------------------------------------------------------

test('renderNotice and renderCached escape even WITHOUT an `esc` option', () => {
  const evil = '<script>alert(1)</script>';
  const err = refusalError({
    machineName: evil,
    cached: { served_from: 'hub_replica', as_of: '2026-11-24T17:58:00.000Z', hubName: evil, messages: [{ role: 'user', text: evil }] },
  });
  const notice = api.noticeOf(err);
  const banner = api.renderNotice({ refusal: notice }); // no esc
  const rows = api.renderCached({ refusal: notice });   // no esc
  assert.ok(!banner.includes('<script>'), 'the banner escapes a hostile machine name with no escaper passed');
  assert.ok(!rows.includes('<script>'), 'the cached rows escape hostile text with no escaper passed');
  assert.ok(banner.includes('&lt;script&gt;'), 'the escaped machine name is what the banner renders');
  assert.ok(rows.includes('&lt;script&gt;'), 'the escaped message text is what the rows render');
  // The server hint is carried but unused by the client — the banner must not depend on it.
  const html = api.renderNotice({ refusal: api.noticeOf(refusalError()) });
  assert.ok(html.includes('box-alpha'), 'the banner renders fine with the unused hint present');
});

// ---------------------------------------------------------------------------------------------
// The phone
// detail view's transient-verify code, its ONE re-run and the identity-pause notice
// (public/m/transcript-retry.js). It renders through CTMSessionUnreachable, so its cases live beside
// that module's own suite.
// ---------------------------------------------------------------------------------------------

const retryApi = require('../public/m/transcript-retry');

/** The app's escaper, as the notice module expects it. */
function esc5(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

test('privateVerifyUnavailableError carries the exact transient shape and copy', () => {
  const err = retryApi.privateVerifyUnavailableError();
  assert.equal(err.code, 'private_verify_unavailable');
  assert.equal(err.status, 0);
  assert.equal(err.transientAuth, true);
  assert.equal(err.retryable, true);
  assert.equal(err.message, 'Checking this phone with CTM…');
  assert.ok(err instanceof Error);
});

test('the module attaches window.CTMMobileTranscriptRetry as a classic script', () => {
  const source = fs.readFileSync(retryApi.__modulePath || require.resolve('../public/m/transcript-retry'), 'utf8');
  const sandbox = { console };
  sandbox.window = sandbox;
  vm.runInContext(source, vm.createContext(sandbox), { filename: 'transcript-retry.js' });
  assert.equal(typeof sandbox.CTMMobileTranscriptRetry, 'object');
  assert.equal(typeof sandbox.CTMMobileTranscriptRetry.createDetailRetry, 'function');
});

test('isIdentityPausedError is true only for the identity verdicts', () => {
  assert.equal(retryApi.isIdentityPausedError({ code: 'private_scope_changed' }), true);
  assert.equal(retryApi.isIdentityPausedError({ code: 'instance_changed' }), true);
  assert.equal(retryApi.isIdentityPausedError({ code: 'identity_mismatch' }), true);
  assert.equal(retryApi.isIdentityPausedError({ code: 'private_verify_unavailable' }), false);
  assert.equal(retryApi.isIdentityPausedError(null), false);
});

test('the re-run delay is max(retryAfterMs, 2000) capped at 30000', () => {
  assert.equal(retryApi.retryDelayMs({}), 2000);
  assert.equal(retryApi.retryDelayMs({ retryAfterMs: 500 }), 2000);
  assert.equal(retryApi.retryDelayMs({ retryAfterMs: 7000 }), 7000);
  assert.equal(retryApi.retryDelayMs({ retryAfterMs: 90000 }), 30000);
  assert.equal(retryApi.retryDelayMs(null), 2000);
});

test('an identity pause renders its copy and a "Check again" control', () => {
  const html = retryApi.detailNoticeHtml({ code: 'private_scope_changed', message: 'ignored' }, esc5);
  // The copy travels through the caller's escaper (the apostrophe becomes &#39;), so compare escaped.
  assert.ok(html.includes(esc5(retryApi.IDENTITY_PAUSED_COPY)), 'the exact identity-pause copy is rendered');
  assert.ok(!html.includes('ignored'), 'the identity pause renders its own copy, never the raw error message');
  assert.ok(html.includes('data-private-scope-retry'), 'the identity re-check hook is the control');
  assert.ok(html.includes('>Check again<'), 'the label is "Check again"');
  assert.ok(!html.includes('data-detail-retry-messages'), 'the identity notice does not also carry the generic Retry');
});

test('every other detail error keeps its own message and the existing Retry hook', () => {
  const html = retryApi.detailNoticeHtml({ code: 'machine_unreachable', message: 'box is asleep' }, esc5);
  assert.ok(html.includes('data-detail-retry-messages'));
  assert.ok(!html.includes('data-private-scope-retry'));
  const timedOut = retryApi.detailNoticeHtml({ name: 'TimeoutError', message: 'x' }, esc5);
  assert.ok(timedOut.includes('Conversation loading timed out.'));
});

test('prependDetailNotice inserts ONE notice and replaces it on a repeat failure', () => {
  const children = [];
  const box = {
    querySelectorAll: () => children.splice(0, children.length),
    insertAdjacentHTML(_where, html) { children.push({ html, dataset: {}, remove() {} }); },
    get firstElementChild() { return children[0] || null; },
  };
  assert.equal(retryApi.prependDetailNotice(box, { code: 'private_scope_changed' }, esc5), true);
  assert.equal(children.length, 1, 'one element');
  assert.equal(children[0].dataset.detailNotice, '1');
  retryApi.prependDetailNotice(box, { code: 'private_scope_changed' }, esc5);
  assert.equal(children.length, 1, 'a repeat failure replaces the notice, never stacks');
});

test('prependDetailNotice fails closed when there is no renderer or no box', () => {
  assert.equal(retryApi.prependDetailNotice(null, { code: 'private_scope_changed' }, esc5), false);
  assert.equal(retryApi.prependDetailNotice({}, { code: 'private_scope_changed' }, esc5), false);
  const saved = globalThis.CTMSessionUnreachable;
  delete globalThis.CTMSessionUnreachable;
  try {
    assert.equal(retryApi.detailNoticeHtml({ code: 'private_scope_changed' }, esc5), '', 'no renderer → no HTML, never a throw');
  } finally {
    globalThis.CTMSessionUnreachable = saved;
  }
});

/** A createDetailRetry wired to a manual timer queue. */
function retryHarness({ sessionOpen = true } = {}) {
  const timers = new Map();
  let nextId = 1;
  const runs = [];
  const scheduler = retryApi.createDetailRetry({
    run: ({ sessionId }) => runs.push(sessionId),
    isSessionOpen: () => sessionOpen,
    isTransient: (err) => err && err.transientAuth === true,
    setTimeout: (fn, ms) => { const id = nextId++; timers.set(id, { fn, ms }); return id; },
    clearTimeout: (id) => timers.delete(id),
  });
  return { scheduler, runs, timers, fire: () => { for (const [id, t] of [...timers]) { timers.delete(id); t.fn(); } } };
}

test('the first transient failure arms exactly one re-run that fires once', () => {
  const { scheduler, runs, timers, fire } = retryHarness();
  assert.equal(scheduler.noteFailure('s1', { transientAuth: true, retryAfterMs: 2500 }), 'retry');
  assert.equal(scheduler.isPending(), true);
  assert.equal([...timers.values()][0].ms, 2500, 'the armed delay is the clamped Retry-After');
  assert.deepEqual(runs, [], 'nothing runs before the timer fires');
  fire();
  assert.deepEqual(runs, ['s1'], 'the re-run fires once');
  assert.equal(scheduler.isPending(), false);
});

test('a re-run can be woken by the scope-ready notify instead of the timer', () => {
  const { scheduler, runs, timers } = retryHarness();
  scheduler.noteFailure('s1', { transientAuth: true });
  assert.equal(scheduler.wake('s2'), false, 'a notify for another session never fires this re-run');
  assert.equal(scheduler.wake('s1'), true);
  assert.deepEqual(runs, ['s1']);
  assert.equal(timers.size, 0, 'the timer is cancelled by the wake');
});

test('a second transient failure renders the notice and arms no third read', () => {
  const { scheduler, runs, timers } = retryHarness();
  assert.equal(scheduler.noteFailure('s1', { transientAuth: true }), 'retry');
  assert.equal(scheduler.noteFailure('s1', { transientAuth: true }), 'notice', 'the second failure stops retrying');
  assert.equal(scheduler.isPending(), false);
  assert.equal(timers.size, 0);
  assert.deepEqual(runs, []);
});

test('a non-transient failure renders the notice immediately and arms nothing', () => {
  const { scheduler, runs, timers } = retryHarness();
  assert.equal(scheduler.noteFailure('s1', { code: 'machine_unreachable' }), 'notice');
  assert.equal(timers.size, 0);
  assert.deepEqual(runs, []);
});

test('a failure for a session the owner left arms nothing and never fires', () => {
  const closed = retryHarness({ sessionOpen: false });
  assert.equal(closed.scheduler.noteFailure('s1', { transientAuth: true }), 'notice');
  assert.equal(closed.timers.size, 0, 'no re-run is registered for a closed session');
  const open = retryHarness();
  open.scheduler.noteFailure('s1', { transientAuth: true });
  open.scheduler.cancel();
  open.fire();
  assert.deepEqual(open.runs, [], 'a cancelled re-run never fires');
});

test('a fresh failure after a settled episode may retry again (the counter resets)', () => {
  const { scheduler } = retryHarness();
  assert.equal(scheduler.noteFailure('s1', { transientAuth: true }), 'retry');
  assert.equal(scheduler.noteFailure('s1', { transientAuth: true }), 'notice');
  assert.equal(scheduler.noteFailure('s1', { transientAuth: true }), 'retry', 'a new episode gets its one re-run back');
});

test('a throwing run callback never escapes noteFailure/wake', () => {
  const scheduler = retryApi.createDetailRetry({
    run: () => { throw new Error('boom'); },
    isSessionOpen: () => true,
    isTransient: () => true,
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {},
  });
  assert.doesNotThrow(() => scheduler.noteFailure('s1', { transientAuth: true }));
});

// ---------------------------------------------------------------------------------------------
// A GENUINE pause tears the
// private surfaces down, so loadMessagesOnce's catch returns before it can paint — the open detail view
// has to be told by the module below, driven from the one place the phone renders private readiness.
// ---------------------------------------------------------------------------------------------

test('only a verdict that needs the owner counts as a genuine pause', () => {
  // The owner must act.
  assert.equal(retryApi.isGenuinePauseVerdict({ kind: 'identity_changed', chip: 'Paused' }), true);
  assert.equal(retryApi.isGenuinePauseVerdict({ kind: 'signed_out', chip: 'Sign in' }), true);
  assert.equal(retryApi.isGenuinePauseVerdict({ kind: 'not_paired', chip: 'Sign in' }), true);
  assert.equal(retryApi.isGenuinePauseVerdict({ kind: 'locked', chip: 'Locked' }), true);
  assert.equal(retryApi.isGenuinePauseVerdict({ kind: 'paused', chip: 'Paused', code: 'private_scope_changed' }), true);
  // The phone is only waiting: never a "Check again" prompt.
  assert.equal(retryApi.isGenuinePauseVerdict({ kind: 'paused', chip: 'Retrying' }), false, 'the retrying flavour waits by itself');
  assert.equal(retryApi.isGenuinePauseVerdict({ kind: 'restarting', chip: 'Restarting' }), false);
  assert.equal(retryApi.isGenuinePauseVerdict({ kind: 'unreachable', chip: "Can't reach" }), false);
  assert.equal(retryApi.isGenuinePauseVerdict({ kind: 'relay_refused', chip: 'Relay refused' }), false); // a relay refusal clears by itself
  assert.equal(retryApi.isGenuinePauseVerdict({ kind: '' }), false);
  assert.equal(retryApi.isGenuinePauseVerdict(null), false);
  assert.equal(retryApi.isGenuinePauseVerdict(undefined), false);
});

/** A minimal `#detail-messages` stand-in with just enough DOM for the notice helpers. */
function noticeBox() {
  let children = [];
  return {
    get children() { return children; },
    querySelectorAll: () => children.splice(0, children.length),
    querySelector: () => children[0] || null,
    insertAdjacentHTML(_where, html) {
      const node = { html, dataset: {}, remove() { children = children.filter((c) => c !== node); } };
      children.unshift(node);
    },
    get firstElementChild() { return children[0] || null; },
  };
}

test('an open detail view under a genuine pause shows ONE "Check again" notice', () => {
  const box = noticeBox();
  let verdict = { kind: 'identity_changed', chip: 'Paused' };
  let reruns = 0;
  const sync = retryApi.createDetailPauseSync({ getBox: () => box, esc: esc5, isDetailOpen: () => true, getVerdict: () => verdict, rerun: () => { reruns += 1; } });
  assert.equal(sync.sync(), true, 'the notice goes up');
  assert.equal(box.children.length, 1, 'exactly one notice');
  assert.ok(box.children[0].html.includes('data-private-scope-retry'));
  assert.ok(box.children[0].html.includes('>Check again<'));
  assert.ok(box.children[0].html.includes(esc5(retryApi.IDENTITY_PAUSED_COPY)));
  assert.equal(sync.sync(), true, 'a repeated render is idempotent');
  assert.equal(box.children.length, 1, 'never a duplicate');
  assert.equal(reruns, 0, 'a pending pause never asks for a re-read');
});

test('when the pause clears the notice goes and the transcript re-reads once', () => {
  const box = noticeBox();
  let verdict = { kind: 'identity_changed', chip: 'Paused' };
  let reruns = 0;
  const sync = retryApi.createDetailPauseSync({ getBox: () => box, esc: esc5, isDetailOpen: () => true, getVerdict: () => verdict, rerun: () => { reruns += 1; } });
  sync.sync();
  assert.equal(box.children.length, 1);
  verdict = null; // the lease is ready again
  assert.equal(sync.sync(), false, 'the notice is gone');
  assert.equal(box.children.length, 0);
  assert.equal(reruns, 1, 'exactly one recovery re-read');
  assert.equal(sync.sync(), false, 'a settled view never re-reads again');
  assert.equal(reruns, 1);
});

test('a transient verdict never paints the pause notice, and no notice is invented for a closed view', () => {
  const box = noticeBox();
  let verdict = { kind: 'paused', chip: 'Retrying' };
  let open = true;
  const sync = retryApi.createDetailPauseSync({ getBox: () => box, esc: esc5, isDetailOpen: () => open, getVerdict: () => verdict, rerun: () => { throw new Error('must not run'); } });
  assert.equal(sync.sync(), false);
  assert.equal(box.children.length, 0, 'the retrying flavour paints nothing');
  verdict = { kind: 'identity_changed', chip: 'Paused' };
  open = false;
  assert.equal(sync.sync(), false, 'a closed detail view is never painted');
  assert.equal(box.children.length, 0);
  assert.doesNotThrow(() => sync.sync());
});

test('sync() fails closed with no box, no DOM and no verdict source', () => {
  const bare = retryApi.createDetailPauseSync({ isDetailOpen: () => true, getVerdict: () => ({ kind: 'identity_changed' }), rerun: () => { throw new Error('must not run'); } });
  assert.doesNotThrow(() => assert.equal(bare.sync(), false));
  const noDom = retryApi.createDetailPauseSync({ getBox: () => ({}), esc: esc5, isDetailOpen: () => true, getVerdict: () => ({ kind: 'identity_changed' }) });
  assert.equal(noDom.sync(), false);
  assert.equal(retryApi.clearDetailNotice(null), false);
  assert.equal(retryApi.clearDetailNotice({}), false);
});

// ── The warning dismiss and hotkey retry ──────────────────────────────────────────
// The unreachable banner is a phone warning; its × is the ONE shared dismiss store's
// (public/js/core/notice-dismiss.js), keyed on machine|code|since, and the detail notice keys
// on the pause kind. Without the store the markup stays exactly today's bytes.
function memoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
  };
}

test('the × is the shared store\'s, keyed machine|code|since, and a dismissed notice renders nothing', () => {
  const Store = require('../public/js/core/notice-dismiss.js');
  const Chrome = require('../public/m/session-chrome.js');
  Store._resetForTests(memoryStorage());
  globalThis.CtmNoticeDismiss = Store;
  globalThis.CTMSessionChrome = Chrome;
  const key = 'box-instance-boxalpha|machine_unreachable|2026-11-24T18:08:00.000Z';
  try {
    const notice = api.noticeOf(refusalError());
    const html = api.renderNotice({ refusal: notice, esc, dismissId: 'unreachable:sess-1', dismissKey: key });
    assert.ok(html.includes('class="ctm-notice-dismiss"'), html);
    assert.ok(html.includes('data-notice-dismiss="unreachable:sess-1"'), html);
    assert.ok(html.includes(`data-notice-dismiss-key="${key}"`), html);
    assert.ok(html.endsWith('</div>'), 'the × rides inside the notice div');
    // The SAME key is hidden; a new `since` (a new incident) shows again.
    Store.dismiss('unreachable:sess-1', key);
    assert.equal(api.renderNotice({ refusal: notice, esc, dismissId: 'unreachable:sess-1', dismissKey: key }), '');
    assert.notEqual(api.renderNotice({ refusal: notice, esc, dismissId: 'unreachable:sess-1', dismissKey: 'x|machine_unreachable|2026-11-24T19:00:00.000Z' }), '');
    // The one-line (non-refusal) branch carries the × too, keyed on the caller's pause kind.
    const oneLine = api.renderNotice({ refusal: null, error: 'Conversation loading timed out.', esc, dismissId: 'detail-notice', dismissKey: 'pause' });
    assert.ok(oneLine.includes('data-notice-dismiss="detail-notice"'), oneLine);
    assert.ok(oneLine.includes('data-detail-retry-messages'), 'the Retry hook is untouched');
  } finally {
    delete globalThis.CtmNoticeDismiss;
    delete globalThis.CTMSessionChrome;
    Store._resetForTests();
  }
});

test('without the shared store the unreachable banner keeps today\'s exact bytes', () => {
  delete globalThis.CtmNoticeDismiss;
  delete globalThis.CTMSessionChrome;
  assert.equal(
    api.renderNotice({ refusal: null, error: 'Conversation loading timed out.', esc, dismissId: 'detail-notice', dismissKey: 'pause' }),
    '<div class="timeline-history-error" role="alert"><span>Conversation loading timed out.</span><button type="button" data-detail-retry-messages>Retry</button></div>',
  );
});

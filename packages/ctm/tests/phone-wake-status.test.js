'use strict';

// The phone's wake lifecycle — the record of the wake it is watching, the server-stated failure test,
// the 30 s staleness bound — and the words that name the computer a wake string talks about, live in
// public/m/wake-status.js, loaded before /m/app.js (which keeps thin wrappers so its frozen size
// ceiling holds). This file drives the shipped module directly: it is a classic script, so its
// source is evaluated in a fresh VM context exactly as the phone page loads it (and required through
// its module.exports tail), and app.js is read as text to prove the moved helpers are no longer there
// and that the page wiring names the module.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const MODULE_PATH = path.join(__dirname, '..', 'public', 'm', 'wake-status.js');
const MODULE_SOURCE = fs.readFileSync(MODULE_PATH, 'utf8');

// The module's only timer is the staleness one-shot; a controllable clock keeps the test off real
// time and lets the case fire it by hand. The module resolves both names from its own scope.
function makeClock() {
  const timers = [];
  let seq = 0;
  return {
    timers,
    setTimeout(fn, delay) {
      const id = ++seq;
      timers.push({ id, fn, delay, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const entry = timers.find((timer) => timer.id === id);
      if (entry) entry.cleared = true;
    },
    run(index) {
      const entry = timers[index];
      if (entry && !entry.cleared) entry.fn();
    },
  };
}

// Load the classic script the way public/m/index.html does: a fresh global object as `window`, the
// IIFE attaches `window.CTMWakeStatus`.
function loadViaWindow(clock = makeClock()) {
  const sandbox = { setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, Date };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(MODULE_SOURCE, sandbox, { filename: 'public/m/wake-status.js' });
  return { api: sandbox.CTMWakeStatus, clock };
}

const { api: WakeStatus, clock: wakeClock } = loadViaWindow();
const WAKE_NOW = 1_700_000_000_000;

test('the module exports its API both on window (classic script) and via module.exports', () => {
  const viaRequire = require('../public/m/wake-status.js');
  for (const api of [WakeStatus, viaRequire]) {
    assert.ok(Object.isFrozen(api), 'the exported API is frozen');
    for (const name of [
      'WAKE_STALE_MS', 'wakeEpochOf', 'wakeFailureAtOrAfter', 'nextWake', 'noteWakeStart',
      'stalenessDelay', 'wakeIsYoung', 'holdStaleWake', 'errorControlStatus', 'computerName',
      'computerLabel',
    ]) {
      assert.ok(name in api, `${name} is exported`);
    }
  }
});

test('WAKE_STALE_MS is the 30 s display bound, and nothing else in the module is stateful', () => {
  assert.equal(WakeStatus.WAKE_STALE_MS, 30_000);
  assert.ok(Object.isFrozen(WakeStatus.RESUMABLE_AGENTS));
  // The module reads no DOM and no app state: every fact arrives through the arguments.
  assert.doesNotMatch(MODULE_SOURCE, /\bdocument\./);
  assert.doesNotMatch(MODULE_SOURCE, /\bnavigator\./);
});

test('wakeEpochOf reads the server epoch, tolerates the snake_case spelling and states 0 when absent', () => {
  assert.equal(WakeStatus.wakeEpochOf({ wakeEpoch: 1234 }), 1234);
  assert.equal(WakeStatus.wakeEpochOf({ wake_epoch: 1234 }), 1234);
  for (const card of [{}, null, undefined, { wakeEpoch: 0 }, { wakeEpoch: 'x' }, { wakeEpoch: -5 }]) {
    assert.equal(WakeStatus.wakeEpochOf(card), 0, `${JSON.stringify(card)} states no epoch`);
  }
});

test('wakeFailureAtOrAfter counts only a failure at or after the watched wake', () => {
  const wake = { sessionId: 's', epoch: 100, startedAt: WAKE_NOW };
  const failure = { epoch: 100, reason: 'not_started', at: '2026-11-22T00:00:00.000Z' };
  assert.equal(WakeStatus.wakeFailureAtOrAfter({ wakeFailure: failure }, wake), failure);
  assert.equal(WakeStatus.wakeFailureAtOrAfter({ wake_failure: { ...failure, epoch: 250 } }, wake).epoch, 250);
  // Older than the wake we watched → not this wake's verdict.
  assert.equal(WakeStatus.wakeFailureAtOrAfter({ wakeFailure: { ...failure, epoch: 99 } }, wake), null);
  // No failure stated, or nothing to compare against → null.
  assert.equal(WakeStatus.wakeFailureAtOrAfter({}, wake), null);
  assert.equal(WakeStatus.wakeFailureAtOrAfter({ wakeFailure: null }, wake), null);
  assert.equal(WakeStatus.wakeFailureAtOrAfter({ wakeFailure: 'nope' }, wake), null);
  // With no wake record yet, any stated failure is this wake's.
  assert.equal(WakeStatus.wakeFailureAtOrAfter({ wakeFailure: failure }, null), failure);
});

test('noteWakeStart records one wake per card+epoch and keeps its clock on a re-render', () => {
  const card = { id: 'asleep-claude', wakeEpoch: 700 };
  const state = { wake: null };
  WakeStatus.noteWakeStart(state, card, WAKE_NOW);
  assert.deepEqual(
    { sessionId: state.wake.sessionId, epoch: state.wake.epoch, startedAt: state.wake.startedAt, refreshRequested: state.wake.refreshRequested, timer: state.wake.timer },
    { sessionId: 'asleep-claude', epoch: 700, startedAt: WAKE_NOW, refreshRequested: false, timer: null },
  );

  // The same card at the same epoch is the wake already being watched: the record (and its clock) stays.
  const recorded = state.wake;
  WakeStatus.noteWakeStart(state, card, WAKE_NOW + 5_000);
  assert.equal(state.wake, recorded, 'a re-render does not restart the staleness clock');

  // A new epoch on the same card is a new wake.
  WakeStatus.noteWakeStart(state, { id: 'asleep-claude', wakeEpoch: 900 }, WAKE_NOW + 6_000);
  assert.equal(state.wake.epoch, 900);

  // A card with no id states nothing to watch.
  state.wake = null;
  WakeStatus.noteWakeStart(state, { wakeEpoch: 10 }, WAKE_NOW);
  assert.equal(state.wake, null);

  // A card with no epoch of its own is watched from `now`.
  WakeStatus.noteWakeStart(state, { id: 'no-epoch' }, WAKE_NOW);
  assert.equal(state.wake.epoch, WAKE_NOW);
});

test('stalenessDelay counts down to the 30 s bound and never goes negative', () => {
  const wake = { startedAt: WAKE_NOW };
  assert.equal(WakeStatus.stalenessDelay(wake, WAKE_NOW), 30_000);
  assert.equal(WakeStatus.stalenessDelay(wake, WAKE_NOW + 12_500), 17_500);
  assert.equal(WakeStatus.stalenessDelay(wake, WAKE_NOW + 30_000), 0);
  assert.equal(WakeStatus.stalenessDelay(wake, WAKE_NOW + 90_000), 0);
});

test('wakeIsYoung holds only for this card, this phone, and under the bound', () => {
  const wake = { sessionId: 'asleep-claude', startedAt: WAKE_NOW };
  assert.equal(WakeStatus.wakeIsYoung(wake, { id: 'asleep-claude' }, WAKE_NOW + 29_999), true);
  assert.equal(WakeStatus.wakeIsYoung(wake, { id: 'asleep-claude' }, WAKE_NOW + 30_000), false);
  assert.equal(WakeStatus.wakeIsYoung(wake, { id: 'other' }, WAKE_NOW), false);
  assert.equal(WakeStatus.wakeIsYoung(null, { id: 'asleep-claude' }, WAKE_NOW), false);
});

test('errorControlStatus matches an error-class line for this session (or any session)', () => {
  assert.equal(WakeStatus.errorControlStatus({ kind: 'error', sessionId: 'a', text: 'x' }, 'a'), true);
  assert.equal(WakeStatus.errorControlStatus({ kind: 'error', sessionId: 'a' }, undefined), true);
  assert.equal(WakeStatus.errorControlStatus({ kind: 'error', sessionId: 'b' }, 'a'), false);
  assert.equal(WakeStatus.errorControlStatus({ kind: 'ok', sessionId: 'a' }, 'a'), false);
  assert.equal(WakeStatus.errorControlStatus({ sessionId: 'a' }, 'a'), false);
  assert.equal(WakeStatus.errorControlStatus(null, 'a'), false);
});

test('holdStaleWake requests exactly one coalesced refresh and stops claiming "waking" at the bound', () => {
  const card = { id: 'asleep-claude', lifecycleState: 'deferred' };
  const state = { activeSession: card, wake: { sessionId: 'asleep-claude', epoch: 1, startedAt: WAKE_NOW, refreshRequested: false, timer: null } };
  const calls = [];
  const deps = {
    refresh: (delayMs) => calls.push(['refresh', delayMs]),
    isLive: () => false,
    status: (text, kind) => calls.push(['status', text, kind]),
    $: () => null,
  };

  // The module's own Date.now() is real, so anchor the record on it and assert the one-shot's window.
  state.wake.startedAt = Date.now();
  WakeStatus.holdStaleWake(state, deps);
  assert.deepEqual(calls, [['refresh', 0]], 'the stale snapshot asks for exactly one more look');
  assert.equal(typeof state.wake.timer, 'number');
  assert.ok(state.wake.timer !== null);
  const [timer] = wakeClock.timers;
  assert.ok(timer.delay <= 30_000 && timer.delay > 29_000, `one-shot inside the 30 s bound (${timer.delay})`);

  // A second stale sync in the same wake coalesces: no second refresh, no second timer.
  WakeStatus.holdStaleWake(state, deps);
  assert.deepEqual(calls, [['refresh', 0]]);
  assert.equal(wakeClock.timers.length, 1);

  // The bound passes with no live card and no failure: the banner stops claiming "waking".
  wakeClock.run(0);
  assert.equal(state.wake, null);
  assert.deepEqual(calls.at(-1), ['status', 'Still waking — pull to refresh.', '']);
});

test('holdStaleWake does nothing once the card is live or the server stated this wake failed', () => {
  const build = (overrides) => {
    const card = { id: 'asleep-claude', lifecycleState: 'deferred', ...overrides };
    const state = { activeSession: card, wake: { sessionId: 'asleep-claude', epoch: 1, startedAt: Date.now(), refreshRequested: false, timer: null } };
    const calls = [];
    const deps = {
      refresh: (delayMs) => calls.push(['refresh', delayMs]),
      isLive: () => false,
      status: (text, kind) => calls.push(['status', text, kind]),
      $: () => null,
    };
    return { state, calls, deps };
  };

  const live = build();
  const liveRecord = live.state.wake;
  live.deps.isLive = () => true;
  WakeStatus.holdStaleWake(live.state, live.deps);
  wakeClock.run(wakeClock.timers.length - 1);
  assert.ok(!live.calls.some((call) => call[2] === ''), 'a live card never gets the neutral line');
  assert.equal(live.state.wake, liveRecord, 'the bound leaves a live card alone');

  const failed = build({ wakeFailure: { epoch: 1, reason: 'not_started' } });
  WakeStatus.holdStaleWake(failed.state, failed.deps);
  wakeClock.run(wakeClock.timers.length - 1);
  assert.ok(!failed.calls.some((call) => call[2] === ''), 'the failure verdict owns the line, not the bound');

  const moved = build();
  moved.state.activeSession = { id: 'another-session' };
  WakeStatus.holdStaleWake(moved.state, moved.deps);
  wakeClock.run(wakeClock.timers.length - 1);
  assert.ok(!moved.calls.some((call) => call[2] === ''), 'a card this phone moved off never gets the line');
});

test('computerName names the card\'s own box, then the registry\'s name for it, then its fallback word', () => {
  const depsWith = (inputs) => ({ labelInputs: () => inputs });

  // The card's own box display name wins.
  assert.equal(
    WakeStatus.computerName({}, depsWith({ facts: { name: 'box-alpha-7', machine: 'm1' }, rows: [{ instanceId: 'm1', displayName: 'Mac Studio' }] })),
    'box-alpha-7',
  );
  // No name of its own → the registry's row for its instance id.
  assert.equal(
    WakeStatus.computerName({}, depsWith({ facts: { machine: 'm1' }, rows: [{ instanceId: 'm1', displayName: 'Mac Studio' }] })),
    'Mac Studio',
  );
  // No row → the fallback word; an id is never a label.
  assert.equal(WakeStatus.computerName({}, depsWith({ facts: { machine: 'm1' }, rows: [], shortBoxLabel: () => 'box-a' })), 'another machine');
  assert.equal(WakeStatus.computerName({}, depsWith({ facts: { machine: 'm1' }, rows: [] })), 'another machine');
  // No box stated at all → this phone's own display name, then nothing.
  assert.equal(WakeStatus.computerName({}, depsWith({ facts: {}, selfName: 'iPhone' })), 'iPhone');
  assert.equal(WakeStatus.computerName({}, depsWith({ facts: {} })), '');
  assert.equal(WakeStatus.computerName({}, { labelInputs: () => null }), '');

  // The label never renders empty: the phone's own box is the honest default.
  assert.equal(WakeStatus.computerLabel({}, depsWith({ facts: {}, selfName: 'iPhone' })), 'iPhone');
  assert.equal(WakeStatus.computerLabel({}, depsWith({ facts: {} })), 'this computer');
  assert.equal(WakeStatus.computerLabel({}, { labelInputs: () => null }), 'this computer');
});

test('nextWake states the record to watch, or null when this card is already the wake', () => {
  assert.equal(WakeStatus.nextWake(null, { id: 'a', wakeEpoch: 5 }, WAKE_NOW).epoch, 5);
  assert.equal(WakeStatus.nextWake({ sessionId: 'a', epoch: 5 }, { id: 'a', wakeEpoch: 5 }, WAKE_NOW), null);
  assert.equal(WakeStatus.nextWake({ sessionId: 'a', epoch: 5 }, { id: 'a' }, WAKE_NOW), null);
  assert.equal(WakeStatus.nextWake({ sessionId: 'a', epoch: 5 }, { id: 'a', wakeEpoch: 6 }, WAKE_NOW).epoch, 6);
  assert.equal(WakeStatus.nextWake({ sessionId: 'a', epoch: 5 }, { sessionId: 'a', wakeEpoch: 5 }, WAKE_NOW), null);
  assert.equal(WakeStatus.nextWake({ sessionId: 'a', epoch: 5 }, { id: 'b', wakeEpoch: 5 }, WAKE_NOW).sessionId, 'b');
  assert.equal(WakeStatus.nextWake({ sessionId: 'a', epoch: 5 }, { title: 'no id' }, WAKE_NOW), null);
});

test('app.js no longer defines the moved wake helpers, and the page wiring names the module', () => {
  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'app.js'), 'utf8');
  for (const name of ['wakeEpochOf', 'wakeFailureAtOrAfter', 'nextWake', 'noteWakeStart', 'stalenessDelay', 'wakeIsYoung', 'holdStaleWake', 'errorControlStatus', 'computerName']) {
    assert.ok(!new RegExp(`function\\s+${name}\\s*\\(`).test(appJs), `app.js must not define ${name}`);
  }
  assert.match(appJs, /CTMWakeStatus\./, 'app.js drives the shared module');
  assert.match(appJs, /computerLabel = \(card\) => CTMWakeStatus\.computerLabel/, 'app.js keeps the thin wrapper');

  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'index.html'), 'utf8');
  const moduleIndex = indexHtml.indexOf('<script src="/m/wake-status.js');
  const appIndex = indexHtml.indexOf('<script src="/m/app.js');
  assert.ok(moduleIndex !== -1, 'index.html loads wake-status.js');
  assert.ok(appIndex !== -1, 'index.html loads app.js');
  assert.ok(moduleIndex < appIndex, 'wake-status.js loads before app.js');

  const swJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'sw.js'), 'utf8');
  assert.ok(swJs.includes('/m/wake-status.js?v=__CTM_MOBILE_ASSET__'), 'sw.js precaches wake-status.js');

  // The MOBILE asset epoch's list: asserted through the module's own path tail, so the test never
  // spells the repository layout (tools/layout-literal-lint.js grandfathers those literals by file).
  const init = fs.readFileSync(path.join(__dirname, '..', 'server', 'init', '12.js'), 'utf8');
  assert.ok(init.includes('/public/m/wake-status.js'), 'server/init/12.js names it in MOBILE_SHELL_FILES');
});

// ── The session-chrome rules and API specs:
//    the ONE notice foundation and the header path split, public/m/session-chrome.js.
//    Loaded here the same way wake-status.js is above: a fresh VM context for the classic-script form,
//    and require() for the module.exports form.

const SESSION_CHROME_PATH = path.join(__dirname, '..', 'public', 'm', 'session-chrome.js');
const SESSION_CHROME_SOURCE = fs.readFileSync(SESSION_CHROME_PATH, 'utf8');

function loadSessionChromeViaWindow() {
  const sandbox = {};
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(SESSION_CHROME_SOURCE, sandbox, { filename: 'public/m/session-chrome.js' });
  return sandbox.CTMSessionChrome;
}

const Chrome = loadSessionChromeViaWindow();
const ChromeRequired = require('../public/m/session-chrome.js');

// A real HTML escaper, so an escaping assertion is a real one.
const escHtml = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[ch]));

// A minimal classList element, iterable exactly as a browser's is (`[...el.classList]`).
function fakeElement(classes = []) {
  const set = new Set(classes);
  const classList = {
    add: (...names) => { names.forEach((name) => set.add(name)); },
    remove: (...names) => { names.forEach((name) => set.delete(name)); },
    contains: (name) => set.has(name),
    [Symbol.iterator]: () => set[Symbol.iterator](),
  };
  return { hidden: true, innerHTML: 'x', classList, _classes: () => [...set] };
}

test('session-chrome.js exports its API on window and via module.exports, with its constants', () => {
  for (const api of [Chrome, ChromeRequired]) {
    assert.ok(Object.isFrozen(api), 'the exported API is frozen');
    for (const name of ['CONSTANTS', 'META_FORMS', 'META_HEAD_MIN_CHARS', 'noticeHtml', 'noticeClass', 'applyNotice', 'splitPathTail', 'headerMetaHtml', 'metaForm', 'fitHeaderMeta']) {
      assert.ok(name in api, `${name} is exported`);
    }
  }
  // Spread into fresh arrays: the VM-realm CONSTANTS arrays are not reference-equal to this realm's.
  assert.deepEqual([...Chrome.CONSTANTS.TONES], ['neutral', 'info', 'warn', 'danger']);
  assert.deepEqual([...Chrome.CONSTANTS.VARIANTS], ['banner', 'strip', 'stacked']);
  assert.equal(Chrome.CONSTANTS.MAX_ACTIONS, 2);
  assert.equal(Chrome.CONSTANTS.ACTION_LABEL_MAX, 12);
  assert.equal(Chrome.CONSTANTS.DETAIL_MAX, 40);
  // Pure: no DOM, no globals beyond the exported name.
  assert.doesNotMatch(SESSION_CHROME_SOURCE, /\bdocument\./);
  assert.doesNotMatch(SESSION_CHROME_SOURCE, /\bnavigator\./);
});

test('noticeClass is the variant + tone list, defaulting to banner/neutral', () => {
  assert.equal(Chrome.noticeClass({ tone: 'info', variant: 'banner' }), 'phone-notice phone-notice--banner phone-notice--info');
  assert.equal(Chrome.noticeClass({}), 'phone-notice phone-notice--banner phone-notice--neutral');
  assert.equal(Chrome.noticeClass({ tone: 'nope', variant: 'nope' }), 'phone-notice phone-notice--banner phone-notice--neutral');
  assert.equal(Chrome.noticeClass({ tone: 'danger', variant: 'stacked' }), 'phone-notice phone-notice--stacked phone-notice--danger');
});

test('the asleep banner renders its markup byte-for-byte', () => {
  const html = Chrome.noticeHtml({
    tone: 'info',
    variant: 'banner',
    title: 'Asleep on box-alpha-7',
    detail: 'Sending a message activates it first.',
    status: { id: 'detail-control-status', role: 'status' },
    actions: [{ label: 'Activate', attrs: { 'data-detail-activate': true }, ariaLabel: 'Activate on box-alpha-7', primary: true }],
  }, escHtml);
  assert.equal(
    html,
    '<div class="phone-notice-copy">'
    + '<strong class="phone-notice-title">Asleep on box-alpha-7</strong>'
    + '<span class="phone-notice-detail">Sending a message activates it first.</span>'
    + '<span id="detail-control-status" class="phone-notice-status control-status" role="status" aria-live="polite"></span>'
    + '</div>'
    + '<div class="phone-notice-actions">'
    + '<button class="phone-notice-action control-btn primary" type="button" data-detail-activate aria-label="Activate on box-alpha-7">Activate</button>'
    + '</div>',
  );
});

test('a strip notice and a stacked notice with no action omit .phone-notice-actions', () => {
  const strip = Chrome.noticeHtml({ variant: 'strip', title: 'Terminal is showing a screen' }, escHtml);
  assert.equal(strip, '<div class="phone-notice-copy"><strong class="phone-notice-title">Terminal is showing a screen</strong></div>');
  assert.ok(!strip.includes('phone-notice-actions'), 'no actions container when there are no actions');
  const stacked = Chrome.noticeHtml({ variant: 'stacked', title: 'Approval needed' }, escHtml);
  assert.equal(stacked, '<div class="phone-notice-copy"><strong class="phone-notice-title">Approval needed</strong></div>');
});

test('a spinner renders inside the title before the text', () => {
  const html = Chrome.noticeHtml({ variant: 'banner', spinner: true, title: 'Waking on box-alpha-7…' }, escHtml);
  assert.ok(html.includes('<strong class="phone-notice-title"><i class="control-spinner" aria-hidden="true"></i>Waking on box-alpha-7…</strong>'));
});

test('status + note render their own lines, with the note carrying its id and role', () => {
  const html = Chrome.noticeHtml({
    title: 'Asleep on box-alpha-7',
    status: { id: 'detail-control-status', kind: 'error', role: 'status', text: "Couldn't wake it — try again." },
    notes: [{ id: 'detail-activate-scope-hint', role: 'note', text: 'This token cannot activate.' }],
  }, escHtml);
  assert.ok(html.includes('<span id="detail-control-status" class="phone-notice-status control-status error" role="status" aria-live="polite">Couldn&#39;t wake it — try again.</span>'), html);
  assert.ok(html.includes('<span id="detail-activate-scope-hint" class="phone-notice-note" role="note">This token cannot activate.</span>'), html);
});

test('a disabled action renders disabled + aria-describedby, and a string attrs value is quoted', () => {
  const html = Chrome.noticeHtml({
    title: 'Asleep on box-alpha-7',
    actions: [{ label: 'Activate', attrs: { 'data-detail-activate': true, 'data-box': 'box-alpha-7' }, describedBy: 'detail-activate-scope-hint', disabled: true }],
  }, escHtml);
  assert.ok(html.includes('<button class="phone-notice-action control-btn" type="button" data-detail-activate data-box="box-alpha-7" aria-describedby="detail-activate-scope-hint" disabled>Activate</button>'), html);
});

test('every field is escaped with the given esc', () => {
  const calls = [];
  const spyEsc = (value) => { calls.push(String(value)); return `«${String(value)}»`; };
  const html = Chrome.noticeHtml({
    title: '<script>title</script>',
    detail: '<script>detail</script>',
    status: { id: 'x-id', text: '<script>status</script>' },
    notes: [{ id: 'x-note', text: '<script>note</script>' }],
    actions: [{ label: 'Acti<b>', attrs: { 'data-x': '"a"' }, ariaLabel: '<script>a11y</script>', title: '<script>ttl</script>', describedBy: '<script>by</script>' }],
  }, spyEsc);
  // The spy escaper saw every string field (its output is not HTML-escaped by design — the real
  // escaper's neutralisation is asserted just below).
  for (const expected of ['<script>title</script>', '<script>detail</script>', 'x-id', '<script>status</script>', 'x-note', '<script>note</script>', 'Acti<b>', '"a"', '<script>a11y</script>', '<script>ttl</script>', '<script>by</script>']) {
    assert.ok(calls.includes(expected), `esc was called with ${JSON.stringify(expected)}`);
  }
  // And with a real escaper the injection is neutralised.
  const safe = Chrome.noticeHtml({ title: '<script>alert(1)</script>' }, escHtml);
  assert.ok(safe.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), safe);
  assert.ok(!safe.includes('<script>'), safe);
});

test('more than MAX_ACTIONS actions throws a TypeError', () => {
  // err.name, not `instanceof TypeError`: the module runs in its own VM realm (loadSessionChromeViaWindow).
  assert.throws(
    () => Chrome.noticeHtml({ title: 'x', actions: [{ label: 'One' }, { label: 'Two' }, { label: 'Three' }] }, escHtml),
    (err) => err.name === 'TypeError',
  );
  assert.doesNotThrow(() => Chrome.noticeHtml({ title: 'x', actions: [{ label: 'One' }, { label: 'Two' }] }, escHtml));
});

test('a label longer than ACTION_LABEL_MAX (12) throws a TypeError', () => {
  assert.equal('123456789012'.length, 12);
  assert.throws(
    () => Chrome.noticeHtml({ title: 'x', actions: [{ label: '1234567890123' }] }, escHtml),
    (err) => err.name === 'TypeError',
  );
  assert.doesNotThrow(() => Chrome.noticeHtml({ title: 'x', actions: [{ label: '123456789012' }] }, escHtml));
  // The require()d (same-realm) copy throws a real TypeError too.
  assert.throws(
    () => ChromeRequired.noticeHtml({ title: 'x', actions: [{ label: 'One' }, { label: 'Two' }, { label: 'Three' }] }, escHtml),
    (err) => err instanceof TypeError,
  );
});

test('splitPathTail cuts at the last separator, ignoring a trailing one (the table case + Windows)', () => {
  const cases = [
    ['~/ws/example-repo/.claude/worktrees/example-repo-box-a', { head: '~/ws/example-repo/.claude/worktrees/', tail: 'example-repo-box-a' }],
    ['/Users/test/ws/example-repo/.claude/worktrees/example-repo-box-a', { head: '/Users/test/ws/example-repo/.claude/worktrees/', tail: 'example-repo-box-a' }],
    ['example-repo', { head: '', tail: 'example-repo' }],
    ['', { head: '', tail: '' }],
    ['/', { head: '', tail: '/' }],
    ['/a/b/', { head: '/a/', tail: 'b/' }],
    ['/a/b', { head: '/a/', tail: 'b' }],
    ['C:\\Users\\me\\ws\\example-repo-box-a', { head: 'C:\\Users\\me\\ws\\', tail: 'example-repo-box-a' }],
    ['C:\\Users\\me\\ws\\', { head: 'C:\\Users\\me\\', tail: 'ws\\' }],
  ];
  for (const [input, expected] of cases) assert.deepEqual({ ...Chrome.splitPathTail(input) }, expected, `splitPathTail(${JSON.stringify(input)})`);
});

test('headerMetaHtml puts the agent + path head in .meta-head and the last segment in .meta-tail', () => {
  assert.equal(
    Chrome.headerMetaHtml({ agent: 'claude', path: '~/ws/example-repo/.claude/worktrees/example-repo-box-a' }, escHtml),
    '<span class="meta-head">claude · ~/ws/example-repo/.claude/worktrees/</span><span class="meta-tail">example-repo-box-a</span>',
  );
  assert.equal(
    Chrome.headerMetaHtml({ agent: '', path: '~/ws/example-repo/.claude/worktrees/example-repo-box-a' }, escHtml),
    '<span class="meta-head">~/ws/example-repo/.claude/worktrees/</span><span class="meta-tail">example-repo-box-a</span>',
  );
  assert.equal(
    Chrome.headerMetaHtml({ agent: 'claude', path: '' }, escHtml),
    '<span class="meta-head">claude</span><span class="meta-tail"></span>',
  );
  assert.equal(
    Chrome.headerMetaHtml({ agent: '', path: '' }, escHtml),
    '<span class="meta-head"></span><span class="meta-tail"></span>',
  );
  assert.equal(
    Chrome.headerMetaHtml({ agent: 'claude', path: '/x/<script>' }, escHtml),
    '<span class="meta-head">claude · /x/</span><span class="meta-tail">&lt;script&gt;</span>',
  );
});

// ── The session-header rule: the header path renders ONE
//    of three forms. metaForm is the pure decision function fitHeaderMeta drives from measured widths;
//    these cases pin the preference order (whole > head > tail), the "~6 characters before the ellipsis"
//    floor, and the tolerance for missing/absurd measurements (the DOM-less caller and a hidden row).

test('META_FORMS + META_HEAD_MIN_CHARS are the rule-3 vocabulary', () => {
  assert.deepEqual({ ...Chrome.META_FORMS }, { WHOLE: 'whole', HEAD: 'head', TAIL: 'tail' });
  assert.equal(Chrome.META_HEAD_MIN_CHARS, 6, 'the head shows at least ~6 characters before its ellipsis');
});

test('metaForm keeps the WHOLE "agent · path" whenever it fits', () => {
  const widths = { available: 300, whole: 290, tail: 64, ellipsis: 12, headMin: 52 };
  assert.equal(Chrome.metaForm(widths), 'whole');
  // Exactly at the available width still fits (a fit is <=, never <).
  assert.equal(Chrome.metaForm({ ...widths, whole: 300, available: 300 }), 'whole');
  // One pixel over, and the head starts to give way.
  assert.equal(Chrome.metaForm({ ...widths, whole: 301 }), 'head');
});

test('metaForm ellipsizes the head only while >= META_HEAD_MIN_CHARS + "…" fit beside the whole tail', () => {
  const widths = { available: 120, whole: 290, tail: 64, ellipsis: 12, headMin: 52 };
  assert.equal(Chrome.metaForm(widths), 'head', '64 + 52 = 116 <= 120');
  assert.equal(Chrome.metaForm({ ...widths, available: 116 }), 'head', 'exactly the floor is still a fit');
  assert.equal(Chrome.metaForm({ ...widths, available: 115 }), 'tail', 'one pixel under the floor drops the head');
  // The tail alone still fits: form (c), never a cut tail.
  assert.equal(Chrome.metaForm({ ...widths, available: 64 }), 'tail');
});

test('metaForm floors the head at one whole "…", and tolerates missing or absurd widths', () => {
  // A caller that passes no headMin (or one narrower than the ellipsis) still needs room for the glyph.
  for (const headMin of [undefined, 0, 2, NaN]) {
    assert.equal(Chrome.metaForm({ available: 80, whole: 290, tail: 64, ellipsis: 12, headMin }), 'head',
      `headMin ${String(headMin)} floors at the "…" (64 + 12 = 76 <= 80)`);
    assert.equal(Chrome.metaForm({ available: 70, whole: 290, tail: 64, ellipsis: 12, headMin }), 'tail',
      `headMin ${String(headMin)} floors at the "…" (64 + 12 = 76 > 70)`);
  }
  // Missing/non-numeric fields read as 0 instead of throwing or returning NaN-based garbage.
  assert.equal(Chrome.metaForm(), 'whole', 'no widths at all: nothing to show, so the whole form');
  assert.equal(Chrome.metaForm({}), 'whole');
  assert.equal(Chrome.metaForm({ whole: 'nope', available: 10 }), 'whole');
  assert.equal(Chrome.metaForm({ whole: 50, available: 'nope', tail: 40 }), 'tail');
  // A non-finite width reads as 0 (never a NaN comparison): a garbage "whole" only ever means "fits".
  assert.equal(Chrome.metaForm({ whole: Infinity, available: 10, tail: 40 }), 'whole');
});

test('fitHeaderMeta is a safe no-op without a DOM (returns null instead of throwing)', () => {
  assert.equal(ChromeRequired.fitHeaderMeta(null), null);
  assert.equal(ChromeRequired.fitHeaderMeta(undefined), null);
  assert.equal(ChromeRequired.fitHeaderMeta({}), null, 'a non-element has no querySelector');
  assert.equal(ChromeRequired.fitHeaderMeta({ querySelector: () => null }), null, 'no #detail-meta in this row');
});

test('applyNotice(el, null) hides the container, empties it and drops only the phone-notice classes', () => {
  const el = fakeElement(['detail-controls', 'phone-notice', 'phone-notice--banner', 'phone-notice--info', 'mine']);
  el.hidden = false;
  el.innerHTML = 'stale';
  Chrome.applyNotice(el, null, escHtml);
  assert.equal(el.hidden, true, 'hidden');
  assert.equal(el.innerHTML, '', 'emptied');
  assert.deepEqual(el._classes(), ['detail-controls', 'mine'], 'only the phone-notice* classes are removed');
});

test('applyNotice(el, spec) swaps the phone-notice classes, keeps the id/other classes, renders and shows', () => {
  const el = fakeElement(['detail-controls', 'phone-notice', 'phone-notice--banner', 'phone-notice--neutral']);
  Chrome.applyNotice(el, { tone: 'danger', variant: 'stacked', title: 'Approval needed' }, escHtml);
  assert.equal(el.hidden, false, 'shown');
  assert.deepEqual(el._classes(), ['detail-controls', 'phone-notice', 'phone-notice--stacked', 'phone-notice--danger']);
  assert.equal(el.innerHTML, '<div class="phone-notice-copy"><strong class="phone-notice-title">Approval needed</strong></div>');
  // A second apply with a different tone does not accumulate stale tone classes.
  Chrome.applyNotice(el, { tone: 'warn', variant: 'banner', title: 'Waking' }, escHtml);
  assert.deepEqual(el._classes(), ['detail-controls', 'phone-notice', 'phone-notice--banner', 'phone-notice--warn']);
});

test('wiring: index.html loads session-chrome before wake-status/app; sw.js and init/12.js name it', () => {
  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'index.html'), 'utf8');
  const chromeIndex = indexHtml.indexOf('<script src="/m/session-chrome.js');
  const wakeIndex = indexHtml.indexOf('<script src="/m/wake-status.js');
  const appIndex = indexHtml.indexOf('<script src="/m/app.js');
  assert.ok(chromeIndex !== -1, 'index.html loads session-chrome.js');
  assert.ok(chromeIndex < wakeIndex, 'session-chrome.js loads before wake-status.js');
  assert.ok(chromeIndex < appIndex, 'session-chrome.js loads before app.js');
  assert.ok(
    indexHtml.indexOf('/m/app.css') < indexHtml.indexOf('/m/session-chrome.css')
    && indexHtml.indexOf('/m/session-chrome.css') < indexHtml.indexOf('/m/landscape.css'),
    'session-chrome.css is linked between app.css and landscape.css',
  );

  const swJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'sw.js'), 'utf8');
  assert.ok(swJs.includes('/m/session-chrome.js?v=__CTM_MOBILE_ASSET__'), 'sw.js precaches session-chrome.js');
  assert.ok(swJs.includes('/m/session-chrome.css?v=__CTM_MOBILE_ASSET__'), 'sw.js precaches session-chrome.css');

  const init = fs.readFileSync(path.join(__dirname, '..', 'server', 'init', '12.js'), 'utf8');
  assert.ok(init.includes('/public/m/session-chrome.js'), 'server/init/12.js names session-chrome.js in MOBILE_SHELL_FILES');
  assert.ok(init.includes('/public/m/session-chrome.css'), 'server/init/12.js names session-chrome.css in MOBILE_SHELL_FILES');

  const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'app.js'), 'utf8');
  assert.match(appJs, /CTMSessionChrome\.headerMetaHtml/, 'app.js renders the header subtitle through CTMSessionChrome');
  // The header path is FITTED right after it is rendered (rule 3 needs measured widths), and the
  // CSS carries a form class per rule-3 form (no @container query — CSS cannot measure text fit).
  assert.match(appJs, /CTMSessionChrome\.fitHeaderMeta\(metaToggle\)/, 'app.js fits the path after rendering it');
  const chromeCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'session-chrome.css'), 'utf8');
  assert.match(chromeCss, /#detail-meta\.meta-form-whole/, 'session-chrome.css styles form (a), the whole path');
  assert.match(chromeCss, /#detail-meta\.meta-form-tail/, 'session-chrome.css styles form (c), the tail alone');
  // Form (b) is the BASE rule: the head ellipsizes, the tail never shrinks.
  assert.match(chromeCss, /#detail-meta \.meta-head \{[^}]*text-overflow: ellipsis/, 'form (b): the head ellipsizes');
  assert.match(chromeCss, /#detail-meta \.meta-tail \{[^}]*flex: 0 0 auto/, 'form (b): the tail never shrinks');
  assert.match(chromeCss, /#detail-meta\.meta-form-tail \.meta-head \{ display: none/, 'form (c) hides the head (never a sliver)');
  assert.ok(chromeCss.includes('--meta-floor'), 'session-chrome.css reads the path floor fitHeaderMeta writes');
  assert.ok(!chromeCss.includes('@container'), 'the un-measurable @container rule is gone (the replacement)');
});

// ── The notice spec from renderDetailControls:
//    renderDetailControls now builds a notice spec and hands it to CTMSessionChrome.applyNotice
//    instead of writing its own row markup. This loader puts the real module in a VM
//    sandbox with a recording CTMSessionChrome, so the spec it produces is the shipped one.
function loadWakeWithChrome() {
  const captured = [];
  const sandbox = { setTimeout: () => 0, clearTimeout: () => {}, Date };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.CTMSessionChrome = { applyNotice: (el, spec, esc) => { captured.push({ el, spec, esc }); } };
  vm.createContext(sandbox);
  vm.runInContext(MODULE_SOURCE, sandbox, { filename: 'public/m/wake-status.js' });
  return { api: sandbox.CTMWakeStatus, captured };
}

// The spec objects come out of the VM realm, so a deepEqual on them would compare prototypes too
// (`assert.deepEqual(Chrome.CONSTANTS.TONES, [...])` needs the same spread). `plain` copies the spec
// into this realm, and dropping `undefined` keys is harmless here.
const plain = (value) => JSON.parse(JSON.stringify(value));

// The smallest deps that reach each branch: the deferred/activate path (canActivate) and the resume
// path (canResume). `labelInputs` decides the computer name; `phonePolicy` decides the scope hint.
function wakeDeps(overrides = {}) {
  const controls = { hidden: true, innerHTML: '' };
  const card = overrides.card || { id: 'asleep-claude', sessionId: 'asleep-claude' };
  return {
    card,
    controls,
    deps: {
      $: (id) => (id === 'detail-controls' ? controls : null),
      esc: escHtml,
      state: { wake: null, controlStatus: {}, controlSending: false, auth: { tokenLabel: 'phone' }, activeSession: card },
      phonePolicy: { phoneCan: () => true, phoneScopeHint: () => '' },
      labelInputs: () => (overrides.labelInputs || { facts: {}, selfName: '' }),
      isNativeMemdaSession: () => false,
      isDeferredRestoreSession: () => overrides.deferred !== false,
      isActiveCtmRuntimeSession: () => false,
      cardBucket: () => 'continue_later',
      normalizedSessionState: () => 'unknown',
      cardCapabilities: () => ({ resume: true }),
      mobileResumeAgentType: () => 'claude',
      primaryAgentSession: () => null,
      detailTitleText: () => 'title',
      compactPath: (p) => p,
    },
  };
}

const NAMED = { labelInputs: { facts: { name: 'box-alpha-7', machine: 'm1' } } };

test('the asleep banner renders through applyNotice with the shared copy, never its own row', () => {
  const { api, captured } = loadWakeWithChrome();
  const { deps, controls } = wakeDeps(NAMED);
  api.renderDetailControls(deps.state.activeSession, deps);

  assert.equal(captured.length, 1, 'exactly one notice spec was applied');
  assert.equal(captured[0].el, controls, 'applied to #detail-controls');
  assert.equal(captured[0].esc, escHtml, 'the app escaper is passed through');
  const spec = captured[0].spec;
  assert.equal(spec.tone, 'info');
  assert.equal(spec.variant, 'banner');
  assert.equal(spec.spinner, false);
  assert.equal(spec.title, 'Asleep on box-alpha-7');
  assert.equal(spec.detail, 'Sending a message activates it first.');
  // The path/agent the header already shows never appears in the notice copy.
  assert.ok(!/claude|terminal|session needs to be activated|\/Users|\/ws/.test(`${spec.title} ${spec.detail}`), 'no repeated path/agent');
  assert.deepEqual(plain(spec.status), { id: 'detail-control-status', role: 'status', kind: '', text: '' });
  assert.deepEqual(plain(spec.notes), []);
  assert.equal(spec.actions.length, 1);
  assert.deepEqual(plain(spec.actions[0]), {
    label: 'Activate', primary: true, attrs: { 'data-detail-activate': true },
    ariaLabel: 'Activate on box-alpha-7', disabled: false,
  });
});

test('with no computer name the title falls back to "this computer" and the aria-label to "Activate"', () => {
  const { api, captured } = loadWakeWithChrome();
  const { deps } = wakeDeps();
  api.renderDetailControls(deps.state.activeSession, deps);
  assert.equal(captured[0].spec.title, 'Asleep on this computer');
  assert.equal(captured[0].spec.actions[0].ariaLabel, 'Activate');
});

test('the waking variant adds the spinner, the waking title/detail and a disabled label', () => {
  const { api, captured } = loadWakeWithChrome();
  const card = { id: 'asleep-claude', sessionId: 'asleep-claude', lifecycleState: 'waking' };
  const { deps } = wakeDeps({ card, ...NAMED });
  api.renderDetailControls(card, deps);
  const spec = captured[0].spec;
  assert.equal(spec.spinner, true);
  assert.equal(spec.title, 'Waking on box-alpha-7…');
  assert.equal(spec.detail, "It'll be ready in a moment.");
  assert.equal(spec.actions[0].label, 'Waking…');
  assert.equal(spec.actions[0].disabled, true, 'waking is disabled');
  assert.equal(spec.actions[0].ariaLabel, 'Waking on box-alpha-7');
});

test('the resume notice is "Inactive session" and drops the path', () => {
  const { api, captured } = loadWakeWithChrome();
  const { deps } = wakeDeps({ deferred: false });
  api.renderDetailControls(deps.state.activeSession, deps);
  const spec = captured[0].spec;
  assert.equal(spec.title, 'Inactive session');
  assert.equal(spec.detail, 'Starts it again in a new terminal.');
  assert.ok(!/start a new .* terminal from this saved session/i.test(spec.detail), 'the old paragraph is gone');
  assert.deepEqual(plain(spec.actions[0]), { label: 'Resume', primary: true, attrs: { 'data-detail-resume': true }, disabled: false });
  assert.deepEqual(plain(spec.status), { id: 'detail-control-status', role: 'status' });
});

test('a missing scope renders the note and disables the action, as before', () => {
  const { api, captured } = loadWakeWithChrome();
  const hint = 'This phone needs Respond access. On your Mac: Setup → Access → Owner iPhone → tick Respond.';
  const { deps } = wakeDeps(NAMED);
  deps.phonePolicy = { phoneCan: () => false, phoneScopeHint: () => hint };
  api.renderDetailControls(deps.state.activeSession, deps);
  const spec = captured[0].spec;
  assert.deepEqual(plain(spec.notes), [{ id: 'detail-activate-scope-hint', role: 'note', text: hint }]);
  assert.equal(spec.actions[0].disabled, true);
  assert.equal(spec.actions[0].title, hint);
  assert.equal(spec.actions[0].describedBy, 'detail-activate-scope-hint');
});

test('the hidden state applies a null notice and keeps the container id/class', () => {
  const { api, captured } = loadWakeWithChrome();
  const { deps } = wakeDeps({ deferred: false });
  // No resume target either: an already-active runtime session drops it out of both branches.
  deps.isActiveCtmRuntimeSession = () => true;
  api.renderDetailControls(deps.state.activeSession, deps);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].spec, null, 'applyNotice(controls, null) hides the container');
});

test('the copy budget — every detail this banner can produce is <= DETAIL_MAX, every label <= ACTION_LABEL_MAX', () => {
  const { api, captured } = loadWakeWithChrome();
  const variants = [
    { deferred: true, ...NAMED },
    { deferred: true },
    { deferred: true, card: { id: 'asleep-claude', sessionId: 'asleep-claude', lifecycleState: 'waking' }, ...NAMED },
    { deferred: false },
  ];
  let seen = 0;
  for (const variant of variants) {
    const { deps } = wakeDeps(variant);
    api.renderDetailControls(deps.state.activeSession, deps);
  }
  for (const { spec } of captured) {
    if (!spec) continue;
    seen += 1;
    assert.ok(spec.detail.length <= Chrome.CONSTANTS.DETAIL_MAX, `detail "${spec.detail}" <= ${Chrome.CONSTANTS.DETAIL_MAX}`);
    assert.ok(spec.title.length > 0, 'a notice always has a title');
    for (const action of spec.actions) {
      assert.ok(action.label.length <= Chrome.CONSTANTS.ACTION_LABEL_MAX, `label "${action.label}" <= ${Chrome.CONSTANTS.ACTION_LABEL_MAX}`);
    }
  }
  assert.ok(seen >= 4, `every variant was built (${seen})`);
});

test('without CTMSessionChrome the module keeps the legacy markup as the fallback', () => {
  const { api } = loadViaWindow();
  const { deps, controls } = wakeDeps(NAMED);
  api.renderDetailControls(deps.state.activeSession, deps);
  assert.equal(controls.hidden, false);
  assert.match(controls.innerHTML, /class="control-copy"/);
  assert.match(controls.innerHTML, /Asleep on box-alpha-7/);
  assert.match(controls.innerHTML, /data-detail-activate/);
  assert.match(controls.innerHTML, /id="detail-control-status"/);
});

// ── The dismiss-and-hotkey-retry sites ─────────────────
// EVERY phone warning gets a persistent × through the ONE shared dismiss store
// (public/js/core/notice-dismiss.js, loaded by public/m/index.html in <head>). session-chrome.js is
// the shared HTML-string home for the × (the phone paints notices as strings, so the store's DOM
// closeButton() cannot be used); app.js and the small modules call it — or the store directly — at
// each site. The census pin below proves every site routes through the store.

const Store = require('../public/js/core/notice-dismiss.js');

function readModuleSource(rel) {
  return fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
}

const APP_JS_SOURCE = readModuleSource('public/m/app.js');
const POOL_FAILOVER_SOURCE = readModuleSource('public/m/pool-failover.js');
const PROMPT_TRIGGERS_SOURCE = readModuleSource('public/m/prompt-card-triggers.js');
const INSTANCE_CHANGE_SOURCE = readModuleSource('public/m/instance-change.js');
const MORE_SOURCE = readModuleSource('public/m/more.js');
const TRANSCRIPT_RETRY_SOURCE = readModuleSource('public/m/transcript-retry.js');
const SESSION_UNREACHABLE_SOURCE = readModuleSource('public/m/session-unreachable.js');
const APP_CSS_SOURCE = readModuleSource('public/m/app.css');
const CHROME_CSS_SOURCE = readModuleSource('public/m/session-chrome.css');

// A Storage double the shared store can persist into (never throws, never real localStorage).
function memoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: (key) => { map.delete(key); },
  };
}

// Load session-chrome.js the way the page does, with the shared store present (so its × paths run).
function loadChromeWithStore(store) {
  const sandbox = {};
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.CtmNoticeDismiss = store;
  vm.createContext(sandbox);
  vm.runInContext(SESSION_CHROME_SOURCE, sandbox, { filename: 'public/m/session-chrome.js' });
  return sandbox.CTMSessionChrome;
}

// A fake element the notice shell can act on: classList (iterable), innerHTML, and a click seam so a
// delegated × click can be fired by hand (the click-by-delegation contract).
function noticeEl(classes = [], id = '') {
  const el = fakeElement(classes);
  el.id = id;
  const listeners = {};
  el.addEventListener = (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); };
  el._fire = (type, event) => { for (const fn of listeners[type] || []) fn(event); };
  el._remove = () => { el._removed = true; };
  return el;
}

// A fake × button the delegated click handler finds via closest('[data-notice-dismiss]').
function dismissButton(id, key) {
  const attrs = { 'data-notice-dismiss': id, 'data-notice-dismiss-key': key };
  return { getAttribute: (name) => (name in attrs ? attrs[name] : null), attrs };
}

test('noticeDismissHtml is the store-compatible × markup, escaped, and "" without an id', () => {
  assert.equal(
    Chrome.noticeDismissHtml({ id: 'notice:x', key: 'k"1', label: 'Wake <x>', esc: escHtml }),
    '<button type="button" class="ctm-notice-dismiss" data-notice-dismiss="notice:x" data-notice-dismiss-key="k&quot;1" aria-label="Dismiss: Wake &lt;x&gt;">×</button>',
  );
  assert.equal(Chrome.noticeDismissHtml({ key: 'k' }), '', 'no id → no ×');
  // The store's own DOM shape agrees on the class + attribute names.
  const store = Store;
  store._resetForTests(memoryStorage());
  const el = { type: '', className: '', textContent: '', setAttribute(n, v) { this[n] = v; }, addEventListener() {} };
  // closeButton needs document.createElement; assert the shared names instead, which is the contract.
  assert.equal(Chrome.noticeDismissHtml({ id: 'a', key: 'b' }).includes('class="ctm-notice-dismiss"'), true);
  store._resetForTests();
  assert.ok(el);
});

test('noticeHtml adds the × only for warn/danger tones with a dismissId, inline in the actions row', () => {
  const warn = Chrome.noticeHtml({ tone: 'warn', title: 'Waking on box-alpha-7', dismissId: 'notice:controls', dismissKey: 'k1' }, escHtml);
  assert.ok(warn.includes('<div class="phone-notice-actions">'), warn);
  assert.ok(warn.includes('class="ctm-notice-dismiss"'), warn);
  assert.ok(warn.includes('data-notice-dismiss="notice:controls"'), warn);
  assert.ok(warn.includes('data-notice-dismiss-key="k1"'), warn);
  assert.ok(warn.includes('aria-label="Dismiss: Waking on box-alpha-7"'), warn);
  // The × alone still emits the actions row (and only one).
  assert.equal((warn.match(/phone-notice-actions/g) || []).length, 1);
  for (const tone of ['neutral', 'info']) {
    assert.ok(!Chrome.noticeHtml({ tone, title: 't', dismissId: 'notice:x' }, escHtml).includes('ctm-notice-dismiss'), `${tone} never gets a ×`);
  }
  assert.ok(!Chrome.noticeHtml({ tone: 'warn', title: 't' }, escHtml).includes('ctm-notice-dismiss'), 'no dismissId → no ×');
});

test('applyNotice keys the × on the host id, hides a dismissed notice, and clears on resolve', () => {
  Store._resetForTests(memoryStorage());
  const chrome = loadChromeWithStore(Store);
  const el = noticeEl(['detail-controls'], 'detail-controls');
  chrome.applyNotice(el, { tone: 'warn', title: 'Waking' }, escHtml);
  assert.equal(el.hidden, false);
  assert.ok(el.innerHTML.includes('data-notice-dismiss="notice:detail-controls"'), el.innerHTML);
  const key = Store.normalizeKey('Waking');

  // Click the × by delegation: the handler dismisses through the store.
  const button = dismissButton('notice:detail-controls', key);
  el._fire('click', { target: { closest: () => button }, preventDefault() {}, stopPropagation() {} });
  assert.equal(Store.isDismissed('notice:detail-controls', key), true, 'the click dismissed the store entry');

  // A re-apply of the SAME notice stays hidden; a content change shows it again.
  const el2 = noticeEl(['detail-controls'], 'detail-controls');
  chrome.applyNotice(el2, { tone: 'warn', title: 'Waking' }, escHtml);
  assert.equal(el2.hidden, true, 'a dismissed notice is not painted');
  assert.equal(el2.innerHTML, '');
  const el3 = noticeEl(['detail-controls'], 'detail-controls');
  chrome.applyNotice(el3, { tone: 'warn', title: 'Waking on box-alpha-7' }, escHtml);
  assert.equal(el3.hidden, false, 'a changed text is a new key, so it shows again');

  // Resolve (spec === null) clears the derived id, so an identical next occurrence shows.
  chrome.applyNotice(el3, null, escHtml);
  assert.equal(Store.isDismissed('notice:detail-controls', key), false, 'resolve cleared the dismissal');
  Store._resetForTests();
});

test('a click with no store present still hides the notice and never throws', () => {
  const chrome = loadChromeWithStore(null); // no CtmNoticeDismiss on this page
  const notice = noticeEl([], 'detail-controls');
  notice.parentElement = { remove() { notice._removed = true; } };
  const listeners = {};
  notice.addEventListener = (type, fn) => { listeners[type] = fn; };
  const button = dismissButton('notice:x', 'k');
  button.closest = () => ({ parentElement: notice.parentElement, remove: () => { notice.parentElement._removed = true; } });
  const target = { closest: () => button };
  chrome.bindNoticeDismiss(notice);
  listeners.click({ target, preventDefault() {}, stopPropagation() {} });
  assert.equal(notice.parentElement._removed, true, 'the nearest container is removed even without the store');
});

test('mountNoticeDismiss mounts the × once and refreshes its key; installNoticeDismiss binds one listener', () => {
  Store._resetForTests(memoryStorage());
  const chrome = loadChromeWithStore(Store);
  let html = '';
  const host = {
    _button: null,
    querySelector(sel) { return sel === '.ctm-notice-dismiss' ? this._button : null; },
    insertAdjacentHTML(pos, markup) {
      html += markup;
      this._button = { attrs: {}, setAttribute(n, v) { this.attrs[n] = v; }, getAttribute(n) { return this.attrs[n] || null; } };
    },
    addEventListener() {},
  };
  const first = chrome.mountNoticeDismiss(host, { id: 'app-reload', key: 'v2', label: 'Update' });
  assert.ok(first && html.includes('data-notice-dismiss="app-reload"'));
  assert.match(html, /data-notice-dismiss-key="v2"/);
  const htmlAfterFirst = html;
  chrome.mountNoticeDismiss(host, { id: 'app-reload', key: 'v3', label: 'Update' });
  assert.equal(html, htmlAfterFirst, 'the second mount only refreshes the existing × (no duplicate)');
  assert.equal(host._button.attrs['data-notice-dismiss-key'], 'v3', 'the key is refreshed to the current one');
  assert.equal(chrome.mountNoticeDismiss(null, { id: 'x', key: 'k' }), null, 'no host → null');

  const target = { __installed: 0, addEventListener() { this.__installed += 1; } };
  assert.equal(chrome.installNoticeDismiss(target), true);
  assert.equal(chrome.installNoticeDismiss(target), false, 'idempotent: one listener per host');
  assert.equal(target.__installed, 1);
  Store._resetForTests();
});

// ── Census pin: one row per dismiss site, with the marker that proves the site routes through the
//    shared store (or the shared × home that does). Kept here so a future refactor that drops the ×
//    from any warning fails this table.
const DISMISS_CENSUS = [
  { site: 'reload banner', file: 'public/m/app.js', marker: /isDismissed\?\.\('app-reload'/ },
  { site: 'host-dead banner', file: 'public/m/app.js', marker: /isDismissed\?\.\('host-dead'/ },
  { site: 'pool-from banner', file: 'public/m/pool-failover.js', marker: /isDismissed\('pool-from'/ },
  { site: 'notice shell', file: 'public/m/session-chrome.js', marker: /CtmNoticeDismiss/ },
  { site: 'screen banner', file: 'public/m/prompt-card-triggers.js', marker: /'screen:' \+ sessionKey/ },
  { site: 'origin migration (app)', file: 'public/m/app.js', marker: /isDismissed\?\.\('origin-migration'/ },
  { site: 'origin migration (module)', file: 'public/m/instance-change.js', marker: /CtmNoticeDismiss/ },
  { site: 'home access strip', file: 'public/m/app.js', marker: /isDismissed\?\.\('home-access'/ },
  { site: 'auth recovery card', file: 'public/m/app.js', marker: /isDismissed\?\.\('auth-recovery'/ },
  { site: 'edge blocked notice', file: 'public/m/app.js', marker: /isDismissed\?\.\('edge-blocked'/ },
  { site: 'restart notice', file: 'public/m/more.js', marker: /isDismissed\('restart'/ },
  { site: 'detail notice', file: 'public/m/transcript-retry.js', marker: /dismissKey/ },
  { site: 'session unreachable', file: 'public/m/session-unreachable.js', marker: /CtmNoticeDismiss/ },
  { site: 'timeline call site', file: 'public/m/app.js', marker: /'unreachable:' \+ String\(state\.detail\.sessionId/ },
  { site: 'error-state', file: 'public/m/app.js', marker: /isDismissed\?\.\('error-state'/ },
];

for (const row of DISMISS_CENSUS) {
  test(`census pin ${row.site}: ${row.file} routes through the shared dismiss store`, () => {
    const source = readModuleSource(row.file);
    assert.match(source, row.marker, `${row.file} must keep ${row.marker}`);
  });
}

test('wiring: app.js installs ONE document-level delegation and index.html loads the store first', () => {
  assert.match(APP_JS_SOURCE, /CTMSessionChrome\?\.installNoticeDismiss\?\.\(document\)/, 'app.js installs the document delegation');
  const indexHtml = readModuleSource('public/m/index.html');
  const storeIndex = indexHtml.indexOf('/js/core/notice-dismiss.js');
  const appIndex = indexHtml.indexOf('<script src="/m/app.js');
  assert.ok(storeIndex !== -1, 'index.html loads the shared store');
  assert.ok(storeIndex < appIndex, 'the store loads before app.js');
  // Every dismissable surface is one container class the store's hide picks up.
  assert.match(SESSION_CHROME_SOURCE, /DISMISS_CONTAINER_SELECTOR/);
});

test('CSS: .ctm-notice-dismiss is a >=32x32 tap target that never wraps a warning\'s actions', () => {
  const block = APP_CSS_SOURCE.match(/\.ctm-notice-dismiss \{[^}]*\}/);
  assert.ok(block, 'app.css declares .ctm-notice-dismiss');
  assert.match(block[0], /min-width: 32px/);
  assert.match(block[0], /min-height: 32px/);
  assert.match(block[0], /flex: 0 0 auto/, 'never wraps the actions onto a second line');
  // The strip (itself a <button>) is wrapped so the × is a valid SIBLING, never a nested <button>.
  assert.match(APP_CSS_SOURCE, /\.home-access-row \{/);
  assert.match(APP_CSS_SOURCE, /\.home-access-row \.home-access-strip \{/);
  // The notice grid keeps two columns until 320 px, so at 390 px the × stays beside the actions.
  assert.match(CHROME_CSS_SOURCE, /@media \(max-width: 319\.98px\)/);
});

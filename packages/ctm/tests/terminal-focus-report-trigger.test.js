'use strict';

// Reader-focus ownership and the focus-report source (meta + CSI hook).
//
// Every ESC[I / ESC[O that reaches _shouldDropTerminalDeviceReply must say WHERE it came from:
//   T2 'decset-1004' -- our `CSI ? h` hook runs before xterm's built-in DECSET handler, sees ?1004, places a
//                       mark and returns false so the mode still applies (xterm answers 1004h immediately);
//   T1 'dom-focus' / 'dom-blur' -- a document capture-phase focus/blur listener runs before xterm's own
//                       textarea listener and places a mark carrying the textarea it saw;
//   'unknown'        -- no mark, or a mark for a different textarea.
// Counts stay exact despite the server's 1 s throttle: a per-session (source.trigger -> n) tally is flushed
// as one `focus-report-tally` client-diag 2000 ms after the last focus report.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const root = path.join(__dirname, '..');
const runtime15Path = path.join(root, 'public', 'js', 'terminal', 'runtime-15.js');
const runtime15 = fs.readFileSync(runtime15Path, 'utf8');

// The module-level `let`/`const` lines above _installTerminalRestoreParserGuards cannot be sliced by name
// (source-slice extracts functions), so the vm prelude DECLARES them here -- same names, same initial
// values as runtime-15.js -- and adds get/set accessors so a test can seed and observe the DOM mark. The
// function bodies below are the real ones, sliced out of runtime-15.js.
const PRELUDE = [
  'let _focusReportDomMark = null;',
  'let _focusReportDomListenerInstalled = false;',
  'const FOCUS_REPORT_TALLY_IDLE_MS = 2000;',
].join('\n');

const NAMES = [
  'guardParserHandler',
  '_expireFocusReportMark',
  '_installFocusReportDomListener',
  '_paramsEnableFocusReporting',
  '_takeFocusReportTrigger',
  '_tallyFocusReport',
  '_shouldDropTerminalDeviceReply',
  '_installTerminalRestoreParserGuards',
];

const combinedSource = NAMES
  .map((name) => extractFunctionSource(runtime15, name, { kind: 'function', sourcePath: runtime15Path }).text)
  .join('\n\n');

// Cross-realm objects: every value the vm builds has the vm realm's prototypes, so normalise before a
// deep-equal (the same trick tests/terminal-input-refusal-loud.test.js uses).
const plain = (value) => JSON.parse(JSON.stringify(value));

function makeTextarea() {
  return { classList: { contains: (cls) => cls === 'xterm-helper-textarea' } };
}

function makeSession(overrides) {
  return Object.assign({ _id: 'sX', term: { textarea: makeTextarea() } }, overrides);
}

/**
 * A vm holding the REAL focus-report functions plus a recording `send` and a fake `document`.
 * `document.emit(type, target)` invokes the installed capture listener exactly as a bubbling event would
 * reach a capture-phase listener registered on the document.
 */
function makeHarness(opts = {}) {
  const outbound = [];
  const listeners = new Map();
  const documentMock = opts.document === false ? undefined : {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    emit(type, target) {
      for (const fn of listeners.get(type) || []) fn({ type, target });
    },
  };
  const context = {
    // Timers come off the test realm, so node:test's mock.timers (enabled by the caller) drives them.
    setTimeout,
    clearTimeout,
    queueMicrotask,
    document: documentMock,
    send(message) { outbound.push(message); return true; },
    _resumeStateForSession: () => opts.resumeState,
    window: { CTMTerminalQueryProtocol: require('../public/js/terminal-query-protocol.js') },
  };
  vm.createContext(context);
  vm.runInContext(
    `${PRELUDE}\n\n${combinedSource}\n\n;globalThis.__focus = {`
      + ' drop: _shouldDropTerminalDeviceReply,'
      + ' paramsEnable: _paramsEnableFocusReporting,'
      + ' installDomListener: _installFocusReportDomListener,'
      + ' installParserGuards: _installTerminalRestoreParserGuards,'
      + ' getDomMark: () => _focusReportDomMark,'
      + ' setDomMark: (m) => { _focusReportDomMark = m; },'
      + ' getDomListenerInstalled: () => _focusReportDomListenerInstalled,'
      + '};',
    context,
  );
  return { context, api: context.__focus, outbound, document: documentMock };
}

const focusTallyRows = (outbound) => outbound.filter((m) => m.event === 'focus-report-tally');
const dropRows = (outbound) => outbound.filter((m) => m.event === 'device-reply-dropped');

// ---------------------------------------------------------------------------------------------------
// The trigger of a single report, and the mark lifetime that makes it exact.
// ---------------------------------------------------------------------------------------------------
test('a focus report carries its trigger, and the mark that produced it is consumed', () => {
  const g = makeHarness();
  const s = makeSession();

  // T2: our ?h hook placed a decset mark.
  s._focusReportDecsetMark = { trigger: 'decset-1004' };
  assert.equal(g.api.drop(s, '\x1b[I', 'history-reader'), true);
  assert.deepEqual(plain(g.outbound[0]), {
    type: 'client-diag',
    id: 'sX',
    event: 'device-reply-dropped',
    details: { kind: 'focus', source: 'history-reader', len: 3, trigger: 'decset-1004' },
  });
  assert.equal(s._focusReportDecsetMark, null, 'the decset mark is consumed on read');

  // T1: the DOM mark belongs to THIS session's textarea.
  g.api.installDomListener();
  g.document.emit('focus', s.term.textarea);
  assert.equal(g.api.drop(s, '\x1b[I', 'history-reader'), true);
  assert.equal(g.outbound[1].details.trigger, 'dom-focus');
  assert.equal(g.api.getDomMark(), null, 'the DOM mark is consumed on read');

  g.document.emit('blur', s.term.textarea);
  g.api.drop(s, '\x1b[O', 'history-reader');
  assert.equal(g.outbound[2].details.trigger, 'dom-blur');
  assert.equal(g.api.getDomMark(), null);

  // A DOM mark for a DIFFERENT textarea is not this session's report: unknown, and the mark survives.
  g.document.emit('focus', makeTextarea());
  const foreign = g.api.getDomMark();
  g.api.drop(s, '\x1b[I', 'history-reader');
  assert.equal(g.outbound[3].details.trigger, 'unknown');
  assert.equal(g.api.getDomMark(), foreign, 'a mark for another textarea is kept, not consumed');

  // No mark at all.
  g.api.setDomMark(null);
  g.api.drop(s, '\x1b[O', 'history-reader');
  assert.equal(g.outbound[4].details.trigger, 'unknown');
});

// ---------------------------------------------------------------------------------------------------
// Only focus reports are tagged; the source default is unchanged.
// ---------------------------------------------------------------------------------------------------
test('a non-focus device reply is untagged and starts no tally, and the source default is unchanged', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const g = makeHarness();
  const s = makeSession();

  assert.equal(g.api.drop(s, '\x1b[0n', 'history-reader'), true);
  assert.equal('trigger' in g.outbound[0].details, false, 'only kind === focus carries a trigger');
  t.mock.timers.tick(60_000);
  assert.deepEqual(focusTallyRows(g.outbound), [], 'a non-focus reply never opens a tally');

  const onData = makeHarness();
  onData.api.drop(makeSession({ _id: 'sY' }), '\x1b[I');
  assert.equal(onData.outbound[0].details.source, 'onData', 'two-argument callers keep the onData default');

  const queued = makeHarness({ resumeState: { inputEnabled: false } });
  queued.api.drop(makeSession({ _id: 'sZ' }), '\x1b[I');
  assert.equal(queued.outbound[0].details.source, 'resume-queue', 'a disabled resume state still reads resume-queue');
});

// ---------------------------------------------------------------------------------------------------
// The mark expires in a microtask, and an expiry can never clear a newer mark.
// ---------------------------------------------------------------------------------------------------
test('a mark expires in a microtask without ever clearing a newer one', async () => {
  const g = makeHarness();
  const s = makeSession();
  g.api.installDomListener();

  g.document.emit('focus', s.term.textarea);
  assert.ok(g.api.getDomMark(), 'precondition: the mark is set synchronously');
  await Promise.resolve();
  assert.equal(g.api.getDomMark(), null, 'the mark expired in its microtask');

  // The older mark's expiry must be identity-checked: a newer mark placed before that microtask runs survives.
  g.document.emit('focus', s.term.textarea);
  const newer = { trigger: 'dom-blur', target: s.term.textarea };
  g.api.setDomMark(newer);
  await Promise.resolve();
  assert.equal(g.api.getDomMark(), newer, 'the older expiry did not clear the newer mark');
});

// ---------------------------------------------------------------------------------------------------
// Exact counts flushed once, 2000 ms after the last report.
// ---------------------------------------------------------------------------------------------------
test('three reports flush ONE tally 2000 ms after the last one; a later report restarts the timer', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const g = makeHarness();
  const s = makeSession();
  g.api.installDomListener();

  const report = (source, mark) => {
    if (mark === 'dom-blur') g.document.emit('blur', s.term.textarea);
    else s._focusReportDecsetMark = { trigger: 'decset-1004' };
    g.api.drop(s, '\x1b[O', source);
  };
  report(undefined, 'dom-blur');
  report(undefined, 'dom-blur');
  report('history-reader', 'decset-1004');

  assert.deepEqual(focusTallyRows(g.outbound), [], 'nothing flushes before the idle window');
  t.mock.timers.tick(1999);
  assert.deepEqual(focusTallyRows(g.outbound), [], 'still nothing at 1999 ms');
  t.mock.timers.tick(1);
  assert.equal(focusTallyRows(g.outbound).length, 1, 'exactly one tally');
  assert.deepEqual(plain(focusTallyRows(g.outbound)[0]), {
    type: 'client-diag',
    id: 'sX',
    event: 'focus-report-tally',
    details: { 'onData.dom-blur': 2, 'history-reader.decset-1004': 1 },
  });

  // A report at 1999 ms restarts the idle timer rather than flushing early.
  const restart = makeHarness();
  const s2 = makeSession({ _id: 'sR' });
  restart.api.installDomListener();
  const blurReport = () => { restart.document.emit('blur', s2.term.textarea); restart.api.drop(s2, '\x1b[O'); };
  blurReport();
  t.mock.timers.tick(1999);
  blurReport();
  t.mock.timers.tick(1999);
  assert.deepEqual(focusTallyRows(restart.outbound), [], 'the 1999 ms report restarted the timer');
  t.mock.timers.tick(1);
  assert.equal(focusTallyRows(restart.outbound).length, 1);
  assert.deepEqual(plain(focusTallyRows(restart.outbound)[0].details), { 'onData.dom-blur': 2 });
});

test('_paramsEnableFocusReporting recognises ?1004 alone or combined, and ignores every other mode', () => {
  const g = makeHarness();
  for (const params of [[1004], [25, 1004], [[1004]]]) {
    assert.equal(g.api.paramsEnable(params), true, `?${JSON.stringify(params)}h enables focus reporting`);
  }
  for (const params of [[25], [1049], []]) {
    assert.equal(g.api.paramsEnable(params), false, `?${JSON.stringify(params)}h does not enable focus reporting`);
  }
  assert.equal(g.api.paramsEnable(undefined), false);
});

// ---------------------------------------------------------------------------------------------------
// Meta-test: 200 alternating marks, each answered synchronously by one report -> 200 exact triggers,
// 0 unknown, and one tally whose values sum to 200.
// ---------------------------------------------------------------------------------------------------
test('meta: 200 alternating marks give 200 exact triggers, 0 unknown, and one tally summing to 200', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const g = makeHarness();
  const s = makeSession();
  g.api.installDomListener();

  const triggers = [];
  for (let i = 0; i < 200; i += 1) {
    if (i % 2 === 0) g.document.emit('focus', s.term.textarea);
    else s._focusReportDecsetMark = { trigger: 'decset-1004' };
    g.api.drop(s, i % 2 === 0 ? '\x1b[I' : '\x1b[O');
    triggers.push(g.outbound[i].details.trigger);
  }

  assert.equal(triggers.length, 200);
  assert.equal(triggers.filter((tr) => tr === 'unknown').length, 0, 'no report was left unattributed');
  assert.equal(triggers.filter((tr) => tr === 'dom-focus').length, 100);
  assert.equal(triggers.filter((tr) => tr === 'decset-1004').length, 100);

  await Promise.resolve(); // drain the 200 expiry microtasks
  t.mock.timers.tick(2000);
  const rows = focusTallyRows(g.outbound);
  assert.equal(rows.length, 1, 'one tally for the whole burst');
  const details = plain(rows[0].details);
  assert.equal(Object.values(details).reduce((a, b) => a + b, 0), 200);
  assert.deepEqual(details, { 'onData.dom-focus': 100, 'onData.decset-1004': 100 });
});

// ---------------------------------------------------------------------------------------------------
// The CSI ? h hook itself: registered, and always falling through.
// ---------------------------------------------------------------------------------------------------
test('the ?h CSI hook marks ?1004 and returns false so xterm\'s own DECSET still applies', () => {
  const g = makeHarness();
  const registrations = [];
  const parser = {
    registerOscHandler(id, fn) { registrations.push({ type: 'osc', id, fn }); return { dispose() {} }; },
    registerCsiHandler(id, fn) { registrations.push({ type: 'csi', id, fn }); return { dispose() {} }; },
    registerEscHandler(id, fn) { registrations.push({ type: 'esc', id, fn }); return { dispose() {} }; },
    registerDcsHandler(id, fn) { registrations.push({ type: 'dcs', id, fn }); return { dispose() {} }; },
  };
  const s = makeSession({ term: { textarea: makeTextarea(), parser } });

  g.api.installParserGuards(s);
  assert.equal(g.api.getDomListenerInstalled(), true, 'installing the parser guards installs the DOM listener');

  const hook = registrations.find((r) => r.type === 'csi' && r.id && r.id.prefix === '?' && r.id.final === 'h');
  assert.ok(hook, 'the ?h handler is registered');

  assert.equal(hook.fn([25]), false, 'a DECSET that does not carry 1004 still falls through');
  assert.equal(s._focusReportDecsetMark, undefined, 'and places no mark');

  assert.equal(hook.fn([25, 1004]), false, 'a combined ?25;1004h falls through too');
  assert.ok(s._focusReportDecsetMark, 'and places the decset mark');
  assert.equal(s._focusReportDecsetMark.trigger, 'decset-1004');
});

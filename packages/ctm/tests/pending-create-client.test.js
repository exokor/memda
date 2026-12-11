'use strict';

// Session create, accept-then-complete: the client half (the pending-create module).
//
// The failure: the New Session click carried no id, so the hub's 15 s timeout
// error could not be reconciled with the box's later, successful session and the tab never opened.
// The module under test is the SHIPPED public/js/core/pending-create.js, loaded into a vm the way
// public/index.html loads it (a classic script whose globals are the page's toast /
// clearToastByKey / send / activateTab / state), with a fake clock on its `_now` seam. The
// session-commands.js half is exercised by running the real createSession()/_doCreate through the
// same kind of vm, with a DOM small enough to drive the modal.
//
// index.html line growth (the file-size, toast-key and client-globals lints) is the gate's job; the
// browser check and the hub/box halves are tested elsewhere.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'pending-create.js'), 'utf8');
const COMMANDS_SOURCE = fs.readFileSync(path.join(ROOT, 'public', 'js', 'core', 'session-commands.js'), 'utf8');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// The objects under test are built inside the vm realm, so compare them structurally.
const plain = (value) => JSON.parse(JSON.stringify(value));

// ── the page's globals, recorded ────────────────────────────────────────────────────────────────
function loadPendingCreate(options = {}) {
  const calls = { toasts: [], clears: [], sends: [], activations: [] };
  // `begin()` arms one 30 s deadline timer. A sandbox with no `setTimeout` at all is the
  // default here (the module guards the call), and `options.timers` installs this recording fake so a
  // test can assert what was armed and fire it by hand — no real 30 s handle is ever left behind.
  const timers = [];
  let clock = 1000000;
  const context = {
    console,
    Date, Math, Number, String, Boolean, Object, Array, Map, Set, JSON, RegExp, Error, Promise,
    // index.html:3627 — the pending entry remembers the tab active when the user clicked.
    state: { activeTab: null },
    toast: (message, opts) => { calls.toasts.push({ message, opts: opts || {} }); return null; },
    clearToastByKey: (key) => { calls.clears.push(key); },
    send: (msg) => { calls.sends.push(msg); },
    activateTab: (id) => { calls.activations.push(id); },
  };
  // `crypto` is a HOST global, not a vm intrinsic: a sandbox without it is exactly the
  // tests/worktree-ui.test.js case (and an old browser). Only set it when the caller asks.
  if (Object.prototype.hasOwnProperty.call(options, 'crypto')) context.crypto = options.crypto;
  if (options.timers) context.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(SOURCE, context, { filename: 'pending-create.js' });
  const api = context.PendingCreate;
  assert.ok(api && typeof api.begin === 'function', 'expected the PendingCreate global');
  api._now = () => clock; // the clock seam the module documents
  return {
    api,
    calls,
    timers,
    state: context.state,
    setClock: (value) => { clock = value; },
    advance: (ms) => { clock += ms; },
    diags: () => calls.sends.filter((msg) => msg && msg.type === 'client-diag' && msg.event === 'create-ready'),
    toastsOfType: (type) => calls.toasts.filter((entry) => entry.opts.type === type),
  };
}

// ── the New Session flow: enough DOM to run the shipped createSession()/_doCreate ───────────────
function loadCreateFlow(opts = {}) {
  const sent = [];
  const order = [];
  const pendingCreates = [];
  const toasts = [];
  // The shipped module arms its 30 s deadline on every begin(), so the sandbox gets a
  // recording setTimeout that never fires — a real 30 s handle here would outlive the test file.
  const timers = [];
  const values = {
    'ns-agent': opts.agent || 'claude:',
    'ns-cwd': opts.cwd === undefined ? '/tmp/project' : opts.cwd,
    'ns-label': 'tests',
    'ns-mcp-profile': 'core',
    'ns-machine': opts.machine || '',
    'ns-worktree-name': 'wt-1',
  };
  const worktreeChecked = !!opts.worktree;
  const document = {
    getElementById: (id) => {
      if (id === 'ns-worktree') return { checked: worktreeChecked, value: '' };
      if (Object.prototype.hasOwnProperty.call(values, id)) return { value: values[id], checked: false };
      return null;
    },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };
  const context = {
    console, document, clearTimeout, setInterval, clearInterval,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    Date, Math, JSON, Promise, Map, Set, WeakMap, Array, Object, String, Number, Boolean,
    RegExp, Error, TypeError, isNaN, parseInt, parseFloat, encodeURIComponent, decodeURIComponent,
    crypto: require('node:crypto').webcrypto, // the browser's crypto.randomUUID()
    window: {},
    location: { hash: '', hostname: 'localhost' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({}) }),
    state: { activeTab: 'tab-a', sessions: new Map(), tabOrder: [] },
    // `opts.sendResult` is what the page's send() (index.html:5308) returns: false on a socket that is
    // not OPEN. Unset keeps the older stub behaviour (undefined, i.e. falsy).
    send: (msg) => { order.push('send'); sent.push(msg); return opts.sendResult; },
    closeModal: () => { order.push('close'); },
    _nsRememberMcpProfileForCwd: () => {},
    _nsPathPickerState: { fsSuggest: null, createCwd: null },
    _nsNormalizeCwdForCompare: (value) => String(value || ''),
    _nsPathEffectiveQuery: (value) => String(value || ''),
    _estimateNewSessionTermDims: () => null,
    _nsWorktreeNamespaceForAgent: () => 'ns',
    _wtCreateWithProgress: () => Promise.resolve(opts.worktreeResult || { path: '/tmp/project-wt' }),
    machineUpdatingToastText: () => '',
    toast: (message, toastOpts) => { toasts.push({ message, opts: toastOpts || {} }); return null; },
    clearToastByKey: () => {},
    activateTab: () => {},
  };
  context.globalThis = context;
  vm.createContext(context);
  if (!opts.withoutPendingCreate) {
    // The SHIPPED pending-create.js loads first (as index.html does), so the id on the frame and the
    // begin() payload are the real module's; only begin() is wrapped to record the call order.
    vm.runInContext(SOURCE, context, { filename: 'pending-create.js' });
    const realBegin = context.PendingCreate.begin;
    context.PendingCreate.begin = function (pendingOpts) {
      order.push('begin');
      pendingCreates.push(pendingOpts);
      return realBegin.call(context.PendingCreate, pendingOpts);
    };
    context.PendingCreate._now = () => 1000000;
  }
  vm.runInContext(COMMANDS_SOURCE, context, { filename: 'session-commands.js' });
  return { context, sent, order, pendingCreates, toasts, timers };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

// ── the create frame carries a client-minted UUID, and begin() precedes send() ───────────
test('_doCreate mints a UUID id and registers the pending create before send()', async () => {
  for (const scenario of [
    { name: 'local create', opts: {}, expectedMachine: '' },
    { name: 'machine create', opts: { machine: 'laptop-a-1' }, expectedMachine: 'laptop-a-1' },
    { name: 'worktree create', opts: { worktree: true }, expectedMachine: '' },
  ]) {
    const flow = loadCreateFlow(scenario.opts);
    flow.context.createSession();
    // The worktree path calls _doCreate from a promise, so drain it before asserting.
    for (let i = 0; i < 4 && flow.sent.length === 0; i += 1) await flush();
    const creates = flow.sent.filter((msg) => msg && msg.type === 'create');
    assert.strictEqual(creates.length, 1, `${scenario.name}: exactly one create frame`);
    const frame = creates[0];
    assert.match(String(frame.id || ''), UUID_RE, `${scenario.name}: the frame carries a UUID id`);
    assert.strictEqual(frame.machine, scenario.expectedMachine || undefined,
      `${scenario.name}: the machine field`);
    assert.deepStrictEqual(flow.order.slice(0, 2), ['begin', 'send'],
      `${scenario.name}: PendingCreate.begin runs before send`);
    assert.strictEqual(flow.pendingCreates.length, 1, `${scenario.name}: one pending create registered`);
    const begun = flow.pendingCreates[0];
    assert.strictEqual(begun.id, frame.id, `${scenario.name}: the pending entry owns the frame id`);
    assert.strictEqual(begun.machine, scenario.expectedMachine, `${scenario.name}: machine passed through`);
    assert.strictEqual(begun.label, 'tests', `${scenario.name}: the modal label`);
    assert.strictEqual(begun.activeTabAtClick, 'tab-a', `${scenario.name}: the tab active at click`);
    assert.ok(begun.machineName, `${scenario.name}: a display name for the toast`);
  }
});

test('local create passes machine "" and names the local machine for display', async () => {
  const flow = loadCreateFlow();
  flow.context.createSession();
  assert.strictEqual(flow.pendingCreates[0].machine, '');
  assert.strictEqual(flow.pendingCreates[0].machineName, 'This Mac',
    'machineSelectionName() is the page\'s own local label');
});

// ── begin → accepted → created clears the entry and emits one 'created' diag ─────────────
test('begin → accepted → created settles with one created diag and both timings ≥ 0', () => {
  const h = loadPendingCreate();
  h.state.activeTab = 'tab-a';
  h.setClock(5000);
  h.api.begin({ id: 'id-b', machine: 'laptop-a-1', machineName: 'laptop-a', label: 'tests', activeTabAtClick: 'tab-a' });
  assert.strictEqual(h.toastsOfType('info').length, 1, 'begin shows one info toast');
  assert.strictEqual(h.toastsOfType('info')[0].opts.key, 'create-pending:id-b');
  assert.strictEqual(h.toastsOfType('info')[0].opts.duration, h.api.TTL_MS);
  assert.strictEqual(h.api.TTL_MS, 600000);

  h.advance(250);
  assert.strictEqual(h.api.accepted({ id: 'id-b', load1: 3.5, cores: 16 }), true);
  assert.match(h.calls.toasts[h.calls.toasts.length - 1].message, /load 3\.5 on 16 cores/);

  h.advance(750);
  assert.strictEqual(h.api.settleCreated({ id: 'id-b' }), true, 'the created frame settles the entry');
  assert.strictEqual(h.api.settleCreated({ id: 'id-b' }), false, 'the entry is cleared');
  assert.ok(h.calls.clears.includes('create-pending:id-b'), 'the pending toast is cleared');

  const diags = h.diags();
  assert.strictEqual(diags.length, 1, 'exactly one create-ready diag per settled entry');
  assert.strictEqual(diags[0].id, 'id-b');
  assert.deepStrictEqual(plain(diags[0].details), {
    machine: 'laptop-a-1', outcome: 'created', clickToAcceptedMs: 250, clickToSettledMs: 1000,
    worktreeMs: -1, worktreeJobMs: -1, worktreeToSendMs: -1,
  });
  assert.ok(diags[0].details.clickToAcceptedMs >= 0 && diags[0].details.clickToSettledMs >= 0);
});

// ── unconfirmed keeps the entry; the list then activates it exactly once ────────────────
test('machine_create_unconfirmed keeps the entry and the list adopts it once', () => {
  const h = loadPendingCreate();
  h.state.activeTab = 'tab-a';
  h.api.begin({ id: 'id-c', machine: 'laptop-a-1', machineName: 'laptop-a', label: 'tests', activeTabAtClick: 'tab-a' });

  assert.strictEqual(h.api.settleError({ id: 'id-c', code: 'machine_create_unconfirmed', message: 'still starting' }), true);
  const warnings = h.toastsOfType('warning');
  assert.strictEqual(warnings.length, 1, 'one warning toast');
  assert.strictEqual(warnings[0].opts.key, 'create-pending:id-c');
  assert.match(warnings[0].message, /is still starting on laptop-a; it will open when ready/);
  assert.strictEqual(h.diags().length, 0, 'an unconfirmed entry is not settled yet');

  h.api.adoptFromList([{ id: 'id-c', label: 'tests' }]);
  assert.deepStrictEqual(h.calls.activations, ['id-c'], 'the tab active at click is activated');
  assert.deepStrictEqual(h.diags().map((d) => d.details.outcome), ['adopted']);

  h.api.adoptFromList([{ id: 'id-c', label: 'tests' }]);
  assert.deepStrictEqual(h.calls.activations, ['id-c'], 'adoption is idempotent');
  assert.strictEqual(h.diags().length, 1, 'one diag per settled entry');
});

// ── the user moved on — no activation, one keyed info toast ─────────────────────────────
test('a changed active tab degrades adoption to a "ready" info toast', () => {
  const h = loadPendingCreate();
  h.state.activeTab = 'tab-a';
  h.api.begin({ id: 'id-d', machine: 'laptop-a-1', machineName: 'laptop-a', label: 'tests', activeTabAtClick: 'tab-a' });
  // Same as the unconfirmed case: the entry is adoptable because its created is known not to be coming.
  assert.strictEqual(h.api.settleError({ id: 'id-d', code: 'machine_create_unconfirmed' }), true);
  h.state.activeTab = 'tab-elsewhere';

  h.api.adoptFromList([{ id: 'id-d' }]);
  assert.deepStrictEqual(h.calls.activations, [], 'never steals focus');
  const ready = h.calls.toasts.filter((entry) => String(entry.opts.key || '') === 'create-ready:id-d');
  assert.strictEqual(ready.length, 1, 'one info toast keyed create-ready:<id>');
  assert.strictEqual(ready[0].opts.type, 'info');
  assert.match(ready[0].message, /is ready on laptop-a/);
  assert.deepStrictEqual(h.diags().map((d) => d.details.outcome), ['adopted']);
});

// ── any other error clears the entry and the caller's toast still runs ──────────────────
test('a real error clears the entry, emits failed, and returns false', () => {
  const h = loadPendingCreate();
  h.api.begin({ id: 'id-e', machine: 'laptop-a-1', machineName: 'laptop-a', label: 'tests', activeTabAtClick: null });

  assert.strictEqual(h.api.settleError({ id: 'id-e', code: 'launch_plan_failed', message: 'boom' }), false,
    'the caller keeps its own Machine error toast');
  assert.ok(h.calls.clears.includes('create-pending:id-e'), 'the pending toast goes');
  assert.strictEqual(h.api.settleCreated({ id: 'id-e' }), false, 'the entry is gone');
  const diags = h.diags();
  assert.strictEqual(diags.length, 1);
  assert.deepStrictEqual(plain(diags[0].details), {
    machine: 'laptop-a-1', outcome: 'failed', clickToAcceptedMs: -1, clickToSettledMs: 0,
    worktreeMs: -1, worktreeJobMs: -1, worktreeToSendMs: -1,
  });
});

test('settleError ignores an id it does not own', () => {
  const h = loadPendingCreate();
  h.api.begin({ id: 'id-e2', machine: '', machineName: 'This Mac', label: 'tests', activeTabAtClick: null });
  assert.strictEqual(h.api.settleError({ id: 'someone-else', code: 'launch_plan_failed' }), false);
  assert.strictEqual(h.api.settleError({ code: 'launch_plan_failed' }), false);
  assert.strictEqual(h.api.settleCreated({ id: 'id-e2' }), true, 'the real entry is untouched');
});

// ── the TTL drops an entry silently, with one 'expired' diag ────────────────────────────
test('adoptFromList drops entries older than TTL_MS with one expired diag', () => {
  const h = loadPendingCreate();
  h.setClock(0);
  h.api.begin({ id: 'id-f', machine: 'laptop-a-1', machineName: 'laptop-a', label: 'tests', activeTabAtClick: null });

  h.setClock(h.api.TTL_MS); // exactly at the TTL: still pending
  h.api.adoptFromList([]);
  assert.strictEqual(h.diags().length, 0, 'TTL is exclusive');

  h.setClock(h.api.TTL_MS + 1);
  h.api.adoptFromList([]);
  assert.deepStrictEqual(h.diags().map((d) => d.details.outcome), ['expired']);
  assert.deepStrictEqual(plain(h.diags()[0].details), {
    machine: 'laptop-a-1', outcome: 'expired', clickToAcceptedMs: -1, clickToSettledMs: 600001,
    worktreeMs: -1, worktreeJobMs: -1, worktreeToSendMs: -1,
  });
  h.api.adoptFromList([{ id: 'id-f' }]);
  assert.deepStrictEqual(h.calls.activations, [], 'an expired entry is never adopted');
});

// ── the worktree job a create FOLLOWED. `_wtCreateWithProgress` calls noteWorktree() the moment its job reports success;
// the create it then sends carries the three numbers on its `create-ready` diag. A create that
// followed no job carries -1s — that is the common case, pinned by the deepStrictEqual cases above.

const WT_DETAILS = (over) => Object.assign({
  machine: 'laptop-a-1', outcome: 'created', clickToAcceptedMs: -1, clickToSettledMs: 0,
  worktreeMs: -1, worktreeJobMs: -1, worktreeToSendMs: -1,
}, over || {});

test('noteWorktree then begin on the same machine reports the three numbers', () => {
  const h = loadPendingCreate();
  h.setClock(1000);
  assert.strictEqual(typeof h.api.noteWorktree, 'function', 'the module exposes the note seam');
  h.api.noteWorktree({ startedAt: 200, observedAt: 900, jobMs: 650, machine: 'laptop-a-1' });
  h.setClock(910);
  h.api.begin({ id: 'wt-1', machine: 'laptop-a-1', machineName: 'laptop-a', label: 'tests', activeTabAtClick: null });
  h.api.settleCreated({ id: 'wt-1' });
  assert.deepStrictEqual(plain(h.diags()[0].details), WT_DETAILS({
    worktreeMs: 700,     // observedAt - startedAt: the click's whole wait on the job
    worktreeJobMs: 650,  // the box's own job.progress.elapsedMs, passed through
    worktreeToSendMs: 10, // observedAt -> begin
  }));
});

test('the record is consumed once: a second begin() reports -1s', () => {
  const h = loadPendingCreate();
  h.setClock(1000);
  h.api.noteWorktree({ startedAt: 0, observedAt: 1000, jobMs: 900, machine: 'laptop-a-1' });
  h.api.begin({ id: 'wt-a', machine: 'laptop-a-1', machineName: 'laptop-a', label: 'tests', activeTabAtClick: null });
  h.api.settleCreated({ id: 'wt-a' });
  h.api.begin({ id: 'wt-b', machine: 'laptop-a-1', machineName: 'laptop-a', label: 'tests', activeTabAtClick: null });
  h.api.settleCreated({ id: 'wt-b' });

  const [first, second] = h.diags();
  assert.deepStrictEqual(plain(first.details), WT_DETAILS({ worktreeMs: 1000, worktreeJobMs: 900, worktreeToSendMs: 0 }));
  assert.deepStrictEqual(plain(second.details), WT_DETAILS(), 'the job belongs to one create, ever');
});

test('a create on a different machine never takes another machine\'s job', () => {
  const h = loadPendingCreate();
  h.setClock(1000);
  h.api.noteWorktree({ startedAt: 0, observedAt: 1000, jobMs: 900, machine: 'laptop-a-1' });
  h.api.begin({ id: 'wt-other', machine: 'box-a', machineName: 'Box A', label: 'tests', activeTabAtClick: null });
  h.api.settleCreated({ id: 'wt-other' });
  assert.deepStrictEqual(plain(h.diags()[0].details), WT_DETAILS({ machine: 'box-a' }));
});

test('the 60 s window is inclusive: exactly 60 000 ms still attaches, 60 001 does not', () => {
  const edge = loadPendingCreate();
  edge.setClock(1000);
  edge.api.noteWorktree({ startedAt: 1000, observedAt: 1000, jobMs: 55, machine: 'laptop-a-1' });
  edge.setClock(61000); // exactly WORKTREE_TTL_MS after the observed success
  edge.api.begin({ id: 'wt-edge', machine: 'laptop-a-1', machineName: 'laptop-a', label: 'tests', activeTabAtClick: null });
  edge.api.settleCreated({ id: 'wt-edge' });
  assert.deepStrictEqual(plain(edge.diags()[0].details),
    WT_DETAILS({ worktreeMs: 0, worktreeJobMs: 55, worktreeToSendMs: 60000 }));

  const late = loadPendingCreate();
  late.setClock(1000);
  late.api.noteWorktree({ startedAt: 1000, observedAt: 1000, jobMs: 55, machine: 'laptop-a-1' });
  late.setClock(61001);
  late.api.begin({ id: 'wt-late', machine: 'laptop-a-1', machineName: 'laptop-a', label: 'tests', activeTabAtClick: null });
  late.api.settleCreated({ id: 'wt-late' });
  assert.deepStrictEqual(plain(late.diags()[0].details), WT_DETAILS(), 'a job older than the window is not this create\'s');
});

test('a malformed record never throws and degrades to -1s', () => {
  const h = loadPendingCreate();
  h.setClock(1000);
  assert.doesNotThrow(() => h.api.noteWorktree(undefined));
  assert.doesNotThrow(() => h.api.noteWorktree({ startedAt: 'nope', observedAt: 'nope', jobMs: 'nope', machine: '' }));
  h.api.begin({ id: 'wt-bad', machine: '', machineName: 'This Mac', label: 'tests', activeTabAtClick: null });
  h.api.settleCreated({ id: 'wt-bad' });
  const details = plain(h.diags()[0].details);
  assert.strictEqual(details.worktreeJobMs, -1, 'an unparseable jobMs is the -1 sentinel');
  assert.ok(Number.isFinite(details.worktreeMs) && Number.isFinite(details.worktreeToSendMs),
    `the two derived numbers stay finite: ${JSON.stringify(details)}`);
});

// ── a list that races ahead of `created` must never be adopted ────────────────
test('a pending/accepted entry is NOT adopted from a list — created does the activation', () => {
  const h = loadPendingCreate();
  h.state.activeTab = 'tab-a';
  h.api.begin({ id: 'id-race', machine: '', machineName: 'This Mac', label: 'tests', activeTabAtClick: 'tab-a' });
  h.api.adoptFromList([{ id: 'id-race', label: 'tests' }]);
  assert.deepStrictEqual(h.calls.activations, [], 'a pending entry is left alone');
  assert.strictEqual(h.diags().length, 0, 'no diag for an entry that was not settled');
  assert.ok(!h.calls.clears.includes('create-pending:id-race'), 'the pending toast stays');

  // Still waiting after the list: the entry is kept, so onCreated can settle it normally.
  h.advance(500);
  assert.strictEqual(h.api.accepted({ id: 'id-race' }), true);
  h.api.adoptFromList([{ id: 'id-race' }]);
  assert.deepStrictEqual(h.calls.activations, [], 'accepted is not adoptable either');
  assert.strictEqual(h.api.settleCreated({ id: 'id-race' }), true);
  assert.deepStrictEqual(h.diags().map((d) => d.details.outcome), ['created']);
});

test('an id-less machine error orphans that machine\'s entries, which the list then adopts once', () => {
  const h = loadPendingCreate();
  h.state.activeTab = 'tab-a';
  h.api.begin({ id: 'id-m1', machine: 'm1', machineName: 'Box One', label: 'one', activeTabAtClick: 'tab-a' });
  h.api.begin({ id: 'id-m2', machine: 'm2', machineName: 'Box Two', label: 'two', activeTabAtClick: 'tab-a' });

  // The old hub's phase-A timeout: no id, but the machine is named.
  assert.strictEqual(h.api.settleError({ code: 'machine_unreachable', machine: 'm1', message: 'timeout' }), false,
    'the caller keeps its own Machine error toast');
  assert.strictEqual(h.diags().length, 0, 'orphaning is not a settlement');

  // m1 is adoptable now; m2 was never on that machine and is still waiting.
  h.api.adoptFromList([{ id: 'id-m1' }]);
  assert.deepStrictEqual(h.calls.activations, ['id-m1']);
  assert.deepStrictEqual(h.diags().map((d) => d.id), ['id-m1']);
  h.api.adoptFromList([{ id: 'id-m2' }]);
  assert.deepStrictEqual(h.calls.activations, ['id-m1'], 'm2 is untouched by m1\'s error');
  assert.strictEqual(h.api.settleCreated({ id: 'id-m2' }), true, 'm2 still settles from its own created');
  assert.deepStrictEqual(h.diags().map((d) => d.details.outcome), ['adopted', 'created']);
});

test('an id-less error that is not a machine_ code orphans nothing', () => {
  const h = loadPendingCreate();
  h.api.begin({ id: 'id-x', machine: 'm1', machineName: 'Box One', label: 'one', activeTabAtClick: null });
  assert.strictEqual(h.api.settleError({ code: 'launch_plan_failed', machine: 'm1' }), false);
  assert.strictEqual(h.api.settleError({ code: 'machine_unreachable' }), false, 'no machine named');
  h.api.adoptFromList([{ id: 'id-x' }]);
  assert.deepStrictEqual(h.calls.activations, [], 'the entry is still pending, never adopted');
  assert.strictEqual(h.api.settleCreated({ id: 'id-x' }), true);
});

// ── the id source must survive a non-secure context and a bare sandbox ───────────────────
const V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test('newId uses crypto.randomUUID when the context is secure', () => {
  const h = loadPendingCreate({ crypto: require('node:crypto').webcrypto });
  const id = h.api.newId();
  assert.match(id, UUID_RE);
  assert.match(id, V4_RE);
  assert.strictEqual(id.length, 36);
});

test('newId builds an RFC 4122 v4 UUID from crypto.getRandomValues when randomUUID is missing', () => {
  // A plain-http LAN hub: `crypto` exists, `crypto.randomUUID` does not (SecureContext-only).
  const calls = [];
  const h = loadPendingCreate({
    crypto: {
      getRandomValues(target) {
        calls.push(target);
        for (let i = 0; i < target.length; i += 1) target[i] = (i * 37) % 256;
        return target;
      },
    },
  });
  const id = h.api.newId();
  assert.match(id, V4_RE);
  assert.strictEqual(id.length, 36);
  assert.strictEqual(calls.length, 1, 'the fallback draws exactly one 16-byte block');
  assert.strictEqual(calls[0].length, 16);
  // Byte 6 carries version 4, byte 8 the 10xx variant — pinned so the splice cannot silently drift.
  assert.strictEqual(id, '00254a6f-94b9-4e03-a84d-7297bce1062b');
});

test('newId falls back to a v4-shaped id when the sandbox has no crypto at all', () => {
  const h = loadPendingCreate(); // no crypto global, exactly tests/worktree-ui.test.js's vm
  const ids = new Set();
  for (let i = 0; i < 5; i += 1) {
    const id = h.api.newId();
    assert.match(id, V4_RE);
    assert.strictEqual(id.length, 36);
    ids.add(id);
  }
  assert.strictEqual(ids.size, 5, 'each id is drawn fresh');
});

test('a page without pending-create.js still creates a session — just with today\'s id-less frame', () => {
  const flow = loadCreateFlow({ withoutPendingCreate: true });
  flow.context.createSession();
  assert.strictEqual(flow.sent.length, 1, 'createSession() does not throw');
  assert.strictEqual(flow.sent[0].type, 'create');
  assert.strictEqual('id' in flow.sent[0], false, 'no id is invented');
  assert.deepStrictEqual(flow.order, ['send', 'close'], 'and no begin() call happens');
});

// ── the local-create toast text (same path, machine '') ───────────────────────────────────
test('begin omits "on <machine>" for a local create and expires quietly', () => {
  const h = loadPendingCreate();
  h.api.begin({ id: 'id-g', machine: '', machineName: 'This Mac', label: 'tests', activeTabAtClick: null });
  assert.strictEqual(h.calls.toasts[0].message, 'Starting tests…');
  h.api.begin({ id: 'id-h', machine: 'laptop-a-1', machineName: 'laptop-a', label: 'tests', activeTabAtClick: null });
  assert.strictEqual(h.calls.toasts[1].message, 'Starting tests on laptop-a…');
});

// ── the two outcomes the first version never handled — the frame that never left the page, and the answer that never
// came: a hub create produced neither a session nor a log line, so its "Starting demo app…"
// toast sat for the full TTL.

// send() === false is not delivery.
test('notSent drops the entry and replaces its toast with an error under the same key', () => {
  const h = loadPendingCreate();
  h.setClock(7000);
  h.api.begin({ id: 'id-ns', machine: 'laptop-a-1', machineName: 'laptop-a', label: 'demo app', activeTabAtClick: null });
  assert.strictEqual(h.toastsOfType('info').length, 1, 'begin() shows the "Starting…" toast');

  assert.strictEqual(h.api.notSent('id-ns'), true, 'the id was ours');
  const errors = h.toastsOfType('error');
  assert.strictEqual(errors.length, 1, 'one error toast');
  assert.strictEqual(errors[0].opts.key, 'create-pending:id-ns', 'under the same key as the "Starting…" toast');
  assert.strictEqual(errors[0].message, 'Not connected to CTM — demo app was not started. Try again.');
  assert.strictEqual(h.toastsOfType('info').length, 1, 'no second "Starting…" toast is added');
  assert.strictEqual(h.diags().length, 0, 'no diag frame: the socket is closed, so it would be dropped too');

  assert.strictEqual(h.api.settleCreated({ id: 'id-ns' }), false, 'the entry is gone');
  assert.strictEqual(h.api.accepted({ id: 'id-ns' }), false, 'and cannot be accepted later');
  assert.strictEqual(h.api.notSent('id-ns'), false, 'a second notSent is a no-op');
  // toast() rate-limits a keyed error within 30 s of the key's last show and would only swap the
  // "Starting…" toast's text (02-toast.js:34-62), so the module clears the key first: the error
  // toast is a real 6 s error toast, not a mutated 600 s info toast.
  assert.deepStrictEqual(h.calls.clears, ['create-pending:id-ns'], 'the "Starting…" toast is dismissed first');
});

test('notSent returns false for an unknown or empty id', () => {
  const h = loadPendingCreate();
  h.api.begin({ id: 'id-ns2', machine: '', machineName: 'This Mac', label: 'tests', activeTabAtClick: null });
  assert.strictEqual(h.api.notSent('someone-else'), false);
  assert.strictEqual(h.api.notSent(''), false);
  assert.strictEqual(h.api.notSent(undefined), false);
  assert.strictEqual(h.toastsOfType('error').length, 0, 'nothing was said about a create that is not ours');
  assert.strictEqual(h.api.settleCreated({ id: 'id-ns2' }), true, 'the real entry is untouched');
});

// The 30 s answer deadline.
test('the 30 s deadline warns exactly once, keeps the entry and sends one unanswered diag', () => {
  const h = loadPendingCreate();
  h.setClock(1000000);
  h.api.begin({ id: 'id-dl', machine: 'laptop-a-1', machineName: 'laptop-a', label: 'demo app', activeTabAtClick: null });
  assert.strictEqual(h.api.ANSWER_DEADLINE_MS, 30000, 'hub push (<=10 s) + phase A (15 s) + 5 s slack');

  h.setClock(1000000 + h.api.ANSWER_DEADLINE_MS - 1); // one millisecond early
  h.api.checkDeadlines();
  assert.strictEqual(h.toastsOfType('warning').length, 0, 'nothing happens before the deadline');
  assert.strictEqual(h.diags().length, 0);

  h.setClock(1000000 + h.api.ANSWER_DEADLINE_MS); // exactly at the deadline
  h.api.checkDeadlines();
  const warnings = h.toastsOfType('warning');
  assert.strictEqual(warnings.length, 1, 'exactly one warning toast');
  assert.strictEqual(warnings[0].opts.key, 'create-pending:id-dl', 'the "Starting…" toast key');
  assert.strictEqual(warnings[0].opts.duration, h.api.TTL_MS, 'the entry keeps its 600 s window');
  assert.strictEqual(warnings[0].message,
    'No answer yet for demo app on laptop-a — it may not have been sent. Check Sessions before starting it again.');

  const diags = h.diags();
  assert.strictEqual(diags.length, 1, 'exactly one diag');
  assert.strictEqual(diags[0].id, 'id-dl');
  assert.strictEqual(diags[0].details.outcome, 'unanswered');
  assert.strictEqual(diags[0].details.machine, 'laptop-a-1');
  assert.strictEqual(diags[0].details.clickToSettledMs, 30000);

  h.api.checkDeadlines();
  h.api.checkDeadlines();
  assert.strictEqual(h.toastsOfType('warning').length, 1, 'the entry is kept, never re-warned');
  assert.strictEqual(h.diags().length, 1, 'one diag per entry, ever');
});

test('a local create names no machine in the warning text', () => {
  const h = loadPendingCreate();
  h.api.begin({ id: 'id-loc', machine: '', machineName: 'This Mac', label: 'demo app', activeTabAtClick: null });
  h.advance(h.api.ANSWER_DEADLINE_MS);
  h.api.checkDeadlines();
  const warnings = h.toastsOfType('warning');
  assert.strictEqual(warnings.length, 1);
  assert.strictEqual(warnings[0].message,
    'No answer yet for demo app — it may not have been sent. Check Sessions before starting it again.');
});

// A late answer still wins; a late error still clears.
test('an unanswered entry still settles from a late created, and a late error drops it', () => {
  const h = loadPendingCreate();
  h.state.activeTab = 'tab-a';

  h.api.begin({ id: 'id-late', machine: 'laptop-a-1', machineName: 'laptop-a', label: 'demo app', activeTabAtClick: 'tab-a' });
  h.advance(h.api.ANSWER_DEADLINE_MS);
  h.api.checkDeadlines();
  assert.strictEqual(h.api.settleCreated({ id: 'id-late' }), true, 'the late created is the answer to this click');
  assert.ok(h.calls.clears.includes('create-pending:id-late'), 'the warning toast is cleared');
  assert.strictEqual(h.api.settleCreated({ id: 'id-late' }), false, 'and the entry is gone');

  h.api.begin({ id: 'id-proto', machine: 'laptop-a-1', machineName: 'laptop-a', label: 'demo app', activeTabAtClick: 'tab-a' });
  h.advance(h.api.ANSWER_DEADLINE_MS);
  h.api.checkDeadlines();
  h.api.adoptFromList([{ id: 'id-proto' }]);
  assert.deepStrictEqual(h.calls.activations, [], 'an unanswered entry is not adoptable from a list');
  assert.strictEqual(h.api.settleError({ id: 'id-proto', code: 'terminal_protocol_incompatible', message: 'reload' }),
    false, 'the caller keeps its own Machine error toast');
  assert.ok(h.calls.clears.includes('create-pending:id-proto'));
  assert.strictEqual(h.api.settleCreated({ id: 'id-proto' }), false, 'the entry is dropped');

  assert.deepStrictEqual(h.diags().map((d) => d.details.outcome), ['unanswered', 'created', 'unanswered', 'failed']);
});

test('an unanswered entry is orphaned by an id-less machine error like a pending one', () => {
  const h = loadPendingCreate();
  h.state.activeTab = 'tab-a';
  h.api.begin({ id: 'id-u1', machine: 'm1', machineName: 'Box One', label: 'one', activeTabAtClick: 'tab-a' });
  h.advance(h.api.ANSWER_DEADLINE_MS);
  h.api.checkDeadlines();

  // The OLD hub's phase-A timeout: id-less, but it names the machine.
  assert.strictEqual(h.api.settleError({ code: 'machine_unreachable', machine: 'm1', message: 'timeout' }), false);
  h.api.adoptFromList([{ id: 'id-u1' }]);
  assert.deepStrictEqual(h.calls.activations, ['id-u1'], 'the row that appeared is this click');
  assert.deepStrictEqual(h.diags().map((d) => d.details.outcome), ['unanswered', 'adopted']);
});

// An entry that got its answer is not a no-answer entry.
test('an accepted entry keeps the 600 s TTL and is untouched by the deadline', () => {
  const h = loadPendingCreate();
  h.api.begin({ id: 'id-acc', machine: 'laptop-a-1', machineName: 'laptop-a', label: 'tests', activeTabAtClick: null });
  h.advance(25000); // the hub answered inside the window
  assert.strictEqual(h.api.accepted({ id: 'id-acc', load1: 1.5, cores: 8 }), true);

  h.advance(5000); // click + 30 s exactly
  h.api.checkDeadlines();
  assert.strictEqual(h.toastsOfType('warning').length, 0, 'an accepted entry is not warned about');
  assert.strictEqual(h.diags().length, 0, 'and nothing settles it');
  assert.strictEqual(h.api.settleCreated({ id: 'id-acc' }), true, 'its own answer still wins');
  assert.deepStrictEqual(h.diags().map((d) => d.details.outcome), ['created']);
  assert.strictEqual(h.diags()[0].details.clickToAcceptedMs, 25000, 'the acceptance time is unchanged');
});

// ── one single-shot timer per begin(), never an interval.
test('begin arms exactly one deadline timer per create, at ANSWER_DEADLINE_MS', () => {
  const h = loadPendingCreate({ timers: true });
  h.api.begin({ id: 'id-t1', machine: '', machineName: 'This Mac', label: 'tests', activeTabAtClick: null });
  h.api.begin({ id: 'id-t2', machine: 'laptop-a-1', machineName: 'laptop-a', label: 'tests', activeTabAtClick: null });
  assert.deepStrictEqual(h.timers.map((t) => t.ms), [30000, 30000], 'one timer per begin()');

  h.setClock(1000000 + h.api.ANSWER_DEADLINE_MS);
  h.timers.forEach((t) => t.fn()); // a timer that fires late is still correct: it re-reads the clock
  assert.strictEqual(h.toastsOfType('warning').length, 2);
  assert.deepStrictEqual(h.diags().map((d) => d.details.outcome), ['unanswered', 'unanswered']);
});

test('begin tolerates a sandbox with no setTimeout at all', () => {
  const h = loadPendingCreate(); // no setTimeout in this context, exactly a bare vm
  assert.strictEqual(h.timers.length, 0);
  assert.doesNotThrow(() => h.api.begin({ id: 'id-t3', machine: '', machineName: 'This Mac', label: 'tests', activeTabAtClick: null }));
  h.advance(h.api.ANSWER_DEADLINE_MS);
  assert.doesNotThrow(() => h.api.checkDeadlines(), 'the deadline stays callable by hand');
  assert.strictEqual(h.toastsOfType('warning').length, 1);
});

// ── the caller checks send().
// A tab mid-reconnect had its create refused by send() when the worktree job
// finished first, so it was lost. A refused frame never left the page, so it
// is held and sent — same id — right after the next socket's client-info.
test('a create refused by send() (socket not open) is held, then sent with the same id after reconnect', async () => {
  const flow = loadCreateFlow({ sendResult: false });
  const pc = flow.context.PendingCreate;
  let clock = 1000000;
  pc._now = () => clock;
  flow.context.createSession();
  for (let i = 0; i < 4 && flow.sent.length === 0; i += 1) await flush();

  assert.strictEqual(flow.sent.length, 1, 'the frame was handed to send(), which refused it');
  const frame = flow.sent[0];
  assert.strictEqual(frame.type, 'create');
  assert.match(String(frame.id || ''), UUID_RE);
  assert.strictEqual(flow.toasts.filter((t) => t.opts.type === 'error').length, 0, 'no error while reconnecting');
  const held = flow.toasts.filter((t) => /^Reconnecting to CTM/.test(t.message));
  assert.strictEqual(held.length, 1);
  assert.strictEqual(held[0].opts.key, 'create-pending:' + frame.id);

  const socketFrames = [];
  clock += 5000;
  assert.strictEqual(pc.flushUnsent({ send: (raw) => socketFrames.push(JSON.parse(raw)) }), 1);
  assert.strictEqual(socketFrames.length, 1, 'sent exactly once on the new socket');
  assert.deepStrictEqual(socketFrames[0], JSON.parse(JSON.stringify(frame)), 'the identical frame, same id');
  assert.strictEqual(pc.flushUnsent({ send: (raw) => socketFrames.push(JSON.parse(raw)) }), 0, 'never sent twice');

  clock += 29999; // the answer deadline restarted at the real send
  pc.checkDeadlines();
  assert.strictEqual(flow.toasts.filter((t) => t.opts.type === 'warning').length, 0);
  assert.strictEqual(pc.settleCreated({ id: frame.id }), true, 'the box answer still settles it');
});

test('a held create with no reconnect within the deadline is dropped with the not-connected error', async () => {
  const flow = loadCreateFlow({ sendResult: false });
  const pc = flow.context.PendingCreate;
  let clock = 1000000;
  pc._now = () => clock;
  flow.context.createSession();
  for (let i = 0; i < 4 && flow.sent.length === 0; i += 1) await flush();
  const id = flow.sent[0].id;

  clock += pc.ANSWER_DEADLINE_MS;
  pc.checkDeadlines();
  const errors = flow.toasts.filter((t) => t.opts.type === 'error');
  assert.strictEqual(errors.length, 1);
  assert.strictEqual(errors[0].message, 'Not connected to CTM — tests was not started. Try again.');
  const late = [];
  assert.strictEqual(pc.flushUnsent({ send: (raw) => late.push(raw) }), 0, 'a dropped create never starts late');
  assert.strictEqual(late.length, 0);
  assert.strictEqual(pc.settleCreated({ id: id }), false);
});

test('a create whose send() succeeded is left pending', async () => {
  const flow = loadCreateFlow({ sendResult: true });
  flow.context.createSession();
  for (let i = 0; i < 4 && flow.sent.length === 0; i += 1) await flush();

  assert.strictEqual(flow.toasts.filter((t) => t.opts.type === 'error').length, 0, 'no not-sent toast');
  assert.strictEqual(flow.context.PendingCreate.settleCreated({ id: flow.sent[0].id }), true, 'still pending');
});

// ── a resolved worktree name conflict warns and still starts the session.
test('a suffixed worktree warns instead of claiming success, and the session still launches', async () => {
  const flow = loadCreateFlow({
    worktree: true, sendResult: true,
    worktreeResult: { path: '/tmp/project-wt', branch: 'oss-2', requestedName: 'oss', suffixed: true },
  });
  flow.context.createSession();
  for (let i = 0; i < 4 && flow.sent.length === 0; i += 1) await flush();

  const suffixed = flow.toasts.filter((t) => /was already in use/.test(t.message));
  assert.strictEqual(suffixed.length, 1, 'the suffix is reported');
  assert.strictEqual(suffixed[0].opts.type, 'warning', 'a name conflict is a warning, never an error');
  assert.strictEqual(suffixed[0].message, 'Created worktree: oss-2 ("oss" was already in use)');
  assert.strictEqual(flow.sent.length, 1, 'the session still launches');
});

test('an unsuffixed worktree keeps its success toast', async () => {
  const flow = loadCreateFlow({ worktree: true, sendResult: true });
  flow.context.createSession();
  for (let i = 0; i < 4 && flow.sent.length === 0; i += 1) await flush();

  const created = flow.toasts.filter((t) => /^Created worktree:/.test(t.message));
  assert.strictEqual(created.length, 1);
  assert.strictEqual(created[0].opts.type, 'success');
});

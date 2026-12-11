'use strict';

// The owner sees
// what a delegated worker cost, as a `$x.xx` chip on the worker's sidebar row. Three seams:
//   - taskSpend (lib/session-create/worker-task-spend.js, re-used by worker-ledger.js),
//   - the payload cold read loadWorkerColdMarkers (lib/session-create/worker-observability.js),
//   - the row renderer _workerRowHtml (public/index.html) and the payload field it reads
//     (server/parts/44-session-payload.js).
// Pure unit test: no DB, no server, no fixtures beyond plain objects and the extracted function
// source (the same sliced-vm idiom as tests/program-groups.test.js).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource } = require('./helpers/source-slice');

const { taskSpend } = require('../lib/session-create/worker-task-spend');
const { loadWorkerColdMarkers } = require('../lib/session-create/worker-observability');

// The row indent is capped with the tree module's
// own constant. The page loads public/js/core/active-session-tree.js as a plain script, so the
// served source is the dual-runtime module itself -- bind the REAL exported value here rather than
// re-declaring the number, so this fixture cannot drift from the renderer it exercises.
const { ACTIVE_TREE_MAX_INDENT_DEPTH } = require('../public/js/core/active-session-tree.js');
// The page also takes the model chip's attributes from worker-tree.js; the sandbox declares
// that binding from the REAL export, as it does ACTIVE_TREE_MAX_INDENT_DEPTH.
const { routedWorkerModelChipAttrs } = require('../public/js/core/worker-tree.js');

const INDEX_HTML_PATH = path.join(__dirname, '..', 'public', 'index.html');
const INDEX_HTML = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
const SESSION_PAYLOAD_PATH = path.join(__dirname, '..', 'server', 'parts', '44-session-payload.js');

const EPSILON = 1e-9;
const closeEnough = (actual, expected) => typeof actual === 'number' && Math.abs(actual - expected) < EPSILON;

// ---- Part 1: taskSpend is exported, and sums carry-in + this generation's snapshot ------

test('taskSpend is exported and sums the carry-in spend and this generation\'s snapshot', () => {
  assert.strictEqual(typeof taskSpend, 'function', 'worker-task-spend must export taskSpend');
  const runtime = {
    taskCarry: { spendUsd: 2.0, pricedRequests: 600, unpricedRequests: 0 },
    requestBudget: { spend: { usd: 0.48, pricedRequests: 89, unpricedRequests: 0 } },
  };
  const spend = taskSpend(runtime, true);
  assert.ok(closeEnough(spend.usd, 2.48), `expected ~2.48, got ${spend && spend.usd}`);
});

test('taskSpend on a proxyless worker still reads the CLI-reported cost (unchanged behaviour)', () => {
  const proxyless = taskSpend({ cliReportedCostUsd: 1.23 }, false);
  assert.ok(closeEnough(proxyless.usd, 1.23), `expected ~1.23, got ${proxyless && proxyless.usd}`);
  assert.strictEqual(proxyless.pricing_basis, 'cli_reported');
  assert.strictEqual(taskSpend({}, true).usd, null, 'a proxied runtime with no spend stays null');
});

// ---- Part 2: loadWorkerColdMarkers sets session._workerSpendUsd from the same row --------

function fakeDb(rows) {
  return {
    getWorkerSession: (id) => (rows && Object.prototype.hasOwnProperty.call(rows, id) ? rows[id] : null),
  };
}

const PROXIED_RUNTIME_JSON = JSON.stringify({
  taskCarry: { spendUsd: 2.0, pricedRequests: 600, unpricedRequests: 0 },
  requestBudget: { spend: { usd: 0.48, pricedRequests: 89, unpricedRequests: 0 } },
});

test('a parseable runtime_json sets _workerSpendUsd from the task spend and keeps the failure', () => {
  const session = { id: 'w1' };
  loadWorkerColdMarkers(session, fakeDb({ w1: { runtime_json: PROXIED_RUNTIME_JSON, failure_json: null, terminal_at: '' } }));
  assert.ok(closeEnough(session._workerSpendUsd, 2.48), `expected ~2.48, got ${session._workerSpendUsd}`);
  assert.strictEqual(session._workerFailure, null);
});

test('a malformed runtime_json leaves the spend null and never clears the failure', () => {
  const failure = { code: 'worker_exit_1', class: 'terminal', message: 'exited 1' };
  const session = { id: 'w2' };
  loadWorkerColdMarkers(session, fakeDb({ w2: { runtime_json: '{bad', failure_json: JSON.stringify(failure) } }));
  assert.strictEqual(session._workerSpendUsd, null);
  assert.deepStrictEqual(session._workerFailure, failure);
});

test('no worker row (or no runtime_json) leaves both markers null', () => {
  const missing = { id: 'w3' };
  loadWorkerColdMarkers(missing, fakeDb({}));
  assert.strictEqual(missing._workerFailure, null);
  assert.strictEqual(missing._workerSpendUsd, null);

  const noRuntime = { id: 'w4' };
  loadWorkerColdMarkers(noRuntime, fakeDb({ w4: { failure_json: null, terminal_at: '' } }));
  assert.strictEqual(noRuntime._workerSpendUsd, null);
});

test('a stale _workerSpendUsd is reset before the cold read', () => {
  const session = { id: 'w5', _workerSpendUsd: 9.99 };
  loadWorkerColdMarkers(session, fakeDb({}));
  assert.strictEqual(session._workerSpendUsd, null);
});

test('a proxyless runtime_json reads its CLI-reported cost', () => {
  const session = { id: 'w6' };
  loadWorkerColdMarkers(session, fakeDb({ w6: { runtime_json: JSON.stringify({ cliReportedCostUsd: 0.75 }), failure_json: null } }));
  assert.ok(closeEnough(session._workerSpendUsd, 0.75), `expected ~0.75, got ${session._workerSpendUsd}`);
});

// ---- _workerRowHtml renders the chip ------------------------------------------------------

function realEscHtml(value) {
  const s = typeof value === 'string' ? value : value == null ? '' : String(value);
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function renderWorkerRow(s) {
  const src = extractFunctionSource(INDEX_HTML, '_workerRowHtml', { kind: 'function', sourcePath: INDEX_HTML_PATH }).text;
  // `_workerRowHtml` reads `ACTIVE_TREE_MAX_INDENT_DEPTH` from the PAGE's scope (public/index.html),
  // and the page gets the binding from the module that owns it. The sliced function source carries no
  // such binding, so the sandbox declares it from that module's REAL export (`ACTIVE_TREE_MAX_INDENT_DEPTH`
  // imported above) -- the same value the page loads, never a copied literal that could drift from the
  // renderer it exercises.
  const sandbox = {
    ACTIVE_TREE_MAX_INDENT_DEPTH,
    routedWorkerModelChipAttrs,
    state: { activeTab: null },
    // Minimal stubs for the neighbours _workerRowHtml calls; the render under test is the
    // chip interpolation, not any of these.
    _clientAgentTypeForSession: () => 'claude',
    activeSessionDisplayLabel: () => '<img src=x onerror=alert(1)>',
    getSessionStatus: () => ({ text: 'running', cls: 'running', memdaQuiet: false, stalled: false, title: '' }),
    statusTagClasses: () => 'status-tag running',
    escHtml: realEscHtml,
    providerIconSvg: () => '<svg></svg>',
  };
  vm.createContext(sandbox);
  vm.runInContext(`${src}\n;globalThis.__workerRow = _workerRowHtml;`, sandbox);
  return sandbox.__workerRow('id1', s, null, false);
}

test('a finite worker_spend_usd renders the $x.xx chip after the model chip', () => {
  const html = renderWorkerRow({ id: 'w1', meta: { model_selected: 'sonnet', worker_spend_usd: 2.48 } });
  assert.match(html, /<span class="model-chip worker-cost" title="Spent so far">\$2\.48<\/span>/);
  assert.ok(html.indexOf('class="model-chip"') < html.indexOf('worker-cost'), 'the spend chip must follow the model chip');
});

test('null / missing / non-finite / non-number leaves no chip at all', () => {
  const metas = [{ worker_spend_usd: null }, {}, { worker_spend_usd: Number.NaN }, { worker_spend_usd: '2.48' }, { worker_spend_usd: Infinity }];
  for (const meta of metas) {
    const html = renderWorkerRow({ id: 'w', meta });
    assert.ok(!html.includes('worker-cost'), `expected no spend chip for ${JSON.stringify(meta)}`);
  }
  assert.ok(!renderWorkerRow({ id: 'w' }).includes('worker-cost'), 'a session without meta must not throw or render a chip');
});

test('the chip text is HTML-escaped (and the row still escapes hostile labels)', () => {
  // The chip text is `'$' + spendUsd.toFixed(2)` -- always `$<digits>.<digits>`, so it can never
  // carry a metacharacter; the escHtml wrapper is pinned in source so a future edit cannot drop it.
  const src = extractFunctionSource(INDEX_HTML, '_workerRowHtml', { kind: 'function', sourcePath: INDEX_HTML_PATH }).text;
  assert.match(src, /\$\{escHtml\('\$' \+ spendUsd\.toFixed\(2\)\)\}/);
  // The sandbox uses the REAL escHtml, so a hostile label proves escaping is wired through.
  const html = renderWorkerRow({ id: 'w', meta: { worker_spend_usd: 2.48 } });
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'), 'label must be escaped');
  assert.ok(!html.includes('<img src=x onerror=alert(1)>'), 'no raw label markup');
});

// ---- The session payload carries worker_spend_usd for workers only -------------------------

test('the payload emits worker_spend_usd behind the worker-only guard', () => {
  const src = fs.readFileSync(SESSION_PAYLOAD_PATH, 'utf8');
  assert.match(src, /worker_spend_usd:\s*s\.agentRole === 'worker' && typeof s\._workerSpendUsd === 'number' \? s\._workerSpendUsd : null,/);
  const coldSrc = fs.readFileSync(require.resolve('../lib/session-create/worker-observability.js'), 'utf8');
  assert.match(coldSrc, /session\._workerSpendUsd = null;/, 'the cold read resets the cached spend before reading');
});

// =================================================================================================
// The honest fold count, the per-status chip map, and the × on every native subagent row. The
// module is loaded as the served source (public/js/core/worker-tree.js) -- the same dual-runtime
// export the desktop sidebar and the phone home list both call, so this fixture cannot drift.
// =================================================================================================

const workerTree = require('../public/js/core/worker-tree.js');
const wtEsc = realEscHtml;
const nativeHelpers = {
  escHtml: wtEsc,
  providerIconSvg: () => '<svg></svg>',
  statusTagClasses: (st) => 'status-tag ' + st.cls,
  isNativeActive: () => false,
  leadDepth: 0,
};
const phoneNativeHelpers = { esc: wtEsc, modelDisplayLabel: (v) => String(v == null ? '' : v) };
const nativeItem = (over) => Object.assign({ key: 'claude:a', id: 'a', provider: 'claude', kind: 'task', label: 'helper', status: 'running' }, over || {});
const nativeRow = (over, pick) => workerTree.nativeSubagentRows('lead', { items: [nativeItem(over)], pick })[0];

// ---- The fold reads the honest counts ---------------------------------------------------

test('26 finished native rows fold to "26 subagents · done"', () => {
  const items = Array.from({ length: 26 }, (_, i) => nativeItem({ key: `claude:${i}`, id: `s${i}`, status: 'done' }));
  const rows = workerTree.nativeSubagentRows('lead', { items });
  assert.equal(rows.length, 26);
  assert.equal(workerTree.workerGroupLabel(rows), '26 subagents · done');
  assert.equal(workerTree.splitFoldedKids(rows).folded.length, 26, 'all 26 fold behind the done toggle');
  assert.equal(workerTree.splitFoldedKids(rows).shown.length, 0);
});

test('1 running + 2 quiet + 3 done reads "1 working · 2 quiet · 3 done"', () => {
  const items = [
    nativeItem({ key: 'claude:r', status: 'running' }),
    nativeItem({ key: 'claude:q1', status: 'quiet' }),
    nativeItem({ key: 'claude:q2', status: 'quiet' }),
    nativeItem({ key: 'claude:d1', status: 'done' }),
    nativeItem({ key: 'claude:d2', status: 'done' }),
    nativeItem({ key: 'claude:d3', status: 'done' }),
  ];
  const rows = workerTree.nativeSubagentRows('lead', { items });
  assert.equal(workerTree.workerGroupLabel(rows), '6 subagents · 1 working · 2 quiet · 3 done');
  assert.equal(workerTree.workerAggregateLabel(rows), '1 working · 2 quiet · 3 done');
  // Only `running` is working -- a quiet row is non-terminal but NOT working.
  assert.equal(rows.filter((r) => !r.terminal && !r.idle).length, 1, 'exactly one working row');
});

test('a CTM worker whose turn ended still counts as idle, never quiet', () => {
  const idleWorker = { terminal: false, idle: true };
  assert.equal(workerTree.workerAggregateLabel([idleWorker]), '1 idle');
  assert.equal(workerTree.workerAggregateLabel([idleWorker, { terminal: true }]), '1 idle · 1 done');
});

// ---- The row flags ---------------------------------------------------------------------

test('terminal/idle/failed follow the rules; unknown stays NON-terminal', () => {
  const expect = {
    running: [false, false, false],
    quiet: [false, true, false],
    unknown: [false, false, false],
    done: [true, false, false],
    stale: [true, false, false],
    stopped: [true, false, false],
    failed: [true, false, true],
    interrupted: [true, false, false],
  };
  for (const [status, [terminal, idle, failed]] of Object.entries(expect)) {
    const row = nativeRow({ status });
    assert.deepEqual([row.terminal, row.idle, row.failed], [terminal, idle, failed], `status=${status}`);
  }
});

test('nativeSubagentStatus maps quiet/stale/stopped-lead_ended to the chips', () => {
  assert.deepEqual(workerTree.nativeSubagentStatus('quiet'), { cls: 'idle', text: 'Quiet' });
  assert.deepEqual(workerTree.nativeSubagentStatus('stale'), { cls: 'exited', text: 'Ended' });
  assert.deepEqual(workerTree.nativeSubagentStatus('stopped'), { cls: 'exited', text: 'Stopped' });
  assert.deepEqual(workerTree.nativeSubagentStatus('stopped', 'lead_ended'), { cls: 'exited', text: 'Ended' });
  assert.deepEqual(workerTree.nativeSubagentStatus('running'), { cls: 'running', text: 'Running' });
  assert.deepEqual(workerTree.nativeSubagentStatus('nonsense'), { cls: 'idle', text: 'Unknown', unknown: true });
});

// ---- × on every native row --------------------------------------------------------------

test('× is present on EVERY native row and data-native-live only on a running one', () => {
  for (const status of ['running', 'quiet', 'unknown', 'done', 'stale', 'stopped', 'failed', 'interrupted']) {
    const row = nativeRow({ key: `claude:${status}`, label: status, status, lastActivityMs: 1_700_000_000_000 });
    const html = workerTree.nativeSubagentRowHtml(row, nativeHelpers);
    assert.match(html, new RegExp(`data-native-hide="lead\\|claude:${status}"`), `status=${status}: the × carries the lead|key`);
    assert.match(html, new RegExp(`aria-label="Hide ${status}"`), `status=${status}: the × names the row`);
    assert.equal(html.includes('data-native-live="1"'), status === 'running', `status=${status}: live only when running`);
    assert.match(html, /data-native-last-activity-ms="1700000000000"/, `status=${status}: the last-activity stamp rides the ×`);
  }
});

test('phone: the home native row also carries the ×, with the same attributes', () => {
  for (const status of ['running', 'quiet', 'done', 'unknown']) {
    const html = workerTree.homeNativeSubagentRowHtml(nativeRow({ key: `claude:${status}`, label: status, status }), phoneNativeHelpers);
    assert.match(html, new RegExp(`data-native-hide="lead\\|claude:${status}"`), `status=${status}: the × carries the lead|key`);
    assert.match(html, new RegExp(`aria-label="Hide ${status}"`), `status=${status}: the × names the row`);
    assert.equal(html.includes('data-native-live="1"'), status === 'running', `status=${status}: live only when running`);
  }
});

test('the × attributes are escaped, so a hostile label cannot break out of the attribute', () => {
  const html = workerTree.nativeSubagentRowHtml(nativeRow({ label: 'x" onmouseover="boom()', status: 'done' }), nativeHelpers);
  assert.ok(!html.includes('onmouseover="boom()"'), 'the raw attribute break never survives');
  assert.ok(html.includes('aria-label="Hide x&quot; onmouseover=&quot;boom()"'), html);
});

// ---- The group Clear covers exactly what a clear HIDES -----------------------------------
// Lead ruling: count/gate on `kid.terminal || (kid.agentRole === 'native' && kid.idle)`.
// An idle CTM worker is NOT counted -- workers/retire refuses it (`reason: 'live'`) and
// hideTerminalWorkersOfLead skips a row with no terminal_at, so counting it would make the label lie.

test('desktop: Clear counts a terminal row or a quiet native row, never an idle CTM worker', () => {
  const h = { escHtml: wtEsc, jsArg: (v) => String(v || ''), workerGroupLabel: workerTree.workerGroupLabel, depth: 0 };
  // two terminal workers + one non-terminal idle CTM worker => the idle one is not hidden, so Clear 2
  const kids = [{ terminal: true }, { terminal: true }, { terminal: false, idle: true, agentRole: 'worker' }];
  const html = workerTree.workerParentToggleHtml('lead', kids, undefined, true, h);
  assert.match(html, /class="worker-clear"/);
  assert.match(html, /Clear 2 finished/);
  // a quiet native row IS hidden by the group cutoff, and "finished" would be false for it => "Clear 1"
  const quiet = workerTree.nativeSubagentRows('lead', { items: [nativeItem({ key: 'claude:q', status: 'quiet' })] });
  assert.match(workerTree.workerParentToggleHtml('lead', quiet, undefined, true, h), /Clear 1</);
  assert.doesNotMatch(workerTree.workerParentToggleHtml('lead', quiet, undefined, true, h), /Clear 1 finished/);
  // every kid working (or an idle CTM worker only) => no Clear at all
  assert.ok(!workerTree.workerParentToggleHtml('lead', [{ terminal: false }, { terminal: false }], undefined, true, h).includes('worker-clear'));
  assert.ok(!workerTree.workerParentToggleHtml('lead', [{ terminal: false, idle: true, agentRole: 'worker' }], undefined, true, h).includes('worker-clear'));
});

test('desktop: an idle CTM worker beside a done native row reads "Clear 1 finished"', () => {
  const h = { escHtml: wtEsc, jsArg: (v) => String(v || ''), workerGroupLabel: workerTree.workerGroupLabel, depth: 0 };
  const doneNative = workerTree.nativeSubagentRows('lead', { items: [nativeItem({ key: 'claude:d', status: 'done' })] });
  const kids = [...doneNative, { terminal: false, idle: true, agentRole: 'worker', id: 'ctm-idle' }];
  const html = workerTree.workerParentToggleHtml('lead', kids, undefined, true, h);
  assert.match(html, /Clear 1 finished/);
  // the done native row is terminal, so "finished" survives even beside the quiet case
  const mixed = [...workerTree.nativeSubagentRows('lead', { items: [nativeItem({ key: 'claude:q', status: 'quiet' })] }), ...doneNative];
  assert.match(workerTree.workerParentToggleHtml('lead', mixed, undefined, true, h), />Clear 2<\/button>/);
});

test('phone: the home toggle counts exactly what a clear hides (lead + leadless target)', () => {
  const h = { esc: wtEsc, workerGroupLabel: workerTree.workerGroupLabel, leadlessKey: workerTree.WORKER_LEADLESS_KEY };
  // one terminal worker + one idle CTM worker: retire hides only the terminal one
  const kids = [{ id: 'w1', terminal: true }, { id: 'w2', terminal: false, idle: true, agentRole: 'worker' }];
  const leadHtml = workerTree.homeWorkerToggleHtml('lead', kids, undefined, true, h);
  assert.match(leadHtml, /data-retire-lead="lead"/);
  assert.match(leadHtml, /Clear 1 finished/);
  const leadless = workerTree.homeWorkerToggleHtml(workerTree.WORKER_LEADLESS_KEY, kids, workerTree.WORKER_LEADLESS_TITLE, true, h);
  assert.match(leadless, /data-retire-ids="w1"/);
  assert.match(leadless, /Clear 1 finished/);
  // an idle CTM worker alone is never offered
  assert.ok(!workerTree.homeWorkerToggleHtml('lead', [{ id: 'w', terminal: false, idle: true, agentRole: 'worker' }], undefined, true, h).includes('home-worker-clear'));
  assert.ok(!workerTree.homeWorkerToggleHtml('lead', [{ id: 'w', terminal: false }], undefined, true, h).includes('home-worker-clear'));
});

test('phone: a quiet native row alone reads "Clear 1" (the count stands without "finished")', () => {
  const h = { esc: wtEsc, workerGroupLabel: workerTree.workerGroupLabel, leadlessKey: workerTree.WORKER_LEADLESS_KEY };
  const quiet = workerTree.nativeSubagentRows('lead', { items: [nativeItem({ key: 'claude:q', status: 'quiet' })] });
  const html = workerTree.homeWorkerToggleHtml('lead', quiet, undefined, true, h);
  assert.match(html, />Clear 1<\/button>/);
  assert.doesNotMatch(html, /finished/);
  assert.match(html, /aria-label="Clear 1"/);
  // beside a terminal row the count is 2 and "finished" is gone for the whole label
  const mixed = [...quiet, { id: 'w1', terminal: true }];
  const mixedHtml = workerTree.homeWorkerToggleHtml('lead', mixed, undefined, true, h);
  assert.match(mixedHtml, />Clear 2<\/button>/);
  assert.doesNotMatch(mixedHtml, /finished/);
});

// ---------------------------------------------------------------------------------------------
// Folded in to keep the test-file count under its ceiling; block-scoped so its names stay its own.
{

// One request, one toast, plain words.
//
// The pure client logic lives in public/js/core/worker-tree.js (dual browser/node), so this file
// loads it directly. It pins:
//   * a failed clear shows the server's `message`; without one it shows the fixed plain-words
//     sentence. A status code never appears.
//   * a second call for the same key while one is in flight sends nothing, and the lead's
//     "Clear N finished" link renders "Clearing…" while the request is pending.
//   * two failures for the same key fold into ONE keyed toast (public/js/core/02-toast.js).
//
// Tier: UNIT, pure — no DB, no server boot, no port, no browser.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const tree = require('../public/js/core/worker-tree');

const STATUS_LIKE = /\(\d{3}\)|\b5\d\d\b/;
const DEMOTED_BODY = {
  ok: false,
  code: 'machine_origin_demoted',
  error: 'Machine Laptop A is unreachable',
  machineName: 'Laptop A',
  message: "Laptop A isn't taking a direct connection from this machine right now. Nothing was cleared. Try again in a minute; if it keeps failing, check that Laptop A is awake and on the network.",
};

// ---------------------------------------------------------------------------------------------
// The clear key and the in-flight guard
// ---------------------------------------------------------------------------------------------

describe('workerClearRequestKey', () => {
  test('a { lead } body keys on the lead id; a { ids } body keys on the sorted ids', () => {
    assert.equal(tree.workerClearRequestKey({ lead: 'lead-x' }), 'lead-x');
    assert.equal(tree.workerClearRequestKey({ ids: ['b', 'a', 'c'] }), 'a,b,c');
    assert.equal(tree.workerClearRequestKey({ ids: ['b', 'a'] }), tree.workerClearRequestKey({ ids: ['a', 'b'] }), 'order is irrelevant');
    assert.equal(tree.workerClearRequestKey({}), '');
    assert.equal(tree.workerClearRequestKey(null), '');
  });
});

describe('one click = at most one in-flight request per key', () => {
  test('a second call for the same key while one is pending sends no request', async () => {
    const key = 'lead-inflight-' + Math.random();
    let sends = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const send = () => { sends += 1; return gate; };

    const first = tree.withWorkerClearGuard(key, send);
    assert.equal(tree.isWorkerClearPending(key), true, 'the first call claims the key');
    const second = await tree.withWorkerClearGuard(key, send); // a repeat click while pending
    assert.equal(second.pending, true, 'the repeat call is refused');
    assert.equal(sends, 1, 'only the first call sent a request');

    release('ok');
    const firstResult = await first;
    assert.equal(firstResult.pending, false);
    assert.equal(firstResult.result, 'ok');
    assert.equal(tree.isWorkerClearPending(key), false, 'the claim is released once the request settles');
    assert.equal(sends, 1, 'still exactly one request');
  });

  test('different keys are independent', async () => {
    const a = 'lead-a-' + Math.random();
    const b = 'lead-b-' + Math.random();
    assert.equal(tree.beginWorkerClear(a), true);
    assert.equal(tree.beginWorkerClear(b), true, 'a different key is a different request');
    tree.endWorkerClear(a);
    tree.endWorkerClear(b);
  });

  test('an empty key is never guarded (nothing to fold on)', async () => {
    assert.equal(tree.beginWorkerClear(''), true);
    assert.equal(tree.beginWorkerClear(''), true);
    assert.equal(tree.isWorkerClearPending(''), false);
  });
});

// ---------------------------------------------------------------------------------------------
// The pending label and the rendered link
// ---------------------------------------------------------------------------------------------

describe('the lead link reads "Clearing…" while a request is pending', () => {
  const helpers = { escHtml: (v) => String(v == null ? '' : v), jsArg: (v) => String(v == null ? '' : v), depth: 0 };
  const kids = [{ id: 'w1', terminal: true, failed: false }, { id: 'w2', terminal: true, failed: false }];

  test('workerClearDisplayLabel flips between the count and "Clearing…"', () => {
    assert.equal(tree.workerClearDisplayLabel('Clear 2 finished', false), 'Clear 2 finished');
    assert.equal(tree.workerClearDisplayLabel('Clear 2 finished', true), 'Clearing…');
  });

  test('the toggle markup renders the pending state from the module store', () => {
    const key = 'lead-render-' + Math.random();
    const idle = tree.workerParentToggleHtml(key, kids, 'Lead', true, helpers);
    assert.match(idle, /data-worker-clear="[^"]*"/, 'the clear button carries its key');
    assert.match(idle, /Clear 2 finished/);
    assert.doesNotMatch(idle, /Clearing…/);

    tree.beginWorkerClear(key);
    try {
      const pending = tree.workerParentToggleHtml(key, kids, 'Lead', true, helpers);
      assert.match(pending, /Clearing…/, 'a re-render during the request keeps the pending label');
      assert.match(pending, /aria-busy="true"/);
      assert.match(pending, /is-clearing/);
    } finally {
      tree.endWorkerClear(key);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// The failure sentence
// ---------------------------------------------------------------------------------------------

describe('a failed clear shows plain words, never a status code', () => {
  test('the server message wins when present', () => {
    assert.equal(tree.workerClearFailureMessage(DEMOTED_BODY, tree.WORKER_CLEAR_FAILED), DEMOTED_BODY.message);
    assert.doesNotMatch(tree.workerClearFailureMessage(DEMOTED_BODY, tree.WORKER_CLEAR_FAILED), STATUS_LIKE);
  });

  test('a missing/blank/non-string message falls back to the fixed sentence', () => {
    assert.equal(tree.workerClearFailureMessage(null, tree.WORKER_CLEAR_FAILED), tree.WORKER_CLEAR_FAILED);
    assert.equal(tree.workerClearFailureMessage({}, tree.WORKER_CLEAR_FAILED), tree.WORKER_CLEAR_FAILED);
    assert.equal(tree.workerClearFailureMessage({ message: '   ' }, tree.WORKER_CLEAR_FAILED), tree.WORKER_CLEAR_FAILED);
    assert.equal(tree.workerClearFailureMessage({ message: 503 }, tree.WORKER_CLEAR_FAILED), tree.WORKER_CLEAR_FAILED);
  });

  test('every fixed fallback is plain words with no status code', () => {
    for (const fallback of [tree.WORKER_CLEAR_FAILED, tree.WORKER_CLEAR_DROPPED, tree.NATIVE_CLEAR_FAILED, tree.NATIVE_CLEAR_DROPPED]) {
      assert.equal(typeof fallback, 'string');
      assert.ok(fallback.trim().length > 0);
      assert.doesNotMatch(fallback, STATUS_LIKE, `no status code in: ${fallback}`);
    }
    assert.match(tree.WORKER_CLEAR_FAILED, /Nothing was cleared/);
    assert.match(tree.NATIVE_CLEAR_FAILED, /subagents/);
    assert.match(tree.WORKER_CLEAR_DROPPED, /connection to CTM dropped/);
  });
});

// ---------------------------------------------------------------------------------------------
// Two failures, one toast: the real toast() folds by key.
// ---------------------------------------------------------------------------------------------

class FakeElement {
  constructor(tag = 'div') {
    this.tagName = tag;
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.className = '';
    this.classList = { add() {}, remove() {}, toggle() {} };
    this.isConnected = false;
    this.hidden = false;
    this._selectors = new Map();
  }

  set innerHTML(value) {
    this._innerHTML = value;
    const body = new FakeElement();
    const message = new FakeElement();
    body.appendChild(message);
    this._selectors.set('.toast-body', body);
    this._selectors.set('.toast-msg', message);
    this._selectors.set('.toast-close', new FakeElement('button'));
    this._selectors.set('.toast-progress', new FakeElement());
    if (value.includes('toast-title')) this._selectors.set('.toast-title', new FakeElement());
  }

  appendChild(child) {
    child.parent = this;
    child.isConnected = true;
    this.children.push(child);
    if (child.className) this._selectors.set('.' + child.className, child);
    return child;
  }

  querySelector(selector) {
    const direct = this._selectors.get(selector);
    if (direct) return direct;
    for (const child of this._selectors.values()) {
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    for (const child of this.children) {
      const nested = child.querySelector(selector);
      if (nested) return nested;
    }
    return null;
  }

  querySelectorAll(selector) {
    if (selector === '.toast[data-toast-key]') return this.children.filter((child) => child.dataset.toastKey);
    return [];
  }

  addEventListener() {}
  setAttribute(name, value) { this[name] = value; }
  remove() {
    this.isConnected = false;
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
  }
}

function loadToastApi() {
  const toastContainer = new FakeElement();
  const context = {
    Map, Date, Array, Math, Number, Object, String, Boolean, JSON, Promise, Set,
    document: {
      createElement: (tag) => new FakeElement(tag),
      getElementById: (id) => (id === 'toast-container' ? toastContainer : null),
    },
    escHtml: (value) => String(value),
    requestOwnerFrame: (owner, slotKey, fn) => fn(),
    requestAnimationFrame: (fn) => { fn(); return 0; },
    setTimeout() { return 0; },
    clearTimeout() {},
  };
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'core', '02-toast.js'), 'utf8')
    + '\nthis.toast = toast;';
  vm.runInNewContext(source, context);
  return { context, toastContainer };
}

describe('two failures for the same lead fold into one toast', () => {
  test('the same worker-clear key yields one node with an ×2 count', () => {
    const { context, toastContainer } = loadToastApi();
    const key = 'lead-fold-' + Math.random();
    const toastKey = 'worker-clear:' + key;
    const message = tree.workerClearFailureMessage(DEMOTED_BODY, tree.WORKER_CLEAR_FAILED);

    const first = context.toast(message, { type: 'error', key: toastKey });
    const second = context.toast(message, { type: 'error', key: toastKey });

    assert.strictEqual(first, second, 'the repeat folds into the live node');
    assert.equal(toastContainer.children.length, 1, 'exactly one toast for two failures');
    assert.equal(second.querySelector('.toast-count').textContent, '×2');
  });

  test('different keys render separate toasts', () => {
    const { context, toastContainer } = loadToastApi();
    const one = 'worker-clear:lead-one-' + Math.random();
    const two = 'worker-clear:lead-two-' + Math.random();
    context.toast('one', { type: 'error', key: one });
    context.toast('two', { type: 'error', key: two });
    assert.equal(toastContainer.children.length, 2);
  });
});

// ---------------------------------------------------------------------------------------------
// The SHIPPED desktop wiring: index.html's own async `retireWorkers`, lifted with
// the repo's source-slice helper and run in a scope holding the worker-tree globals. This is the
// layer the pure-function tests above cannot reach — it pins that the click handler sends at most
// one request per key and shows the server's sentence, never a status code.
// ---------------------------------------------------------------------------------------------

const { extractFunctionSource } = require('./helpers/source-slice');
const INDEX_HTML = path.join(__dirname, '..', 'public', 'index.html');

function loadShippedDesktopRetireWorkers() {
  const source = fs.readFileSync(INDEX_HTML, 'utf8');
  const fetched = [];
  const toasts = [];
  const linkStates = [];
  const harness = { response: null };
  const context = {
    state: { token: 'tok' },
    fetch: (url, opts) => { fetched.push({ url, opts }); return harness.response; },
    toast: (message, opts) => { toasts.push({ message, opts }); return { message, opts }; },
    _setWorkerClearLink: (key, pending) => { linkStates.push({ key, pending }); },
    workerClearRequestKey: tree.workerClearRequestKey,
    beginWorkerClear: tree.beginWorkerClear,
    endWorkerClear: tree.endWorkerClear,
    workerClearFailureMessage: tree.workerClearFailureMessage,
    workerClearDisplayLabel: tree.workerClearDisplayLabel,
    WORKER_CLEAR_FAILED: tree.WORKER_CLEAR_FAILED,
    WORKER_CLEAR_DROPPED: tree.WORKER_CLEAR_DROPPED,
  };
  const body = extractFunctionSource(source, 'retireWorkers').text;
  assert.match(body, /async function retireWorkers/, 'the slicer lifted index.html\'s async handler');
  const fn = new Function('scope', `with (scope) { return (${body}); }`)(context);
  return { fn, fetched, toasts, linkStates, harness };
}

describe('the shipped desktop retireWorkers', () => {
  test('two clicks on one lead while the first request is pending send exactly one request', async () => {
    const h = loadShippedDesktopRetireWorkers();
    let release;
    h.harness.response = new Promise((resolve) => { release = resolve; });

    const first = h.fn({ lead: 'lead-wire-1' });
    const second = await h.fn({ lead: 'lead-wire-1' }); // the repeat click, while pending

    assert.equal(second, null, 'the repeat click returns without sending');
    assert.equal(h.fetched.length, 1, 'only one request went out');

    release({ ok: true, status: 200, json: async () => ({ ok: true }) });
    await first;
    assert.equal(h.fetched.length, 1, 'still exactly one request');
    assert.deepEqual(h.linkStates, [{ key: 'lead-wire-1', pending: true }, { key: 'lead-wire-1', pending: false }],
      'the link flips to "Clearing…" and back');
  });

  test('a 503 refusal shows the server message, keyed by the lead, with no status code', async () => {
    const h = loadShippedDesktopRetireWorkers();
    h.harness.response = Promise.resolve({ ok: false, status: 503, json: async () => DEMOTED_BODY });

    await h.fn({ lead: 'lead-wire-2' });

    assert.equal(h.toasts.length, 1, 'one toast');
    assert.equal(h.toasts[0].message, DEMOTED_BODY.message, 'the server sentence wins');
    assert.equal(h.toasts[0].opts.key, 'worker-clear:lead-wire-2', 'the toast folds by the lead key');
    assert.equal(h.toasts[0].opts.type, 'error');
    assert.doesNotMatch(h.toasts[0].message, STATUS_LIKE, 'no status code');
  });

  test('a body that is not JSON falls back to the fixed desktop sentence', async () => {
    const h = loadShippedDesktopRetireWorkers();
    h.harness.response = Promise.resolve({ ok: false, status: 503, json: async () => { throw new Error('not json'); } });

    await h.fn({ lead: 'lead-wire-3' });

    assert.equal(h.toasts[0].message, tree.WORKER_CLEAR_FAILED);
    assert.doesNotMatch(h.toasts[0].message, STATUS_LIKE);
  });

  test('a dropped connection shows the "connection to CTM dropped" sentence', async () => {
    const h = loadShippedDesktopRetireWorkers();
    h.harness.response = Promise.reject(new TypeError('Failed to fetch'));

    await h.fn({ lead: 'lead-wire-4' });

    assert.equal(h.toasts[0].message, tree.WORKER_CLEAR_DROPPED);
    assert.equal(h.toasts[0].opts.key, 'worker-clear:lead-wire-4');
  });

  test('the leadless group is guarded and flipped by its own button key, not by its ids', async () => {
    // The leadless group's button carries data-worker-clear="__leadless__"; keying the request by the
    // sorted ids would leave that button reading the count while the request runs.
    const h = loadShippedDesktopRetireWorkers();
    let release;
    h.harness.response = new Promise((resolve) => { release = resolve; });

    const first = h.fn({ ids: ['worker-b', 'worker-a'] }, tree.WORKER_LEADLESS_KEY);
    const second = await h.fn({ ids: ['worker-b', 'worker-a'] }, tree.WORKER_LEADLESS_KEY);
    assert.equal(second, null, 'the repeat click on the leadless group sends nothing');
    assert.equal(h.fetched.length, 1, 'one request');
    assert.deepEqual(JSON.parse(h.fetched[0].opts.body), { ids: ['worker-b', 'worker-a'] }, 'the body still names the ids');

    release({ ok: true, status: 200, json: async () => ({ ok: true }) });
    await first;
    assert.deepEqual(h.linkStates, [{ key: tree.WORKER_LEADLESS_KEY, pending: true }, { key: tree.WORKER_LEADLESS_KEY, pending: false }],
      'the leadless button flips to "Clearing…" and back');
  });

  test('clearFinishedWorkers passes the leadless key to retireWorkers', () => {
    const source = fs.readFileSync(INDEX_HTML, 'utf8');
    const body = extractFunctionSource(source, 'clearFinishedWorkers').text;
    assert.match(body, /retireWorkers\(\{ ids \}, WORKER_LEADLESS_KEY\)/);
  });

  test('index.html references the fallback constants as bare globals, never window.<CONST>', () => {
    // A top-level `const` in a classic script is a global LEXICAL binding, not a `window` property,
    // so `window.WORKER_CLEAR_FAILED` would be undefined in the browser. Pin the bare form.
    const source = fs.readFileSync(INDEX_HTML, 'utf8');
    assert.doesNotMatch(source, /window\.(WORKER_CLEAR_FAILED|WORKER_CLEAR_DROPPED|NATIVE_CLEAR_FAILED|NATIVE_CLEAR_DROPPED)\b/);
    assert.match(source, /toast\(workerClearFailureMessage\(refusal, WORKER_CLEAR_FAILED\)/);
  });
});
}

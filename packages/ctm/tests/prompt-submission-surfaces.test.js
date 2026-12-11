'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { webcrypto } = require('node:crypto');
const PromptOutbox = require('../public/js/prompt-outbox');
const PrivateStateScope = require('../public/js/private-state-scope');
const RootPrivateStateRuntime = require('../public/js/root-private-state-runtime');

const promptsHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'prompts.html'), 'utf8');
const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
// The per-record row renderer moved out of index.html (which is at its file-size
// ceiling) into public/js/prompt-submission-tray.js, leaving a thin delegating wrapper behind.
// The behaviour pins below therefore read the module, and the harness below proves the wrapper
// really hands the module the page's own tray/clearance/manager/recovery dependencies.
const PromptSubmissionTray = require('../public/js/prompt-submission-tray');
const promptSubmissionTraySource = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'js', 'prompt-submission-tray.js'), 'utf8',
);
// 'submit-prompt' moved out of server.js's switch into
// lib/ws/input.js (handleSubmitPrompt) -- the reason/status forwarding now lives there.
const wsInputSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'ws', 'input.js'), 'utf8');
const wireNameLint = require('../bin/submission-wire-name-lint');
const { createRootPromptFlow } = require('../lib/root-prompt-flow');

test('standalone Prompts new-session send honors the selected coding provider', () => {
  assert.match(promptsHtml, /id="prompt-new-session-provider"/);
  assert.match(promptsHtml, /<option value="claude"/);
  assert.match(promptsHtml, /<option value="codex"/);
  assert.match(promptsHtml, /cmd:\s*provider/);
});

test('standalone Prompts reconciles correlated input drops', () => {
  assert.match(promptsHtml, /case ['"]input-dropped['"]:\s*promptSubmitManager\.handleInputDropped\(msg\)/);
});

test('standalone Prompts exposes retry and dismiss actions for terminal failures', () => {
  assert.match(promptsHtml, /id="prompt-submission-tray"/);
  assert.match(promptsHtml, /promptSubmitManager\.retry\(record\.clientMessageId\)/);
  assert.match(promptsHtml, /promptSubmitManager\.dismiss\(record\.clientMessageId\)/);
});

test('both prompt surfaces use the shared inactivity budget and type classifier', () => {
  const promptClient = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'prompt-submission-client.js'), 'utf8');
  const rootRuntime = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'root-private-state-runtime.js'), 'utf8');
  for (const source of [indexHtml, promptsHtml]) {
    assert.match(source, /PromptSubmissionClient\.classifySessionType/);
    assert.doesNotMatch(source, /timeoutMs:\s*12000/);
  }
  assert.match(promptClient, /DEFAULT_INACTIVITY_MS\s*=\s*20000/);
  assert.match(rootRuntime, /timeoutMs:\s*win\.PromptSubmissionClient\.DEFAULT_INACTIVITY_MS/);
});

test('standalone Prompts buffers outbound frames across reconnect', () => {
  assert.match(promptsHtml, /pendingWsFrames/);
  assert.match(promptsHtml, /flushPendingWsFrames/);
});

// The standalone Prompts page must re-send every unsettled prompt when its socket
// reconnects, exactly like the main page. The pins below extract the two
// `ws.onopen` handlers from the real page sources, so removing either re-send fails here.
test('standalone Prompts re-sends unsettled prompts on reconnect, after flushing buffered frames', () => {
  // The Prompts page's handler is a single statement (prompts.html is at its file-size freeze);
  // pin the extracted statement's two calls AND their order.
  const onopenLine = promptsHtml.split('\n').find(line => line.includes('ws.onopen = '));
  assert.ok(onopenLine, 'prompts.html must bind ws.onopen');
  assert.match(onopenLine, /flushPendingWsFrames\(\)/, 'buffered frames are flushed first');
  assert.match(onopenLine, /promptSubmitManager\.retransmitUnsettled\('reconnect'\)/,
    'unsettled prompts are re-sent with reason reconnect');
  assert.ok(
    onopenLine.indexOf('flushPendingWsFrames()') < onopenLine.indexOf("retransmitUnsettled('reconnect')"),
    'the buffered-frame flush must run before the re-send',
  );

  // The main page's handler is a block; extract it up to its matching `};` and pin the same call.
  const blockStart = indexHtml.indexOf('ws.onopen = () => {');
  assert.notEqual(blockStart, -1, 'index.html must bind ws.onopen to a block handler');
  const blockEnd = indexHtml.indexOf('\n  };', blockStart);
  assert.notEqual(blockEnd, -1, 'the index.html ws.onopen block must close with `};`');
  const indexOnopenBlock = indexHtml.slice(blockStart, blockEnd);
  assert.match(indexOnopenBlock, /retransmitUnsettled\?\.\('reconnect'\)/,
    'index.html must keep its reconnect re-send');
});

test('submission wire identity aliases stay at the reviewed baseline', () => {
  const root = path.join(__dirname, '..');
  const result = wireNameLint.run(root, path.join(root, 'lint', 'submission-wire-name-baseline.json'));
  assert.equal(result.ok, true, result.output);
});

test('queue-panel keeps unresolved submissions in a non-resendable confirming state', () => {
  assert.match(indexHtml, /qpSetItemStatus\(item, 'confirming'\)/);
  assert.match(indexHtml, />confirming\.\.\.<\/span>/);
  assert.match(indexHtml, /clientMessageId:\s*submissionId/);
});

test('controlled WS auth/namespace reaches Root wrong_transport before any delivery authority is used', async () => {
  assert.match(wsInputSource, /async function handleSubmitPrompt\(ctx, msg\)/);
  const db = { prepare() { return {}; } };
  const dbPath = '/fixture/ws.db';
  const namespace = { instanceId: 'ws-fixture-instance', namespaceHash: 'c'.repeat(64) };
  const captured = { db, dbPath, instanceId: namespace.instanceId };
  const frames = [];
  let parentCalls = 0;
  let deliveries = 0;
  let submissionRecords = 0;
  const scope = {
    databaseHandle: db, dbPath, instanceId: namespace.instanceId,
    isCurrent: () => captured.db === db && captured.dbPath === dbPath
      && captured.instanceId === namespace.instanceId,
    parent: { execute: async () => { parentCalls++; throw new Error('wrong transport must stop before Root dispatch'); } },
    deliveryFor: () => null,
  };
  const rootFlow = createRootPromptFlow({
    commandRuntime: {
      captureRootPromptCoordinator: () => scope,
      freshRootPromptContext: async client => ({
        ok: true, auth: client.auth, namespace, actualInstanceId: namespace.instanceId,
      }),
    },
    getDb: () => captured.db, getInstanceId: () => captured.instanceId,
    runReadPoolOp: async () => assert.fail('wrong transport must not read Root receipts'),
    captureTerminalTarget: () => ({ session: { type: 'memda' } }),
    createSubmissionRecord: async () => { submissionRecords++; throw new Error('unexpected record'); },
    runtimeInputBase: (_sid, _session, input) => input,
    recordRuntimeAccepted: async () => ({ accepted: true }),
    preflight: () => null, buildWritePayload: (_session, text) => text,
    deliverTerminal: async () => { deliveries++; return { ok: true }; },
    storeStatus: async () => {}, markUnresolved: async () => {},
    sendWsJson: (_ws, frame) => frames.push(frame), maxPromptBytes: 4096,
  });

  const { WsRouter } = require('../lib/ws-router');
  const router = new WsRouter();
  const isolatedModule = { exports: {} };
  const vm = require('node:vm');
  const source = wsInputSource;
  const humanSubmits = [];
  const context = {
    module: isolatedModule, exports: isolatedModule.exports,
    require: specifier => {
      if (specifier === '../session-create/human-input-events') {
        return { emitHumanSubmit: sessionId => humanSubmits.push(sessionId) };
      }
      assert.equal(specifier, '../ws-router');
      return { registerWsHandlers: (group, handlers) => router.registerMany(group, handlers) };
    },
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'lib/ws/input.js' });
  isolatedModule.exports.configure({ submitPromptToSession: (ws, id, text, options) =>
    rootFlow.submitWs(ws, id, text, options) });
  isolatedModule.exports.register();

  const ws = { readyState: 1, auth: { authenticated: true, source: 'fixture' } };
  const message = {
    type: 'submit-prompt', id: 'memda-session', data: 'hello',
    clientMessageId: 'public-correlation-7', source: 'prompts-tab',
  };
  await router.dispatch({ ws, send() {}, getSession() { return null; } }, message);

  assert.deepEqual(frames, [{
    type: 'submit-prompt-status', id: 'memda-session', clientMessageId: 'public-correlation-7',
    status: 'blocked', signal: '', reason: '', source: 'prompts-tab', code: 'wrong_transport',
    retryable: false, recoveryAction: 'none',
  }]);
  assert.equal(frames[0].reason || frames[0].code, 'wrong_transport');
  assert.doesNotMatch(JSON.stringify(frames), /remote-v2:/);
  assert.equal(parentCalls, 0);
  assert.equal(submissionRecords, 0);
  assert.equal(deliveries, 0);
  assert.deepEqual(humanSubmits, [], 'a refused submission is not human input');
  captured.dbPath = '/fixture/replaced.db';
  assert.equal(scope.isCurrent(), false, 'the captured DB/path/instance identity invalidates the Root scope');
});

// Handler level: the typed-line producer is a PASSIVE side path that runs BEFORE
// `_deps.handleInput`. This VM harness loads lib/ws/input.js with NO real require edge (its require
// stub permits only the module's own siblings -- the same shape the wrong_transport case above uses),
// so a producer that is UNRESOLVABLE or that THROWS must leave keystroke delivery byte-for-byte
// synchronous. (The producer's own synchronous-by-contract behaviour is proved at the producer level in
// tests-integration/helpers/prompt-origin-runtime-contracts.js; neither test requires lib/ws/input
// from the integration helper, so the reach ratchet stays put.)
test('an unavailable or throwing typed-line producer never delays the input handler', async () => {
  const vm = require('node:vm');
  const { WsRouter } = require('../lib/ws-router');
  const source = wsInputSource;

  // Load a fresh copy of the REAL lib/ws/input.js in a VM whose `require` stub resolves only the
  // module's own siblings. `producer`/`presence` are returned for those specifiers (or `undefined`,
  // which makes the stub throw -- exactly the "unresolvable sibling" case the tolerant loader expects).
  function loadInput({ producer, presence } = {}) {
    const router = new WsRouter();
    const order = [];
    const isolated = { exports: {} };
    const context = {
      module: isolated, exports: isolated.exports,
      require: specifier => {
        if (specifier === '../ws-router') {
          return { registerWsHandlers: (group, handlers) => router.registerMany(group, handlers) };
        }
        if (specifier === '../session-create/human-input-events') return { emitHumanSubmit() {} };
        if (specifier === '../owner-presence-runtime') return presence;
        if (specifier === '../prompt-origin-typed-line') return producer;
        throw new Error('unexpected require ' + specifier);
      },
    };
    vm.createContext(context);
    vm.runInContext(source, context, { filename: 'lib/ws/input.js' });
    isolated.exports.configure({
      handleInput: (_ws, msg) => { order.push(['deliver', msg.data]); return { ok: true, marker: msg.data }; },
    });
    isolated.exports.register();
    return { router, order };
  }

  const ctx = {
    ws: { clientId: 'box-a', readyState: 1, auth: { source: 'loopback', authenticated: true, isLoopback: true } },
    getSession: () => null, send() {},
  };

  // (a) producer UNRESOLVABLE: delivery is still synchronous, in the same tick as the dispatch call.
  {
    const { router, order } = loadInput();
    const handle = router.dispatch(ctx, { type: 'input', id: 'sess-1', data: 'h' });
    assert.deepEqual(order, [['deliver', 'h']], 'the keystroke is delivered in the same tick');
    assert.equal(await handle, true, 'the handler resolves after delivery');
  }

  // (b) producer THROWS: the fault is contained, and it never delays the delivery that follows it.
  {
    const producer = { noteKeystroke: () => { throw new Error('producer boom'); } };
    const { router, order } = loadInput({ producer });
    const handle = router.dispatch(ctx, { type: 'input', id: 'sess-1', data: 'h' });
    assert.deepEqual(order, [['deliver', 'h']], 'a throwing producer never reaches the keystroke path');
    assert.equal(await handle, true, 'the handler resolves normally');
  }

  // (c) producer PRESENT: it runs first (passive observation), then the byte is delivered unchanged.
  {
    const calls = [];
    const producer = { noteKeystroke: (_ctx, msg) => calls.push(msg.data) };
    const { router, order } = loadInput({ producer });
    const handle = router.dispatch(ctx, { type: 'input', id: 'sess-1', data: 'x' });
    assert.deepEqual(calls, ['x'], 'the producer observes the exact byte the owner sent');
    assert.deepEqual(order, [['deliver', 'x']], 'and delivery still happens in the same tick');
    assert.equal(await handle, true, 'the handler resolves normally');
  }
});

test('main tray quiets the happy path: pending/queued rows hide for 5s, sent never flashes if unseen, quiet dismiss is hide-only', () => {
  // Stacked "Sending prompt..." toasts sat over the composer for a whole turn. The failure lane
  // (Retry/Restore) is the tray's purpose and must stay immediate;
  // the happy path must stay invisible unless a prompt is unacknowledged for >5s.
  // These pins read the extracted renderer; index.html keeps only the wrapper.
  assert.match(promptSubmissionTraySource, /record\.status === 'pending' \|\| record\.status === 'queued'/);
  assert.match(promptSubmissionTraySource, /quietRevealAt/);
  // sent-but-never-shown removes the row without the "Prompt sent" flash
  assert.match(promptSubmissionTraySource, /record\.status === 'sent' && row\.style\.display === 'none'/);
  // hide-only dismiss for quiet rows: must NOT route to CTMPromptOutbox.dismiss (that drops the
  // durable retry record) — pin the hiddenByUser mechanism instead
  assert.match(promptSubmissionTraySource, /row\.dataset\.hiddenByUser = '1'/);
  // failure escalation clears the user-hide so loss protection always wins
  assert.match(promptSubmissionTraySource, /if \(!quietStatus && row\.dataset\.hiddenByUser === '1'\) delete row\.dataset\.hiddenByUser;/);
  // The extraction must not have smuggled the page's helpers into the module: no queue/outbox
  // global is read, and every dependency arrives through the explicit dependencies object.
  assert.doesNotMatch(promptSubmissionTraySource, /window\.CTMPromptOutbox|winner|CTMViewedSessionId/);
  assert.match(promptSubmissionTraySource, /dependencies\.ensureTray\(\)/);
  assert.match(promptSubmissionTraySource, /dependencies\.positionTray\(tray\)/);
  assert.match(promptSubmissionTraySource, /dependencies\.getManager/);
  assert.match(promptSubmissionTraySource, /dependencies\.onRecovery\(/);
});

test('index.html keeps only a thin delegating wrapper that injects its own tray helpers', () => {
  const wrapper = sourceBetween('function _renderPromptSubmissionStatus', 'function _recoverPromptSubmission');
  assert.match(wrapper, /window\.PromptSubmissionTray\.renderStatus\(record, \{/);
  for (const dependency of ['ensureTray', 'positionTray', 'getManager', 'onRecovery', 'setTimer', 'now']) {
    assert.match(wrapper, new RegExp(`${dependency}:`), `${dependency} must be passed explicitly`);
  }
  assert.match(wrapper, /document,$/m, 'the page document is passed in, never re-created by the module');
  // The wrapper renders nothing itself: no row/button construction may survive the extraction.
  assert.doesNotMatch(wrapper, /createElement/);
});

// ---------------------------------------------------------------------------
// The tray must stop rendering Memda outbox rows for every
// state except a VERIFIED failure for the currently VIEWED session, keyed
// `prompt-outbox:<sessionId>`. Today `window.CTMPromptOutbox.onChange` in index.html
// (~:5548-5581) calls `_renderPromptSubmissionStatus` unconditionally for every row of every
// session, with no notion of a "viewed session" at all — rows are keyed
// `prompt-submission-<clientMessageId>`, not `prompt-outbox:<sessionId>`.
//
// Slices the same contiguous index.html block sourceBetween's other cases in this repo use
// (see tests/prompt-tray-composer-clearance.test.js's sourceBetween/functionSource), from
// `_ensurePromptSubmissionTray` through (not including) the CTMPromptSubmission manager
// assignment that follows the onChange registration — the exact span
// index.html:5418-5581 held. Runs it via `new Function` against a minimal hand-rolled
// DOM stub (same approach as tests/stream-view-prime.test.js / tests/message-renderer-turns.test.js
// — no jsdom dependency in this repo), just enough surface for createElement/getElementById/
// appendChild/remove/dataset/querySelectorAll(the one attribute selector this block uses).
// ---------------------------------------------------------------------------

function sourceBetween(startNeedle, endNeedle) {
  const start = indexHtml.indexOf(startNeedle);
  assert.notEqual(start, -1, `missing start marker ${startNeedle}`);
  const end = indexHtml.indexOf(endNeedle, start);
  assert.notEqual(end, -1, `missing end marker ${endNeedle}`);
  return indexHtml.slice(start, end);
}

async function createPromptSubmissionTrayHarness(pageState = {}) {
  const block = sourceBetween(
    'function _ensurePromptSubmissionTray',
    'window.submitPrompt =',
  );

  const registry = new Map();
  function makeEl(tag) {
    const el = {
      tag,
      style: {},
      dataset: {},
      attrs: {},
      children: [],
      parentNode: null,
      _text: '',
      className: '',
      appendChild(c) {
        c.parentNode = el;
        el.children.push(c);
        return c;
      },
      remove() {
        if (el.parentNode) {
          const i = el.parentNode.children.indexOf(el);
          if (i !== -1) el.parentNode.children.splice(i, 1);
        }
        if (el._id) registry.delete(el._id);
      },
      setAttribute(k, v) { el.attrs[k] = String(v); },
      get textContent() { return el._text; },
      set textContent(v) { el._text = v; el.children.length = 0; },
      get id() { return el._id || ''; },
      set id(v) { el._id = v; registry.set(v, el); },
    };
    return el;
  }

  const body = makeEl('body');
  const doc = {
    createElement: (tag) => makeEl(tag),
    getElementById: (id) => registry.get(id) || null,
    body,
    querySelectorAll(selector) {
      const match = /^\[data-prompt-outbox-session="(.*)"\]$/.exec(selector);
      if (!match) return [];
      const sessionId = match[1];
      return Array.from(registry.values()).filter((el) => el.dataset.promptOutboxSession === sessionId);
    },
  };

  const win = {
    innerHeight: 900,
    addEventListener: () => {},
    MemdaSession: {},
    CTMViewedSessionId: null,
    // The wrapper delegates to the extracted renderer through the page global, exactly as it does
    // in the browser; the slice below therefore exercises the real module, not a re-implementation.
    PromptSubmissionTray,
    QueuePanelSubmissionReconcile: require('../public/js/queue-panel-submission-reconcile'),
  };
  const cssStub = { escape: (s) => s };
  // The queue-side page state the review wrapper closes over (qpItems/qpCurrentSession/toast/
  // resendQpItem) is supplied per harness; the wrapper itself is the real index.html source.
  const factory = new Function('document', 'window', 'Date', 'Math', 'Number', 'CSS', 'setTimeout', 'toast',
    'qpItems', 'qpCurrentSession', 'resendQpItem',
    `${block}\nreturn { renderTrayRow: _renderPromptOutboxTrayRow, sync: _syncPromptOutboxTrayToViewedSession, trayIds: _promptOutboxTrayIds, renderStatus: _renderPromptSubmissionStatus, recover: _recoverPromptSubmission, reviewItems: _reviewQpItems };`);
  const tray = factory(doc, win, Date, Math, Number, cssStub, () => 0, pageState.toast || (() => {}),
    pageState.qpItems || [], pageState.sessionId || '', pageState.resendQpItem || (async () => false));
  const ownerAuth = { authenticated: true, isLoopback: false, source: 'microsoft-owner-session',
    principal: { kind: 'owner' }, ownerSessionId: 'prompt-surface-owner', ownerGeneration: 9 };
  const scope = PrivateStateScope.createPrivateStateScope({
    // The private scope reads auth + manifest in ONE atomic request.
    fetch: async url => url === '/api/auth/identity'
      ? { ok: true, status: 200, json: async () => ({ ok: true, auth: ownerAuth,
        manifest: { ok: true, instanceId: 'prompt-surface-instance', identity: { instanceId: 'prompt-surface-instance' } } }) }
      : { ok: true, status: 200, json: async () => ({ ok: true, instanceId: 'prompt-surface-instance', identity: { instanceId: 'prompt-surface-instance' } }) },
    location: { origin: 'https://prompt-surface.example' }, crypto: webcrypto,
    storage: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window: win,
    desktopAccess: { prepareDesktopAccess: async () => ({ mode: 'owner' }), getRawFetch: () => async () => null },
    scopeApi: { createPrivateStateScope: () => scope },
  });
  const lease = await runtime.prepare();
  const values = new Map();
  const outbox = PromptOutbox.createPromptOutbox({
    storage: {
      getItem: key => values.has(key) ? values.get(key) : null,
      setItem: (key, value) => values.set(key, String(value)),
      removeItem: key => values.delete(key),
    }, keyPrefix: 'prompt-surface.', privateContinuityKey: runtime.continuityKey(lease),
    isCurrent: () => runtime.isCurrent(lease), createId: (() => { let id = 0; return () => `surface-${++id}`; })(),
  });
  win.CTMPromptOutbox = outbox;
  const view = {
    trayIds: tray.trayIds,
    getViewedId: () => win.CTMViewedSessionId || '',
    isSingleOwner: () => true,
    renderTrayRow: tray.renderTrayRow,
  };
  outbox.onChange(runtime.createPromptOutboxChangeHandler(lease, outbox, view));
  return {
    doc, win, runtime, lease, outbox, sync: tray.sync, renderStatus: tray.renderStatus, recover: tray.recover,
    reviewItems: tray.reviewItems,
    addPending(sessionId, clientMessageId) {
      return outbox.append(sessionId, 'pending body', [], { clientMessageId });
    },
    addVerifiedFailure(sessionId, clientMessageId) {
      outbox.append(sessionId, 'failure body', [], { clientMessageId });
      outbox.fail(sessionId, clientMessageId, 'transport_unavailable', false);
      outbox.reconcile(sessionId, []);
    },
  };
}

test('the actual lease-bound tray callback hides a pending happy-path outbox row', async () => {
  const { doc, addPending } = await createPromptSubmissionTrayHarness();
  addPending('session-s1', 'm1');
  const tray = doc.getElementById('prompt-submission-tray');
  assert.equal(tray.children.length, 0,
    "RED: the tray must render 0 rows for outbox state 'inflight' (not yet implemented — "
    + 'today CTMPromptOutbox.onChange calls _renderPromptSubmissionStatus for every row)');
});

test('a verified failure for a session other than the viewed one must not '
  + 'appear in the tray', async () => {
  const { doc, win, addVerifiedFailure } = await createPromptSubmissionTrayHarness();
  win.CTMViewedSessionId = 'session-s2';
  addVerifiedFailure('session-s1', 'm1');
  const tray = doc.getElementById('prompt-submission-tray');
  assert.equal(tray.children.length, 0,
    'RED: a verified-failure row for a non-viewed session must not render (not yet '
    + 'implemented — today there is no notion of a "viewed session" in this handler)');
});

test('a verified failure in the viewed session renders exactly one row, '
  + 'keyed prompt-outbox:<sessionId>', async () => {
  const { doc, win, addVerifiedFailure } = await createPromptSubmissionTrayHarness();
  win.CTMViewedSessionId = 'session-s1';
  addVerifiedFailure('session-s1', 'm1');
  const tray = doc.getElementById('prompt-submission-tray');
  assert.equal(tray.children.length, 1, 'exactly one row must render for the viewed session\'s verified failure');
  assert.ok(doc.getElementById('prompt-outbox:session-s1'),
    "RED: the row must be keyed 'prompt-outbox:<sessionId>' (not yet implemented — today "
    + "it is keyed 'prompt-submission-<clientMessageId>')");
});

test('a verified-failure row for the viewed session survives until '
  + 'the tab switches away, then _syncPromptOutboxTrayToViewedSession prunes it without waiting '
  + 'for another outbox write', async () => {
  const { doc, win, addVerifiedFailure, sync } = await createPromptSubmissionTrayHarness();
  win.CTMViewedSessionId = 'session-s1';
  addVerifiedFailure('session-s1', 'm1');
  const tray = doc.getElementById('prompt-submission-tray');
  assert.equal(tray.children.length, 1, 'the viewed session\'s verified failure must render one row');

  // Switch tabs WITHOUT any further outbox write (the exact case the tab-switch cleanup used to
  // miss — before the fix, this stale row stayed on screen until the next onChange fired).
  win.CTMViewedSessionId = 'session-s2';
  sync();
  assert.equal(tray.children.length, 0,
    'switching away from session-s1 must prune its row even with no further outbox activity');
});

// The index wrapper plus the extracted renderer, run together
// against the same DOM stub the outbox-lane cases above use. This is the extraction's own proof:
// the page keeps the tray element, the clearance and the recovery route, and the module renders.
test('the index wrapper renders the row through the extracted renderer and keeps Dismiss on the manager', async () => {
  const harness = await createPromptSubmissionTrayHarness();
  const { doc, win, renderStatus } = harness;
  const managerCalls = [];
  win.CTMPromptSubmission = { retry: id => managerCalls.push(['retry', id]), dismiss: id => managerCalls.push(['dismiss', id]) };

  const row = renderStatus({
    clientMessageId: 'w1', sessionId: 'session-s1', status: 'blocked',
    message: 'Prompt not sent: session busy', text: 'keep me', recoveryAction: 'review',
  });
  assert.ok(row, 'the wrapper must return the module\'s row');
  assert.equal(doc.getElementById('prompt-submission-tray').children.length, 1, 'one row, in the page tray');
  assert.equal(row.children.length, 3, 'label + the Review gesture + Dismiss');
  assert.equal(row.children[0].textContent, 'Prompt not sent: session busy', 'the server message is shown, not an internal code');
  assert.equal(row.children[2].textContent, 'Dismiss');
  row.children[2].onclick();
  assert.deepEqual(managerCalls, [['dismiss', 'w1']], 'Dismiss stays the manager\'s own record removal');

  // A review verdict opens the preserved prompt in-row and sends nothing until the user confirms.
  const row2 = renderStatus({
    clientMessageId: 'w1', sessionId: 'session-s1', status: 'blocked',
    message: 'Prompt not sent: session busy', text: 'keep me', recoveryAction: 'review',
  });
  row2.children[1].onclick();
  const panel = row2.children.find(child => child.dataset.ctmReviewPanel === '1');
  assert.ok(panel, 'Review reveals the preserved prompt');
  assert.equal(panel.children.find(child => child.dataset.ctmReviewText === '1').textContent, 'keep me');
  assert.equal(panel.children.find(child => child.dataset.ctmReviewActions === '1').children[0].textContent,
    'Send as new attempt', 'the possible duplicate requires its own explicit confirmation');
});

// The queue-side review surface, run through the REAL page wrapper
// (_reviewQpItems), the real reconcile module and the real tray renderer against the same DOM stub.
test('the page wires its queue state into the review surface, and only its confirmation dispatches', async () => {
  const item = {
    id: 'surface-review-item', status: 'pending', text: 'surface review text', images: [{ id: 'img-1' }],
    _submissionClientMessageId: 'surface-uncertain-id',
    lastAttempt: {
      at: 5, outcome: 'needs_attention', message: 'CTM could not confirm this delivery.',
      retryable: false, recoveryAction: 'review',
    },
  };
  const items = [item];
  const toasts = [];
  const resends = [];
  const harness = await createPromptSubmissionTrayHarness({
    qpItems: items, sessionId: 'session-review', toast: (...args) => toasts.push(args),
    resendQpItem: async index => { resends.push(index); return true; },
  });
  // The manager holds NO record for this submission (the item survived a reload): the review is
  // owned by the queue, and its lifetime comes from the page's own identity plus the exact item.
  harness.win.CTMPromptSubmission = { records: new Map(), retry: () => {}, dismiss: () => {} };

  assert.equal(harness.reviewItems(items, true), true, 'the review surface opens for a preserved item');
  const row = harness.doc.getElementById('prompt-submission-surface-uncertain-id');
  assert.ok(row, 'the review row is rendered in the page tray');
  const panel = row.children.find(child => child.dataset.ctmReviewPanel === '1');
  assert.equal(panel.children.find(child => child.dataset.ctmReviewText === '1').textContent,
    'surface review text', 'the preserved text is shown verbatim');
  assert.equal(panel.children.find(child => child.dataset.ctmReviewWarning === '1').textContent,
    'CTM could not confirm this delivery.');
  assert.deepEqual(resends, [], 'opening the review dispatches nothing');
  assert.equal(toasts.filter(([, options]) => options && options.type === 'warning').length, 1,
    'the uncertainty is stated, not silent');
  assert.equal(item._submissionClientMessageId, 'surface-uncertain-id', 'rendering never touches the item');

  panel.children.find(child => child.dataset.ctmReviewActions === '1').children[0].onclick();
  assert.deepEqual(resends, [0], 'the confirmation is routed through the owner-fenced resendItem');
});

// The visible
// "Sending prompt..." row is rendered into the page tray from the record's clientMessageId,
// keyed `prompt-submission-<clientMessageId>`. When the owner's desktop access re-prepares
// (`prepareForDesktopAccess`), `prepare()` retires the previous lease, so `retireRootResources`
// removes the whole tray element BEFORE the old manager is disposed and a new one installed.
// The manager's own `dispose()` does NOT clear rows and the tray fences an old row's Dismiss
// and timers to the manager it was rendered for, so without that tray removal the row would
// stay on screen for ever with an inert Dismiss. This pins the observable end state on the
// REAL runtime path (the exact failing sequence), not the manager in isolation.
test('a desktop-access manager swap retires every rendered prompt-submission row '
  + '(root-private-state-runtime retireRootResources)', async () => {
  const PromptSubmissionClient = require('../public/js/prompt-submission-client');

  // A minimal hand-rolled DOM (no jsdom in this repo — same approach as the tray harness
  // above): `getElementById` only ever returns an element still attached to the document body,
  // so a detached tray/row is invisible to the runtime exactly as it is to the browser.
  const byId = new Map();
  function makeEl(tag) {
    return {
      tag, id: '', children: [], parent: null, dataset: {}, style: {}, textContent: '', onclick: null,
      appendChild(child) {
        child.parent = this;
        this.children.push(child);
        if (child.id) byId.set(child.id, child);
        return child;
      },
      replaceChildren() { this.children = []; },
      remove() {
        if (this.parent) this.parent.children = this.parent.children.filter(node => node !== this);
        this.parent = null;
      },
    };
  }
  const attached = node => { for (let cursor = node; cursor; cursor = cursor.parent) if (cursor === body) return true; return false; };
  const body = makeEl('body');
  const document = {
    body,
    createElement: makeEl,
    getElementById: id => { const node = byId.get(id); return node && attached(node) ? node : null; },
  };
  function ensureTray() {
    let tray = document.getElementById('prompt-submission-tray');
    if (!tray) { tray = makeEl('div'); tray.id = 'prompt-submission-tray'; byId.set(tray.id, tray); body.appendChild(tray); }
    return tray;
  }
  const values = new Map();
  const win = {
    document, location: { origin: 'https://ctm.example.test' }, crypto: webcrypto,
    CTMPromptOutboxFactory: PromptOutbox, PromptSubmissionClient,
    CTMNetReliability: { delayFor: () => 0 },
    localStorage: {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, String(value)),
      removeItem: key => values.delete(key),
    },
    send: () => true, _promptSubmissionSessionType: () => 'claude', clearTimeout, toast() {}, console,
  };
  win._renderPromptSubmissionStatus = record => PromptSubmissionTray.renderStatus(record, {
    document, ensureTray, positionTray() {}, getManager: () => win.CTMPromptSubmission, onRecovery() {},
  });

  // Same principal/identity fetch shape the tray harness above uses (lines ~283-289).
  const ownerAuth = { authenticated: true, isLoopback: false, source: 'microsoft-owner-session',
    principal: { kind: 'owner' }, ownerSessionId: 'swap-owner', ownerGeneration: 4 };
  // The private scope proves itself with ONE atomic /api/auth/identity read.
  const fetch = async url => {
    if (url === '/api/auth/identity') {
      return { ok: true, status: 200, json: async () => ({ ok: true, auth: ownerAuth,
        manifest: { ok: true, instanceId: 'swap-instance', identity: { instanceId: 'swap-instance' } } }) };
    }
    throw new Error('unexpected ' + url);
  };
  const runtime = RootPrivateStateRuntime.createRootPrivateStateRuntime({
    window: win, scopeApi: PrivateStateScope,
    desktopAccess: { prepareDesktopAccess: async () => ({ mode: 'owner' }), getRawFetch: () => fetch, isMutationBlocked: () => false },
    rootResources: { state: { sessions: new Map() } },
  });

  runtime.createPromptFactories(null);
  const first = await runtime.prepareForDesktopAccess();
  assert.equal(first.blocked, false, 'the first desktop-access prepare must acquire the owner lease');

  const firstManager = win.CTMPromptSubmission;
  firstManager.submit('sess', 'hello', { source: 'composer' });
  const clientMessageId = [...firstManager.records.keys()][0];
  const row = document.getElementById('prompt-submission-' + clientMessageId);
  assert.ok(row, 'submitting through the manager renders a row into the page tray');
  row.style.display = 'flex'; // as the 5 s quiet reveal does

  const second = await runtime.prepareForDesktopAccess();
  assert.equal(second.blocked, false, 'the swap prepare must not block');
  assert.notEqual(win.CTMPromptSubmission, firstManager, 'the second prepare installs a new submission manager');
  assert.equal(attached(row), false, 'the pre-swap row must not survive the manager swap');
  assert.equal(document.getElementById('prompt-submission-tray'), null,
    'retireRootResources must remove the whole tray element before the new manager renders');
  assert.equal(document.getElementById('prompt-submission-' + clientMessageId), null,
    'the retired row must not be reachable by id after the swap');

  win.CTMPromptSubmission.submit('sess', 'second', { source: 'composer' });
  const freshTray = document.getElementById('prompt-submission-tray');
  assert.ok(freshTray, 'the new manager re-creates the tray');
  assert.equal(freshTray.children.length, 1, 'the new manager\'s row renders into a fresh tray');
});

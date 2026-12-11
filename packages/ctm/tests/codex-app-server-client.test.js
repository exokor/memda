'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { createCodexAppServerClient } = require('../lib/codex-app-server-client');

// A fake transport: captures everything the client writes, and lets the test feed it
// inbound lines as if from codex.
function fakeTransport() {
  const sent = [];
  let lineCb = null;
  return {
    write: (s) => sent.push(JSON.parse(s)),
    onLine: (cb) => { lineCb = cb; },
    close: () => {},
    feed: (obj) => lineCb(JSON.stringify(obj)),
    sent,
  };
}

describe('codex-app-server-client — handshake & requests', () => {
  test('initialize sends initialize then the initialized notification, resolves on result', async () => {
    const tr = fakeTransport();
    const c = createCodexAppServerClient({ transport: tr, decide: async () => 'allow' });
    const p = c.initialize();
    // first frame is the initialize request
    assert.equal(tr.sent[0].method, 'initialize');
    assert.equal(tr.sent[0].id, 1);
    // answer it
    tr.feed({ id: 1, result: { codexHome: '/h', platformOs: 'macos' } });
    const r = await p;
    assert.equal(r.platformOs, 'macos');
    // the initialized notification was sent (no id)
    const initd = tr.sent.find((m) => m.method === 'initialized');
    assert.ok(initd && initd.id === undefined);
  });

  test('startThread defaults route approvals to us (on-request + user reviewer)', () => {
    const tr = fakeTransport();
    const c = createCodexAppServerClient({ transport: tr, decide: async () => 'allow' });
    c.startThread({ cwd: '/proj' });
    const f = tr.sent[0];
    assert.equal(f.method, 'thread/start');
    assert.equal(f.params.approvalPolicy, 'on-request');
    assert.equal(f.params.approvalsReviewer, 'user');
    assert.equal(f.params.cwd, '/proj');
  });

  test('startTurn wraps a string into the input item shape', () => {
    const tr = fakeTransport();
    const c = createCodexAppServerClient({ transport: tr, decide: async () => 'allow' });
    c.startTurn('thr1', 'run the tests');
    const f = tr.sent[0];
    assert.equal(f.method, 'turn/start');
    assert.equal(f.params.threadId, 'thr1');
    assert.deepEqual(f.params.input, [{ type: 'text', text: 'run the tests' }]);
  });
});

describe('codex-app-server-client — approval dispatch', () => {
  test('a v2 command approval is answered with the decided verdict (accept)', async () => {
    const tr = fakeTransport();
    const calls = [];
    const c = createCodexAppServerClient({
      transport: tr,
      decide: async (ctx, kind) => { calls.push({ ctx, kind }); return 'allow'; },
    });
    await c._handleMessage({
      id: 100, method: 'item/commandExecution/requestApproval',
      params: { itemId: 'i', threadId: 't', turnId: 'u', command: 'npm test' },
    });
    assert.equal(calls[0].kind, 'command');
    assert.equal(calls[0].ctx.command, 'npm test');
    assert.deepEqual(tr.sent.at(-1), { id: 100, result: { decision: 'accept' } });
  });

  // ReviewDecision.ts's `denied` variant is the OBJECT {denied:{rejection}},
  // not the bare string 'denied' — see lib/codex-approval-bridge.js and
  // tests/fixtures/codex-app-server-0.150.1/ReviewDecision.json.
  test('a legacy exec approval is answered with the nested {denied:{rejection}} shape when decide says deny', async () => {
    const tr = fakeTransport();
    const c = createCodexAppServerClient({ transport: tr, decide: async () => 'deny' });
    await c._handleMessage({
      id: 101, method: 'execCommandApproval',
      params: { conversationId: 'c', callId: 'k', command: ['rm', '-rf', '/'], cwd: '/' },
    });
    const sent = tr.sent.at(-1);
    assert.equal(sent.id, 101);
    assert.equal(typeof sent.result.decision, 'object');
    assert.equal(typeof sent.result.decision.denied.rejection, 'string');
    assert.ok(sent.result.decision.denied.rejection.length > 0);
  });

  test('decide() throwing → deny (fail-closed)', async () => {
    const tr = fakeTransport();
    const c = createCodexAppServerClient({ transport: tr, decide: async () => { throw new Error('boom'); } });
    await c._handleMessage({ id: 102, method: 'item/fileChange/requestApproval', params: { itemId: 'i', threadId: 't', turnId: 'u' } });
    assert.deepEqual(tr.sent.at(-1), { id: 102, result: { decision: 'decline' } });
  });

  test('an unknown server request fails explicitly instead of fabricating empty success', async () => {
    const tr = fakeTransport();
    const c = createCodexAppServerClient({ transport: tr, decide: async () => 'allow' });
    await c._handleMessage({ id: 103, method: 'some/unknownRequest', params: {} });
    assert.deepEqual(tr.sent.at(-1), {
      id: 103,
      error: { code: -32601, message: 'Unsupported server request: some/unknownRequest' },
    });
  });

  test('an injected native forwarder owns unsupported server requests', async () => {
    const tr = fakeTransport();
    const seen = [];
    const c = createCodexAppServerClient({
      transport: tr,
      decide: async () => 'allow',
      forwardServerRequest: async request => {
        seen.push(request);
        return { selected: 'native' };
      },
    });
    await c._handleMessage({ id: 104, method: 'future/request', params: { value: 1 } });
    assert.deepEqual(seen, [{ id: 104, method: 'future/request', params: { value: 1 } }]);
    assert.deepEqual(tr.sent.at(-1), { id: 104, result: { selected: 'native' } });
  });

  test('user-input and MCP elicitation requests route to the interaction owner, not decide()', async () => {
    const tr = fakeTransport();
    let decisions = 0;
    const interactions = [];
    const c = createCodexAppServerClient({
      transport: tr,
      decide: async () => { decisions++; return 'allow'; },
      onInteraction: async request => {
        interactions.push(request);
        return { answers: { q1: 'yes' } };
      },
    });
    await c._handleMessage({
      id: 105, method: 'item/tool/requestUserInput',
      params: { itemId: 'input-1', questions: [{ id: 'q1' }] },
    });
    assert.equal(decisions, 0);
    assert.equal(interactions[0].interactionType, 'user_input');
    assert.deepEqual(tr.sent.at(-1), { id: 105, result: { answers: { q1: 'yes' } } });
  });
});

describe('codex-app-server-client — notifications & onApproval', () => {
  test('item/* notifications go to onItem; others to onNotification', async () => {
    const tr = fakeTransport();
    const items = [], notes = [];
    const c = createCodexAppServerClient({
      transport: tr, decide: async () => 'allow',
      onItem: (m, p) => items.push(m), onNotification: (m, p) => notes.push(m),
    });
    await c._handleMessage({ method: 'item/started', params: {} });
    await c._handleMessage({ method: 'thread/started', params: {} });
    assert.deepEqual(items, ['item/started']);
    assert.deepEqual(notes, ['thread/started']);
  });

  test('onApproval is notified with the decision', async () => {
    const tr = fakeTransport();
    const seen = [];
    const c = createCodexAppServerClient({
      transport: tr, decide: async () => 'allow', onApproval: (a) => seen.push(a),
    });
    await c._handleMessage({ id: 5, method: 'item/commandExecution/requestApproval', params: { command: 'ls' } });
    assert.equal(seen[0].decision, 'allow');
    assert.equal(seen[0].kind, 'command');
  });

  test('provider resolution notifications reconcile the original request identity', async () => {
    const tr = fakeTransport();
    const seen = [];
    const c = createCodexAppServerClient({
      transport: tr, decide: async () => 'allow', onApproval: event => seen.push(event),
    });
    await c._handleMessage({
      id: 6, method: 'item/commandExecution/requestApproval',
      params: { itemId: 'item-6', threadId: 'thread-6', turnId: 'turn-6', approvalId: 'approval-6', command: 'ls' },
    });
    await c._handleMessage({
      method: 'serverRequest/resolved',
      params: { requestId: 6, itemId: 'item-6', resolution: 'accepted' },
    });
    assert.equal(seen[0].phase, 'requested');
    assert.equal(seen[0].request.approvalId, 'approval-6');
    assert.equal(seen[1].phase, 'resolved');
    assert.equal(seen[1].request.approvalId, 'approval-6');
    assert.equal(seen[1].resolution, 'accepted');
  });

  test('a response to an unknown id is ignored (no throw)', async () => {
    const tr = fakeTransport();
    const c = createCodexAppServerClient({ transport: tr, decide: async () => 'allow' });
    await assert.doesNotReject(async () => c._handleMessage({ id: 9999, result: {} }));
  });
});

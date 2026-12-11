'use strict';

// The plugin remote for packages/agent/lib/plugin-remote.js.
//
// Every external call is injected through the module's documented `deps` seam, so this file opens no
// DB, binds no port and dials no CTM: the only things under test are the routing decision, the
// deadline, and the "always resolves an envelope, never throws" contract.

const assert = require('node:assert/strict');
const test = require('node:test');

const pluginRemote = require('../lib/plugin-remote');

/** A fake plugin host whose single op is `voice:search`, owned by `owner`. */
function fakeHost({ op = null, throws = false, missing = false } = {}) {
  const calls = { getRemoteOp: [] };
  return {
    calls,
    getRemoteOp(pluginId, name) {
      calls.getRemoteOp.push({ pluginId, name });
      if (throws) throw new Error('registry exploded');
      if (missing) return null;
      return op ? op(pluginId, name) : null;
    },
    setRemoteCaller(fn) { this.installed = fn; },
  };
}

function anOp({ owner = 'box-a', handler = async () => ({ hits: 1 }) } = {}) {
  return () => ({ pluginId: 'voice', name: 'search', kind: 'read', owner: async () => owner, handler });
}

/** Deps with every seam a spy; `callPluginOp` never reaches a real machine. */
function deps(overrides = {}) {
  const calls = { forward: [], machine: 0 };
  return {
    calls,
    pluginHost: fakeHost({ op: anOp() }),
    defaultMachine: async () => { calls.machine += 1; return { instanceId: 'hub-mac', displayName: 'hub-mac', role: 'hub' }; },
    forwardToCtm: async (body, deadlineMs) => { calls.forward.push({ body, deadlineMs }); return { ok: true, result: { from: 'ctm' } }; },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------------------------

test('an unknown op is unknown_op — no owner resolution, no CTM call', async () => {
  const d = deps({ pluginHost: fakeHost({ missing: true }) });
  const answer = await pluginRemote.callPluginOp('voice', 'nope', {}, { deps: d });

  assert.deepEqual(answer, { ok: false, code: 'unknown_op' });
  assert.equal(d.calls.forward.length, 0, 'an unknown op must never reach CTM');
  assert.equal(d.calls.machine, 0, 'an unknown op never resolves a machine');
});

test('a registry that cannot answer is unknown_op, not a rejection', async () => {
  const d = deps({ pluginHost: fakeHost({ throws: true }) });
  assert.deepEqual(await pluginRemote.callPluginOp('voice', 'search', {}, { deps: d }), { ok: false, code: 'unknown_op' });
  assert.equal(d.calls.forward.length, 0);
});

test('owner local → the handler runs HERE and CTM is not called', async () => {
  const seen = [];
  const d = deps({
    pluginHost: fakeHost({
      op: () => ({
        owner: async () => 'hub-mac',
        handler: async (args, ctx) => { seen.push({ args, ctx }); return { rows: ['a'] }; },
      }),
    }),
  });

  const answer = await pluginRemote.callPluginOp('voice', 'search', { q: 'hi' }, { deps: d });

  assert.deepEqual(answer, { ok: true, result: { rows: ['a'] } });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].args, { q: 'hi' });
  assert.ok(seen[0].ctx.signal instanceof AbortSignal, 'the handler gets a cancellation signal');
  assert.equal(d.calls.forward.length, 0, 'nothing crosses the machine boundary');
});

test("owner 'hub' on a hub machine runs locally too", async () => {
  const d = deps({ pluginHost: fakeHost({ op: anOp({ owner: 'hub' }) }) });
  const answer = await pluginRemote.callPluginOp('voice', 'search', {}, { deps: d });
  assert.equal(answer.ok, true);
  assert.equal(d.calls.forward.length, 0);
});

test("owner elsewhere → EXACTLY ONE POST to the local CTM carrying scope 'forward'", async () => {
  const d = deps();
  const answer = await pluginRemote.callPluginOp('voice', 'search', { q: 'x' }, { deps: d });

  assert.deepEqual(answer, { ok: true, result: { from: 'ctm' } });
  assert.equal(d.calls.forward.length, 1, 'exactly one forwarded request — no retry, no fan-out');
  assert.deepEqual(d.calls.forward[0].body, {
    pluginId: 'voice', op: 'search', args: { q: 'x' }, owner: 'box-a', scope: 'forward',
  });
  assert.equal(d.calls.forward[0].deadlineMs, pluginRemote.DEFAULT_DEADLINE_MS);
  assert.equal(pluginRemote.CTM_OPS_PATH, '/api/plugins/ops');
});

test('the caller-supplied deadline reaches the forward leg unchanged', async () => {
  const d = deps();
  await pluginRemote.callPluginOp('voice', 'search', {}, { deadlineMs: 250, deps: d });
  assert.equal(d.calls.forward[0].deadlineMs, 250);
});

test("a machine whose role is 'unknown' cannot claim ownership of a 'hub' op — it forwards", async () => {
  const d = deps({
    pluginHost: fakeHost({ op: anOp({ owner: 'hub' }) }),
    defaultMachine: async () => ({ instanceId: 'x', displayName: 'x', role: 'unknown' }),
  });
  const answer = await pluginRemote.callPluginOp('voice', 'search', {}, { deps: d });
  assert.equal(answer.ok, true);
  assert.equal(d.calls.forward.length, 1, "an unanswerable role must fail closed to the owner, not silently run elsewhere's op");
});

test('an op that overruns its deadline answers { ok:false, code:"timeout" }, never a rejection', async () => {
  const d = deps({
    pluginHost: fakeHost({ op: () => ({ owner: async () => 'hub-mac', handler: () => new Promise(() => {}) }) }),
  });
  const answer = await pluginRemote.callPluginOp('voice', 'search', {}, { deadlineMs: 20, deps: d });
  assert.deepEqual(answer, { ok: false, code: 'timeout' });
});

test('a forward that overruns its deadline is timeout too', async () => {
  const d = deps();
  d.forwardToCtm = (body) => { d.calls.forward.push({ body }); return new Promise(() => {}); };
  const answer = await pluginRemote.callPluginOp('voice', 'search', {}, { deadlineMs: 20, deps: d });
  assert.deepEqual(answer, { ok: false, code: 'timeout' });
  assert.equal(d.calls.forward.length, 1, 'the forward was attempted exactly once and then abandoned');
});

test('a handler that throws is handler_failed with the witness kept', async () => {
  const d = deps({
    pluginHost: fakeHost({ op: () => ({ owner: async () => 'hub-mac', handler: async () => { throw new Error('the local store is locked'); } }) }),
  });
  const answer = await pluginRemote.callPluginOp('voice', 'search', {}, { deps: d });
  assert.equal(answer.ok, false);
  assert.equal(answer.code, 'handler_failed');
  assert.match(answer.detail, /the local store is locked/);
});

test('an owner resolver that throws is owner_unresolved, never a guess at "local"', async () => {
  const d = deps({
    pluginHost: fakeHost({ op: () => ({ owner: async () => { throw new Error('no identity yet'); }, handler: async () => 1 }) }),
  });
  const answer = await pluginRemote.callPluginOp('voice', 'search', {}, { deps: d });
  assert.equal(answer.ok, false);
  assert.equal(answer.code, 'owner_unresolved');
  assert.equal(d.calls.forward.length, 0, 'unresolved is not the same as "not mine"');
  assert.equal(d.calls.machine, 0);
});

test('a CTM that cannot be reached, or answers junk, is owner_unreachable', async () => {
  const refused = await pluginRemote.callPluginOp('voice', 'search', {}, {
    deps: deps({ forwardToCtm: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:3456'); } }),
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'owner_unreachable');
  assert.match(refused.detail, /ECONNREFUSED/);

  const junk = await pluginRemote.callPluginOp('voice', 'search', {}, { deps: deps({ forwardToCtm: async () => 'not-an-envelope' }) });
  assert.deepEqual(junk, { ok: false, code: 'owner_unreachable', detail: 'ctm_ops_bad_answer' });

  const named = await pluginRemote.callPluginOp('voice', 'search', {}, {
    deps: deps({ forwardToCtm: async () => ({ ok: false, code: 'owner_unreachable', detail: 'box→hub forwarding is not wired yet' }) }),
  });
  assert.deepEqual(named, { ok: false, code: 'owner_unreachable', detail: 'box→hub forwarding is not wired yet' });
});

// ---------------------------------------------------------------------------------------------
// The receiving half (POST /api/memda/plugins/ops) — a receiver runs the op or says not_owner.

test('receiving half: this machine owns the op → it runs here', async () => {
  const d = deps({ pluginHost: fakeHost({ op: anOp({ owner: 'hub-mac', handler: async (args) => ({ echo: args }) }) }) });
  const answer = await pluginRemote.runLocalOpRequest({ pluginId: 'voice', op: 'search', args: { q: 1 } }, d);
  assert.deepEqual(answer, { ok: true, result: { echo: { q: 1 } } });
  assert.equal(d.calls.forward.length, 0, 'a receiver NEVER forwards — that is CTM\'s job');
});

test('receiving half: a foreign op is not_owner, and an unknown one is unknown_op', async () => {
  const foreign = await pluginRemote.runLocalOpRequest(
    { pluginId: 'voice', op: 'search', args: {} },
    deps({ pluginHost: fakeHost({ op: anOp({ owner: 'box-a' }) }) }),
  );
  assert.deepEqual(foreign, { ok: false, code: 'not_owner' });

  const unknown = await pluginRemote.runLocalOpRequest(
    { pluginId: 'voice', op: 'nope', args: {} },
    deps({ pluginHost: fakeHost({ missing: true }) }),
  );
  assert.deepEqual(unknown, { ok: false, code: 'unknown_op' });
});

test('receiving half: the HTTP handler answers JSON for a good body, 400 for a bad or incomplete one', async () => {
  const send = [];
  const writer = (_res, status, payload) => { send.push({ status, payload }); };
  const ownDeps = {
    pluginHost: fakeHost({ op: anOp({ owner: 'hub-mac', handler: async () => ({ rows: [] }) }) }),
    defaultMachine: async () => ({ instanceId: 'hub-mac', displayName: 'hub-mac', role: 'hub' }),
    isLoopbackRequest: () => true,
    sendJsonResponse: writer,
  };

  await pluginRemote.handlePluginOpsRequest({}, {}, { ...ownDeps, readJsonRequestBody: async () => ({ pluginId: 'voice', op: 'search', args: {} }) });
  await pluginRemote.handlePluginOpsRequest({}, {}, { ...ownDeps, readJsonRequestBody: async () => { throw new Error('Unexpected token'); } });
  await pluginRemote.handlePluginOpsRequest({}, {}, { ...ownDeps, readJsonRequestBody: async () => ({ pluginId: '', op: '' }) });

  assert.deepEqual(send, [
    { status: 200, payload: { ok: true, result: { rows: [] } } },
    { status: 400, payload: { ok: false, code: 'invalid_json' } },
    { status: 400, payload: { ok: false, code: 'invalid_input' } },
  ]);
  assert.equal(pluginRemote.MEMDA_OPS_PATH, '/api/memda/plugins/ops');
});

test('receiving half: the default writer sends a JSON content type', async () => {
  const res = {
    statusCode: null, headers: null, body: '',
    writeHead(code, headers) { this.statusCode = code; this.headers = headers; return this; },
    end(chunk) { this.body += String(chunk); return this; },
  };
  await pluginRemote.handlePluginOpsRequest({}, res, {
    pluginHost: fakeHost({ op: anOp({ owner: 'hub-mac', handler: async () => 7 }) }),
    defaultMachine: async () => ({ instanceId: 'hub-mac', displayName: 'hub-mac', role: 'hub' }),
    isLoopbackRequest: () => true,
    readJsonRequestBody: async () => ({ pluginId: 'voice', op: 'search' }),
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(res.body), { ok: true, result: 7 });
});

test('receiving half: the route is loopback ONLY and fails closed without a guard', async () => {
  const send = [];
  const writer = (_res, status, payload) => { send.push({ status, payload }); };
  const ownDeps = {
    pluginHost: fakeHost({ op: anOp({ owner: 'hub-mac', handler: async () => ({ rows: [] }) }) }),
    defaultMachine: async () => ({ instanceId: 'hub-mac', displayName: 'hub-mac', role: 'hub' }),
    readJsonRequestBody: async () => ({ pluginId: 'voice', op: 'search', args: {} }),
    sendJsonResponse: writer,
  };

  // No guard at all (an un-mounting mistake): refuse, never serve the op to an unknown caller.
  await pluginRemote.handlePluginOpsRequest({}, {}, ownDeps);
  // A guard that says "not loopback" (a peer CTM, a relayed socket).
  await pluginRemote.handlePluginOpsRequest({}, {}, { ...ownDeps, isLoopbackRequest: () => false });

  assert.deepEqual(send, [
    { status: 403, payload: { ok: false, code: 'loopback_only' } },
    { status: 403, payload: { ok: false, code: 'loopback_only' } },
  ]);
});

// ---------------------------------------------------------------------------------------------
// install()

test('install(): wires api.remote.call to the router, and a second call replaces the same seam', async () => {
  const host = fakeHost({ op: anOp({ owner: 'hub-mac', handler: async (args) => ({ got: args }) }) });
  pluginRemote.install({ deps: { pluginHost: host, defaultMachine: async () => ({ instanceId: 'hub-mac', displayName: 'hub-mac', role: 'hub' }) } });

  assert.equal(typeof host.installed, 'function', 'the host caller is installed');
  assert.deepEqual(await host.installed('voice', 'search', { q: 3 }, {}), { ok: true, result: { got: { q: 3 } } });

  const first = host.installed;
  pluginRemote.install({ deps: { pluginHost: host } });
  assert.notEqual(host.installed, first, 'install() is idempotent — it replaces, never stacks');
  assert.equal(typeof host.installed, 'function');

  // Two entry points install in one process (plugin-jobs.js contributes the machine resolver,
  // plugin-search-fanout.js contributes nothing); the later bare call must not erase the former.
  assert.deepEqual(
    await host.installed('voice', 'search', { q: 4 }, {}),
    { ok: true, result: { got: { q: 4 } } },
    'the machine resolver contributed by the first install() still routes the op locally',
  );
});

test('install() without a machine resolver: the fallback identity is the real one with role unknown', () => {
  const machine = pluginRemote.defaultLocalMachine();
  assert.equal(typeof machine.instanceId, 'string');
  assert.equal(machine.displayName.length > 0, true, 'os.hostname() is the display name');
  assert.equal(machine.role, 'unknown', 'a process that never resolved its role must not guess');
  assert.equal(pluginRemote.isOwnerSpec(machine, machine.instanceId), true, 'it can still answer an instanceId owner spec');
  assert.equal(pluginRemote.isOwnerSpec(machine, machine.displayName), true);
  assert.equal(pluginRemote.isOwnerSpec(machine, 'hub'), null, "an unknown role never claims the 'hub' op — see the routing test above");
});

// ---------------------------------------------------------------------------------------------

test('owner-spec rule: the machine-side vocabulary, with an unanswerable identity as null', () => {
  const { isOwnerSpec } = pluginRemote;
  assert.equal(isOwnerSpec({ instanceId: 'hub-mac', displayName: 'hub-mac', role: 'hub' }, 'hub-mac'), true);
  assert.equal(isOwnerSpec({ instanceId: 'hub-mac', displayName: 'hub-mac.internal', role: 'hub' }, 'HUB-MAC'), true);
  assert.equal(isOwnerSpec({ instanceId: 'hub-mac', displayName: 'hub-mac', role: 'hub' }, 'hub'), true);
  assert.equal(isOwnerSpec({ instanceId: 'hub-mac', displayName: 'hub-mac', role: 'box' }, 'hub'), false);
  assert.equal(isOwnerSpec({ instanceId: '', displayName: '', role: 'unknown' }, 'hub'), null);
  assert.equal(isOwnerSpec({ instanceId: '', displayName: '', role: 'hub' }, 'hub-mac'), null);
  assert.equal(isOwnerSpec({ instanceId: 'a', displayName: 'a' }, undefined), null);
});

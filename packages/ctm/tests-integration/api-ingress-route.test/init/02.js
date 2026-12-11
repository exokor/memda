'use strict';
const S = require('../state');
const presponseRecorder = require('../parts/01-response-recorder');
// The delivery-lifecycle contracts live in their own part so this entry
// stays inside the per-file cap. Registered at the END of this file (below), where the fixtures it
// needs are already in scope.
const { registerDeliveryContracts } = require('../parts/02-delivery-contracts');
// The source-authority response contracts live in their own
// cohesive part so this entry stays inside the per-file cap. Registered at the END of this file.
const { registerSourceAuthorityContracts } = require('../parts/03-source-authority-contracts');
// Integration: the portable-repository contracts live in their own
// cohesive part for the same per-file-cap reason. Registered at the END of this file.
const { registerPortableScopeContracts } = require('../parts/04-portable-scope-contracts');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const test = require('node:test');

// The ATTEMPT lane rides the SAME recordSessionDiagnostic sink as the delivery ledger, so
// the delivery assertions below filter to their own kind. The delivery verdicts are unchanged — an
// attempt record merely sits beside them.
const deliveryRows = (rows) => rows.filter((row) => row.kind === S.agentMemoryApi.DELIVERY_DIAGNOSTIC);
const attemptRows = (rows) => rows.filter((row) => row.kind === S.agentMemoryApi.ATTEMPT_DIAGNOSTIC);

// A deterministic MONOTONIC elapsed source for the attempt lane. Each call advances by
// `step` ms, so one prepare reports exactly `step` ms of elapsed time with no real timing and no
// wall-clock reading anywhere (the epoch `clock` above stays the receipt-TTL authority).
function monotonicStep(step = 5) {
  let now = 0;
  return () => { now += step; return now; };
}

test('API: the context route refuses an unknown/stale identity with an empty context and no recall', async () => {
  const calls = [];
  const sessions = { 'sess-1': presponseRecorder.claudeSession() };
  S.agentMemoryApi.configure({
    clock: presponseRecorder.fakeClock(),
    getSession: (id) => sessions[id] || null,
    getRepositoryIdentity: () => '/repo/ctm',
    recall: (input) => { calls.push(input); return { status: 'ok', prompt_context: 'PRIVATE', included_ids: [] }; },
  });
  await presponseRecorder.withRuntimeToken('tok', async () => {
    const post = async (payload) => {
      const req = presponseRecorder.jsonRequest(payload, S.bearer('tok'));
      const res = presponseRecorder.responseRecorder();
      S.agentMemoryApi.handleContext(req, res);
      req.send();
      await res.ended;
      return { status: res.status, body: JSON.parse(res.body) };
    };
    const unknown = await post({ ctm_session_id: 'sess-gone', provider_session_id: 'prov-1', process_generation: 7, client: 'claude', prompt: 'p' });
    assert.equal(unknown.status, 403);
    assert.equal(unknown.body.status, 'refused');
    assert.equal(unknown.body.context, '');
    assert.equal(unknown.body.receipt_id, null);
    assert.doesNotMatch(JSON.stringify(unknown.body), /PRIVATE/);

    const stale = await post({ ctm_session_id: 'sess-1', provider_session_id: 'prov-OTHER', process_generation: 7, client: 'claude', prompt: 'p' });
    assert.equal(stale.status, 403);
    assert.equal(stale.body.reason, 'identity_mismatch');

    // A delegated worker is refused outright, never resolved up to its lead.
    sessions['sess-worker'] = presponseRecorder.claudeSession({ id: 'sess-worker', agentRole: 'worker' });
    const worker = await post({ ctm_session_id: 'sess-worker', provider_session_id: 'prov-1', process_generation: 7, client: 'claude', prompt: 'p' });
    assert.equal(worker.status, 403);
    assert.equal(worker.body.reason, 'identity_unresolved');
  });
  assert.deepEqual(calls, []);
});

test('API: the context route rejects a malformed or oversized body', async () => {
  S.agentMemoryApi.configure({ clock: presponseRecorder.fakeClock(), recall: () => ({ status: 'ok', prompt_context: 'c', included_ids: [] }) });
  await presponseRecorder.withRuntimeToken('tok', async () => {
    const raw = async (body) => {
      const req = presponseRecorder.jsonRequest(body, S.bearer('tok'));
      const res = presponseRecorder.responseRecorder();
      S.agentMemoryApi.handleContext(req, res);
      req.send();
      await res.ended;
      return { status: res.status, body: JSON.parse(res.body) };
    };
    const malformed = await raw('{not json');
    assert.equal(malformed.status, 400);
    assert.deepEqual(malformed.body, { ok: false, error: 'malformed_json' });
    const tooLarge = await raw(`{"pad":"${'x'.repeat(S.agentMemoryApi.MAX_CONTEXT_BODY_BYTES)}"}`);
    assert.equal(tooLarge.status, 400);
    assert.deepEqual(tooLarge.body, { ok: false, error: 'body_too_large' });
    // The cap counts BYTES, not JS characters: this body is only 20,009 characters but 40,009 UTF-8
    // bytes, so a character-counted cap would have let it through.
    const multibyteLarge = await raw(`{"pad":"${'é'.repeat(20_000)}"}`);
    assert.equal(multibyteLarge.status, 400);
    assert.deepEqual(multibyteLarge.body, { ok: false, error: 'body_too_large' });
  });
});

test('API: an invalid UTF-8 body is rejected, never decoded into replacement characters', async () => {
  const prompts = [];
  S.agentMemoryApi.configure({
    clock: presponseRecorder.fakeClock(),
    getSession: () => presponseRecorder.claudeSession(),
    getRepositoryIdentity: () => '/repo/ctm',
    recall: ({ query }) => { prompts.push(query); return { status: 'ok', prompt_context: 'c', included_ids: [] }; },
  });
  await presponseRecorder.withRuntimeToken('tok', async () => {
    const raw = async (bytes) => {
      const req = presponseRecorder.request();
      req.headers = S.bearer('tok');
      const res = presponseRecorder.socketResponse();
      S.agentMemoryApi.handleContext(req, res);
      req.emit('data', bytes);
      req.emit('end');
      await res.ended;
      return { status: res.status, body: JSON.parse(res.body) };
    };
    // A lone 0xFF can never appear in UTF-8: a replacing decoder would have handed the broker a
    // prompt containing U+FFFD instead of refusing the body.
    const invalid = await raw(Buffer.concat([
      Buffer.from('{"ctm_session_id":"sess-1","prompt":"A'),
      Buffer.from([0xff, 0xfe]),
      Buffer.from('B"}'),
    ]));
    assert.equal(invalid.status, 400);
    assert.deepEqual(invalid.body, { ok: false, error: 'malformed_json' });

    // A stream that ENDS mid-character (the first two bytes of '€') is malformed too.
    const truncated = await raw(Buffer.concat([
      Buffer.from('{"ctm_session_id":"sess-1","prompt":"'),
      Buffer.from([0xe2, 0x82]),
    ]));
    assert.equal(truncated.status, 400);
    assert.deepEqual(truncated.body, { ok: false, error: 'malformed_json' });
  });
  assert.deepEqual(prompts, [], 'no malformed body ever reaches retrieval');
});

test('API: a multibyte body split across chunks is reassembled, not corrupted', async () => {
  const prompts = [];
  S.agentMemoryApi.configure({
    clock: presponseRecorder.fakeClock(),
    getSession: (id) => (id === 'sess-1' ? presponseRecorder.claudeSession() : null),
    getRepositoryIdentity: () => '/repo/ctm',
    recall: ({ query }) => { prompts.push(query); return { status: 'ok', prompt_context: 'c', included_ids: [] }; },
  });
  await presponseRecorder.withRuntimeToken('tok', async () => {
    const payload = JSON.stringify({
      ctm_session_id: 'sess-1', provider_session_id: 'prov-1', process_generation: 7, client: 'claude', prompt: 'héllo wörld — 日本語',
    });
    const bytes = Buffer.from(payload);
    const splitAt = bytes.indexOf(Buffer.from('é')) + 1; // one byte INTO the two-byte 'é'
    const req = presponseRecorder.request();
    req.headers = S.bearer('tok');
    const res = presponseRecorder.socketResponse();
    S.agentMemoryApi.handleContext(req, res);
    req.emit('data', bytes.subarray(0, splitAt));
    req.emit('data', bytes.subarray(splitAt));
    req.emit('end');
    await res.ended;
    assert.equal(res.status, 200, res.body);
  });
  assert.deepEqual(prompts, ['héllo wörld — 日本語'], 'the multibyte prompt crosses byte-identical');
});

test('API: a response already ended or destroyed when the recall resolves is never recorded as delivered', async () => {
  const rows = [];
  S.agentMemoryApi.configure({
    clock: presponseRecorder.fakeClock(),
    getSession: () => presponseRecorder.claudeSession(),
    getRepositoryIdentity: () => '/repo/ctm',
    recordSessionDiagnostic: (id, kind, details) => rows.push({ id, kind, details }),
    recall: () => ({ status: 'ok', prompt_context: 'c', included_ids: [] }),
  });
  await presponseRecorder.withRuntimeToken('tok', async () => {
    for (const torn of ['writableEnded', 'destroyed']) {
      rows.length = 0;
      const req = presponseRecorder.jsonRequest({ ctm_session_id: 'sess-1', provider_session_id: 'prov-1', process_generation: 7, client: 'claude', prompt: 'p' }, S.bearer('tok'));
      const res = presponseRecorder.socketResponse();
      res[torn] = true; // this response's channel was already torn down before our own send
      S.agentMemoryApi.handleContext(req, res);
      req.send();
      await S.flush();
      await S.flush();
      assert.equal(res.body, '', `${torn}: nothing was written to a torn-down response`);
      assert.deepEqual(deliveryRows(rows).map((row) => row.details.outcome), ['selected', 'failed'], `${torn}: a torn-down response never delivers`);
      // Torn down BEFORE a listener could be attached — its own fixed stage, not inferred.
      assert.deepEqual(deliveryRows(rows).map((row) => row.details.carrier_stage), ['selected', 'pre_handoff_teardown'], torn);
      assert.equal(res.listenerCount('finish'), 0, `${torn}: no listener waits for an event that already happened`);
      assert.equal(res.listenerCount('close'), 0);
      // …but a torn-down response is still a live EventEmitter that can emit a late `error`, so the
      // ONE permanent no-op sink is armed for it. No tracking listener is added.
      assert.equal(res.listenerCount('error'), 1, `${torn}: the one permanent error sink is still armed`);
      assert.doesNotThrow(() => { res.emit('error'); res.emit('error'); }, `${torn}: repeated late errors are safe`);
      assert.deepEqual(deliveryRows(rows).map((row) => row.details.outcome), ['selected', 'failed'], `${torn}: a late error records no second outcome`);
    }
  });
});

test('API: a response with no observable lifecycle is failed, never a fabricated delivered', async () => {
  const rows = [];
  S.agentMemoryApi.configure({
    clock: presponseRecorder.fakeClock(),
    getSession: () => presponseRecorder.claudeSession(),
    getRepositoryIdentity: () => '/repo/ctm',
    recordSessionDiagnostic: (id, kind, details) => rows.push({ id, kind, details }),
    recall: () => ({ status: 'ok', prompt_context: 'c', included_ids: [] }),
  });
  await presponseRecorder.withRuntimeToken('tok', async () => {
    const req = presponseRecorder.jsonRequest({ ctm_session_id: 'sess-1', provider_session_id: 'prov-1', process_generation: 7, client: 'claude', prompt: 'p' }, S.bearer('tok'));
    // A response double that cannot report ANY lifecycle event: an unverifiable hand-off must not be
    // recorded as a delivery, and the briefing must still be written (no throw, no 503).
    const res = {
      status: 0,
      body: '',
      writableEnded: false,
      destroyed: false,
      writeHead(status) { this.status = status; return this; },
      end(body) { this.body = String(body || ''); this.writableEnded = true; return this; },
    };
    S.agentMemoryApi.handleContext(req, res);
    req.send();
    await S.flush();
    await S.flush();
    assert.equal(res.status, 200, 'the briefing is still handed to the handler');
    assert.equal(JSON.parse(res.body).status, 'ok');
    assert.deepEqual(deliveryRows(rows).map((row) => row.details.outcome), ['selected', 'failed'], 'no fabricated delivered');
    // No observable lifecycle at all is `unobservable_handoff`, never a claimed hand-off.
    assert.deepEqual(deliveryRows(rows).map((row) => row.details.carrier_stage), ['selected', 'unobservable_handoff']);
  });
});

test('API: scope resolves the live root session to the canonical repository, never the caller cwd', async () => {
  const rows = [];
  const sessions = { 'sess-root': presponseRecorder.claudeSession({ id: 'sess-root', sessionToken: 'prov-root', _modelProcessGeneration: 12 }) };
  // The live map resolves BOTH the CTM id and the current provider id to the very same object, as
  // broadcastAnalysis.findLiveSessionByAnyId does in production.
  const liveById = { 'sess-root': sessions['sess-root'], 'prov-root': sessions['sess-root'] };
  S.agentMemoryApi.configure({
    clock: presponseRecorder.fakeClock(),
    getSession: (id) => sessions[id] || null,
    findLiveSessionByAnyId: (id) => liveById[String(id)] || null,
    getRepositoryIdentity: (session) => (session.id === 'sess-root' ? '/repo/ctm' : null),
    recordSessionDiagnostic: (id, kind, details) => rows.push({ id, kind, details }),
  });
  await presponseRecorder.withRuntimeToken('tok', async () => {
    const scope = async (query) => {
      const req = presponseRecorder.request('GET');
      req.headers = S.bearer('tok');
      const res = presponseRecorder.responseRecorder();
      S.agentMemoryApi.handleScope(req, res, new URL(`http://localhost/api/agent-memory/scope?${query}`));
      return { status: res.status, body: JSON.parse(res.body) };
    };
    // The caller may name the session by its CTM id OR its CURRENT provider id; the caller's own cwd
    // and repository claims are extra query noise that must never become the identity.
    for (const id of ['sess-root', 'prov-root']) {
      const ok = await scope(`agent_session_id=${id}&cwd=/tmp/evil-repo&repository_id=/tmp/evil-repo`);
      assert.equal(ok.status, 200, id);
      const { native_memory: nativeMemory, ...identity } = ok.body;
      assert.deepEqual(identity, {
        ok: true,
        session_id: 'sess-root',
        provider_session_id: 'prov-root',
        repository_id: '/repo/ctm',
        // The SEPARATE nullable portable axis is always present. No portable resolver is
        // wired in this case (and none may ever come from the caller's query noise), so it is null.
        memory_repository_id: null,
        process_generation: 12,
        client: 'claude',
      }, id);
      // The trusted native locator bindings ride beside the identity. No builder is
      // configured in this test, so the set is empty — never guessed — and the answer SAYS so with
      // the fixed `native_binding_unavailable` code rather than an indistinguishable empty array.
      assert.deepEqual(nativeMemory.bindings, [], id);
      assert.deepEqual(nativeMemory.version, 1, id);
      assert.ok(nativeMemory.reasons.includes('native_binding_unavailable'), id);
      assert.equal(JSON.stringify(ok.body).includes('/tmp/evil-repo'), false, 'the caller cwd is never an identity');
    }
  });
  assert.deepEqual(rows.map((row) => row.details), [{ ok: true }, { ok: true }], 'scope records its verdict and nothing else');
});

test('API: scope refuses an old provider alias and a session object replaced under the same CTM id', async () => {
  const current = presponseRecorder.claudeSession({ id: 'sess-root', sessionToken: 'prov-root' });
  let live = current;
  const map = { 'sess-root': current, 'prov-root': current, 'old-provider': current };
  S.agentMemoryApi.configure({
    clock: presponseRecorder.fakeClock(),
    getSession: () => live,
    findLiveSessionByAnyId: (id) => map[String(id)] || null,
  });
  await presponseRecorder.withRuntimeToken('tok', async () => {
    const scope = async (id) => {
      const req = presponseRecorder.request('GET');
      req.headers = S.bearer('tok');
      const res = presponseRecorder.responseRecorder();
      S.agentMemoryApi.handleScope(req, res, new URL(`http://localhost/api/agent-memory/scope?agent_session_id=${id}`));
      return { status: res.status, body: JSON.parse(res.body) };
    };
    // The live map still resolves an OLD provider alias to this session, but that id is neither the
    // session's CTM id nor its current provider id — it must not be handed a scope.
    assert.deepEqual(await scope('old-provider'), { status: 409, body: { ok: false, error: 'stale_identity' } });
    // The object under the same CTM id was REPLACED (a resumed session): the ids still match, so only
    // the exact-object re-read can tell that this is no longer the live session.
    live = { ...current };
    assert.deepEqual(await scope('sess-root'), { status: 409, body: { ok: false, error: 'stale_identity' } });
    assert.deepEqual(await scope('prov-root'), { status: 409, body: { ok: false, error: 'stale_identity' } });
  });
});

test('API: scope refuses unknown, stale, child and delegated-worker callers rather than substituting a parent', async () => {
  const sessions = { 'sess-root': presponseRecorder.claudeSession({ id: 'sess-root' }) };
  S.agentMemoryApi.configure({
    clock: presponseRecorder.fakeClock(),
    getSession: (id) => sessions[id] || null,
    findLiveSessionByAnyId: (id) => sessions[String(id)] || null,
  });
  await presponseRecorder.withRuntimeToken('tok', async () => {
    const scope = async (query) => {
      const req = presponseRecorder.request('GET');
      req.headers = S.bearer('tok');
      const res = presponseRecorder.responseRecorder();
      S.agentMemoryApi.handleScope(req, res, new URL(`http://localhost/api/agent-memory/scope?${query}`));
      return { status: res.status, body: JSON.parse(res.body) };
    };
    assert.deepEqual(await scope('agent_session_id='), { status: 400, body: { ok: false, error: 'agent_session_id_required' } });
    assert.deepEqual(await scope('agent_session_id=sess-gone'), { status: 404, body: { ok: false, error: 'session_unknown' } });
    // A subagent/child id is not a live session of its own: refused, never resolved up to its parent.
    assert.deepEqual(await scope('agent_session_id=sub-agent-1'), { status: 404, body: { ok: false, error: 'session_unknown' } });
    sessions['sess-worker'] = presponseRecorder.claudeSession({ id: 'sess-worker', agentRole: 'worker' });
    assert.deepEqual(await scope('agent_session_id=sess-worker'), { status: 409, body: { ok: false, error: 'delegated_worker' } });
    // A session whose two provider ids disagree, or whose process generation is unknown, has no
    // trustworthy identity to hand out.
    sessions['sess-conflict'] = presponseRecorder.claudeSession({ id: 'sess-conflict', _claudeSessionId: 'other-provider' });
    assert.deepEqual(await scope('agent_session_id=sess-conflict'), { status: 409, body: { ok: false, error: 'provider_conflict' } });
    sessions['sess-nogen'] = { id: 'sess-nogen', cmd: 'claude', sessionToken: 'prov-nogen' };
    assert.deepEqual(await scope('agent_session_id=sess-nogen'), { status: 409, body: { ok: false, error: 'generation_unknown' } });
    // The live map names a session the exact re-read no longer has: stale, never a historical fallback.
    S.agentMemoryApi.configure({
      clock: presponseRecorder.fakeClock(),
      getSession: () => null,
      findLiveSessionByAnyId: () => ({ id: 'sess-root' }),
    });
    assert.deepEqual(await scope('agent_session_id=sess-root'), { status: 409, body: { ok: false, error: 'stale_identity' } });
  });
});

test('ingress: an authenticated UserPromptSubmit appends exactly one memory notice and never hands telemetry the query', async () => {
  const observed = [];
  // PRODUCTION SHAPE: only recordSessionDiagnostic is supplied, so the notice's receipt must be
  // observable through the default delivery sink — never through a test-only recordDelivery hook.
  const rows = [];
  S.agentMemoryApi.configure({
    clock: presponseRecorder.fakeClock(),
    monotonicNow: monotonicStep(),
    getSession: (id) => (id === 'sess-1' ? presponseRecorder.claudeSession() : null),
    getRepositoryIdentity: () => '/repo/ctm',
    recordSessionDiagnostic: (id, kind, details) => rows.push({ id, kind, details }),
    recall: () => ({ status: 'ok', prompt_context: 'earlier: closing the loop on </memda-memory> injection', included_ids: ['m1'] }),
  });
  S.ingressApi.configure(presponseRecorder.baseDeps({
    dbModule: { listTerminalWorkerSessionsSince: () => [], getWorkerSession: () => null, updateWorkerSession: () => true },
    telemetryReceiver: { ...presponseRecorder.baseDeps().telemetryReceiver, hookClaude: (route, payload) => { observed.push([route, payload]); return { matched: true }; } },
    agentMemoryApi: S.agentMemoryApi,
  }));
  const payload = {
    ctm_id: 'sess-1',
    session_id: 'prov-1',
    process_generation: 7,
    hook_event_name: 'UserPromptSubmit',
    prompt_head: 'MY RAW PROMPT',
    memory_query: 'MY RAW PROMPT',
  };
  const res = await presponseRecorder.withRuntimeToken('tok', async () => {
    const req = presponseRecorder.jsonRequest(payload, S.bearer('tok'));
    const response = presponseRecorder.socketResponse();
    S.ingressApi.handleClaudeHook(req, response, new URL('http://localhost/hook/claude/start'));
    req.send();
    await response.ended;
    return response;
  });
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.notices.length, 1, 'exactly one memory notice and no worker notices');
  assert.match(body.notices[0].text, /<memda-memory trust="untrusted" source="memda">/);
  assert.match(body.notices[0].text, /closing the loop on <\\\/memda-memory> injection/, 'a record cannot close the delimiter');
  assert.doesNotMatch(body.notices[0].text, /MY RAW PROMPT/, 'the notice carries the recall result, not the prompt');
  assert.deepEqual(observed.map(([route]) => route), ['start']);
  assert.equal(observed[0][1].prompt_head, 'MY RAW PROMPT', 'the audit fields are unchanged');
  assert.equal('memory_query' in observed[0][1], false, 'the private recall query never reaches telemetry');
  assert.equal(JSON.stringify(rows).includes('MY RAW PROMPT'), false, 'nor a diagnostic');
  assert.deepEqual(deliveryRows(rows).map((row) => row.details.outcome), ['selected'], 'the notice is recorded as selected before hand-off');
  assert.equal(body.notices[0].receipt_id, deliveryRows(rows)[0].details.receipt_id);
  // The ingress path reaches the SAME observed broker, so it gets exactly one attempt — no
  // per-ingress duplicate — and its client is the trusted 'claude' identity, never caller text.
  assert.deepEqual(attemptRows(rows).map((row) => row.details), [
    { status: 'ok', reason: null, client: 'claude', included: 1, receipt_id: body.notices[0].receipt_id, elapsed_ms: 5, observation: null, backend_codes: [] },
  ]);

  // The response's finish is the delivery acknowledgement — handed off, not read by the model.
  res.emit('finish');
  res.emit('close');
  await S.flush();
  assert.deepEqual(deliveryRows(rows).map((row) => row.details.outcome), ['selected', 'delivered']);
  assert.equal(attemptRows(rows).length, 1, 'delivery never adds a second attempt');
});

// The DELIVERY OBSERVER only exists once a receipt does. While the recall is still pending the ingress
// has not reached registerMemoryDeliveryLifecycle at all, so nothing — not even the permanent `error`
// sink — is attached to the response yet. The observer (and the one sink) appears with the SELECTION,
// after the recall settles; the assertions below follow that causal order instead of assuming it.
test('ingress: a socket already closed while the recall was pending is acknowledged failed once it settles, keeping only the permanent sink', async () => {
  const rows = [];
  let release = null;
  S.agentMemoryApi.configure({
    clock: presponseRecorder.fakeClock(),
    getSession: () => presponseRecorder.claudeSession(),
    getRepositoryIdentity: () => '/repo/ctm',
    recordSessionDiagnostic: (id, kind, details) => rows.push({ id, kind, details }),
    recall: () => new Promise((resolve) => { release = () => resolve({ status: 'ok', prompt_context: 'c', included_ids: [] }); }),
  });
  S.ingressApi.configure(presponseRecorder.baseDeps({
    dbModule: { listTerminalWorkerSessionsSince: () => [], getWorkerSession: () => null, updateWorkerSession: () => true },
    telemetryReceiver: { ...presponseRecorder.baseDeps().telemetryReceiver, hookClaude: () => ({ matched: true }) },
    agentMemoryApi: S.agentMemoryApi,
  }));
  const res = await presponseRecorder.withRuntimeToken('tok', async () => {
    const req = presponseRecorder.jsonRequest({ ctm_id: 'sess-1', session_id: 'prov-1', process_generation: 7, hook_event_name: 'UserPromptSubmit', memory_query: 'p' }, S.bearer('tok'));
    const response = presponseRecorder.socketResponse();
    response.destroyed = true; // the client went away while the recall was still in flight
    S.ingressApi.handleClaudeHook(req, response, new URL('http://localhost/hook/claude/start'));
    req.send();
    await S.flush();
    return response;
  });
  // Still PENDING: no receipt has been minted, so no observer is armed yet — nothing waits for an event
  // that already happened, and nothing is attached that could record a verdict.
  assert.equal(res.listenerCount('finish'), 0, 'no listener waits for an event that already happened');
  assert.equal(res.listenerCount('close'), 0);
  assert.equal(res.listenerCount('error'), 0, 'the observer is not armed while the recall is still pending');
  assert.deepEqual(rows, [], 'nothing is recorded while the recall is still pending');

  // Now let the recall settle, and let the causal chain run: the broker mints the selection, the
  // ingress registers the observer on the ALREADY-DESTROYED response, and that response settles
  // `failed` exactly once with its own fixed stage.
  release();
  await S.flush();
  await S.flush();
  assert.deepEqual(deliveryRows(rows).map((row) => [row.details.outcome, row.details.carrier_stage]),
    [['selected', 'selected'], ['failed', 'pre_handoff_teardown']], 'a closed socket never delivers');
  // A torn-down response is still a live EventEmitter that can emit a late `error`, so
  // exactly ONE permanent no-op sink is left behind — and only that sink: no tracking listener remains.
  assert.equal(res.listenerCount('finish'), 0, 'no listener waits for an event that already happened');
  assert.equal(res.listenerCount('close'), 0);
  assert.equal(res.listenerCount('error'), 1, 'exactly one permanent sink is left behind');
  assert.doesNotThrow(() => { res.emit('error'); res.emit('error'); }, 'repeated late errors are safe');
  assert.deepEqual(deliveryRows(rows).map((row) => row.details.outcome), ['selected', 'failed'],
    'a late error adds no second outcome');
});


test('ingress: no bearer, a non-UserPromptSubmit route, or a degraded recall leaves the hook body byte-identical', async () => {
  const attempts = [];
  S.agentMemoryApi.configure({
    clock: presponseRecorder.fakeClock(),
    getSession: () => presponseRecorder.claudeSession(),
    getRepositoryIdentity: () => '/repo/ctm',
    recall: (input) => { attempts.push(input); return input.query === 'DEGRADE ME' ? { status: 'degraded' } : { status: 'ok', prompt_context: 'PRIVATE', included_ids: [] }; },
  });
  S.ingressApi.configure(presponseRecorder.baseDeps({
    dbModule: { listTerminalWorkerSessionsSince: () => [], getWorkerSession: () => null, updateWorkerSession: () => true },
    telemetryReceiver: { ...presponseRecorder.baseDeps().telemetryReceiver, hookClaude: () => ({ matched: true }) },
    agentMemoryApi: S.agentMemoryApi,
  }));
  const send = async (route, payload, headers) => {
    const req = presponseRecorder.jsonRequest(payload, headers);
    const res = presponseRecorder.responseRecorder();
    S.ingressApi.handleClaudeHook(req, res, new URL(`http://localhost/hook/claude/${route}`));
    req.send();
    await res.ended;
    return { status: res.status, body: JSON.parse(res.body) };
  };
  await presponseRecorder.withRuntimeToken('tok', async () => {
    const tool = await send('PostToolUse', { ctm_id: 'sess-1', session_id: 'prov-1', process_generation: 7, hook_event_name: 'PostToolUse', memory_query: 'MY RAW PROMPT' }, S.bearer('tok'));
    assert.deepEqual(tool.body, {}, 'a tool route never carries memory, whatever the payload says');
    const degraded = await send('start', { ctm_id: 'sess-1', session_id: 'prov-1', process_generation: 7, hook_event_name: 'UserPromptSubmit', memory_query: 'DEGRADE ME' }, S.bearer('tok'));
    assert.deepEqual(degraded.body, {}, 'a degraded recall appends nothing');
  });
  await presponseRecorder.withRuntimeToken(null, async () => {
    const unauthenticated = await send('start', { ctm_id: 'sess-1', session_id: 'prov-1', process_generation: 7, hook_event_name: 'UserPromptSubmit', memory_query: 'MY RAW PROMPT' }, {});
    assert.deepEqual(unauthenticated.body, {}, 'an unauthenticated hook gets no context at all');
    const wrongToken = await send('start', { ctm_id: 'sess-1', session_id: 'prov-1', process_generation: 7, hook_event_name: 'UserPromptSubmit', memory_query: 'MY RAW PROMPT' }, S.bearer('wrong'));
    assert.deepEqual(wrongToken.body, {}, 'nor does the wrong bearer');
  });
  assert.deepEqual(attempts.map((a) => a.query), ['DEGRADE ME'], 'only the authenticated UserPromptSubmit reached recall');
});


test('transport: requestJson stops reading at maxResponseBytes and cleans up its abort listener', async () => {
  const port = await S.pickPortNumber();
  const padding = 'y'.repeat(20_000);
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, pad: padding }));
  });
  server.on('clientError', () => { /* expected: the client destroys the socket once the cap is crossed */ });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  try {
    const controller = new AbortController();
    await assert.rejects(
      () => S.requestJson('/mcp', { method: 'POST', port, token: '', body: { ping: 1 }, signal: controller.signal, maxResponseBytes: 1024 }),
      (error) => error && error.code === 'MEMDA_RESPONSE_TOO_LARGE',
    );
    assert.equal(S.getEventListeners(controller.signal, 'abort').length, 0, 'the abort listener is removed on the reject path');

    const unbounded = await S.requestJson('/mcp', { method: 'POST', port, token: '', body: { ping: 1 }, signal: controller.signal });
    assert.equal(unbounded.status, 200);
    assert.equal(unbounded.json.pad.length, padding.length, 'a caller that omits the cap keeps the read it always had');
    assert.equal(S.getEventListeners(controller.signal, 'abort').length, 0, 'and on the resolve path');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('transport: a response closed before it completes rejects instead of hanging, and cleans up its abort listener', async () => {
  const port = await S.pickPortNumber();
  const sockets = new Set();
  // A clean FIN mid-body (promised 100 bytes, delivered 11): no `end` ever arrives, so only the
  // response's own `aborted`/`close` notification can settle this request.
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    // CONSUME the request bytes. A paused server socket retains the unread POST body, never observes
    // the peer's EOF, and leaves `server.close()` waiting forever for a connection that is already
    // gone — the teardown hang this fixture used to cause.
    socket.resume();
    socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n');
    socket.write('{"partial":');
    socket.end();
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  try {
    const controller = new AbortController();
    await assert.rejects(
      () => S.requestJson('/mcp', { method: 'POST', port, token: '', body: { ping: 1 }, signal: controller.signal, maxResponseBytes: 65536 }),
      (error) => error && error.code === 'MEMDA_RESPONSE_ABORTED',
    );
    assert.equal(S.getEventListeners(controller.signal, 'abort').length, 0, 'the abort listener is removed on the premature-close path');
  } finally {
    // Deterministic cleanup: every fixture socket is torn down before the close is awaited.
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('transport: the extracted json-request factory owns the transport and requires its sources', () => {
  const { createJsonRequest } = require('../../../lib/memda-json-request');
  assert.throws(() => createJsonRequest({}), /createJsonRequest requires getPort, getToken and causalHeadersForRequest/);
  assert.throws(() => createJsonRequest({ getPort: () => 1, getToken: () => '' }), TypeError);
  const jsonRequest = createJsonRequest({ getPort: () => 1, getToken: () => '', causalHeadersForRequest: () => ({}) });
  assert.equal(typeof jsonRequest, 'function');
});

test('transport: createMemdaRecall sends the recall through the MCP JSON-RPC tools/call envelope', async () => {
  const calls = [];
  const recall = S.brokerModule.createMemdaRecall({
    port: 3457,
    token: 'tok',
    requestJson: async (pathname, options) => {
      calls.push({ pathname, options });
      return {
        status: 200,
        json: {
          jsonrpc: '2.0',
          id: 1,
          result: { structuredContent: { status: 'ok', prompt_context: 'from structuredContent', included_ids: ['m1'] } },
        },
      };
    },
  });
  const result = await recall({ query: 'q', budget: 1800, limit: 5, parent_agent_session_id: 'prov-1', client: 'claude', signal: new AbortController().signal });
  assert.equal(result.status, 'ok');
  assert.equal(result.prompt_context, 'from structuredContent');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].pathname, '/mcp');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.port, 3457);
  assert.equal(calls[0].options.maxResponseBytes, 65536);
  // The automatic hook's own recall tags its surface and passes the PROVED identity's
  // client as a bounded transport label — supplied internally, never from the prompt or an argument.
  assert.deepEqual(calls[0].options.headers, {
    'X-Memda-Memory-Surface': 'automatic',
    'X-Memda-Memory-Client': 'claude',
  });
  assert.deepEqual(calls[0].options.body, {
    jsonrpc: '2.0',
    id: calls[0].options.body.id,
    method: 'tools/call',
    params: { name: 'memda_memory_recall', arguments: { query: 'q', budget: 1800, limit: 5, parent_agent_session_id: 'prov-1' } },
  });
  assert.equal(typeof calls[0].options.body.id, 'number');

  // A content-only tool result is decoded too; HTTP/JSON-RPC/tool errors and malformed bodies degrade.
  const contentOnly = S.brokerModule.decodeToolResponse({ status: 200, json: { result: { content: [{ type: 'text', text: JSON.stringify({ status: 'ok', prompt_context: 'from content', included_ids: [] }) }] } } });
  assert.equal(contentOnly.prompt_context, 'from content');
  const cases = [
    ['a non-2xx status', { status: 503, json: {} }],
    ['a JSON-RPC error', { status: 200, json: { error: { code: -32000, message: 'nope' } } }],
    ['a tool error', { status: 200, json: { result: { isError: true } } }],
    ['a non-JSON text block', { status: 200, json: { result: { content: [{ type: 'text', text: 'not json' }] } } }],
    ['no result at all', { status: 200, json: {} }],
    ['a response with no status', null],
  ];
  for (const [name, response] of cases) {
    const decoded = S.brokerModule.decodeToolResponse(response);
    assert.equal(decoded.status, 'degraded', name);
    assert.equal(decoded.context, '', name);
  }
});

// ── Bootstrap seam: server/init/13.js -> lib/agent-memory-bootstrap.js ──────────────────────
// init/13.js is a SPLIT file: its plan (lint/split-plans/packages-ctm-server.json) pairs every
// emitted top-level statement with the line range it held before the split, so ONE extra statement
// there costs packages/ctm/server.js its source-order view for every test that slices it by
// name. The memory bootstrap therefore lives in lib/agent-memory-bootstrap.js and is invoked from a
// single EXISTING physical line — the `recordSessionDiagnostic` property of the ingress configure
// object. These two cases pin the seam's production contract: the exact dependency mapping, one
// configure() then one register(), and that the mapping is what the live route actually resolves
// identity through.
test('bootstrap: the init/13 seam maps exactly its five production dependencies and registers once', () => {
  const memoryBootstrap = require('../../../lib/agent-memory-bootstrap');
  const api = require('../../../lib/api/agent-memory');
  const session = { id: 'sess-1' };
  const describeCalls = [];
  const fakeS = {
    getSession: (id) => (id === session.id ? session : null),
    _workspaceTrackingRuntime: {
      describeSession: (candidate) => {
        describeCalls.push(candidate);
        return candidate === session ? { repo: '/repo/canonical' } : null;
      },
    },
    telemetryReceiver: { captureMemoryHookIdentity: (input) => ({ captured: input }) },
  };
  const fakeBroadcast = { findLiveSessionByAnyId: (id) => (id === session.id ? session : null) };
  const fakeWsOutbound = { recordSessionDiagnostic: () => {} };

  const calls = [];
  let deps = null;
  const realConfigure = api.configure;
  const realRegister = api.register;
  api.configure = (given) => { calls.push('configure'); deps = given; };
  api.register = () => { calls.push('register'); };
  let returned;
  try {
    returned = memoryBootstrap.configureForServer({ S: fakeS, broadcastAnalysis: fakeBroadcast, wsOutbound: fakeWsOutbound });
  } finally {
    api.configure = realConfigure;
    api.register = realRegister;
  }

  assert.equal(returned, api, 'the configured module is what the seam hands the ingress object as `agentMemoryApi`');
  assert.deepEqual(calls, ['configure', 'register'], 'configure before register, exactly one call each');
  assert.deepEqual(Object.keys(deps).sort(),
    ['buildNativeMemoryScope', 'captureMemoryHookIdentity', 'findLiveSessionByAnyId', 'getMemoryRepositoryIdentity', 'getRepositoryIdentity', 'getSession', 'prepareRepositoryIdentity', 'recordSessionDiagnostic', 'resolveSourceBoundAuthority', 'situationNotices'],
    'the mapping is exactly the five inline dependencies, the native-locator builder, the first-turn preparation seam, the source-authority read-pool seam and the portable-repository accessor');
  // The portable accessor is the SAME pure resolver the controlled prompt runtime uses,
  // built from the runtime's own fresh snapshot/descriptor plus the boot-primed host identity.
  assert.equal(typeof deps.getMemoryRepositoryIdentity, 'function', 'the portable accessor crosses the seam');
  assert.equal(typeof deps.buildNativeMemoryScope, 'function', 'the native-locator builder crosses the seam');
  assert.equal(typeof deps.prepareRepositoryIdentity, 'function', 'the optional first-turn preparation seam crosses it too');
  // The source-bound authority lookup is a read-POOL seam — the route never
  // resolves authority on its own thread and never infers it locally.
  assert.equal(typeof deps.resolveSourceBoundAuthority, 'function', 'the source-authority seam crosses the wire');
  assert.equal(deps.getSession, fakeS.getSession);
  assert.equal(deps.findLiveSessionByAnyId, fakeBroadcast.findLiveSessionByAnyId);
  assert.equal(deps.recordSessionDiagnostic, fakeWsOutbound.recordSessionDiagnostic);
  // The canonical repository identity: read from the workspace runtime, never from cwd/caller text.
  assert.equal(deps.getRepositoryIdentity(session), '/repo/canonical');
  assert.equal(deps.getRepositoryIdentity({ id: 'unknown' }), null, 'an undescribable session is null, never guessed');
  assert.deepEqual(describeCalls, [session, { id: 'unknown' }]);
  assert.deepEqual(deps.captureMemoryHookIdentity({ hook_event_name: 'UserPromptSubmit' }), { captured: { hook_event_name: 'UserPromptSubmit' } });
});

test('bootstrap: the live scope route resolves identity through exactly that mapping', async () => {
  const memoryBootstrap = require('../../../lib/agent-memory-bootstrap');
  const api = require('../../../lib/api/agent-memory');
  const session = presponseRecorder.claudeSession(); // { id: 'sess-1', sessionToken: 'prov-1', _modelProcessGeneration: 7 }
  const diagnostics = [];
  let providerLookups = 0;
  const fakeS = {
    getSession: (id) => (id === session.id ? session : null),
    _workspaceTrackingRuntime: { describeSession: (candidate) => (candidate === session ? { repo: '/repo/canonical' } : null) },
    telemetryReceiver: { captureMemoryHookIdentity: () => null },
  };
  const fakeBroadcast = { findLiveSessionByAnyId: (id) => { providerLookups += 1; return id === session.id ? session : null; } };
  const fakeWsOutbound = { recordSessionDiagnostic: (id, kind, details) => diagnostics.push({ id, kind, details }) };

  // register() is NOT driven again: the process-wide router already owns this group (init/01 pins it),
  // and a second registration of the same exact route is a hard error by design.
  const realRegister = api.register;
  api.register = () => {};
  try {
    assert.equal(memoryBootstrap.configureForServer({ S: fakeS, broadcastAnalysis: fakeBroadcast, wsOutbound: fakeWsOutbound }), api);
  } finally {
    api.register = realRegister;
  }

  const res = await presponseRecorder.withRuntimeToken('tok', async () => {
    const req = presponseRecorder.request('GET');
    req.headers = S.bearer('tok');
    const out = presponseRecorder.responseRecorder();
    api.handleScope(req, out, new URL('http://localhost/api/agent-memory/scope?agent_session_id=sess-1'));
    await out.ended;
    return out;
  });
  assert.equal(res.status, 200);
  const scopeBody = JSON.parse(res.body);
  const { native_memory: scopeNative, ...scopeIdentity } = scopeBody;
  assert.deepEqual(scopeIdentity, {
    ok: true,
    session_id: 'sess-1',
    provider_session_id: 'prov-1',
    repository_id: '/repo/canonical',
    memory_repository_id: null,
    process_generation: 7,
    client: 'claude',
  });
  assert.deepEqual(scopeNative.bindings, []);
  assert.ok(scopeNative.reasons.includes('native_binding_unavailable'), res.body);
  assert.equal(providerLookups, 1, 'the live-session lookup the seam injected is the one identity resolution uses');
  assert.deepEqual(diagnostics, [{ id: 'sess-1', kind: 'agent-memory-scope', details: { ok: true } }], 'and the diagnostic rides the injected ring');
});

test('wiring: the seam lists sessions through the server-state accessor, not the (nonexistent) S.listSessions', async () => {
  const path = require('node:path');
  const os = require('node:os');
  const serverState = require('../../../server-state');
  const memoryBootstrap = require('../../../lib/agent-memory-bootstrap');
  const api = require('../../../lib/api/agent-memory');
  const { encodeClaudeProjectSegment } = require('../../../lib/resume-cwd');

  const repoDir = path.join(os.tmpdir(), 'wiring-repo');
  const commonDir = path.join(repoDir, '.git');
  const session = presponseRecorder.claudeSession({ id: 'sess-native', sessionToken: 'prov-native' });
  // The REAL module's own map: a session that exists in the process-wide session state, exactly as a
  // live CTM root session does. Nothing here fabricates a session *list* — only a session.
  serverState.sessions.set(session.id, session);
  try {
    // PRODUCTION SHAPE. server/init/02.js (`S.sessions = __split_t.sessions; ...`) puts
    // sessions/sessionEvents/getSession/requireSession on S and NEVER sets `listSessions`. A shim
    // that supplied `listSessions` would hide the wiring bug instead of pinning it, so this fake S
    // deliberately mirrors the init object and asserts the member is absent.
    const fakeS = {
      sessions: serverState.sessions,
      sessionEvents: serverState.sessionEvents,
      getSession: serverState.getSession,
      requireSession: serverState.requireSession,
      telemetryReceiver: { captureMemoryHookIdentity: () => null },
      _workspaceTrackingRuntime: {
        describeSession: (candidate) => (candidate === session ? { id: session.id, branch: 'main', repo: commonDir } : null),
        gitSnapshot: (candidate) => (candidate === session
          ? { freshness: 'fresh', workspace: { root: repoDir, gitDir: commonDir, commonDir } }
          : null),
      },
    };
    assert.equal('listSessions' in fakeS, false, 'the production S object carries no listSessions member');
    const fakeBroadcast = { findLiveSessionByAnyId: (id) => (id === session.id ? session : null) };
    const fakeWsOutbound = { recordSessionDiagnostic: () => {} };
    const realRegister = api.register;
    api.register = () => {};
    try {
      memoryBootstrap.configureForServer({ S: fakeS, broadcastAnalysis: fakeBroadcast, wsOutbound: fakeWsOutbound });
    } finally {
      api.register = realRegister;
    }

    const res = await presponseRecorder.withRuntimeToken('tok', async () => {
      const req = presponseRecorder.request('GET');
      req.headers = S.bearer('tok');
      const out = presponseRecorder.responseRecorder();
      api.handleScope(req, out, new URL('http://localhost/api/agent-memory/scope?agent_session_id=sess-native'));
      await out.ended;
      return out;
    });
    assert.equal(res.status, 200, res.body);
    const body = JSON.parse(res.body);
    // THE REGRESSION: with `listSessions: S.listSessions` (undefined) the builder saw no sessions and
    // returned `{ version: 1, bindings: [] }`, so a caller in a repository with a live root session
    // got NO native locator. Through the server-state accessor the binding is present.
    assert.equal(body.native_memory.version, 1);
    // One binding per configured provider: this repository proved BOTH locator kinds.
    assert.deepEqual(body.native_memory.bindings.map((b) => b.source), ['claude-memory', 'codex-memory'], res.body);
    const binding = body.native_memory.bindings[0];
    assert.equal(binding.repository_id, commonDir, 'the binding names the caller repository the builder was handed');
    assert.deepEqual(binding.project_paths, [repoDir]);
    assert.deepEqual(binding.namespaces, [encodeClaudeProjectSegment(repoDir)]);
    assert.equal(binding.project, encodeClaudeProjectSegment(repoDir));
    for (const candidate of body.native_memory.bindings) {
      assert.equal(candidate.repository_id, commonDir);
      assert.deepEqual(candidate.project_paths, [repoDir]);
      assert.ok(Array.isArray(candidate.roots) && candidate.roots.length > 0
        && candidate.roots.every((root) => path.isAbsolute(root)), 'the provider root is an absolute locator');
    }
  } finally {
    serverState.sessions.delete(session.id);
  }
});

test('the private scope answer carries the builder\'s CLOSED reason codes and nothing else', async () => {
  const api = require('../../../lib/api/agent-memory');
  const session = presponseRecorder.claudeSession({ id: 'sess-reason', sessionToken: 'prov-reason' });
  const diagnostics = [];
  const realRegister = api.register;
  api.register = () => {};
  try {
    api.configure({
      getSession: (id) => (id === session.id ? session : null),
      findLiveSessionByAnyId: (id) => (id === session.id ? session : null),
      getRepositoryIdentity: () => '/repo/reason',
      recordSessionDiagnostic: (id, kind, details) => diagnostics.push({ id, kind, details }),
      captureMemoryHookIdentity: () => null,
      // The builder reports one fixed code AND one value that is NOT in the closed vocabulary (a raw
      // path). Only the fixed code may reach the wire: the reasons are re-allow-listed here, so a
      // builder failure reason can never leak an error string, a path or a source name.
      buildNativeMemoryScope: () => ({
        version: 1, bindings: [], reasons: ['native_main_root_unproven', '/repo/secret/path'],
      }),
    });

    const res = await presponseRecorder.withRuntimeToken('tok', async () => {
      const req = presponseRecorder.request('GET');
      req.headers = S.bearer('tok');
      const out = presponseRecorder.responseRecorder();
      api.handleScope(req, out, new URL('http://localhost/api/agent-memory/scope?agent_session_id=sess-reason'));
      await out.ended;
      return out;
    });
    assert.equal(res.status, 200, res.body);
    const body = JSON.parse(res.body);
    assert.equal(body.repository_id, '/repo/reason');
    assert.deepEqual(body.native_memory.bindings, [], 'no locator was proved, and none is guessed');
    assert.deepEqual(body.native_memory.reasons, ['native_main_root_unproven', 'native_binding_unavailable']);
    assert.equal(res.body.includes('/repo/secret/path'), false, 'a non-vocabulary reason never reaches the wire');
  } finally {
    api.register = realRegister;
  }
});

// ── The trusted native locator builder itself (pure DI, no I/O, no process.env) ─────────────
// These drive createNativeMemoryScope directly: the seam test above proves the wiring, these prove
// WHICH locators a repository is allowed to reach.
const { createNativeMemoryScope } = require('../../../lib/agent-memory-native-scope');
const { encodeClaudeProjectSegment: encodeNs } = require('../../../lib/resume-cwd');

// One fresh ROOT session descriptor: `common` is the Git common dir, `root` the checkout it proved.
function nativeWorld(id, common, root, over = {}) {
  const session = { id, cmd: 'claude', sessionToken: `prov-${id}`, _modelProcessGeneration: 1, ...(over.agentRole ? { agentRole: over.agentRole } : {}) };
  return {
    session,
    describe: () => (over.describe === null ? null : { id, branch: 'main', repo: common }),
    snapshot: () => (over.freshness === 'stale'
      ? { freshness: 'stale', workspace: { root, gitDir: over.gitDir || common, commonDir: common } }
      : { freshness: 'fresh', workspace: { root, gitDir: over.gitDir || common, commonDir: common } }),
  };
}

function buildNativeScope(worlds, { repositoryId = null, claudeRoot = '/home/u/.claude', codexRoot = '/home/u/.codex' } = {}) {
  const bySession = new Map(worlds.map((w) => [w.session, w]));
  return createNativeMemoryScope({
    listSessions: () => worlds.map((w) => w.session),
    describeSession: (session) => (bySession.has(session) ? bySession.get(session).describe() : null),
    getGitSnapshot: (session) => (bySession.has(session) ? bySession.get(session).snapshot() : null),
    encodeClaudeProjectSegment: encodeNs,
    claudeRoot,
    codexRoot,
    repositoryId,
  });
}

test('native scope: a fresh main checkout binds both providers; worker/stale/unresolved callers bind nothing', () => {
  const main = nativeWorld('s-main', '/repo/app/.git', '/repo/app');
  const built = buildNativeScope([main], { repositoryId: '/repo/app/.git' });
  assert.deepEqual(built.bindings.map((b) => b.source), ['claude-memory', 'codex-memory']);
  assert.equal(built.bindings[0].project, encodeNs('/repo/app'));
  assert.deepEqual(built.bindings[0].namespaces, [encodeNs('/repo/app')]);
  assert.deepEqual(built.bindings[0].project_paths, ['/repo/app']);

  // A delegated WORKER lane runs in its lead's repository: it proves nothing the lead's own ROOT
  // session does not, so a worker-only world yields no locator at all.
  const worker = nativeWorld('s-worker', '/repo/app/.git', '/repo/app', { agentRole: 'worker' });
  const workerOnly = buildNativeScope([worker], { repositoryId: '/repo/app/.git' });
  assert.deepEqual(workerOnly.bindings, []);
  assert.ok(workerOnly.reasons.includes('native_scope_empty'));

  // A stale git snapshot and an undescribable session both prove nothing — never a cwd/basename guess.
  const stale = nativeWorld('s-stale', '/repo/app/.git', '/repo/app', { freshness: 'stale' });
  assert.deepEqual(buildNativeScope([stale], { repositoryId: '/repo/app/.git' }).bindings, []);
  const blind = nativeWorld('s-blind', '/repo/app/.git', '/repo/app', { describe: null });
  assert.deepEqual(buildNativeScope([blind], { repositoryId: '/repo/app/.git' }).bindings, []);

  // An unresolvable caller repository and an unbound one are reported, never guessed.
  assert.deepEqual(buildNativeScope([main], { repositoryId: null }).reasons, ['native_repository_unresolved']);
  const unbound = buildNativeScope([main], { repositoryId: '/repo/other/.git' });
  assert.deepEqual(unbound.bindings, []);
  assert.ok(unbound.reasons.includes('native_repository_unbound'));
});

test('native scope: a worktree-only caller gets its own checkout namespace and reports the missing main-root proof', () => {
  // Git supports a SEPARATE Git dir, so `dirname(commonDir)` is only a working root when a fresh
  // descriptor itself corroborates `root === dirname(commonDir)` AND `gitDir === commonDir`.
  const worktree = nativeWorld('s-wt', '/repo/app/.git', '/repo/app/wt/feat', { gitDir: '/repo/app/.git/worktrees/feat' });
  const built = buildNativeScope([worktree], { repositoryId: '/repo/app/.git' });
  assert.deepEqual(built.bindings[0].namespaces, [encodeNs('/repo/app/wt/feat')], 'only the proved checkout');
  assert.deepEqual(built.bindings[0].project_paths, ['/repo/app/wt/feat']);
  assert.ok(built.reasons.includes('native_main_root_unproven'), 'the missing main-root proof is REPORTED, not guessed');

  // With the fresh main-checkout descriptor present, the main-root namespace joins the same binding.
  const main = nativeWorld('s-main', '/repo/app/.git', '/repo/app');
  const both = buildNativeScope([worktree, main], { repositoryId: '/repo/app/.git' });
  assert.deepEqual(both.bindings[0].namespaces, [encodeNs('/repo/app'), encodeNs('/repo/app/wt/feat')].sort());
  assert.equal(both.reasons.includes('native_main_root_unproven'), false);
});

test('native scope: the caller repository is selected BEFORE the cap, collisions are omitted, and roots win or are refused outright', () => {
  // 20 fresh repositories; the caller sorts LAST. A global "first 16" slice would hand it nothing.
  const worlds = [];
  for (let i = 0; i < 19; i++) worlds.push(nativeWorld(`s-${i}`, `/repo/aaa-${i}/.git`, `/repo/aaa-${i}`));
  worlds.push(nativeWorld('s-zz', '/repo/zzz/.git', '/repo/zzz'));
  const built = buildNativeScope(worlds, { repositoryId: '/repo/zzz/.git' });
  assert.deepEqual(built.bindings.map((b) => b.repository_id), ['/repo/zzz/.git', '/repo/zzz/.git']);

  // The lossy forward encoder maps BOTH `/repo/a-b` and `/repo/a/b` to `-repo-a-b`: a namespace that
  // maps to more than one repository is ambiguous and omitted from BOTH (a project path is not).
  const collideA = nativeWorld('s-ca', '/repo/a-b/.git', '/repo/a-b');
  const collideB = nativeWorld('s-cb', '/repo/a/b/.git', '/repo/a/b');
  const collided = buildNativeScope([collideA, collideB], { repositoryId: '/repo/a-b/.git' });
  assert.deepEqual(collided.bindings.map((b) => b.source), ['codex-memory'], 'the ambiguous Claude namespace is dropped');
  assert.deepEqual(collided.bindings[0].project_paths, ['/repo/a-b']);

  // An explicit provider root is honoured EXACTLY (never unioned with the conventional default)...
  const main = nativeWorld('s-main', '/repo/app/.git', '/repo/app');
  const explicit = buildNativeScope([main], { repositoryId: '/repo/app/.git', claudeRoot: '/custom/claude' });
  assert.deepEqual(explicit.bindings[0].roots, ['/custom/claude']);
  // ...and an INVALID explicit root yields no Claude locator at all rather than falling back to it.
  const refused = buildNativeScope([main], { repositoryId: '/repo/app/.git', claudeRoot: 'relative/path' });
  assert.deepEqual(refused.bindings.map((b) => b.source), ['codex-memory']);
});
// ── The attempt lane ───────────────────────────
// The API wires the broker's attempt sink to recordSessionDiagnostic as `agent-memory-attempt`, with a
// CLOSED envelope: {status, reason, client, included, receipt_id}. The session id is supplied
// separately, from the trusted identity — never from the caller's claim.

test('API: one content-free attempt per authenticated root invocation, beside an unchanged delivery ledger', async () => {
  const rows = [];
  S.agentMemoryApi.configure({
    clock: presponseRecorder.fakeClock(),
    monotonicNow: monotonicStep(),
    getSession: (id) => (id === 'sess-1' ? presponseRecorder.claudeSession() : null),
    findLiveSessionByAnyId: () => null,
    getRepositoryIdentity: () => '/repo/ctm',
    recordSessionDiagnostic: (id, kind, details) => rows.push({ id, kind, details }),
    recall: () => ({ status: 'ok', prompt_context: 'PRIVATE-CONTEXT', included_ids: ['m1'] }),
  });
  const post = async (payload) => presponseRecorder.withRuntimeToken('tok', async () => {
    const req = presponseRecorder.jsonRequest(payload, S.bearer('tok'));
    const res = presponseRecorder.socketResponse();
    S.agentMemoryApi.handleContext(req, res);
    req.send();
    await res.ended;
    return { status: res.status, body: JSON.parse(res.body), res };
  });

  const prompt = 'SECRET-PROMPT-BYTES /abs/private/path';
  const ok = await post({ ctm_session_id: 'sess-1', provider_session_id: 'prov-1', process_generation: 7, client: 'claude', prompt });
  assert.equal(ok.status, 200);
  assert.deepEqual(attemptRows(rows), [{
    id: 'sess-1',
    kind: S.agentMemoryApi.ATTEMPT_DIAGNOSTIC,
    details: {
      status: 'ok', reason: null, client: 'claude', included: 1, receipt_id: ok.body.receipt_id,
      elapsed_ms: 5, observation: null, backend_codes: [],
    },
  }], 'the invocation is observed once, content-free');
  assert.deepEqual(deliveryRows(rows).map((row) => row.details.outcome), ['selected'], 'and the delivery ledger is unchanged');

  ok.res.emit('finish');
  assert.deepEqual(deliveryRows(rows).map((row) => row.details.outcome), ['selected', 'delivered']);
  assert.equal(attemptRows(rows).length, 1, 'a hand-off never adds a second attempt');

  // A BACKEND failure (a real transport hop through lib/memda-client.js) degrades the invocation; the
  // raw provider status never becomes the reason — the broker's own typed code does.
  rows.length = 0;
  S.agentMemoryApi.configure({
    clock: presponseRecorder.fakeClock(),
    monotonicNow: monotonicStep(),
    getSession: () => presponseRecorder.claudeSession(),
    getRepositoryIdentity: () => '/repo/ctm',
    recordSessionDiagnostic: (id, kind, details) => rows.push({ id, kind, details }),
    recall: S.brokerModule.createMemdaRecall({ requestJson: async () => ({ status: 503, json: {} }), port: 3456, token: 'tok' }),
  });
  const degraded = await post({ ctm_session_id: 'sess-1', provider_session_id: 'prov-1', process_generation: 7, client: 'claude', prompt: 'p' });
  assert.equal(degraded.body.status, 'degraded');
  // CTM's OWN transport verdict now reaches the caller and the attempt row as its true class
  // (`transport_status`) instead of being rewritten to the generic `recall_degraded`.
  assert.equal(degraded.body.reason, 'transport_status');
  assert.deepEqual(attemptRows(rows).map((row) => row.details), [
    { status: 'degraded', reason: 'transport_status', client: 'claude', included: 0, receipt_id: null, elapsed_ms: 5, observation: null, backend_codes: [] },
  ], 'a degraded backend is observed with its true transport reason');
  assert.deepEqual(deliveryRows(rows), [], 'a degraded result selects nothing');

  // A TYPED backend degradation keeps its own SAFE reason code instead of collapsing to
  // a bare `recall_degraded`, while an unknown code — a regex-looking private marker, even beside a
  // note id — is DROPPED. The legacy top-level `reason` stays `recall_degraded` for compatibility;
  // `backend_codes` is what supplies the why.
  rows.length = 0;
  S.agentMemoryApi.configure({
    clock: presponseRecorder.fakeClock(),
    monotonicNow: monotonicStep(),
    getSession: () => presponseRecorder.claudeSession(),
    getRepositoryIdentity: () => '/repo/ctm',
    recordSessionDiagnostic: (id, kind, details) => rows.push({ id, kind, details }),
    recall: () => ({
      status: 'degraded',
      prompt_context: '',
      included_ids: [],
      diagnostics: [
        { code: 'search_unavailable' },
        { code: 'provider_token_fixture', note_id: 'note-id-4f9a1c', message: 'PRIVATE-BACKEND-TEXT' },
      ],
    }),
  });
  const typed = await post({ ctm_session_id: 'sess-1', provider_session_id: 'prov-1', process_generation: 7, client: 'claude', prompt: 'p' });
  assert.equal(typed.body.status, 'degraded');
  assert.equal(typed.body.reason, 'recall_degraded', 'the legacy compatibility reason is unchanged');
  assert.deepEqual(attemptRows(rows).map((row) => row.details), [{
    status: 'degraded', reason: 'recall_degraded', client: 'claude', included: 0, receipt_id: null,
    elapsed_ms: 5, observation: null, backend_codes: ['search_unavailable'],
  }], 'only the KNOWN typed code persists');
  assert.equal(JSON.stringify(rows).includes('provider_token_fixture'), false, 'an unknown code is dropped');
  assert.equal(JSON.stringify(rows).includes('note-id-4f9a1c'), false, 'no note id crosses');
  assert.equal(JSON.stringify(rows).includes('PRIVATE-BACKEND-TEXT'), false, 'no diagnostic message text crosses');

  // The reason field itself is a CLOSED set: a transport status is normalized to one fixed token and
  // anything unrecognized collapses to `unknown`, so no raw provider/exception text can ride it.
  assert.equal(S.agentMemoryApi.attemptReason('http_503'), 'transport_status');
  assert.equal(S.agentMemoryApi.attemptReason('503 Service Unavailable at /abs/private/path'), 'unknown');
  assert.equal(S.agentMemoryApi.attemptReason('ECONNREFUSED at /abs/private/path'), 'unknown');
  assert.equal(S.agentMemoryApi.attemptReason('deadline'), 'deadline');
  assert.equal(S.agentMemoryApi.attemptReason('identity_changed'), 'identity_changed');
  assert.equal(S.agentMemoryApi.attemptReason(undefined), null);

  // The closed envelope has exactly the DOCUMENTED keys (schema 2 adds the monotonic timing, the
  // bounded observation and the bounded backend reason codes) and no private bytes anywhere.
  assert.deepEqual(Object.keys(attemptRows(rows)[0].details).sort(),
    ['backend_codes', 'client', 'elapsed_ms', 'included', 'observation', 'reason', 'receipt_id', 'status']);
  const serialized = JSON.stringify(rows);
  for (const secret of [prompt, 'SECRET-PROMPT', 'PRIVATE-CONTEXT', '/abs/private/path', 'm1', 'prov-1', '/repo/ctm']) {
    assert.equal(serialized.includes(secret), false, `no diagnostic carries ${secret}`);
  }
});

test('API: an unknown client or an unproved claim writes no claimant-nominated event', async () => {
  const rows = [];
  // Identity is ALWAYS CTM-resolved here (`resolveSession` is not injectable through configure), so a
  // caller whose session command maps to no qualified memory client can never produce a trusted
  // identity — DSH (whose ACP admission rejects embedded resource blocks) included.
  const post = async (payload) => presponseRecorder.withRuntimeToken('tok', async () => {
    const req = presponseRecorder.jsonRequest(payload, S.bearer('tok'));
    const res = presponseRecorder.socketResponse();
    S.agentMemoryApi.handleContext(req, res);
    req.send();
    await res.ended;
    return { status: res.status, body: JSON.parse(res.body) };
  });

  // An unknown client: the trusted resolver refuses (no qualified client), so nothing at all is written.
  S.agentMemoryApi.configure({
    clock: presponseRecorder.fakeClock(),
    getSession: () => ({ id: 'sess-unknown', cmd: 'mystery-runner', sessionToken: 'prov-x', _modelProcessGeneration: 3 }),
    getRepositoryIdentity: () => '/repo/ctm',
    recordSessionDiagnostic: (id, kind, details) => rows.push({ id, kind, details }),
    recall: () => ({ status: 'ok', prompt_context: 'PRIVATE', included_ids: [] }),
  });
  const unknown = await post({ ctm_session_id: 'sess-unknown', provider_session_id: 'prov-x', process_generation: 3, client: 'mystery', prompt: 'p' });
  assert.equal(unknown.status, 403);
  assert.deepEqual(attemptRows(rows), [], 'an unknown client writes no event');
  assert.deepEqual(rows, [], 'and nothing else does either — no successful-inclusion claim for it');

  // An invalid claim cannot nominate its claimed session for a diagnostic write.
  S.agentMemoryApi.configure({
    clock: presponseRecorder.fakeClock(),
    getSession: (id) => (id === 'sess-1' ? presponseRecorder.claudeSession() : null),
    getRepositoryIdentity: () => '/repo/ctm',
    recordSessionDiagnostic: (id, kind, details) => rows.push({ id, kind, details }),
    recall: () => ({ status: 'ok', prompt_context: 'PRIVATE', included_ids: [] }),
  });
  rows.length = 0;
  const bad = await post({ ctm_session_id: 'CLAIMED-BY-CALLER', provider_session_id: 'prov-1', process_generation: 7, client: 'claude', prompt: 'p' });
  assert.equal(bad.status, 403);
  assert.deepEqual(bad.body.reason, 'identity_unresolved');
  // A mismatched claim (right session, wrong provider id) is refused before any private read.
  const mismatch = await post({ ctm_session_id: 'sess-1', provider_session_id: 'prov-OTHER', process_generation: 7, client: 'claude', prompt: 'p' });
  assert.equal(mismatch.status, 403);
  assert.equal(mismatch.body.reason, 'identity_mismatch');
  assert.deepEqual(rows, [], 'no event is written on the claimed session');
  assert.equal(JSON.stringify(rows).includes('CLAIMED-BY-CALLER'), false);

  // Unauthenticated callers never reach the broker at all.
  rows.length = 0;
  await presponseRecorder.withRuntimeToken(null, async () => {
    const req = presponseRecorder.jsonRequest({ ctm_session_id: 'sess-1', provider_session_id: 'prov-1', process_generation: 7, client: 'claude', prompt: 'p' }, {});
    const res = presponseRecorder.responseRecorder();
    S.agentMemoryApi.handleContext(req, res);
    req.send();
    await res.ended;
    assert.equal(res.status, 401);
  });
  assert.deepEqual(rows, [], 'an unauthenticated caller is unobserved');
});

test('API: a throwing or rejecting attempt sink cannot fail or block the request', async () => {
  const post = async () => presponseRecorder.withRuntimeToken('tok', async () => {
    const req = presponseRecorder.jsonRequest({ ctm_session_id: 'sess-1', provider_session_id: 'prov-1', process_generation: 7, client: 'claude', prompt: 'p' }, S.bearer('tok'));
    const res = presponseRecorder.socketResponse();
    S.agentMemoryApi.handleContext(req, res);
    req.send();
    await res.ended;
    return { status: res.status, body: JSON.parse(res.body) };
  });
  for (const [name, sink] of [
    ['synchronous throw', () => { throw new Error('PRIVATE-SINK-ERROR'); }],
    ['async rejection', () => Promise.reject(new Error('PRIVATE-SINK-REJECTION'))],
  ]) {
    S.agentMemoryApi.configure({
      clock: presponseRecorder.fakeClock(),
      getSession: () => presponseRecorder.claudeSession(),
      getRepositoryIdentity: () => '/repo/ctm',
      recordAttempt: sink,
      recall: () => ({ status: 'ok', prompt_context: 'c', included_ids: [] }),
    });
    const result = await post();
    assert.equal(result.status, 200, name);
    assert.equal(result.body.ok, true, name);
    assert.equal(result.body.status, 'ok', name);
    assert.equal(typeof result.body.receipt_id, 'string', name);
  }
  await S.flush();
  await S.flush();
});

// ── CTM's OWN transport failure keeps
// its TYPED reason. Before this fix the recall race handed the transport verdict to
// `normalizeRecallPayload`, which rewrote every one of these to a bare `recall_degraded` — dropping the
// only field that names the class that failed. ───────────────────────────────────────────────────────
test('broker: every CTM transport class keeps its true reason on the attempt row and the result', async () => {
  const classes = [
    ['transport', async () => { throw Object.assign(new Error('ECONNREFUSED at /abs/private/path'), { code: 'ECONNREFUSED' }); }],
    ['oversize', async () => { throw Object.assign(new Error('too large'), { code: 'MEMDA_RESPONSE_TOO_LARGE' }); }],
    ['transport_status', async () => ({ status: 503, json: {} })],
    ['jsonrpc_error', async () => ({ status: 200, json: { error: { code: -32001, message: 'PRIVATE-BACKEND-TEXT' } } })],
    ['tool_error', async () => ({ status: 200, json: { result: { isError: true } } })],
    ['malformed', async () => ({ status: 200, json: { result: { content: [{ type: 'text', text: 'NOT-JSON' }] } } })],
  ];
  for (const [reason, requestJson] of classes) {
    const attempts = [];
    const result = await S.brokerModule.createAgentMemoryBroker({
      clock: presponseRecorder.fakeClock(),
      monotonicNow: monotonicStep(),
      resolveSession: async () => presponseRecorder.identity(),
      recordAttempt: (record) => attempts.push(record),
      recall: S.brokerModule.createMemdaRecall({ requestJson, port: 3456, token: 'tok' }),
    }).prepare(presponseRecorder.claim());
    assert.equal(result.status, 'degraded', reason);
    assert.equal(result.reason, reason, `${reason}: the caller-facing result names the true class`);
    // The reason is a legal member of the WRITER's closed vocabulary, so it is stored and published unchanged.
    assert.equal(S.agentMemoryApi.attemptReason(reason), reason, `${reason}: a legal closed-set reason`);
    assert.deepEqual(attempts.map((a) => [a.status, a.reason, a.receipt_id]), [['degraded', reason, null]], reason);
  }
});

test('guards: an unmarked degrade is unchanged, and the process-local mark cannot cross the wire', async () => {
  // Regression guard: a payload that degrades with NO reason keeps the legacy `recall_degraded`.
  assert.equal(S.brokerModule.normalizeRecallPayload({ status: 'degraded' }).reason, 'recall_degraded');
  // Forgery guard: a payload that ARRIVES as JSON naming a transport literal (a plain object — no Symbol)
  // is STILL rewritten, because the mark is process-local and cannot be serialized onto the wire.
  const attempts = [];
  const forged = await S.brokerModule.createAgentMemoryBroker({
    clock: presponseRecorder.fakeClock(),
    monotonicNow: monotonicStep(),
    resolveSession: async () => presponseRecorder.identity(),
    recordAttempt: (record) => attempts.push(record),
    recall: () => ({ status: 'degraded', reason: 'transport' }),
  }).prepare(presponseRecorder.claim());
  assert.equal(forged.reason, 'recall_degraded', 'a forged transport reason is still collapsed');
  assert.deepEqual(attempts.map((a) => [a.status, a.reason]), [['degraded', 'recall_degraded']]);
});

// The response-lifecycle contracts (the production helper driven directly
// with a real EventEmitter, plus both carriers through their existing fixtures). Kept in
// parts/02-delivery-contracts.js so this entry stays inside its per-file cap.
registerDeliveryContracts({ S, presponseRecorder, deliveryRows });

// The source-bound scope answer's origin proof contract
// (parts/03-source-authority-contracts.js), kept out of this entry for the same cap reason.
registerSourceAuthorityContracts({ S, presponseRecorder });

// Integration: the portable-repository contracts — the thin accessor, the
// API's nullable portable axis (never from the request), the real bootstrap wiring read back through
// `prompt-origin-runtime.configure`, and the broker's identity/in-flight key — kept out of this entry
// in parts/04-portable-scope-contracts.js for the same cap reason.
registerPortableScopeContracts({ S, presponseRecorder });

// first-turn scope (the FRESH-root preparation seam, a real isolated run): relocated into
// tests/helpers/api-ingress-recovery-cases.js for the same per-file-cap reason. Registered ONCE here,
// at its original point, so the suite keeps a single invocation of each case.
require('../../../tests/helpers/api-ingress-recovery-cases.js').registerIngressRepositoryRecoveryCases({ S, test, assert, presponseRecorder });

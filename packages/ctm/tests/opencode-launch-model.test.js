'use strict';

// The never-prompted OpenCode 1.x switch controller, and its wiring into the runtime's request/get/
// cancel/options seams. The controller is exercised directly and through the
// runtime host fixture.

const assert = require('node:assert/strict');
const test = require('node:test');

const { createOpencodeLaunchModel } = require('../lib/opencode-launch-model');

const ROWS = [
  { value: 'moonshotai/kimi-k3', label: 'Kimi K3', sublabel: 'moonshotai/kimi-k3', kind: 'model', provider: 'moonshotai', status: 'active', variants: [], efforts: { values: [], model_default: null } },
  { value: 'zai/glm-5.2', label: 'GLM 5.2', sublabel: 'zai/glm-5.2', kind: 'model', provider: 'zai', status: 'active', variants: [], efforts: { values: [], model_default: null } },
];
const V1 = { major: 1, minor: 19, patch: 5, raw: '1.19.5', line: 'v1' };
const V2 = { major: 2, minor: 2, patch: 0, raw: '2.2.0', line: 'v2' };

// A refusal's body minus its human sentence (every refusal code carries one; asserted non-empty here).
function bare(res) {
  const { message, ...rest } = res || {};
  if (message !== undefined) assert.ok(typeof message === 'string' && message.length > 0, 'a refusal message is a sentence');
  return rest;
}

function validBody(over = {}) {
  return {
    model_id: 'moonshotai/kimi-k3', scope: 'session', client_request_id: 'crid-1',
    request_kind: 'launch_model', expected_process_generation: '0', ...over,
  };
}

function harness(over = {}) {
  let clock = 10_000;
  let seq = 0;
  const calls = { park: [], restore: [], broadcast: [], diagnostics: [], catalog: 0, persist: [] };
  // The session's stored lead-route row (the DB reader's answer) and the writer's record.
  let leadRoute = over.leadRoute || null;
  const sessions = new Map();
  const session = {
    id: 'o1', type: 'pty', cmd: 'opencode', ptyProcess: { pid: 1 }, _launchEnvOverrides: {},
    model_id: '', model_provider: '', model_source: '', model_observed_at: 0, ...over.session,
  };
  sessions.set('o1', session);
  const ctl = createOpencodeLaunchModel({
    getSessionInfo: (id) => {
      const s = sessions.get(id);
      if (!s) return null;
      return {
        agent: over.agent === undefined ? 'opencode' : over.agent,
        resumeId: over.resumeId || '',
        live: s.ptyProcess != null,
        processGeneration: over.processGeneration === undefined ? 0 : over.processGeneration,
      };
    },
    getSession: (id) => sessions.get(id) || null,
    opencodeVersion: async () => (over.version === undefined ? V1 : over.version),
    listModels: async () => {
      calls.catalog += 1;
      if (over.catalogError) throw over.catalogError;
      return over.rows || ROWS;
    },
    // The shared routed-target resolver the runtime passes to BOTH controllers: a test that wants one
    // supplies it, and its calls are recorded so a test can prove the SAME seam was used.
    resolveLeadRoute: (agent, routeId, modelId, sessionId, opts) => {
      calls.resolve = calls.resolve || [];
      calls.resolve.push([agent, routeId, modelId, sessionId, opts]);
      if (over.resolveLeadRoute) return over.resolveLeadRoute(agent, routeId, modelId, sessionId, opts);
      return Promise.resolve({ ok: true, routeId, model: modelId, display: 'Routed Display', contextWindow: 131072, deployment: { contextTokens: 131072 } });
    },
    getLeadRoute: () => leadRoute,
    persistLeadRoute: async (id, agent, route) => {
      calls.persist.push([id, agent, route]);
      if (over.persistRefuses) throw new Error('persist refused');
      leadRoute = route;
    },
    park: async (id, opts) => {
      calls.park.push([id, opts]);
      if (over.parkRefuses) return over.parkRefuses;
      const s = sessions.get(id);
      s.ptyProcess = null;
      s._restoreDeferred = true;
      return { ok: true };
    },
    restore: async (id, opts) => {
      calls.restore.push([id, opts]);
      if (over.restoreRefuses) return false;
      const s = sessions.get(id);
      s.ptyProcess = { pid: 2 };
      s._restoreDeferred = false;
      return true;
    },
    isIdle: async () => over.idle !== false,
    broadcast: (frame) => calls.broadcast.push(frame),
    diagnostic: (id, kind, detail) => calls.diagnostics.push([id, kind, detail]),
    now: () => clock,
    newId: () => `req-${++seq}`,
  });
  return { ctl, calls, sessions, session, advance: (ms) => { clock += ms; }, frames: () => calls.broadcast.map((f) => f.type) };
}

// ------------------------------------------------------------------ sessionMode

test('sessionMode is v1 fresh_relaunch without a resume id and resume_relaunch with one', async () => {
  assert.deepEqual(await harness().ctl.sessionMode('o1'), { line: 'v1', switch_mode: 'fresh_relaunch', reason: '', process_generation: 0 });
  assert.deepEqual(await harness({ resumeId: 'ses_abc' }).ctl.sessionMode('o1'),
    { line: 'v1', switch_mode: 'resume_relaunch', reason: '', process_generation: 0 });
});

test('sessionMode reports the running process generation the client must echo', async () => {
  const h = harness({ processGeneration: 7 });
  const mode = await h.ctl.sessionMode('o1');
  assert.equal(mode.process_generation, 7);
  const res = await h.ctl.request('o1', validBody({ expected_process_generation: String(mode.process_generation) }));
  assert.equal(res.ok, true);
});

test('sessionMode: v2 is resume_relaunch with a resume id, fresh_relaunch without; an unknown version is read_only', async () => {
  assert.deepEqual(await harness({ version: V2, resumeId: 'ses_abc' }).ctl.sessionMode('o1'),
    { line: 'v2', switch_mode: 'resume_relaunch', reason: '', process_generation: 0 });
  assert.deepEqual(await harness({ version: V2 }).ctl.sessionMode('o1'),
    { line: 'v2', switch_mode: 'fresh_relaunch', reason: '', process_generation: 0 });
  assert.deepEqual(await harness({ version: null }).ctl.sessionMode('o1'),
    { line: null, switch_mode: 'read_only', reason: 'opencode_version_unknown' });
});

test('sessionMode never answers for a non-opencode tab', async () => {
  assert.deepEqual(await harness({ agent: 'claude' }).ctl.sessionMode('o1'),
    { line: null, switch_mode: 'read_only', reason: 'opencode_version_unknown' });
  assert.deepEqual(await harness().ctl.sessionMode('missing'),
    { line: null, switch_mode: 'read_only', reason: 'opencode_version_unknown' });
});

// ------------------------------------------------------------------ Request

test('a valid never-prompted POST parks once with the model reason and restores on the override', async () => {
  const h = harness();
  const res = await h.ctl.request('o1', validBody());
  assert.equal(res.ok, true);
  assert.deepEqual(h.calls.park, [['o1', { manual: true, relaunch: true, reason: 'model' }]]);
  assert.deepEqual(h.calls.restore, [['o1', { launchModelOverride: 'moonshotai/kimi-k3' }]]);
  assert.equal(res.request.state, 'awaiting_turn');
  assert.equal(res.request.phase, 'awaiting_turn');
  assert.equal(res.request.cancellable, true);
  assert.equal(res.request.agent, 'opencode');
  assert.equal(res.request.effort, null);
  assert.equal(res.request.effort_only, false);
  assert.equal(res.request.scope, 'session');
  assert.ok(res.request.relaunched_at >= 10_000);
  assert.equal(res.request.settled_at, null);
  // The frame is published on every state change, so a second client sees the same request.
  assert.deepEqual(h.frames(), ['lead-model-request', 'lead-model-request']);
  assert.equal(h.ctl.get('o1').state, 'awaiting_turn');
});

test('a refusal before park (busy tab, non-catalog model) broadcasts no request frame at all', async () => {
  const busy = harness({ idle: false });
  assert.equal((await busy.ctl.request('o1', validBody())).code, 'lead_switch_busy');
  assert.deepEqual(busy.frames(), []);
  assert.equal(busy.ctl.get('o1'), null);
  const unknown = harness();
  assert.equal((await unknown.ctl.request('o1', validBody({ model_id: 'nope/none' }))).code, 'lead_model_not_switchable');
  assert.deepEqual(unknown.frames(), []);
});

test('a tab WITH a resume id parks once and restores on the native override (resume_relaunch)', async () => {
  const h = harness({ resumeId: 'ses_abc' });
  const res = await h.ctl.request('o1', validBody());
  assert.equal(res.ok, true, 'a prompted v1 tab switches by park + resume relaunch');
  assert.deepEqual(h.calls.park, [['o1', { manual: true, relaunch: true, reason: 'model' }]], 'parked once');
  assert.deepEqual(h.calls.restore, [['o1', { launchModelOverride: 'moonshotai/kimi-k3' }]],
    'the override is the carrier target the spawn path turns into CTM_OPENCODE_SWITCH_MODEL');
  assert.equal(res.request.state, 'awaiting_turn');
});

test('a prompted v2 tab parks and restores exactly like v1; unknown version and default scope refuse first', async () => {
  const v2 = harness({ version: V2, resumeId: 'ses_abc' });
  const v2res = await v2.ctl.request('o1', validBody());
  assert.equal(v2res.ok, true, 'a live 2.x tab switches by the same park + resume relaunch');
  assert.deepEqual(v2.calls.park, [['o1', { manual: true, relaunch: true, reason: 'model' }]], 'parked once');
  assert.deepEqual(v2.calls.restore, [['o1', { launchModelOverride: 'moonshotai/kimi-k3' }]],
    'the override is the target the spawn path turns into the plugin switch_model');
  assert.equal(v2res.request.state, 'awaiting_turn');

  const unknown = harness({ version: null });
  assert.deepEqual(bare(await unknown.ctl.request('o1', validBody())),
    { ok: false, status: 409, code: 'lead_switch_unsupported', reason: 'opencode_version_unknown' });

  const def = harness();
  assert.deepEqual(bare(await def.ctl.request('o1', validBody({ scope: 'session+default' }))),
    { ok: false, status: 400, code: 'lead_default_unsupported', agent: 'opencode' });
  assert.equal(def.calls.park.length, 0);
});

test('request validation order: kind, ids, live, generation', async () => {
  const h = harness();
  assert.deepEqual(bare(await h.ctl.request('o1', validBody({ scope: 'bogus' }))), { ok: false, status: 400, code: 'invalid_scope' });
  assert.deepEqual(bare(await h.ctl.request('o1', validBody({ request_kind: 'model' }))), { ok: false, status: 400, code: 'invalid_request_kind' });
  assert.deepEqual(bare(await h.ctl.request('o1', validBody({ model_id: '' }))), { ok: false, status: 400, code: 'invalid_model_id' });
  assert.deepEqual(bare(await h.ctl.request('o1', validBody({ model_id: 'x'.repeat(201) }))), { ok: false, status: 400, code: 'invalid_model_id' });
  assert.deepEqual(bare(await h.ctl.request('o1', validBody({ client_request_id: '' }))), { ok: false, status: 400, code: 'invalid_request' });
  assert.deepEqual(bare(await h.ctl.request('o1', validBody({ client_request_id: 'y'.repeat(129) }))), { ok: false, status: 400, code: 'invalid_request' });
  assert.deepEqual(bare(await h.ctl.request('o1', validBody({ expected_process_generation: '7' }))), { ok: false, status: 409, code: 'model_owner_changed' });
  assert.equal(h.calls.park.length, 0);
  // A non-opencode session is the runtime's routing bug, and it is a 404 whatever the body says.
  assert.deepEqual(bare(await harness({ agent: 'codex' }).ctl.request('o1', validBody())), { ok: false, status: 404, code: 'session_not_found' });
  assert.deepEqual(bare(await h.ctl.request('nope', validBody())), { ok: false, status: 404, code: 'session_not_found' });
});

test('request: a non-live (parked) tab has nothing to relaunch', async () => {
  const h = harness({ session: { ptyProcess: null, _restoreDeferred: true } });
  assert.deepEqual(bare(await h.ctl.request('o1', validBody())),
    { ok: false, status: 409, code: 'lead_switch_unsupported', reason: 'not_live' });
  assert.equal(h.calls.park.length, 0);
});

test('a model outside the catalog is refused, and an unreadable catalog is its own 503', async () => {
  const off = harness();
  assert.deepEqual(bare(await off.ctl.request('o1', validBody({ model_id: 'nope/nope' }))),
    { ok: false, status: 400, code: 'lead_model_not_switchable', model_id: 'nope/nope' });
  assert.equal(off.calls.park.length, 0);

  const err = new Error('opencode_catalog_unavailable: timed out');
  err.code = 'opencode_catalog_unavailable';
  const down = harness({ catalogError: err });
  assert.deepEqual(bare(await down.ctl.request('o1', validBody())), { ok: false, status: 503, code: 'opencode_catalog_unavailable' });
  assert.equal(down.calls.park.length, 0);
});

test('request: a busy tab is refused with lead_switch_busy', async () => {
  const h = harness({ idle: false });
  assert.deepEqual(bare(await h.ctl.request('o1', validBody())), { ok: false, status: 409, code: 'lead_switch_busy' });
  assert.equal(h.calls.park.length, 0);
});

// ------------------------------------------------------------------ Routed targets

const ROUTE_BODY = (over = {}) => validBody({ model_id: 'glm-5.3', route_id: 'route-glm', ...over });

test('a routed fresh-tab pick resolves via the SHARED resolver, parks once, restores launchLeadRoute and persists the row', async () => {
  const h = harness({ resolveLeadRoute: async (agent, routeId, modelId) => ({
    ok: true, routeId, model: modelId, display: 'GLM 5.3', contextWindow: 131072,
    deployment: { contextTokens: 131072, factsRevision: 'rev-9' }, profileFingerprint: 'fp-abc',
  }) });
  const res = await h.ctl.request('o1', ROUTE_BODY());
  assert.equal(res.ok, true);
  assert.deepEqual(h.calls.resolve.map((c) => c.slice(0, 4)),
    [['opencode', 'route-glm', 'glm-5.3', 'o1']], 'the ONE shared resolver is asked for the opencode lead with route + model');
  assert.equal(h.calls.catalog, 0, 'the `opencode models` catalog is never consulted for a routed target');
  assert.deepEqual(h.calls.park, [['o1', { manual: true, relaunch: true, reason: 'model' }]], 'parked exactly once');
  assert.deepEqual(h.calls.restore,
    [['o1', { launchLeadRoute: { routeId: 'route-glm', model: 'glm-5.3', display: 'GLM 5.3', contextWindow: 131072 } }]],
    'restore carries the gateway launchLeadRoute (not a launchModelOverride)');
  assert.equal(res.request.route_id, 'route-glm', 'the request records the route id');
  assert.equal(res.request.model_id, 'glm-5.3');
  // persistLeadRoute(id, 'claude', route): an OpenCode lead dials the claude wire, so the row’s agent is claude.
  assert.deepEqual(h.calls.persist, [['o1', 'claude', {
    routeId: 'route-glm', model: 'glm-5.3', display: 'GLM 5.3', contextWindow: 131072,
    profileFingerprint: 'fp-abc', factsRevision: 'rev-9', processGeneration: null, transitionId: null,
  }]]);
  // It settles on the FIXED ref ctm-lead/lead, NOT the route model id.
  h.advance(5000);
  h.session.model_id = 'ctm-lead/lead'; h.session.model_provider = 'ctm-lead';
  h.session.model_source = 'opencode:message'; h.session.model_observed_at = 20_000;
  h.ctl.notifyObservation('o1');
  const settled = h.ctl.get('o1');
  assert.equal(settled.state, 'succeeded', 'an observed ctm-lead/lead ref settles a routed switch');
  assert.equal(settled.observed_model, 'ctm-lead/lead');
});

test('a routed pick hands the shared resolver a live AbortSignal; a refusal aborts it', async () => {
  // Observed live on a dev instance: without a signal the real resolver's profile step threw
  // "AbortSignal required" and every routed OpenCode switch was refused lead_route_invalid.
  let seen = null;
  const ok = harness({ resolveLeadRoute: async (agent, routeId, modelId, sessionId, opts) => {
    seen = opts && opts.signal;
    return { ok: true, routeId, model: modelId, display: 'GLM 5.3', contextWindow: 131072, deployment: { contextTokens: 131072 } };
  } });
  assert.equal((await ok.ctl.request('o1', ROUTE_BODY())).ok, true);
  assert.ok(seen && typeof seen.aborted === 'boolean', 'the resolver receives an AbortSignal');
  assert.equal(seen.aborted, false, 'an accepted request leaves it live');

  let refusedSignal = null;
  const refused = harness({ resolveLeadRoute: async (agent, routeId, modelId, sessionId, opts) => {
    refusedSignal = opts && opts.signal;
    return { ok: false, reason: 'model_not_in_catalog', message: '' };
  } });
  const res = await refused.ctl.request('o1', ROUTE_BODY());
  assert.equal(res.ok, false);
  assert.equal(refusedSignal.aborted, true, 'a pre-park refusal withdraws the entry and aborts its signal');
});

test('a route the resolver refuses is 400 lead_route_invalid with its reason and never parks', async () => {
  const h = harness({ resolveLeadRoute: async () => ({ ok: false, reason: 'model_not_in_catalog', message: 'That model is not in the gateway catalog.' }) });
  const res = await h.ctl.request('o1', ROUTE_BODY());
  assert.equal(res.ok, false);
  assert.equal(res.status, 400);
  assert.equal(res.code, 'lead_route_invalid');
  assert.equal(res.reason, 'model_not_in_catalog');
  assert.equal(res.message, 'That model is not in the gateway catalog.', 'the resolver’s own sentence reaches the client');
  assert.deepEqual(h.calls.park, [], 'a refused route is never parked');
  assert.equal(h.calls.catalog, 0);
  assert.equal(h.ctl.get('o1'), null, 'a refused route withdraws the placeholder entry');
});

test('route_id is bounded — a wrong type, an empty string or an over-long id is 400 invalid_route_id', async () => {
  const h = harness();
  assert.deepEqual(bare(await h.ctl.request('o1', ROUTE_BODY({ route_id: 7 }))), { ok: false, status: 400, code: 'invalid_route_id' });
  assert.deepEqual(bare(await h.ctl.request('o1', ROUTE_BODY({ route_id: '' }))), { ok: false, status: 400, code: 'invalid_route_id' });
  assert.deepEqual(bare(await h.ctl.request('o1', ROUTE_BODY({ route_id: 'r'.repeat(201) }))), { ok: false, status: 400, code: 'invalid_route_id' });
  assert.equal(h.calls.park.length, 0);
  assert.equal(h.calls.catalog, 0, 'an invalid route id is refused before any catalog read');
});

test('a prompted tab takes a routed pick too (resume_relaunch, ctm-lead/lead survives)', async () => {
  const withRow = harness({ resumeId: 'ses_abc', leadRoute: { route_id: 'route-old', model: 'glm-5.2' },
    resolveLeadRoute: async (agent, routeId, modelId) => ({ ok: true, routeId, model: modelId, display: 'GLM 5.3', contextWindow: 131072, deployment: { contextTokens: 131072 } }) });
  const ok = await withRow.ctl.request('o1', ROUTE_BODY());
  assert.equal(ok.ok, true, 'a route-running prompted tab may swap routes in place');
  assert.deepEqual(withRow.calls.park, [['o1', { manual: true, relaunch: true, reason: 'model' }]], 'parked once');
  assert.deepEqual(withRow.calls.persist[0][2].routeId, 'route-glm');

  const noRow = harness({ resumeId: 'ses_abc' });
  const accepted = await noRow.ctl.request('o1', ROUTE_BODY());
  assert.equal(accepted.ok, true, 'covers a routed pick on a prompted tab (the carrier target is ctm-lead/lead)');
  assert.deepEqual(noRow.calls.park, [['o1', { manual: true, relaunch: true, reason: 'model' }]], 'parked once');
  assert.equal(noRow.calls.catalog, 0, 'a routed target is proven by the shared resolver, never the CLI catalog');
  assert.equal(accepted.request.route_id, 'route-glm');
});

test('a routed pick on a prompted v2 tab parks once and restores launchLeadRoute (the switch target is ctm-lead/lead)', async () => {
  const h = harness({ version: V2, resumeId: 'ses_abc',
    resolveLeadRoute: async (agent, routeId, modelId) => ({ ok: true, routeId, model: modelId, display: 'GLM 5.3', contextWindow: 131072, deployment: { contextTokens: 131072 } }) });
  const res = await h.ctl.request('o1', ROUTE_BODY());
  assert.equal(res.ok, true, 'a live 2.x tab switches by park + resume relaunch for a routed target too');
  assert.deepEqual(h.calls.park, [['o1', { manual: true, relaunch: true, reason: 'model' }]], 'parked once');
  assert.deepEqual(h.calls.restore,
    [['o1', { launchLeadRoute: { routeId: 'route-glm', model: 'glm-5.3', display: 'GLM 5.3', contextWindow: 131072 } }]],
    'the routed relaunch carries launchLeadRoute, which the spawn path splits into switch_model {ctm-lead, lead}');
  assert.equal(h.calls.catalog, 0, 'a routed target never consults the CLI catalog');
  assert.equal(res.request.route_id, 'route-glm');
  assert.equal(res.request.state, 'awaiting_turn');
});

test('a native pick on a route-running fresh tab clears the row; a prompted native pick relaunches too', async () => {
  const h = harness({ leadRoute: { route_id: 'route-old', model: 'glm-5.2' } });
  const res = await h.ctl.request('o1', validBody());
  assert.equal(res.ok, true);
  assert.deepEqual(h.calls.restore,
    [['o1', { launchModelOverride: 'moonshotai/kimi-k3', launchLeadRoute: null }]],
    'an explicit launchLeadRoute:null clears the stored route on relaunch');
  assert.deepEqual(h.calls.persist, [['o1', 'claude', null]], 'and the row is deleted');
  assert.equal(res.request.route_id, undefined, 'a native request records no route');

  const prompted = harness({ resumeId: 'ses_abc', leadRoute: { route_id: 'route-old', model: 'glm-5.2' } });
  const res2 = await prompted.ctl.request('o1', validBody());
  assert.equal(res2.ok, true, 'a prompted native pick relaunches on the override');
  assert.deepEqual(prompted.calls.park, [['o1', { manual: true, relaunch: true, reason: 'model' }]]);
  assert.deepEqual(prompted.calls.restore,
    [['o1', { launchModelOverride: 'moonshotai/kimi-k3', launchLeadRoute: null }]],
    'the picked model is the carrier target; the stored route is cleared');
});

test('a persist failure is reported via diagnostic and never fails the switch', async () => {
  const h = harness({ persistRefuses: true, leadRoute: { route_id: 'route-old', model: 'glm-5.2' } });
  const res = await h.ctl.request('o1', validBody());
  assert.equal(res.ok, true, 'the relaunch already carries the target, so the row write cannot fail the switch');
  assert.equal(res.request.state, 'awaiting_turn');
  assert.deepEqual(h.calls.diagnostics, [['o1', 'opencode-launch-model-persist-route-failed', { message: 'persist refused' }]]);
});

test('one v1 mode set — sessionMode publishes exactly line/switch_mode/reason/process_generation', async () => {
  for (const over of [{}, { resumeId: 'ses_abc' }, { resumeId: 'ses_abc', leadRoute: { route_id: 'r', model: 'm' } },
    { leadRoute: { route_id: 'r', model: 'm' } }]) {
    const mode = await harness(over).ctl.sessionMode('o1');
    assert.deepEqual(Object.keys(mode).sort(), ['line', 'process_generation', 'reason', 'switch_mode'],
      'no routed-resume signal is published any more');
    assert.ok(['fresh_relaunch', 'resume_relaunch'].includes(mode.switch_mode), 'only the two switching modes');
  }
});

// ------------------------------------------------------------------ Settle

test('only an opencode:message observation after the relaunch settles the switch', async () => {
  const h = harness();
  await h.ctl.request('o1', validBody());
  // An opencode:session-store observation alone never settles.
  h.session.model_id = 'kimi-k3';
  h.session.model_provider = 'moonshotai';
  h.session.model_source = 'opencode:session-store';
  h.session.model_observed_at = 10_001;
  h.ctl.notifyObservation('o1');
  assert.equal(h.ctl.get('o1').state, 'awaiting_turn');

  // An opencode:message observation still dated at/before the relaunch never settles either.
  h.session.model_source = 'opencode:message';
  h.session.model_observed_at = 10_000;
  h.ctl.notifyObservation('o1');
  assert.equal(h.ctl.get('o1').state, 'awaiting_turn');

  // A NEWER opencode:message naming the requested model settles succeeded.
  h.session.model_observed_at = 10_002;
  h.ctl.notifyObservation('o1');
  const settled = h.ctl.get('o1');
  assert.equal(settled.state, 'succeeded');
  assert.equal(settled.observed_model, 'moonshotai/kimi-k3');
  assert.equal(settled.observed_source, 'opencode:message');
  assert.equal(settled.cancellable, false);
  assert.equal(settled.settled_at, 10_000);
});

test('the settle path is unchanged on a v2 tab (only an opencode:message newer than the relaunch counts)', async () => {
  const h = harness({ version: V2, resumeId: 'ses_abc' });
  await h.ctl.request('o1', validBody());
  h.session.model_id = 'moonshotai/kimi-k3';
  h.session.model_provider = 'moonshotai';
  h.session.model_source = 'opencode:session-store';
  h.session.model_observed_at = 20_000;
  h.ctl.notifyObservation('o1');
  assert.equal(h.ctl.get('o1').state, 'awaiting_turn', 'a session-store fact alone never settles a v2 switch');
  h.session.model_source = 'opencode:message';
  h.ctl.notifyObservation('o1');
  const settled = h.ctl.get('o1');
  assert.equal(settled.state, 'succeeded');
  assert.equal(settled.observed_model, 'moonshotai/kimi-k3');
  assert.equal(settled.settled_at, 10_000);
});

test('a different observed model fails the switch with observed_model_mismatch', async () => {
  const h = harness();
  await h.ctl.request('o1', validBody());
  h.session.model_id = 'glm-5.2';
  h.session.model_provider = 'zai';
  h.session.model_source = 'opencode:message';
  h.session.model_observed_at = 10_005;
  // The lazy poll path settles too (no notifyObservation call).
  const req = h.ctl.get('o1');
  assert.equal(req.state, 'failed');
  assert.equal(req.reason, 'observed_model_mismatch');
  assert.equal(req.observed_model, 'zai/glm-5.2');
});

test('settle: an already-qualified session model id is compared as-is', async () => {
  const h = harness();
  await h.ctl.request('o1', validBody());
  h.session.model_id = 'moonshotai/kimi-k3';
  h.session.model_source = 'opencode:message';
  h.session.model_observed_at = 10_003;
  assert.equal(h.ctl.get('o1').state, 'succeeded');
});

// ------------------------------------------------------------------ cancel

test('cancel: an awaiting_turn request is cancelled without touching the process', async () => {
  const h = harness();
  await h.ctl.request('o1', validBody());
  const res = h.ctl.cancel('o1');
  assert.equal(res.ok, true);
  assert.equal(res.request.state, 'cancelled');
  assert.equal(res.request.cancellable, false);
  assert.equal(h.sessions.get('o1').ptyProcess.pid, 2, 'the relaunched process keeps running');
  assert.equal(h.calls.restore.length, 1, 'no extra restore');
});

test('cancel: nothing awaiting a turn is not cancellable', async () => {
  assert.deepEqual(harness().ctl.cancel('o1'), { ok: false, status: 409, code: 'lead_switch_not_cancellable' });
  const h = harness();
  await h.ctl.request('o1', validBody());
  h.ctl.cancel('o1');
  assert.deepEqual(h.ctl.cancel('o1'), { ok: false, status: 409, code: 'lead_switch_not_cancellable' });
});

// ------------------------------------------------------------------ park/restore failures

test('a refused park fails the request with the refusal code and never restores', async () => {
  const h = harness({ parkRefuses: { ok: false, code: 'session_busy' } });
  const res = await h.ctl.request('o1', validBody());
  assert.deepEqual(bare(res), { ok: false, status: 409, code: 'lead_switch_park_failed', park_code: 'session_busy' });
  assert.equal(res.code, 'lead_switch_park_failed');
  assert.equal(res.status, 409);
  assert.equal(h.calls.restore.length, 0);
  const req = h.ctl.get('o1');
  assert.equal(req.state, 'failed');
  assert.equal(req.reason, 'park_refused');
  assert.equal(req.detail, 'session_busy');
});

test('a TRANSIENT park refusal (post-boot restore window) is a busy answer with no failed request left behind', async () => {
  const h = harness({ parkRefuses: { ok: false, code: 'session_protected', protections: ['restore'], retryAt: 99_000 } });
  const res = await h.ctl.request('o1', validBody());
  assert.equal(res.code, 'lead_switch_busy');
  assert.equal(res.status, 409);
  assert.equal(res.retry_at, 99_000);
  assert.ok(res.message.length > 0, 'the picker shows a sentence, never a bare HTTP status');
  assert.equal(h.calls.restore.length, 0);
  assert.equal(h.ctl.get('o1'), null, 'nothing was stopped, so no request survives');
  assert.deepEqual(h.frames(), [], 'and no viewer ever saw one');
  // This is a RELAUNCH park -- the SAME tab starts again with a new model, so it
  // reclaims nothing and the controller must hand parkSession `relaunch: true` (the pin is the
  // protection that only exists to stop CTM reclaiming a session).
  assert.deepEqual(h.calls.park, [['o1', { manual: true, relaunch: true, reason: 'model' }]]);
  // A draft is a real refusal, not a transient one: the process may be stopped, but the user's
  // unsent text still is not, so nothing relaunches and the request fails with its own code.
  const draft = harness({ parkRefuses: { ok: false, code: 'session_protected', protections: ['draft'] } });
  assert.equal((await draft.ctl.request('o1', validBody())).code, 'lead_switch_park_failed');
  assert.equal(draft.ctl.get('o1').state, 'failed');
});

test('a restore that never started fails the request with restore_failed', async () => {
  const h = harness({ restoreRefuses: true });
  const res = await h.ctl.request('o1', validBody());
  assert.equal(res.ok, false);
  assert.equal(res.status, 409);
  assert.equal(res.code, 'lead_switch_restore_failed');
  const req = h.ctl.get('o1');
  assert.equal(req.state, 'failed');
  assert.equal(req.reason, 'restore_failed');
});

// ------------------------------------------------------------------ Concurrency

test('20 concurrent POSTs with distinct ids produce exactly one park', async () => {
  const h = harness();
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) => h.ctl.request('o1', validBody({ client_request_id: `crid-${i}` }))),
  );
  assert.equal(h.calls.park.length, 1, 'exactly one park for N concurrent requests');
  assert.equal(h.calls.restore.length, 1);
  const won = results.filter((r) => r.ok === true);
  assert.equal(won.length, 1);
  for (const r of results) {
    if (r.ok) continue;
    assert.equal(r.status, 409);
    assert.equal(r.code, 'lead_switch_in_flight');
  }
});

test('the SAME client_request_id is an idempotent replay, never a second park', async () => {
  const h = harness();
  const first = await h.ctl.request('o1', validBody());
  const replay = await h.ctl.request('o1', validBody());
  assert.equal(replay.ok, true);
  assert.deepEqual(replay.request, first.request);
  assert.equal(h.calls.park.length, 1);
});

// ------------------------------------------------------------------ runtime wiring

// A minimal, real host for createLeadModelSwitchRuntime: the OpenCode taps (host.opencodeVersion /
// host.listOpencodeModels) are injected so no test spawns the real CLI.
function runtimeHarness(over = {}) {
  const { EventEmitter } = require('node:events');
  const { createLeadModelSwitchRuntime } = require('../lib/lead-model-switch-runtime');
  const bus = new EventEmitter();
  const sessions = new Map();
  const calls = { park: [], restore: [], broadcast: [] };
  const encoder = (t) => t;
  sessions.set('o1', {
    id: 'o1', type: 'pty', cmd: 'opencode', ptyProcess: { pid: 1 }, _launchEnvOverrides: {},
    model_id: '', model_provider: '', model_source: '', model_observed_at: 0, ...over.session,
  });
  const rt = createLeadModelSwitchRuntime({
    getSession: (id) => sessions.get(id),
    detectAgentType: (cmd) => (String(cmd).includes('opencode') ? 'opencode' : null),
    lifecycleResumeTarget: () => over.resumeId || '',
    extractResumeTarget: () => null,
    parkSession: async (id, opts) => {
      calls.park.push([id, opts]);
      const s = sessions.get(id);
      s.ptyProcess = null; s._restoreDeferred = true;
      return { ok: true };
    },
    startDeferredRestoreSession: async (placeholder, opts) => {
      calls.restore.push([placeholder.id, opts]);
      const s = sessions.get(placeholder.id);
      s.ptyProcess = { pid: 2 }; s._restoreDeferred = false;
      return true;
    },
    liveStatusForSession: (s) => s.status,
    isWaitingForInput: () => false,
    isBlockingWaitingForInput: () => false,
    waitingReasonForSession: () => '',
    providerActivelyGenerating: () => false,
    getHeadlessViewportRead: async () => ({ ok: true, text: 'screen' }),
    stripAnsi: encoder,
    broadcast: (msg) => calls.broadcast.push(msg),
    statusBus: bus,
    recordSessionDiagnostic: () => {},
    dbModule: {
      getSessionLeadEffort: () => null, deleteSessionLeadEffort: () => 0,
      getSessionLeadRoute: () => null, deleteSessionLeadRoute: () => 0,
    },
    requestOwner: async () => ({ revision: 0, intent: null }),
    requestMemdaData: async () => { throw new Error('opencode must not read the Memda catalog'); },
    opencodeVersion: async () => V1,
    listOpencodeModels: async () => ROWS,
  });
  return { rt, calls, sessions, bus };
}

test('(wiring): service.options for an opencode tab adds `opencode.switch_mode: fresh_relaunch`', async () => {
  const h = runtimeHarness();
  const { status, body } = await h.rt.options('o1');
  assert.equal(status, 200);
  assert.deepEqual(body.rows, ROWS);
  assert.deepEqual(body.opencode, { line: 'v1', switch_mode: 'fresh_relaunch', reason: '', process_generation: 0 });
  assert.equal(body.cli_default, null);
  assert.equal(body.expected_owner, null);
  assert.equal(body.action_state, 'owner_not_ready');
});

test('(wiring): a resume id makes the same options read resume_relaunch', async () => {
  const h = runtimeHarness({ resumeId: 'ses_abc' });
  const { body } = await h.rt.options('o1');
  assert.deepEqual(body.opencode, { line: 'v1', switch_mode: 'resume_relaunch', reason: '', process_generation: 0 });
});

test('(wiring): service.request routes an opencode tab to the launch controller', async () => {
  const h = runtimeHarness();
  const res = await h.rt.request('o1', validBody());
  assert.equal(res.ok, true);
  assert.equal(res.request.state, 'awaiting_turn');
  assert.deepEqual(h.calls.park, [['o1', { manual: true, relaunch: true, reason: 'model' }]]);
  assert.equal(h.calls.restore.length, 1);
  assert.equal(h.calls.restore[0][1].launchModelOverride, 'moonshotai/kimi-k3');
  // service.get reads the same controller entry.
  assert.equal(h.rt.get('o1').state, 'awaiting_turn');

  // A status edge settles the request from the session's own observation fields (no poll).
  const session = h.sessions.get('o1');
  session.model_id = 'moonshotai/kimi-k3';
  session.model_source = 'opencode:message';
  session.model_observed_at = Date.now() + 60_000;
  h.bus.emit('verdict', { sessionId: 'o1', status: 'idle' });
  assert.equal(h.rt.get('o1').state, 'succeeded');
});

// ------------------------------------------------------------------ a thrown park/restore

test('a THROWN park or restore is still terminal (the in-flight guard can never wedge the tab)', async () => {
  const deps = (over) => ({
    getSessionInfo: () => ({ agent: 'opencode', resumeId: '', live: true, processGeneration: 0 }),
    getSession: () => ({ id: 'o1', model_source: '', model_observed_at: 0 }),
    opencodeVersion: async () => V1,
    listModels: async () => ROWS,
    park: async () => ({ ok: true }),
    restore: async () => true,
    isIdle: async () => true,
    broadcast: () => {},
    diagnostic: () => {},
    now: () => 1,
    newId: () => 'r1',
    ...over,
  });

  const parked = createOpencodeLaunchModel(deps({ park: async () => { throw new Error('pty gone'); } }));
  assert.deepEqual(bare(await parked.request('o1', validBody())),
    { ok: false, status: 409, code: 'lead_switch_park_failed', park_code: 'park_threw' });
  assert.equal(parked.get('o1').state, 'failed');
  assert.equal(parked.get('o1').reason, 'park_refused');

  const restored = createOpencodeLaunchModel(deps({ restore: async () => { throw new Error('spawn failed'); } }));
  const res = await restored.request('o1', validBody());
  assert.equal(res.code, 'lead_switch_restore_failed');
  assert.equal(restored.get('o1').state, 'failed');
  assert.equal(restored.get('o1').reason, 'restore_failed');
});

// ---- folded from tests/launch-model-override-opencode.test.js (one file keeps the test-file-count ratchet; block scope keeps names apart)
{

  // The OpenCode
  // branch of the one-shot launch model override. The Claude/Codex grammar is asserted unchanged here
  // too, because this module is shared by all three agents.


  const { applyLaunchModelOverride, stripOpencodeModelFlags } = require('../lib/launch-model-override');

  test('opencode puts `--model` first and strips every prior model flag', () => {
    const out = applyLaunchModelOverride({
      agentType: 'opencode',
      args: ['--model', 'zai/glm-5.2', '-m', 'x/y', '--model=a/b'],
      model: 'moonshotai/kimi-k3',
    });
    assert.deepEqual(out.args, ['--model', 'moonshotai/kimi-k3']);
    assert.equal(out.applied, true);
    assert.equal(out.reason, '');
  });

  test('opencode: unrelated global flags survive, after the model, in their original order', () => {
    const out = applyLaunchModelOverride({
      agentType: 'opencode',
      args: ['--port', '4096', '--model', 'zai/glm-5.2', '--print-logs'],
      model: 'moonshotai/kimi-k3',
    });
    assert.deepEqual(out.args, ['--model', 'moonshotai/kimi-k3', '--port', '4096', '--print-logs']);
  });

  test('opencode: `-m=` and a trailing bare `--model` are both removed', () => {
    const out = applyLaunchModelOverride({
      agentType: 'opencode', args: ['-m=zai/glm-5.2', '--model'], model: 'moonshotai/kimi-k3',
    });
    assert.deepEqual(out.args, ['--model', 'moonshotai/kimi-k3']);
  });

  test('opencode: the bounded model grammar still applies (an invalid id is not applied)', () => {
    const args = ['--port', '4096'];
    const out = applyLaunchModelOverride({ agentType: 'opencode', args, model: 'has space' });
    assert.equal(out.applied, false);
    assert.equal(out.reason, 'invalid_model');
    assert.equal(out.args, args, 'the input array is returned untouched');
  });

  test('opencode: an absent model is a no-op, exactly as for Claude/Codex', () => {
    const args = ['--port', '4096'];
    assert.deepEqual(applyLaunchModelOverride({ agentType: 'opencode', args, model: '' }), {
      args, applied: false, reason: 'none',
    });
  });

  test('a v2 relaunch strips every model flag and adds none (the plugin carries the target)', () => {
    const out = applyLaunchModelOverride({
      agentType: 'opencode', line: 'v2',
      args: ['--standalone', '--session', 'ses_x', '--model', 'zai/glm-5.2', '-m', 'x/y'],
      model: 'moonshotai/kimi-k3',
    });
    assert.deepEqual(out.args, ['--standalone', '--session', 'ses_x'], 'no --model/-m survives, and none is added');
    assert.equal(out.applied, true, 'the switch IS carried, just by the inline config + plugin');
    assert.equal(out.reason, 'opencode-v2-plugin-carrier');
  });

  test('an absent or v1 line keeps the 1.x `--model` grammar byte-identical', () => {
    const args = ['--standalone', '--session', 'ses_x'];
    const expected = ['--model', 'moonshotai/kimi-k3', '--standalone', '--session', 'ses_x'];
    assert.deepEqual(applyLaunchModelOverride({ agentType: 'opencode', args, model: 'moonshotai/kimi-k3' }).args, expected);
    assert.deepEqual(applyLaunchModelOverride({ agentType: 'opencode', line: null, args, model: 'moonshotai/kimi-k3' }).args, expected);
    assert.deepEqual(applyLaunchModelOverride({ agentType: 'opencode', line: 'v1', args, model: 'moonshotai/kimi-k3' }).args, expected);
  });

  test('claude/codex argv grammar is unchanged by the opencode branch', () => {
    assert.deepEqual(
      applyLaunchModelOverride({ agentType: 'claude', args: ['--resume', 'r1'], model: 'opus' }).args,
      ['--resume', 'r1', '--model', 'opus'],
    );
    assert.deepEqual(
      applyLaunchModelOverride({ agentType: 'codex', args: ['resume', 't1'], model: 'gpt-5' }).args,
      ['-m', 'gpt-5', 'resume', 't1'],
    );
    assert.deepEqual(applyLaunchModelOverride({ agentType: 'gemini', args: ['x'], model: 'y' }), {
      args: ['x'], applied: false, reason: 'unsupported_agent',
    });
  });

  test('stripOpencodeModelFlags is a pure helper that never mutates its input', () => {
    const args = ['--model', 'a/b', '--keep'];
    const out = stripOpencodeModelFlags(args);
    assert.deepEqual(out, ['--keep']);
    assert.deepEqual(args, ['--model', 'a/b', '--keep']);
  });
}

// ---- folded from tests/lead-model-options-opencode.test.js (one file keeps the test-file-count ratchet; block scope keeps names apart)
{

  // The Lead tab's rows for an OpenCode tab come from the CLI's OWN catalog, never Memda's Anthropic
  // catalog, and no Claude/Codex config file is read on its behalf.


  const { createLeadModelOptions } = require('../lib/lead-model-options');

  // The row shape lib/opencode-cli.js `opencodeRow` produces (redacted).
  const OPENCODE_ROWS = [
    { value: 'moonshotai/kimi-k3', label: 'Kimi K3', sublabel: 'moonshotai/kimi-k3', kind: 'model', provider: 'moonshotai', status: 'active', variants: [], efforts: { values: [], model_default: null } },
    { value: 'zai/glm-5.2', label: 'GLM 5.2', sublabel: 'zai/glm-5.2', kind: 'model', provider: 'zai', status: 'active', variants: ['high'], efforts: { values: [], model_default: null } },
  ];

  const SESSIONS = {
    s1: { type: 'pty', agent: 'claude' },
    c1: { type: 'pty', agent: 'codex' },
    o1: { type: 'pty', agent: 'opencode' },
  };

  function harness(over = {}) {
    const calls = { catalog: 0, codex: 0, opencode: 0, claude: 0, codexToml: 0 };
    const svc = createLeadModelOptions({
      getSessionInfo: (id) => SESSIONS[id] || null,
      loadCatalog: () => { calls.catalog += 1; return Promise.resolve(over.catalog || []); },
      listCodexModels: () => { calls.codex += 1; return Promise.resolve({ state: 'listed', models: [] }); },
      listOpencodeModels: () => {
        calls.opencode += 1;
        if (over.opencodeError) return Promise.reject(over.opencodeError);
        return Promise.resolve(over.opencodeRows || OPENCODE_ROWS);
      },
      readClaudeSettings: () => { calls.claude += 1; return null; },
      readCodexConfigToml: () => { calls.codexToml += 1; return null; },
      now: () => 1_000,
    });
    return { svc, calls };
  }

  test('an opencode session answers 200 with the CLI catalog rows and no Memda catalog read', async () => {
    const h = harness();
    const res = await h.svc.get('o1');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.rows, OPENCODE_ROWS);
    assert.equal(res.body.source, 'opencode-cli');
    assert.equal(res.body.agent, 'opencode');
    assert.equal(res.body.not_switchable_count, null, 'Memda says nothing about OpenCode providers');
    assert.equal(res.body.cli_default, null, 'OpenCode has no configured global CTM may publish');
    assert.equal(typeof res.body.config_revision, 'string');
    assert.equal(h.calls.catalog, 0, 'Memda coding catalog is never walked for opencode');
    assert.equal(h.calls.codex, 0, 'codex app-server is never spawned for opencode');
    assert.equal(h.calls.opencode, 1);
  });

  test('an opencode read never touches the Claude settings or the Codex config file', async () => {
    const h = harness();
    await h.svc.get('o1');
    assert.equal(h.calls.claude, 0);
    assert.equal(h.calls.codexToml, 0);
  });

  test('an unreadable OpenCode catalog yields NO clickable rows and the typed list_error', async () => {
    const err = new Error('opencode_catalog_unavailable: opencode models --verbose timed out');
    err.code = 'opencode_catalog_unavailable';
    const h = harness({ opencodeError: err });
    const res = await h.svc.get('o1');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.rows, []);
    assert.match(res.body.list_error, /^opencode_catalog_unavailable: /);
    assert.ok(res.body.list_error.length <= 200);
  });

  test('the OpenCode rows are cached like the other agents (one CLI listing per TTL)', async () => {
    const h = harness();
    await h.svc.get('o1');
    await h.svc.get('o1');
    assert.equal(h.calls.opencode, 1, 'second read inside the TTL is served from the cache');
    h.svc.invalidate();
    await h.svc.get('o1');
    assert.equal(h.calls.opencode, 2, 'invalidate() drops it, so the next read lists again');
  });

  test('Claude and Codex answers are untouched by the opencode support', async () => {
    const h = harness({ catalog: [{ model_id: 'claude-sonnet-5-5', display_name: 'Sonnet 5.5', provider_type: 'anthropic', enabled: 1, selectable: true, coding_capable: true }] });
    const claude = await h.svc.get('s1');
    assert.equal(claude.status, 200);
    assert.deepEqual(claude.body.rows.map((r) => r.value), ['opus', 'sonnet', 'haiku', 'fable', 'claude-sonnet-5-5']);
    assert.equal(claude.body.source, 'aliases+catalog');
    assert.equal(claude.body.not_switchable_count, 0);
    assert.equal(h.calls.claude, 1);

    const codex = await h.svc.get('c1');
    assert.equal(codex.status, 200);
    assert.equal(codex.body.source, 'codex-app-server');
    assert.equal(h.calls.codex, 1);
    assert.equal(h.calls.opencode, 0, 'no OpenCode listing is performed for other agents');
  });

  test('an agent outside the list is still refused with agent_unknown', async () => {
    const h = harness();
    const svc = h.svc;
    assert.equal((await svc.get('nope')).status, 404);
    const gem = createLeadModelOptions({
      getSessionInfo: () => ({ type: 'pty', agent: 'gemini' }),
      loadCatalog: async () => [],
      listCodexModels: async () => ({ state: 'listed', models: [] }),
      listOpencodeModels: async () => [],
      readClaudeSettings: () => null,
      readCodexConfigToml: () => null,
    });
    assert.deepEqual(await gem.get('g1'), { status: 409, body: { ok: false, code: 'lead_switch_unsupported', reason: 'agent_unknown' } });
  });
}

// ---- folded from tests/park-fresh-relaunch-opencode.test.js (one file keeps the test-file-count ratchet; block scope keeps names apart)
{

  // An OpenCode 1.x tab with no captured resume id is the fresh-relaunch case, and it is answered
  // WITHOUT the off-thread resume ladder (which knows only Claude transcripts and Codex rollouts).


  const { planFreshRelaunch, parkFindsNothingToResume, freshRelaunchArgs } = require('../lib/park-fresh-relaunch');

  function ladderSpy() {
    const calls = [];
    return { calls, resolveRung: async (input) => { calls.push(input); return { rung: 'fresh' }; } };
  }

  test('opencode with an empty resume id returns the stored args and never consults the ladder', async () => {
    const ladder = ladderSpy();
    const plan = await planFreshRelaunch({
      session: { id: 'o1', cmd: 'opencode' },
      agentType: 'opencode',
      resumeId: '',
      transcript: null,
      storedTask: { cmd: 'opencode', args: ['--model', 'zai/glm-5.2'] },
      resolveRung: ladder.resolveRung,
      diagnostic: () => { throw new Error('no diagnostic expected'); },
    });
    assert.deepEqual(plan, { cmd: 'opencode', args: ['--model', 'zai/glm-5.2'] });
    assert.equal(ladder.calls.length, 0, 'the Claude/Codex ladder is not consulted for opencode');
  });

  test('opencode WITH a resume id is not a fresh relaunch (the version pins the model)', async () => {
    const ladder = ladderSpy();
    const plan = await planFreshRelaunch({
      session: { id: 'o1', cmd: 'opencode' },
      agentType: 'opencode',
      resumeId: 'ses_abc',
      transcript: null,
      storedTask: { cmd: 'opencode', args: ['--model', 'zai/glm-5.2'] },
      resolveRung: ladder.resolveRung,
      diagnostic: () => {},
    });
    assert.equal(plan, null);
    assert.equal(ladder.calls.length, 0);
  });

  test('stored opencode args that already name a conversation are refused', async () => {
    const cases = [
      ['--session', 'ses_abc'],
      ['-s', 'ses_abc'],
      ['--session=ses_abc'],
      ['--continue'],
      ['-c'],
    ];
    for (const args of cases) {
      const plan = await planFreshRelaunch({
        session: { id: 'o1', cmd: 'opencode' },
        agentType: 'opencode', resumeId: '', transcript: null,
        storedTask: { cmd: 'opencode', args },
        resolveRung: async () => ({ rung: 'fresh' }),
        diagnostic: () => {},
      });
      assert.equal(plan, null, `args ${JSON.stringify(args)} must not be relaunched fresh`);
    }
  });

  test('opencode: no `--session-id` is ever injected into the relaunch argv (CTM cannot mint one on 1.x)', () => {
    const args = ['--model', 'zai/glm-5.2'];
    const out = freshRelaunchArgs({
      agentType: 'opencode', storedTask: { cmd: 'opencode', args },
      sessionCmd: 'opencode', sessionId: 'o1', resumeId: 'ses_abc',
    });
    assert.deepEqual(out, { cmd: 'opencode', args: ['--model', 'zai/glm-5.2'] });
    assert.deepEqual(args, ['--model', 'zai/glm-5.2'], 'the stored args are copied, never mutated');
  });

  test('parkFindsNothingToResume: opencode answers from the resume id alone', async () => {
    const ladder = ladderSpy();
    assert.equal(await parkFindsNothingToResume({ agentType: 'opencode', ctmSessionId: 'o1', jsonlPath: '', resumeId: '', resolveRung: ladder.resolveRung }), true);
    assert.equal(await parkFindsNothingToResume({ agentType: 'opencode', ctmSessionId: 'o1', jsonlPath: '', resumeId: 'ses_abc', resolveRung: ladder.resolveRung }), false);
    assert.equal(ladder.calls.length, 0);
  });

  test('Claude/Codex behaviour is unchanged: the ladder still decides, and a .jsonl on disk is evidence', async () => {
    const ladder = ladderSpy();
    assert.equal(await parkFindsNothingToResume({ agentType: 'claude', ctmSessionId: 'c1', jsonlPath: '/tmp/x.jsonl', resolveRung: ladder.resolveRung }), true);
    assert.equal(await parkFindsNothingToResume({ agentType: 'claude', ctmSessionId: 'c1', jsonlPath: '', resolveRung: ladder.resolveRung }), false);
    assert.equal(await parkFindsNothingToResume({ agentType: 'gemini', ctmSessionId: 'g1', jsonlPath: '', resolveRung: ladder.resolveRung }), false);
    assert.equal(ladder.calls.length, 1, 'only the Codex/Claude-ladder cases reached resolveRung');

    // A transcript that exists on disk short-circuits before the ladder, exactly as before.
    const quiet = ladderSpy();
    const plan = await planFreshRelaunch({
      session: { id: 'c1', cmd: 'claude' }, agentType: 'claude', resumeId: '',
      transcript: { missing: false, filePath: '/tmp/x.jsonl' }, storedTask: { cmd: 'claude', args: [] },
      resolveRung: quiet.resolveRung, diagnostic: () => {},
    });
    assert.equal(plan, null);
    assert.equal(quiet.calls.length, 0);
  });
}

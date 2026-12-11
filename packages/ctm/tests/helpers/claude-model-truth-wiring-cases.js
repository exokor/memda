'use strict';

// Shared-entry file-size split.
// Closed, synchronous registration groups were lifted VERBATIM out of
// packages/ctm/tests/claude-model-truth.test.js, whose two top-level describes were over
// the canonical emitter's 1500-line file cap and refused as indivisible. The entry now calls the
// functions below at the groups` original positions inside the SAME parent describe, so Node`s
// test parent, inherited hooks, registration order and cleanup lifetimes are unchanged.
//
// This module registers NOTHING and performs no effect at import time: it only declares the
// functions below. Every captured binding is passed in explicitly by the caller (whole objects and
// stable functions, no property snapshots), so the moved bodies are byte-identical to the original
// source; the ONLY edits inside them are the relative require literals retargeted below, because
// this file sits one directory deeper than the entry.
// @test-inputs: ../../../shared/test-fixtures/coding-catalog-routed-item.json ../../lib/lead-model-switch-runtime.js ../../public/js/session-model-picker.js

function registerRuntimeRouteRefusalCases({
    GENERIC_ROUTE_REFUSAL, ROUTE_REFUSAL_MESSAGES, __dirname, assert, fs, path, routedRuntimeHarness, test
}) {
  test('the runtime resolveLeadRoute refuses a Claude native id, an unconfigured proxy and a missing catalog row', async () => {
    // Claude alias / claude-* never route.
    let h = routedRuntimeHarness();
    let res = await h.rt.request('s1', h.body({ model_id: 'claude-sonnet-5-2', route_id: 'r1', scope: 'session' }));
    assert.equal(res.code, 'lead_route_invalid');
    assert.equal(res.reason, 'native_model');
    res = await h.rt.request('s1', h.body({ model_id: 'opus', route_id: 'r1', scope: 'session', client_request_id: 'c2' }));
    assert.equal(res.reason, 'native_model');
    // Unconfigured proxy.
    h = routedRuntimeHarness({ readyRoute: false });
    res = await h.rt.request('s1', h.body({ model_id: 'deepseek-v4p1-flash', route_id: 'r1', scope: 'session' }));
    assert.equal(res.reason, 'proxy_unconfigured');
    // A REAL-shape item whose routes[] do not carry the requested pair. The old flat
    // stub could never go red — it matched nothing for the wrong reason. This one has a matching route
    // id on a DIFFERENT wire model, so only the routes[] pair match can fail.
    h = routedRuntimeHarness({ catalog: [{ model_id: 'glm-5.3-identity', display_name: 'GLM 5.3',
      routes: [{ model_id: 'glm-5.3', provider_id: 'r1', display_name: 'glm-5.3' }] }] });
    res = await h.rt.request('s1', h.body({ model_id: 'deepseek-v4p1-flash', route_id: 'r1', scope: 'session' }));
    assert.equal(res.code, 'lead_route_invalid');
    assert.equal(res.reason, 'model_not_in_catalog');
    assert.equal(res.message, ROUTE_REFUSAL_MESSAGES.model_not_in_catalog);
    // The failure is published on the request too, with the SAME specific sentence (never generic).
    const refused = h.rt.get('s1');
    assert.equal(refused.state, 'failed');
    assert.equal(refused.detail, ROUTE_REFUSAL_MESSAGES.model_not_in_catalog);
    assert.equal(refused.failure_detail, ROUTE_REFUSAL_MESSAGES.model_not_in_catalog);
    h.setLeadRouteReadiness(null);
  });

  test('a routed switch resolves and launches on BOTH routes of the shipped catalog fixture item', async (t) => {
    const fixtureItem = JSON.parse(fs.readFileSync(
      path.join(__dirname, '../../shared/test-fixtures/coding-catalog-routed-item.json'), 'utf8'));
    assert.equal(Object.hasOwn(fixtureItem, 'provider_id'), false, 'fixture sanity: no top-level provider_id');
    for (const fixtureRoute of fixtureItem.routes) {
      const deployment = {
        version: 1, providerId: fixtureRoute.provider_id, routeId: fixtureRoute.provider_id,
        wireModelId: fixtureRoute.model_id, identityId: fixtureItem.model_id, factsRevision: 'c'.repeat(64),
        protocol: 'openai-responses', contextTokens: fixtureItem.context_window, inputTokens: null,
        maxOutputTokens: 65536, limitsSource: 'vendor', sourceKey: 'modal',
        observedAt: '2026-10-16T00:00:00.000Z', inputModalities: ['text'], toolCalling: null,
        reasoningLevels: ['low', 'medium', 'xhigh'],
      };
      const h = routedRuntimeHarness({
        catalog: [fixtureItem],
        resolveRoute: async ({ route: requested }) => ({ alias: requested, model: fixtureRoute.model_id,
          deployment, routeMetadataRevision: 'c'.repeat(64) }),
      });
      t.after(() => h.setLeadRouteReadiness(null));
      const res = await h.rt.request('s1', h.body({ model_id: fixtureRoute.model_id, route_id: fixtureRoute.provider_id, scope: 'session' }));
      assert.equal(res.ok, true, `${fixtureRoute.provider_id}: ${JSON.stringify(res)}`);
      assert.equal(res.request.route_display, fixtureItem.display_name,
        'the display name comes from the ITEM, not the route');
      await h.rt.settled('s1');
      const launchLeadRoute = h.calls.wake[0][1].launchLeadRoute;
      assert.equal(launchLeadRoute.routeId, fixtureRoute.provider_id);
      assert.equal(launchLeadRoute.model, fixtureRoute.model_id);
      assert.equal(launchLeadRoute.contextWindow, fixtureItem.context_window);
    }
  });

  test('every refusal the harness can produce names its own reason and its own copy', async (t) => {
    const deployment = {
      version: 1, providerId: 'r1', routeId: 'r1', wireModelId: 'deepseek-v4p1-flash',
      identityId: 'deepseek-v4.1-flash', factsRevision: 'a'.repeat(64), protocol: 'openai-responses',
      contextTokens: null, inputTokens: null, maxOutputTokens: null, limitsSource: 'unknown',
      sourceKey: 'unknown', observedAt: '2026-10-16T00:00:00.000Z', inputModalities: ['text'],
      toolCalling: null, reasoningLevels: [],
    };
    const noPair = [{ model_id: 'glm-5.3-identity', display_name: 'GLM 5.3',
      routes: [{ model_id: 'glm-5.3', provider_id: 'r1' }] }];
    const cases = [
      ['native_model (Claude alias)', { }, { model_id: 'claude-sonnet-5-2', route_id: 'r1' },
        'Anthropic models run natively; pick it from the Claude rows.'],
      ['proxy_unconfigured', { readyRoute: false }, { model_id: 'deepseek-v4p1-flash', route_id: 'r1' },
        ROUTE_REFUSAL_MESSAGES.proxy_unconfigured],
      ['model_not_in_catalog', { catalog: noPair }, { model_id: 'deepseek-v4p1-flash', route_id: 'r1' },
        ROUTE_REFUSAL_MESSAGES.model_not_in_catalog],
      ['model_metadata_unavailable', { resolveRoute: async () => ({ alias: 'r1', model: 'deepseek-v4p1-flash' }) },
        { model_id: 'deepseek-v4p1-flash', route_id: 'r1' }, ROUTE_REFUSAL_MESSAGES.model_metadata_unavailable],
      ['model_context_unknown', { resolveRoute: async () => ({ alias: 'r1', model: 'deepseek-v4p1-flash', deployment, routeMetadataRevision: 'a'.repeat(64) }) },
        { model_id: 'deepseek-v4p1-flash', route_id: 'r1' }, ROUTE_REFUSAL_MESSAGES.model_context_unknown],
      ['catalog_unavailable', { requestMemdaData: async () => { throw new Error('memda coding catalog unreachable'); } },
        { model_id: 'deepseek-v4p1-flash', route_id: 'r1' }, 'memda coding catalog unreachable'],
      ['route_invalid (thrown)', { resolveRoute: async () => { throw Object.assign(new Error('the proxy route table refused r1'), { code: 'route_invalid' }); } },
        { model_id: 'deepseek-v4p1-flash', route_id: 'r1' }, 'the proxy route table refused r1'],
      ['a thrown code outside the table', { resolveRoute: async () => { throw Object.assign(new Error('the route has no upstream'), { code: 'route_not_configured' }); } },
        { model_id: 'deepseek-v4p1-flash', route_id: 'r1' }, 'the route has no upstream'],
    ];
    for (const [label, options, body, expected] of cases) {
      const h = routedRuntimeHarness(options);
      t.after(() => h.setLeadRouteReadiness(null));
      const res = await h.rt.request('s1', h.body({ ...body, scope: 'session' }));
      const key = label.startsWith('a thrown code') ? 'route_not_configured'
        : label.split(' ')[0];
      assert.equal(res.ok, false, `${label}: refused`);
      assert.equal(res.status, 400, `${label}: 400`);
      assert.equal(res.code, 'lead_route_invalid', `${label}: the HTTP/WS contract is unchanged`);
      assert.equal(res.reason, key, `${label}: the SPECIFIC reason is named`);
      // The failure mode, asserted first: the published failure detail is the SPECIFIC sentence,
      // never "The target route is unavailable." (which named a route that was healthy).
      const failed = h.rt.get('s1');
      assert.equal(failed.state, 'failed', `${label}: the request is published as failed`);
      assert.equal(failed.detail, expected, `${label}: the failure detail is the specific sentence`);
      assert.equal(failed.failure_detail, expected, `${label}: failure_detail too`);
      assert.equal(res.message, expected, `${label}: the refusal body carries the same specific copy`);
      if (expected !== ROUTE_REFUSAL_MESSAGES.route_invalid) {
        assert.notEqual(failed.detail, GENERIC_ROUTE_REFUSAL, `${label}: never the generic sentence`);
        assert.notEqual(res.message, GENERIC_ROUTE_REFUSAL, `${label}: never the generic sentence`);
      }
    }
    // The table itself: every key has its own non-empty copy, so no branch can fall back silently.
    assert.deepEqual(Object.keys(ROUTE_REFUSAL_MESSAGES).sort(), [
      'catalog_unavailable', 'model_context_unknown', 'model_metadata_unavailable', 'model_not_in_catalog',
      'model_profile_unavailable', 'native_model', 'proxy_unconfigured', 'route_invalid',
    ]);
    for (const [key, copy] of Object.entries(ROUTE_REFUSAL_MESSAGES)) {
      assert.equal(typeof copy, 'string', `${key} has copy`);
      assert.ok(copy.length > 0, `${key} has non-empty copy`);
    }
    assert.equal(new Set(Object.values(ROUTE_REFUSAL_MESSAGES)).size, 8,
      'every reason owns its own sentence — no two branches share copy');
    // The runtime carries the specific reason on the refusal response's `reason`, the specific text on
    // `detail`/`failure_detail`, and the same reason on the runtime's one stderr line. There is
    // no separate `route_reason` field on the request: the lead dropped it (it was whitelisted out of
    // the public projection, and that file is out of scope here).
    // Only one table key has no harness seam: model_profile_unavailable is the host-configuration
    // guard (`typeof prepareLeadProfile !== 'function' || typeof getDataDir !== 'function'`), which
    // every harness always satisfies.
  });

  // The measured catalog probe's two failures reach the refusal UNCHANGED -- reason on the response and
  // the probe's own 200-char message on detail/failure_detail. They are not the generic
  // host-configuration sentence: "the installed Codex did not read CTM's catalog" and "CTM could not
  // run the installed Codex" name different faults with different fixes.
  test('the catalog-probe refusal codes reach the switch refusal unchanged', async (t) => {
    const cases = [
      ['harness_catalog_probe_failed', 'catalog probe mismatch context_window: wrote 1000000 read 1'],
      ['harness_catalog_probe_unavailable', 'codex debug models failed to run: spawn /nope/codex ENOENT'],
    ];
    for (const [code, message] of cases) {
      const h = routedRuntimeHarness({
        // A codex lead: the probe codes are produced by the codex-cli profile. The lister is injected
        // so the codex native-id check never spawns the real `codex app-server` (the same as above).
        session: { cmd: 'codex', _claudeSessionId: 'resume-1' },
        listCodexModels: async () => ({ state: 'listed', models: [] }),
        prepareLeadProfile: async () => { throw Object.assign(new Error(message), { code }); },
      });
      t.after(() => h.setLeadRouteReadiness(null));
      const res = await h.rt.request('s1', h.body({ model_id: 'deepseek-v4p1-flash', route_id: 'r1', scope: 'session' }));
      assert.equal(res.ok, false, `${code}: refused`);
      assert.equal(res.status, 400, `${code}: 400`);
      assert.equal(res.code, 'lead_route_invalid', `${code}: the HTTP/WS contract is unchanged`);
      assert.equal(res.reason, code, `${code}: the probe code is named, never model_profile_unavailable`);
      assert.equal(res.message, message, `${code}: the probe's own sentence is carried`);
      const failed = h.rt.get('s1');
      assert.equal(failed.state, 'failed', `${code}: the request is published as failed`);
      assert.equal(failed.detail, message, `${code}: failure_detail carries the same sentence`);
      assert.equal(failed.failure_detail, message, `${code}: failure_detail too`);
      assert.notEqual(res.reason, 'model_profile_unavailable', `${code}: a probe fault is not the host-configuration guard`);
    }
  });
}

function registerRuntimeDeploymentCases({
    ROUTE_REFUSAL_MESSAGES, __dirname, assert, fs, path, routedRuntimeHarness, test
}) {
  test('a routed Codex lead takes its effort levels from the deployment, and any other effort is refused', async () => {
    // A routed deployment as Memda publishes it, with the levels the route can carry.
    const deploymentFor = (reasoningLevels) => ({
      version: 1, providerId: 'r1', routeId: 'r1', wireModelId: 'deepseek-v4p1-flash',
      identityId: 'deepseek-v4.1-flash', factsRevision: 'a'.repeat(64), protocol: 'openai-responses',
      contextTokens: 1000000, inputTokens: null, maxOutputTokens: 65536, limitsSource: 'vendor',
      sourceKey: 'test-vendor', observedAt: '2026-10-16T00:00:00.000Z', inputModalities: ['text'],
      toolCalling: null, reasoningLevels,
    });
    // cmd = codex is how the runtime detects the agent; `s1` keeps the harness's default catalog pair.
    // The lister is injected so the native-id check runs against a fixed list and never spawns the real
    // `codex app-server` (which reads the user's real CODEX_HOME); the call count proves it ran.
    let codexListCalls = 0;
    const codexHarness = (reasoningLevels) => routedRuntimeHarness({
      session: { cmd: 'codex', _claudeSessionId: 'resume-1' },
      listCodexModels: async () => { codexListCalls += 1; return { state: 'listed', models: [] }; },
      resolveRoute: async () => ({ alias: 'r1', model: 'deepseek-v4p1-flash',
        deployment: deploymentFor(reasoningLevels), routeMetadataRevision: 'b'.repeat(64) }),
    });
    const pick = (extra) => ({ model_id: 'deepseek-v4p1-flash', route_id: 'r1', scope: 'session', ...extra });
    // The runtime's own resolver is injected into the switch factory (a dependency, not a method on the
    // returned service), so the deployment-sourced effort set is proven through the REAL request path:
    // a level the deployment lists is accepted and reaches the restore, and any other level is refused.
    // xhigh is one of the deployment's levels: the switch passes validation and reaches the restore.
    const pass = codexHarness(['low', 'medium', 'xhigh']);
    const ok = await pass.rt.request('s1', pass.body(pick({ effort: 'xhigh' })));
    assert.equal(ok.ok, true, JSON.stringify(ok));
    await pass.rt.settled('s1');
    assert.equal(pass.calls.wake.length, 1);
    assert.equal(pass.calls.wake[0][1].launchEffortOverride, 'xhigh');
    assert.ok(codexListCalls >= 1, 'the native-id check consulted the injected Codex lister, not a spawned CLI');
    pass.setLeadRouteReadiness(null);

    // high is not: the refusal names the levels the route actually publishes.
    const high = codexHarness(['low', 'medium', 'xhigh']);
    const refused = await high.rt.request('s1', high.body(pick({ effort: 'high' })));
    high.setLeadRouteReadiness(null);
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 400);
    assert.equal(refused.code, 'effort_unsupported');
    assert.equal(refused.message, 'This model does not support high effort. It supports low, medium, xhigh.');
    assert.equal(high.calls.wake.length, 0);

    // An empty deployment list means the route has no adjustable effort at all (never "Codex cannot").
    const none = codexHarness([]);
    const noAdjust = await none.rt.request('s1', none.body(pick({ effort: 'low' })));
    none.setLeadRouteReadiness(null);
    assert.equal(noAdjust.ok, false);
    assert.equal(noAdjust.code, 'effort_unsupported');
    assert.equal(noAdjust.message, 'This model does not have an adjustable effort.');
    assert.equal(none.calls.wake.length, 0);

    // The same deployment set serves a CLAUDE routed lead: `medium` is accepted (the old literal and
    // the deployment agree here; the point is that nothing is sourced from the agent).
    const claude = routedRuntimeHarness({
      resolveRoute: async () => ({ alias: 'r1', model: 'deepseek-v4p1-flash',
        deployment: deploymentFor(['low', 'medium', 'xhigh']), routeMetadataRevision: 'b'.repeat(64) }),
    });
    const claudeOk = await claude.rt.request('s1', claude.body(pick({ effort: 'medium' })));
    claude.setLeadRouteReadiness(null);
    assert.equal(claudeOk.ok, true, JSON.stringify(claudeOk));
    await claude.rt.settled('s1');
    assert.equal(claude.calls.wake[0][1].launchEffortOverride, 'medium');
  });

  // Extract a function's own source text, brace-matched, skipping strings and comments so a brace
  // inside a literal cannot end the scan early.
  function extractFunctionSource(src, marker) {
    const start = src.indexOf(marker);
    if (start < 0) return '';
    let i = src.indexOf('{', start);
    if (i < 0) return '';
    let depth = 0;
    while (i < src.length) {
      const ch = src[i];
      if (ch === "'" || ch === '"' || ch === '`') {
        i += 1;
        while (i < src.length && src[i] !== ch) { if (src[i] === '\\') i += 1; i += 1; }
        i += 1;
        continue;
      }
      if (ch === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i += 1; continue; }
      if (ch === '/' && src[i + 1] === '*') {
        i += 2;
        while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
        i += 2;
        continue;
      }
      if (ch === '{') depth += 1;
      else if (ch === '}') { depth -= 1; if (depth === 0) return src.slice(start, i + 1); }
      i += 1;
    }
    return '';
  }

  test('the routed-lead runtime no longer hard-codes an effort table', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'lead-model-switch-runtime.js'), 'utf8');
    assert.equal(/ROUTED_EFFORTS/.test(src), false,
      'the routed lead takes its levels from the deployment, not a per-agent literal');
  });

  test('leadEffortsFor carries no agent-specific effort literal', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'session-model-picker.js'), 'utf8');
    const fn = extractFunctionSource(src, 'function leadEffortsFor(');
    assert.ok(fn.startsWith('function leadEffortsFor('), 'leadEffortsFor was found');
    assert.equal(fn.includes('reasoning_levels'), true, 'it reads the route’s published levels');
    assert.equal(/'xhigh'/.test(fn), false, 'no literal level list may reappear in leadEffortsFor');
  });

  test('a refused routed switch writes exactly one [lead-model] route refused line with the reason', async () => {
    const chunks = [];
    const originalWrite = process.stderr.write;
    process.stderr.write = (chunk, ...rest) => { chunks.push(String(chunk)); void rest; return true; };
    try {
      const h = routedRuntimeHarness({ catalog: [{ model_id: 'glm-5.3-identity', display_name: 'GLM 5.3',
        routes: [{ model_id: 'glm-5.3', provider_id: 'r1' }] }] });
      const res = await h.rt.request('s1', h.body({ model_id: 'deepseek-v4p1-flash', route_id: 'r1', scope: 'session' }));
      assert.equal(res.reason, 'model_not_in_catalog');
      h.setLeadRouteReadiness(null);
    } finally {
      process.stderr.write = originalWrite;
    }
    const refusalLines = chunks.filter((line) => line.startsWith('[lead-model] route refused'));
    assert.equal(refusalLines.length, 1, `exactly one refusal line, got: ${JSON.stringify(chunks)}`);
    assert.match(refusalLines[0], /^\[lead-model\] route refused session=\S{1,8} route=\S+ model=\S+ reason=model_not_in_catalog\n$/m);
  });

  // A hostile `route_id`
  // reached the raw `route=${routeId}` refusal log line, and the refusal lookup itself indexed
  // ROUTE_REFUSAL_MESSAGES with an error-supplied code (so `constructor` returned Object).
  test('normalizeSessionModelAction bounds route_id to the provider-id alphabet', () => {
    const { normalizeSessionModelAction } = require('../../lib/session-model-action-preconditions');
    const request = (routeId) => normalizeSessionModelAction({
      model_id: 'deepseek-v4p1-flash', route_id: routeId, scope: 'session', client_request_id: 'c1',
      expected_owner: { ctmSessionId: 's1', agentType: 'claude', providerSessionId: 'resume-1', processGeneration: 0 },
      expected_intent_revision: 0,
    });
    const refused = [
      ['newline', 'r1\nmodel=forged'], ['escape', 'r1\u001b[2K'], ['space', 'r1 r2'],
      ['tab', 'r1\tr2'], ['nul', 'r1\u0000'], ['129 chars', 'a'.repeat(129)],
      ['leading dot', '.r1'], ['slash', 'my/route'], ['at-sign', '@subagent-pick'],
    ];
    for (const [name, routeId] of refused) {
      const result = request(routeId);
      assert.equal(result.ok, false, name);
      assert.equal(result.status, 400, name);
      assert.equal(result.code, 'invalid_route_id', name);
    }
    // The ids real providers and the built-in proxy alias publish MUST still pass, and the trim
    // identity is preserved (a padded id stays refused). The 128-character id is the last accepted
    // length (the memda brain's 44 provider ids measure 15..45 characters).
    for (const routeId of ['portkey-int-example-modal', 'portkey-int-example-dev-modal', 'anthropic-oauth',
      'portkey-int-example-user-dev-modal', 'r1', 'a'.repeat(128)]) {
      const result = request(routeId);
      assert.equal(result.ok, true, `${routeId}: ${JSON.stringify(result)}`);
      assert.equal(result.action.routeId, routeId);
    }
    // The retained trim identity (the pre-existing rule): surrounding whitespace is trimmed BEFORE
    // the alphabet test, so a padded real id still resolves to its own value, while a value that is
    // only whitespace, or padded but hostile inside, is still refused.
    for (const [routeId, expected] of [[' r1', 'r1'], ['r1\t', 'r1']]) {
      const result = request(routeId);
      assert.equal(result.ok, true, `${JSON.stringify(routeId)}: ${JSON.stringify(result)}`);
      assert.equal(result.action.routeId, expected, `${JSON.stringify(routeId)} is trimmed to its provider id`);
    }
    for (const routeId of ['\n', '   ', ' r1\nmodel=forged ', '\tr1\u001b[2K']) {
      assert.equal(request(routeId).code, 'invalid_route_id', JSON.stringify(routeId));
    }
  });

  test('the public API refuses a hostile route_id 400 invalid_route_id before any work', async () => {
    // The actual claim: the forged value can no longer reach the raw `route=${routeId}` refusal
    // line, because the request never gets as far as route resolution.
    const chunks = [];
    const originalWrite = process.stderr.write;
    process.stderr.write = (chunk, ...rest) => { chunks.push(String(chunk)); void rest; return true; };
    try {
      for (const routeId of ['r1\nmodel=forged', 'r1\u001b[2K', 'r1 r2', 'a'.repeat(129)]) {
        const h = routedRuntimeHarness();
        const res = await h.rt.request('s1', h.body({ model_id: 'deepseek-v4p1-flash', route_id: routeId, scope: 'session' }));
        assert.equal(res.ok, false, JSON.stringify(routeId));
        assert.equal(res.status, 400, JSON.stringify(routeId));
        assert.equal(res.code, 'invalid_route_id', JSON.stringify(routeId));
        assert.equal(h.calls.park.length, 0, 'a malformed route id never parks the source');
        assert.equal(h.calls.wake.length, 0, 'a malformed route id never launches a target');
        h.setLeadRouteReadiness(null);
      }
    } finally {
      process.stderr.write = originalWrite;
    }
    assert.deepEqual(chunks.filter((line) => line.includes('[lead-model] route refused')), [],
      `a malformed route id writes no refusal line at all, got: ${JSON.stringify(chunks)}`);
  });

  test('the refusal fallback never returns an inherited Object.prototype member', () => {
    const { refusal } = require('../../lib/lead-model-switch-runtime');
    assert.equal(typeof refusal, 'function', 'the one refusal shaper is exported for its own contract test');
    for (const reason of ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty']) {
      const result = refusal(reason);
      assert.equal(typeof result.message, 'string', reason);
      assert.equal(result.message, ROUTE_REFUSAL_MESSAGES.route_invalid, reason);
      assert.equal(result.reason, reason, 'the reason itself is still reported verbatim');
    }
    // A known reason and a branch-supplied message are untouched by the hardening.
    assert.equal(refusal('model_not_in_catalog').message, ROUTE_REFUSAL_MESSAGES.model_not_in_catalog);
    assert.equal(refusal('constructor', 'The route could not be used.').message, 'The route could not be used.');
  });

  test('unknown deployment context refuses before park even when the display catalog has a window', async () => {
    const deployment = {
      version: 1, providerId: 'r1', routeId: 'r1', wireModelId: 'deepseek-v4p1-flash',
      identityId: 'deepseek-v4p1-flash', factsRevision: '8'.repeat(64), protocol: 'openai-responses',
      contextTokens: null, inputTokens: null, maxOutputTokens: null, limitsSource: 'unknown',
      sourceKey: 'unknown', observedAt: '2026-10-13T00:00:00.000Z', inputModalities: ['text'],
      toolCalling: null, reasoningLevels: [],
    };
    const h = routedRuntimeHarness({ resolveRoute: async () => ({
      alias: 'r1', model: 'deepseek-v4p1-flash', deployment, routeMetadataRevision: '8'.repeat(64),
    }) });
    const result = await h.rt.request('s1', h.body({ model_id: 'deepseek-v4p1-flash', route_id: 'r1', scope: 'session' }));
    assert.equal(result.reason, 'model_context_unknown');
    assert.equal(h.calls.park.length, 0);
    assert.equal(h.calls.wake.length, 0);
  });

  test('the runtime resolves a routed lead switch, launches it and persists the row on the confirming turn', async () => {
    const catalogDeployment = {
      version: 1, providerId: 'r1', routeId: 'r1', wireModelId: 'deepseek-v4p1-flash',
      identityId: 'deepseek-v4p1-flash', factsRevision: 'd'.repeat(64), protocol: 'openai-responses',
      contextTokens: 1000000, inputTokens: null, maxOutputTokens: 65536, limitsSource: 'vendor',
      sourceKey: 'test-vendor', observedAt: '2026-10-13T00:00:00.000Z', inputModalities: ['text'],
      toolCalling: null, reasoningLevels: ['low', 'medium'],
    };
    const catalogMetadataRevision = 'b'.repeat(64);
    const h = routedRuntimeHarness({ resolveRoute: async () => ({ alias: 'r1', model: 'deepseek-v4p1-flash', deployment: catalogDeployment, routeMetadataRevision: catalogMetadataRevision }) });
    const res = await h.rt.request('s1', h.body({ model_id: 'deepseek-v4p1-flash', route_id: 'r1', scope: 'session' }));
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.request.route_id, 'r1');
    await h.rt.settled('s1');
    assert.equal(h.calls.wake.length, 1);
    const launchLeadRoute = h.calls.wake[0][1].launchLeadRoute;
    assert.deepEqual({ routeId: launchLeadRoute.routeId, model: launchLeadRoute.model, contextWindow: launchLeadRoute.contextWindow, deployment: launchLeadRoute.deployment, metadataRevision: launchLeadRoute.metadataRevision, providerThreadId: launchLeadRoute.providerThreadId }, {
      routeId: 'r1', model: 'deepseek-v4p1-flash', contextWindow: 1000000,
      deployment: catalogDeployment, metadataRevision: catalogMetadataRevision, providerThreadId: 'resume-1',
    });
    assert.equal(launchLeadRoute.preparedPlan.ownership.processGeneration, 1);
    assert.deepEqual(h.calls.routePreparation.map(([kind]) => kind), ['register', 'stage'], 'the runtime’s real readiness/token staging callbacks run before park');
    assert.deepEqual(h.calls.routePreparation[1][1], {
      ctmSessionId: 's1', agent: 'claude', routeId: 'r1', alias: 'r1', model: 'deepseek-v4p1-flash',
      token: `ctml_${'f'.repeat(32)}`, bindings: [{ alias: 'r1', wireModelId: 'deepseek-v4p1-flash', harness: 'claude-code', metadataRevision: catalogDeployment.factsRevision }],
      generation: 1, transitionId: res.request.id, expectedRevision: 2, sourceGeneration: 0,
      profileFingerprint: 'f'.repeat(64), factsRevision: catalogDeployment.factsRevision, providerThreadId: 'resume-1',
    });
    await h.rt.observe('s1', {
      model: 'deepseek-v4p1-flash', source: 'transcript:turn', observedAtMs: h.rt.get('s1').relaunched_at + 5,
      turnId: 'turn-confirm-1', processGeneration: 1, providerThreadId: 'resume-1',
      routeId: 'r1', profileFingerprint: 'f'.repeat(64), factsRevision: catalogDeployment.factsRevision,
    });
    assert.equal(h.rt.get('s1').state, 'applied');
    assert.deepEqual(h.routeWrites, [['set', { ctmSessionId: 's1', agent: 'claude', routeId: 'r1', model: 'deepseek-v4p1-flash', display: 'DeepSeek V4.1 Flash', contextWindow: 1000000, profileFingerprint: 'f'.repeat(64), factsRevision: catalogDeployment.factsRevision, processGeneration: 1, transitionId: res.request.id }]]);
    // The options answer carries the stored route so the picker can mark the routed row.
    const opts = await h.rt.options('s1');
    assert.deepEqual(opts.body.lead_route, { route_id: 'r1', model: 'deepseek-v4p1-flash', display: 'DeepSeek V4.1 Flash', context_window: 1000000 });
    h.setLeadRouteReadiness(null);
  });

  test('a routed claim row must echo the submitted target profile fingerprint exactly', async (t) => {
    const valid = routedRuntimeHarness({ session: { status: 'running' } });
    t.after(() => valid.setLeadRouteReadiness(null));
    // The routed harness supplies its OWN dbModule, so the shared counter never runs: wrap its real
    // begin callback (delegating unchanged) and count that.
    let validBegins = 0;
    const validInner = valid.dbModule.beginCodingModelTransition;
    valid.dbModule.beginCodingModelTransition = async (input) => { validBegins += 1; return validInner(input); };
    const admitted = await valid.rt.request('s1', valid.body({ model_id: 'deepseek-v4p1-flash', route_id: 'r1', scope: 'session' }));
    assert.equal(admitted.ok, true, JSON.stringify(admitted));
    assert.equal(admitted.request.state, 'queued');
    assert.equal(validBegins, 1, 'the valid control really reached the durable claim');
    await valid.rt.settled('s1');

    for (const [label, mutate] of [
      ['wrong fingerprint', (row) => ({ ...row, profile_fingerprint: 'a'.repeat(64) })],
      ['null fingerprint', (row) => ({ ...row, profile_fingerprint: null })],
      ['missing fingerprint column', (row) => { const copy = { ...row }; delete copy.profile_fingerprint; return copy; }],
    ]) {
      const h = routedRuntimeHarness({ session: { status: 'running' } });
      t.after(() => h.setLeadRouteReadiness(null));
      let begins = 0;
      const inner = h.dbModule.beginCodingModelTransition;
      h.dbModule.beginCodingModelTransition = async (input) => { begins += 1; return mutate(await inner(input)); };
      const res = await h.rt.request('s1', h.body({ model_id: 'deepseek-v4p1-flash', route_id: 'r1', scope: 'session' }));
      assert.equal(res.ok, false, label);
      assert.equal(res.status, 409, label);
      assert.equal(res.code, 'lead_transition_claim_invalid', label);
      assert.equal(begins, 1, `${label}: the mutation seam really ran`);
      assert.equal(h.calls.park.length, 0, label);
      assert.equal(h.calls.wake.length, 0, label);
    }
  });

  test('a target whose canonical owner is still 0 while its physical/recipe/info report target 1 cannot commit', async (t) => {
    const { _internals } = require('../../lib/session-create/lead-route-launch');
    const previousActiveOwner = _internals._leadTokensBySession.get('s1');
    _internals._leadTokensBySession.delete('s1');
    t.after(() => {
      _internals._leadTokensBySession.delete('s1');
      if (previousActiveOwner) _internals._leadTokensBySession.set('s1', previousActiveOwner);
    });
    let commits = 0;
    const h = routedRuntimeHarness({
      commitCodingModelTransition: async (input) => { commits += 1; return { committed: true, revision: input.expectedRevision + 1 }; },
    });
    t.after(() => h.setLeadRouteReadiness(null));
    const request = await h.rt.request('s1', h.body({ model_id: 'deepseek-v4p1-flash', route_id: 'r1', scope: 'session' }));
    assert.equal(request.ok, true, JSON.stringify(request));
    await h.rt.settled('s1');
    const admitted = h.rt.get('s1');
    assert.equal(admitted.state, 'awaiting_turn');
    const target = h.sessions.get('s1');
    const ownership = target._leadRouteTokenOwnership;
    // ONLY the canonical model generation is reset to 0; the physical counter, the raw recipe and the
    // info projection all still report the reserved target generation.
    target._modelProcessGeneration = 0;
    assert.equal(target._launchPlanGeneration, admitted.target_owner.processGeneration);
    assert.equal(target._modelExecutionRecipe.processGeneration, admitted.target_owner.processGeneration);
    const out = await h.rt.observe('s1', {
      model: 'deepseek-v4p1-flash', source: 'transcript:turn', observedAtMs: admitted.relaunched_at + 5,
      turnId: 'turn-canonical-zero-target', processGeneration: admitted.target_owner.processGeneration,
      providerThreadId: target._modelExecutionRecipe.providerThreadId,
      routeId: target._modelExecutionRecipe.routeId,
      profileFingerprint: target._modelExecutionRecipe.profileFingerprint,
      factsRevision: target._modelExecutionRecipe.factsRevision,
    });
    assert.equal(out.settled, true);
    assert.equal(out.state, 'failed', JSON.stringify(h.rt.get('s1')));
    assert.equal(commits, 0, 'the durable commit callback is NEVER entered');
    assert.notEqual(_internals._leadTokensBySession.get('s1')?.token, ownership.token,
      'the token is never activated onto a target whose canonical owner is not the expected tuple');
  });

  test('replacing the source object during the profile save refuses the claim and parks nothing', async (t) => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const h = routedRuntimeHarness({ session: { status: 'running' },
      saveCodingModelProfile: async () => { entered.resolve(); await release.promise; return true; },
    });
    t.after(() => h.setLeadRouteReadiness(null));
    let begins = 0;
    const innerBegin = h.dbModule.beginCodingModelTransition;
    h.dbModule.beginCodingModelTransition = async (input) => { begins += 1; return innerBegin(input); };
    const pending = h.rt.request('s1', h.body({ model_id: 'deepseek-v4p1-flash', route_id: 'r1', scope: 'session' }));
    pending.catch(() => {});
    let res;
    try {
      // An EARLY refusal must surface immediately instead of waiting for a profile save that never runs.
      const raced = await Promise.race([pending.then((value) => ({ settled: value }), (error) => ({ rejected: error })),
        entered.promise.then(() => ({ entered: true }))]);
      assert.equal(raced.entered, true, `the profile-save boundary must be reached: ${JSON.stringify(raced)}`);
      // SAME canonical tuple, same command, same deferred phase — a DIFFERENT object.
      h.sessions.set('s1', { ...h.live });
      release.resolve();
      res = await pending;
    } finally { release.resolve(); }
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.status, 409, JSON.stringify(res));
    assert.equal(res.code, 'model_owner_changed');
    assert.equal(begins, 0, 'a source replaced before the claim writes NO journal row');
    assert.equal(h.calls.park.length, 0, 'a refused claim never parks');
    assert.equal(h.calls.wake.length, 0, 'a refused claim never relaunches');
  });

  test('a source replaced while the JOURNAL CLAIM is held is cleaned up exactly and never parked', async (t) => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const h = routedRuntimeHarness({ session: { status: 'running' } });
    t.after(() => h.setLeadRouteReadiness(null));
    let begins = 0;
    const cancels = [];
    const innerBegin = h.dbModule.beginCodingModelTransition;
    const innerAdvance = h.dbModule.advanceCodingModelTransition;
    h.dbModule.beginCodingModelTransition = async (input) => {
      begins += 1;
      entered.resolve();
      await release.promise;
      return innerBegin(input);
    };
    h.dbModule.advanceCodingModelTransition = async (input) => {
      if (input.state === 'cancelled') cancels.push(input.reason);
      return innerAdvance(input);
    };
    const pending = h.rt.request('s1', h.body({ model_id: 'deepseek-v4p1-flash', route_id: 'r1', scope: 'session' }));
    pending.catch(() => {});
    let res;
    try {
      const raced = await Promise.race([pending.then((value) => ({ settled: value }), (error) => ({ rejected: error })),
        entered.promise.then(() => ({ entered: true }))]);
      assert.equal(raced.entered, true, `the claim boundary must be reached: ${JSON.stringify(raced)}`);
      // The claim is held OPEN; the source object is replaced with an equal-tuple clone.
      h.sessions.set('s1', { ...h.live });
      release.resolve();
      res = await pending;
    } finally { release.resolve(); }
    assert.equal(begins, 1, 'the journal claim really was attempted once');
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.status, 409, JSON.stringify(res));
    assert.equal(res.code, 'model_owner_changed',
      'a lost original canonical capture is a TYPED owner conflict, never a generic source change');
    assert.deepEqual(cancels, ['superseded_during_claim'],
      'the orphaned claim is cancelled exactly once, under its own reason');
    assert.equal(h.calls.park.length, 0, 'a replaced source is never parked');
    assert.equal(h.calls.wake.length, 0);
  });
}

function registerRuntimeCommitCases({
    assert, routedRuntimeHarness, runtimeHarness, test
}) {
  for (const [label, mutate] of [
    ['adapter only', (target) => { target.ptyProcess = { ...target.ptyProcess }; }],
    ['raw recipe only', (target) => { target._modelExecutionRecipe = { ...target._modelExecutionRecipe }; }],
  ]) {
    test(`a held durable commit rechecks the captured target ${label} by reference`, async (t) => {
      const { _internals } = require('../../lib/session-create/lead-route-launch');
      const previousActiveOwner = _internals._leadTokensBySession.get('s1');
      _internals._leadTokensBySession.delete('s1');
      t.after(() => {
        _internals._leadTokensBySession.delete('s1');
        if (previousActiveOwner) _internals._leadTokensBySession.set('s1', previousActiveOwner);
      });
      const commitEntered = Promise.withResolvers();
      const releaseCommit = Promise.withResolvers();
      let durableCommit = null;
      const h = routedRuntimeHarness({
        commitCodingModelTransition: async (input) => {
          commitEntered.resolve(input);
          await releaseCommit.promise;
          durableCommit = { committed: true, revision: input.expectedRevision + 1 };
          return durableCommit;
        },
      });
      t.after(() => h.setLeadRouteReadiness(null));
      const request = await h.rt.request('s1', h.body({ model_id: 'deepseek-v4p1-flash', route_id: 'r1', scope: 'session' }));
      assert.equal(request.ok, true, JSON.stringify(request));
      await h.rt.settled('s1');
      // Admission: the request is genuinely awaiting its confirming turn on a proved started target.
      const admitted = h.rt.get('s1');
      assert.equal(admitted.state, 'awaiting_turn', JSON.stringify(admitted));
      assert.equal(admitted.target_owner.processGeneration, admitted.source_generation + 1);
      const target = h.sessions.get('s1');
      const targetOwnership = target._leadRouteTokenOwnership;
      const observedAtMs = admitted.relaunched_at + 5;
      const pendingCommit = h.rt.observe('s1', {
        model: 'deepseek-v4p1-flash', source: 'transcript:turn', observedAtMs,
        turnId: `turn-${label.replace(/ /g, '-')}`,
        processGeneration: target._modelProcessGeneration,
        providerThreadId: target._modelExecutionRecipe.providerThreadId,
        routeId: target._modelExecutionRecipe.routeId,
        profileFingerprint: target._modelExecutionRecipe.profileFingerprint,
        factsRevision: target._modelExecutionRecipe.factsRevision,
      });
      pendingCommit.catch(() => {});
      let result;
      try {
        const raced = await Promise.race([
          pendingCommit.then((value) => ({ settled: value }), (error) => ({ rejected: error })),
          commitEntered.promise.then(() => ({ entered: true })),
        ]);
        assert.equal(raced.entered, true, `the durable commit must be entered: ${JSON.stringify(raced)}`);
        // ONLY the named reference is replaced; the canonical tuple, command and deferred flag stay.
        mutate(target);
        releaseCommit.resolve();
        result = await pendingCommit;
      } finally { releaseCommit.resolve(); }
      assert.equal(durableCommit?.committed, true, 'the owner already committed the confirmed target row');
      assert.equal(result.settled, true);
      assert.equal(h.rt.get('s1').state, 'applied', 'the durable commit stays reported as committed');
      assert.match(h.rt.get('s1').detail, /committed, but the live session owner changed/,
        'the public result describes the stale in-memory projection');
      assert.notEqual(_internals._leadTokensBySession.get('s1')?.token, targetOwnership.token,
        `the completed transition credential is never activated onto a replaced ${label}`);
      assert.ok(h.calls.diagnostics.some(([, name]) => name === 'lead-transition-commit-projection-stale'));
    });
  }

  test('a completed route commit never publishes its captured credential onto a replacement session owner', async (t) => {
    const { _internals } = require('../../lib/session-create/lead-route-launch');
    const previousActiveOwner = _internals._leadTokensBySession.get('s1');
    _internals._leadTokensBySession.delete('s1');
    t.after(() => {
      _internals._leadTokensBySession.delete('s1');
      if (previousActiveOwner) _internals._leadTokensBySession.set('s1', previousActiveOwner);
    });
    const commitEntered = Promise.withResolvers();
    const releaseCommit = Promise.withResolvers();
    let durableCommit = null;
    const factsRevision = 'd'.repeat(64);
    const profileFingerprint = 'f'.repeat(64);
    const deployment = { version: 1, providerId: 'r1', routeId: 'r1', wireModelId: 'deepseek-v4p1-flash',
      identityId: 'deepseek-v4p1-flash', factsRevision, protocol: 'openai-responses',
      contextTokens: 1000000, inputTokens: null, maxOutputTokens: 65536, limitsSource: 'vendor',
      sourceKey: 'test-vendor', observedAt: '2026-10-13T00:00:00.000Z', inputModalities: ['text'],
      toolCalling: null, reasoningLevels: ['low', 'medium'] };
    const h = routedRuntimeHarness({
      resolveRoute: async () => ({
        alias: 'r1', model: 'deepseek-v4p1-flash',
        deployment, routeMetadataRevision: 'b'.repeat(64),
      }),
      commitCodingModelTransition: async (input) => {
        commitEntered.resolve(input);
        await releaseCommit.promise;
        durableCommit = { committed: true, revision: input.expectedRevision + 1 };
        return durableCommit;
      },
    });
    t.after(() => h.setLeadRouteReadiness(null));
    const request = await h.rt.request('s1', h.body({ model_id: 'deepseek-v4p1-flash', route_id: 'r1', scope: 'session' }));
    assert.equal(request.ok, true, JSON.stringify(request));
    await h.rt.settled('s1');
    const target = h.sessions.get('s1');
    const targetOwnership = target._leadRouteTokenOwnership;
    assert.equal(targetOwnership.staged, true);
    const observedAtMs = h.rt.get('s1').relaunched_at + 5;
    const pendingCommit = h.rt.observe('s1', {
      model: 'deepseek-v4p1-flash', source: 'transcript:turn', observedAtMs,
      turnId: 'turn-owner-fence', processGeneration: target._modelProcessGeneration,
      providerThreadId: target._modelExecutionRecipe.providerThreadId,
      routeId: target._modelExecutionRecipe.routeId,
      profileFingerprint: target._modelExecutionRecipe.profileFingerprint,
      factsRevision: target._modelExecutionRecipe.factsRevision,
    });
    pendingCommit.catch(() => {});
    let commitInput;
    try {
      const raced = await Promise.race([
        pendingCommit.then((value) => ({ settled: value }), (error) => ({ rejected: error })),
        commitEntered.promise.then(() => ({ entered: true })),
      ]);
      assert.equal(raced.entered, true, `the durable commit must be entered: ${JSON.stringify(raced)}`);
      commitInput = await commitEntered.promise;
    } finally { releaseCommit.resolve(); }
    assert.equal(commitInput.targetGeneration, target._modelProcessGeneration);
    const replacementOwnership = { ...targetOwnership, token: `ctml_${'a'.repeat(32)}`,
      processGeneration: target._modelProcessGeneration + 1, transitionId: null, staged: false };
    const replacement = { ...target, _modelProcessGeneration: replacementOwnership.processGeneration,
      _launchPlanGeneration: replacementOwnership.processGeneration, _leadRouteTokenOwnership: replacementOwnership,
      _modelExecutionRecipe: { ...target._modelExecutionRecipe,
        processGeneration: replacementOwnership.processGeneration, transitionId: null },
      _providerResumeId: target._modelExecutionRecipe.providerThreadId };
    h.sessions.set('s1', replacement);
    releaseCommit.resolve();
    const result = await pendingCommit;
    assert.equal(durableCommit?.committed, true, 'the owner already committed the confirmed target row');
    assert.equal(result.settled, true);
    assert.equal(h.rt.get('s1').state, 'applied', 'the durable commit remains reported accurately');
    assert.match(h.rt.get('s1').detail, /committed, but the live session owner changed/,
      'the public result describes the stale in-memory projection');
    assert.equal(replacement._leadRouteTokenOwnership.token, replacementOwnership.token,
      'the replacement keeps its own credential');
    assert.notEqual(_internals._leadTokensBySession.get('s1')?.token, targetOwnership.token,
      'the completed transition credential is never activated after the owner changed');
    assert.ok(h.calls.diagnostics.some(([, name]) => name === 'lead-transition-commit-projection-stale'));
  });

  test('service-produced transition claim joins server forwarding and exact target authorization', async () => {
    const sourceProfile = '1'.repeat(64), sourceFacts = '2'.repeat(64);
    const boundaries = [];
    const h = routedRuntimeHarness({
      sourceRoute: { route_id: 'source-route', model: 'source-model', profile_fingerprint: sourceProfile,
        facts_revision: sourceFacts, process_generation: 1 },
      session: { cmd: 'claude', model_id: 'source-model', model_provider: 'source-route',
        _claudeSessionId: 'resume-1', _modelProcessGeneration: 1, _launchPlanGeneration: 1,
        lead_route: { route_id: 'source-route', model: 'source-model' },
        _leadRouteTokenOwnership: { token: 'ctml_source', processGeneration: 1, transitionId: null, staged: false,
          routeId: 'source-route', model: 'source-model', providerThreadId: 'resume-1',
          profileFingerprint: sourceProfile, factsRevision: sourceFacts },
        _modelExecutionRecipe: { version: 1, ctmSessionId: 's1', processGeneration: 1,
          harness: 'claude-code', providerThreadId: 'resume-1', routeId: 'source-route',
          wireModelId: 'source-model', profileFingerprint: sourceProfile, factsRevision: sourceFacts } },
      prepareTargetPlan: async ({ sessionId }) => ({ ok: true, generation: 2,
        launchPlan: { sessionId, generation: 2, agentType: 'claude', args: ['--resume', 'resume-1'],
          resume: { sessionId: 'resume-1', providerResumeId: 'resume-1' } } }),
      prepareHistoryTransition: async () => ({ ok: true, action: 'reuse',
        snapshot: { checkpoint: { kind: 'last-turn', id: 'source-turn' }, generation: 'source-generation', contentDigest: 'a'.repeat(64) } }),
      restoreBoundary: async (placeholder, opts, context) => {
        boundaries.push(context);
        if (!context.authorization.authorized) return false;
        const route = opts.launchLeadRoute;
        context.sessions.set(placeholder.id, { ...placeholder, ptyProcess: { pid: 2 }, _restoreDeferred: false,
          _modelProcessGeneration: 2, _launchPlanGeneration: 2, model_id: route.model,
          model_provider: route.routeId, lead_route: { route_id: route.routeId, model: route.model },
          _leadRouteTokenOwnership: route.preparedPlan.ownership,
          _modelExecutionRecipe: { version: 1, ctmSessionId: placeholder.id, processGeneration: 2,
            harness: 'claude-code', providerThreadId: route.providerThreadId, routeId: route.routeId,
            wireModelId: route.model, profileFingerprint: route.preparedPlan.profile.fingerprint,
            factsRevision: route.preparedPlan.profile.factsRevision, transitionId: route.transitionId } });
        return true;
      },
    });
    const result = await h.rt.request('s1', h.body({ model_id: 'deepseek-v4p1-flash', route_id: 'r1', scope: 'session' }));
    assert.equal(result.ok, true, JSON.stringify(result));
    await h.rt.settled('s1');
    const boundary = boundaries.find((candidate) => candidate.options?.source === 'lead-model'
      || candidate.options?.leadModelTransition) || boundaries[0];
    assert.ok(boundary, 'the actual runtime restore callback reached the server forwarding and authorization boundary');
    assert.equal(h.calls.wake[0][1].source, 'lead-model', 'the wrapper preserves the trusted transition intent');
    assert.equal(Object.keys(boundary.forwarded).includes('leadModelTransition'), false,
      'the private transition claim stays non-enumerable across forwarding');
    assert.deepEqual(boundary.authorization, { authorized: true, ownerKind: 'routed-target' }, JSON.stringify(boundary.authorizationDebug));
    assert.equal(h.rt.get('s1').state, 'awaiting_turn');
    h.setLeadRouteReadiness(null);
  });

  // The FIRST fixture
  // here whose prepared target plan is RESUME-LESS. A brand-new Claude session that was never prompted
  // is launched with `--session-id <ctm id>`, so its canonical provider thread
  // IS the CTM session id and no transcript exists yet: park finds nothing to resume, the target plan
  // carries no `--resume` and no resume metadata, and the recipe still names the CTM id. Before
  // the receipt compared that empty plan thread against the CTM-named recipe thread and
  // refused `host_target_receipt_mismatch` AFTER the source had already been parked. The history mode
  // is what makes the pair consistent.
  test('a never-prompted source (history mode none) authorizes its resume-less target restore', async () => {
    const sourceProfile = '3'.repeat(64), sourceFacts = '4'.repeat(64);
    const boundaries = [];
    const h = routedRuntimeHarness({
      resolveSourceHistoryMode: async () => 'none',
      sourceRoute: { route_id: 'source-route', model: 'source-model', profile_fingerprint: sourceProfile,
        facts_revision: sourceFacts, process_generation: 1 },
      session: { cmd: 'claude', model_id: 'source-model', model_provider: 'source-route',
        args: ['--session-id', 's1'],
        _claudeSessionId: 's1', _modelProcessGeneration: 1, _launchPlanGeneration: 1,
        lead_route: { route_id: 'source-route', model: 'source-model' },
        _leadRouteTokenOwnership: { token: 'ctml_source', processGeneration: 1, transitionId: null, staged: false,
          routeId: 'source-route', model: 'source-model', providerThreadId: 's1',
          profileFingerprint: sourceProfile, factsRevision: sourceFacts },
        _modelExecutionRecipe: { version: 1, ctmSessionId: 's1', processGeneration: 1,
          harness: 'claude-code', providerThreadId: 's1', routeId: 'source-route',
          wireModelId: 'source-model', profileFingerprint: sourceProfile, factsRevision: sourceFacts } },
      prepareTargetPlan: async ({ sessionId }) => ({ ok: true, generation: 2,
        launchPlan: { sessionId, generation: 2, agentType: 'claude', args: ['--session-id', 's1'],
          resume: null } }),
      prepareHistoryTransition: async () => ({ ok: true, action: 'reuse',
        snapshot: { checkpoint: { kind: 'last-turn', id: 'source-turn' }, generation: 'source-generation', contentDigest: 'a'.repeat(64) } }),
      restoreBoundary: async (placeholder, opts, context) => {
        boundaries.push(context);
        if (!context.authorization.authorized) return false;
        const route = opts.launchLeadRoute;
        context.sessions.set(placeholder.id, { ...placeholder, ptyProcess: { pid: 2 }, _restoreDeferred: false,
          _modelProcessGeneration: 2, _launchPlanGeneration: 2, model_id: route.model,
          model_provider: route.routeId, lead_route: { route_id: route.routeId, model: route.model },
          _leadRouteTokenOwnership: route.preparedPlan.ownership,
          _modelExecutionRecipe: { version: 1, ctmSessionId: placeholder.id, processGeneration: 2,
            harness: 'claude-code', providerThreadId: route.providerThreadId, routeId: route.routeId,
            wireModelId: route.model, profileFingerprint: route.preparedPlan.profile.fingerprint,
            factsRevision: route.preparedPlan.profile.factsRevision, transitionId: route.transitionId } });
        return true;
      },
    });
    const result = await h.rt.request('s1', h.body({ model_id: 'deepseek-v4p1-flash', route_id: 'r1', scope: 'session' }));
    assert.equal(result.ok, true, JSON.stringify(result));
    await h.rt.settled('s1');
    const boundary = boundaries.find((candidate) => candidate.options?.source === 'lead-model'
      || candidate.options?.leadModelTransition) || boundaries[0];
    assert.ok(boundary, 'the restore reached the server forwarding and authorization boundary');
    assert.equal(boundary.authorization.authorized, true,
      JSON.stringify({ ...boundary.authorizationDebug, switchState: h.rt.get('s1') }));
    assert.equal(boundary.transition.target_recipe.historyMode, 'none', 'the target recipe carries the resolved mode');
    assert.equal(boundary.transition.source_recipe.historyMode, 'none', 'both recipes carry the SAME mode');
    assert.equal(boundary.transition.target_recipe.providerThreadId, 's1',
      'the never-prompted target recipe names the CTM session id');
    assert.equal(boundary.options.preparedLaunchPlan.resume, null, 'the plan really is resume-less');
    assert.equal(h.rt.get('s1').state, 'awaiting_turn', 'the switch completes instead of failing after park');
    h.setLeadRouteReadiness(null);
  });

  // -------------------------------------------------------------------------------------------
  // WHERE a source
  // lifetime's model came from is CAPTURED, never guessed. `getSessionInfo().cliDefaultModel` is true
  // only when every proof of an explicit choice is absent — an empty session model, a captured argv
  // that names no `--model`/`-m` (and that exists at all to be evidence), and no readable
  // `session_lead_model` pin — and the recipe's `modelOrigin` is 'cli-default' only for such a
  // source on a 'none' transition. A pin that is PRESENT, that cannot be READ, or that has no reader
  // at all is never evidence of a default.
  // -------------------------------------------------------------------------------------------
  test('the source model origin is captured from the model, the argv and the pin', async () => {
    const argv = (extra = []) => ({ executablePath: '/opt/claude', args: ['--session-id', 's1', ...extra],
      workingDirectory: '/work', processGeneration: 1, providerThreadId: 's1' });
    const source = () => ({ cmd: 'claude', args: ['--session-id', 's1'], model_id: '',
      _claudeSessionId: 's1', _modelProcessGeneration: 1, _launchPlanGeneration: 1, _launchEnvOverrides: {},
      _modelTransitionLaunchContext: argv() });
    const cases = [
      ['a never-prompted cli default', { getSessionLeadModel: () => null }, true, 'cli-default'],
      ['a pin row exists', { getSessionLeadModel: () => ({ model: 'claude-opus-5-5' }) }, false, 'observed'],
      ['the pin read THREW', { getSessionLeadModel: () => { throw new Error('db busy'); } }, false, 'observed'],
      ['no pin reader at all', {}, false, 'observed'],
      ['the argv spells --model', { session: { _modelTransitionLaunchContext: argv(['--model', 'x']) } }, false, 'observed'],
      ['the argv spells --model=x', { session: { _modelTransitionLaunchContext: argv(['--model=x']) } }, false, 'observed'],
      ['the argv spells -m', { session: { _modelTransitionLaunchContext: argv(['-m', 'x']) } }, false, 'observed'],
      ['the session model is known', { session: { model_id: 'claude-sonnet-5-2' } }, false, 'observed'],
      ['no captured argv exists', { session: { _modelTransitionLaunchContext: undefined } }, false, 'observed'],
      ['a prompted source on the same facts', { getSessionLeadModel: () => null, historyMode: 'present' }, true, 'observed'],
    ];
    for (const [label, over, expectedCliDefault, expectedOrigin] of cases) {
      const { session = {}, getSessionLeadModel, historyMode = 'none' } = over;
      let capturedSource = null;
      const h = runtimeHarness({
        ...source(), ...session,
        ...(typeof getSessionLeadModel === 'function' ? { getSessionLeadModel } : {}),
        resolveSourceHistoryMode: async () => historyMode,
        prepareTargetPlan: async ({ sessionId, source: captured }) => {
          capturedSource = captured;
          return { ok: true, generation: Number(captured.processGeneration || 0) + 1,
            launchPlan: { sessionId, generation: Number(captured.processGeneration || 0) + 1 } };
        },
      });
      const result = await h.rt.request('s1', h.body({ model_id: 'claude-sonnet-5-2', scope: 'session' }));
      await h.rt.settled('s1');
      assert.ok(capturedSource, `${label}: the request reached the target plan`);
      assert.equal(capturedSource.cliDefaultModel, expectedCliDefault, `${label}: cliDefaultModel`);
      assert.equal(capturedSource.historyMode, historyMode, `${label}: the mode rides the same capture`);
      assert.equal(h.calls.transitionClaims.length, 1, `${label}: ${JSON.stringify(result)}`);
      const recipe = h.calls.transitionClaims[0].sourceRecipe;
      assert.equal(recipe.modelOrigin, expectedOrigin, `${label}: the source recipe records the origin`);
      assert.equal(recipe.historyMode, historyMode, `${label}: beside the mode it already carried`);
    }
  });

  // The rollback of a cli-default source. The tab was launched
  // on the CLI's own default — no session model, no `--model`/`-m` in the captured argv, no pin row —
  // so its rollback relaunches the ORIGINAL captured argv and passes NO `launchModelOverride` at all;
  // the CLI's default then applies by construction. Before the fix this rollback refused
  // `source_model_unknown` and left the tab parked with "The captured source provider could not be
  // restored."
  const cliDefaultThread = 'aa000010-0000-4000-8000-000000000010';
  const cliDefaultSource = (over = {}) => ({
    cmd: 'claude', args: ['--session-id', cliDefaultThread], model_id: '',
    _claudeSessionId: cliDefaultThread, _modelProcessGeneration: 1, _launchPlanGeneration: 1, _launchEnvOverrides: {},
    _modelTransitionLaunchContext: { executablePath: '/opt/claude', args: ['--session-id', cliDefaultThread],
      workingDirectory: '/work', processGeneration: 1, providerThreadId: cliDefaultThread },
    ...over,
  });
  // The TARGET restore never starts (call 1), so every case below drives the real
  // park -> failed relaunch -> recoverAbandonedSource -> runtime `recoverSource` path. The rollback
  // restore (call 2) is recorded rather than executed: its receipt installs a source owner one
  // generation newer on the SAME provider thread, exactly what a real rollback reports.
  const cliDefaultRecoveryHarness = (initial = {}) => {
    const modes = Array.isArray(initial.modes) ? initial.modes.slice() : ['none'];
    let restores = 0;
    const h = runtimeHarness({
      ...cliDefaultSource(initial.session),
      // No pin row unless a case says otherwise: the pin is READ (and answers 'absent'), so the tab
      // really is a cli default rather than a pin CTM could not read.
      getSessionLeadModel: initial.getSessionLeadModel || (() => null),
      resolveSourceHistoryMode: async () => (modes.length > 1 ? modes.shift() : modes[0]),
      startDeferredRestoreSession: async (placeholder, opts, { sessions }) => {
        restores += 1;
        if (restores === 1) return false;
        sessions.set('s1', { ...placeholder, _restoreDeferred: false, ptyProcess: { pid: 9 }, model_id: '',
          _modelProcessGeneration: 2, _launchPlanGeneration: 2 });
        return true;
      },
    });
    return { h, restores: () => restores };
  };

  test('a cli-default rollback relaunches the captured argv with no model override', async () => {
    const { h, restores } = cliDefaultRecoveryHarness({ modes: ['none'] });
    const result = await h.rt.request('s1', h.body({ model_id: 'claude-sonnet-5-2', scope: 'session' }));
    await h.rt.settled('s1');
    assert.equal(result.ok, true, JSON.stringify(result));
    // The pre-fix outcome is exactly this diagnostic: the rollback refused
    // `source_model_unknown` and the tab stayed parked. It is asserted FIRST so the failure the fix
    // removes is the first thing a red run shows.
    const refusal = h.calls.diagnostics.find(([, name]) => name === 'lead-transition-source-recovery-failed');
    assert.equal(refusal, undefined, `the rollback must not refuse: ${JSON.stringify(refusal?.[2])}`);
    assert.equal(restores(), 2, 'the failed target restore is followed by exactly one source rollback');
    const rollback = h.calls.wake[1][1];
    assert.equal(Object.hasOwn(rollback, 'launchModelOverride'), false,
      'a cli-default source passes NO model override key, so the CLI default applies by construction');
    assert.deepEqual(rollback.launchArgsOverride, ['--session-id', cliDefaultThread],
      'the rollback relaunches the ORIGINAL captured argv, which names its own thread');
    assert.equal(rollback.launchArgsOverride.includes('--resume'), false,
      'a source with nothing to resume never issues --resume');
    assert.equal(rollback.expectedProviderThreadId, cliDefaultThread);
    assert.equal(rollback.launchCmdOverride, '/opt/claude');
    assert.equal(rollback.launchCwdOverride, '/work');
    const req = h.rt.get('s1');
    assert.equal(req.reason, 'relaunch_failed');
    assert.equal(req.recovery_reason, undefined, 'the rollback is not a refusal');
    assert.match(req.detail, /The captured source provider was restored\.$/);
    assert.equal(h.calls.transitionClaims[0].sourceRecipe.modelOrigin, 'cli-default',
      'the source recipe records where its model came from');
  });

  test('a source re-checked as present keeps today\'s --resume rollback', async () => {
    const { h } = cliDefaultRecoveryHarness({ modes: ['none', 'present'] });
    await h.rt.request('s1', h.body({ model_id: 'claude-sonnet-5-2', scope: 'session' }));
    await h.rt.settled('s1');
    const rollback = h.calls.wake[1][1];
    assert.deepEqual(rollback.launchArgsOverride, ['--resume', cliDefaultThread],
      'a transcript that appeared while the switch was in flight is resumed, exactly as before');
    assert.equal(Object.hasOwn(rollback, 'launchModelOverride'), false,
      'the origin is a fact about the SOURCE lifetime, not about the re-check');
    assert.equal(h.rt.get('s1').recovery_reason, undefined);
  });

  test('an empty source model with an observed origin still refuses source_model_unknown', async () => {
    const namedArgv = { executablePath: '/opt/claude', args: ['--session-id', cliDefaultThread, '--model', 'x'],
      workingDirectory: '/work', processGeneration: 1, providerThreadId: cliDefaultThread };
    const cases = [
      ['a prompted source with no model', { modes: ['present'] }],
      ['a pinned source with no model', { modes: ['none'], getSessionLeadModel: () => ({ model: 'claude-opus-5-5' }) }],
      ['a source whose argv names a model', { modes: ['none'], session: { _modelTransitionLaunchContext: namedArgv } }],
    ];
    for (const [label, initial] of cases) {
      const { h, restores } = cliDefaultRecoveryHarness(initial);
      await h.rt.request('s1', h.body({ model_id: 'claude-sonnet-5-2', scope: 'session' }));
      await h.rt.settled('s1');
      assert.equal(h.calls.transitionClaims[0].sourceRecipe.modelOrigin, 'observed', `${label}: the recipe origin`);
      assert.equal(restores(), 1, `${label}: no rollback restore is issued`);
      assert.equal(h.rt.get('s1').recovery_reason, 'source_recovery_failed', label);
      assert.deepEqual(h.calls.diagnostics.find(([, name]) => name === 'lead-transition-source-recovery-failed')?.[2],
        { reason: 'source_model_unknown' }, `${label}: the refusal reason is unchanged`);
    }
  });

  test('actual current-routed effort-only API resolves its route and authorizes without a model override', async () => {
    const sourceProfile = '1'.repeat(64), sourceFacts = 'e'.repeat(64);
    const boundaries = [];
    const h = routedRuntimeHarness({
      sourceRoute: { route_id: 'r1', model: 'deepseek-v4p1-flash', profile_fingerprint: sourceProfile,
        facts_revision: sourceFacts, process_generation: 1, transition_id: null },
      session: { cmd: 'claude', model_id: 'deepseek-v4p1-flash', model_provider: 'r1',
        _claudeSessionId: 'resume-1', _modelProcessGeneration: 1, _launchPlanGeneration: 1,
        lead_route: { route_id: 'r1', model: 'deepseek-v4p1-flash' },
        _leadRouteTokenOwnership: { token: 'ctml_source', processGeneration: 1, transitionId: null, staged: false,
          routeId: 'r1', model: 'deepseek-v4p1-flash', providerThreadId: 'resume-1',
          profileFingerprint: sourceProfile, factsRevision: sourceFacts },
        _modelExecutionRecipe: { version: 1, ctmSessionId: 's1', processGeneration: 1,
          harness: 'claude-code', providerThreadId: 'resume-1', routeId: 'r1',
          wireModelId: 'deepseek-v4p1-flash', profileFingerprint: sourceProfile, factsRevision: sourceFacts } },
      prepareTargetPlan: async ({ sessionId, source }) => ({ ok: true, generation: Number(source.processGeneration || 0) + 1,
        launchPlan: { sessionId, generation: 2, agentType: 'claude', args: ['--resume', 'resume-1'],
          resume: { sessionId: 'resume-1', providerResumeId: 'resume-1' } } }),
      restoreBoundary: async (placeholder, opts, context) => {
        boundaries.push({ opts, context });
        if (!context.authorization.authorized) return false;
        context.sessions.set(placeholder.id, { ...placeholder, ptyProcess: { pid: 2 }, _restoreDeferred: false,
          _modelProcessGeneration: opts.preparedLaunchPlan.generation,
          _launchPlanGeneration: opts.preparedLaunchPlan.generation, model_id: 'deepseek-v4p1-flash',
          model_provider: 'r1', lead_route: { route_id: 'r1', model: 'deepseek-v4p1-flash' },
          _leadRouteTokenOwnership: opts.launchLeadRoute.preparedPlan.ownership });
        return true;
      },
    });
    const result = await h.rt.request('s1', h.body({ effort: 'low', scope: 'session' }));
    assert.equal(result.ok, true, JSON.stringify(result));
    await h.rt.settled('s1');
    const boundary = boundaries[0];
    assert.ok(boundary, 'the actual service restore options reached the host authorization helper');
    assert.equal(boundary.opts.launchModelOverride, undefined, 'effort-only keeps the current source model without a model flag');
    assert.equal(Object.hasOwn(boundary.opts, 'launchModelOverride'), true,
      'the real runtime wrapper retains the field with undefined');
    assert.equal(boundary.opts.launchEffortOverride, 'low', 'the requested effort is the exact one-shot flag');
    assert.deepEqual(boundary.context.authorization, { authorized: true, ownerKind: 'routed-target' },
      JSON.stringify(boundary.context.authorizationDebug));
    const transition = boundary.context.transition;
    assert.equal(transition.request.effortOnly, true);
    assert.equal(transition.request.modelId, 'deepseek-v4p1-flash',
      'the service resolves model identity from the current provider while the API body omits it');
    assert.equal(transition.source_recipe.routeId, transition.target_recipe.routeId,
      'the journal proves an effort-only relaunch retains the same routed owner');
    assert.equal(boundary.context.authorizationDebug.tokenEnvMatches, true,
      'the existing profile and staged-token checks remain in force');
    h.setLeadRouteReadiness(null);
  });
}

module.exports = { registerRuntimeRouteRefusalCases, registerRuntimeDeploymentCases, registerRuntimeCommitCases };

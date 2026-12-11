const S = require('../state');
const psetup = require('./01-setup');
const assert = require('node:assert/strict');



function delegatedWorkerExactIdAndLifecycleTests() {
  S.it('memda_delegate_implementation: an exact id on 2 routes with no route given and no default is model_ambiguous, zero POSTs', async () => {
    S.responsePlan = psetup.twoRoutesSharedModelPlan({
      'POST /api/sessions/delegate': { status: 201, body: { ctm_session_id: 'should-not-be-called' } },
    });
    await assert.rejects(
      () => S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo', model: 'gpt-5.6-terra' }),
      (err) => {
        const body = JSON.parse(err.message);
        assert.equal(body.error, 'model_ambiguous');
        assert.equal(body.candidates.length, 2);
        return true;
      },
    );
    const call = S.requestLog.find((r) => r.path === '/api/sessions/delegate');
    assert.equal(call, undefined, 'zero POSTs on an ambiguous exact id with no route given');
  });

  S.it('memda_delegate_implementation: the same shared id resolves via the stored default route, no ambiguity', async () => {
    psetup.storeDelegatePref('default:claude', 'routed', 'gpt-5.6-terra', 'openai-env');
    S.responsePlan = psetup.twoRoutesSharedModelPlan({
      'POST /api/sessions/delegate': { status: 201, body: {
        ctm_session_id: 'worker-terra', agent_session_id: 'worker-terra', report_path: '/tmp/worker-terra.md',
        route: 'openai-env', model: 'gpt-5.6-terra', agent: 'claude',
      } },
    });
    await S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo', model: 'gpt-5.6-terra' });
    const call = S.requestLog.find((r) => r.path === '/api/sessions/delegate' && r.method === 'POST');
    assert.equal(call.body.route, 'openai-env');
    assert.equal(call.body.model, 'gpt-5.6-terra');
  });

  S.it('memda_delegate_implementation: an exact id WITH a matching route given passes through unchanged, no resolver call', async () => {
    S.responsePlan = psetup.twoRoutesSharedModelPlan({
      'POST /api/sessions/delegate': { status: 201, body: {
        ctm_session_id: 'worker-terra-2', agent_session_id: 'worker-terra-2', report_path: '/tmp/worker-terra-2.md',
        route: 'openai-env', model: 'gpt-5.6-terra', agent: 'claude',
      } },
    });
    await S.executeTool('memda_delegate_implementation', {
      brief_path: '/repo/brief.md', cwd: '/repo', route: 'openai-env', model: 'gpt-5.6-terra',
    });
    const call = S.requestLog.find((r) => r.path === '/api/sessions/delegate');
    assert.equal(call.body.route, 'openai-env');
    assert.equal(call.body.model, 'gpt-5.6-terra');
  });

  S.it('memda_delegate_implementation: an exact id not servable for the requesting agent is model_unknown, zero POSTs', async () => {
    S.responsePlan = {
      ...psetup.baseRoutesPlan(),
      'POST /api/sessions/delegate': { status: 201, body: { ctm_session_id: 'should-not-be-called' } },
    };
    await assert.rejects(
      () => S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo', model: 'claude-sonnet-5', agent: 'codex' }),
      (err) => {
        const body = JSON.parse(err.message);
        assert.equal(body.error, 'model_unknown');
        return true;
      },
    );
    const call = S.requestLog.find((r) => r.path === '/api/sessions/delegate');
    assert.equal(call, undefined, 'the built-in route only serves claude -- codex must not silently get it');
  });

  S.it('memda_delegate_implementation: explicit route/model already on the listing pass through unchanged', async () => {
    S.responsePlan = {
      'GET /api/models/providers': { status: 200, body: { providers: [
        { id: 'box-a-flash', name: 'Box A', type: 'openai-compatible-chat', base_url: 'https://box-a.test/v1', enabled: true },
      ] } },
      'GET /api/models/registry': { status: 200, body: { models: [
        { id: 'reg-box-a-1', provider_id: 'box-a-flash', model_id: 'qwen3.8-flash-next', display_name: 'Qwen3.8 Flash Next', enabled: 1 },
      ] } },
      'POST /api/sessions/delegate': { status: 201, body: {
        ctm_session_id: 'worker-2', agent_session_id: 'worker-2', report_path: '/tmp/worker-2.md',
        route: 'box-a-flash', model: 'qwen3.8-flash-next', agent: 'claude',
      } },
    };
    const result = await S.executeTool('memda_delegate_implementation', {
      brief_path: '/repo/brief.md', cwd: '/repo', route: 'box-a-flash', model: 'qwen3.8-flash-next',
    });
    assert.equal(result.route, 'box-a-flash');
    assert.equal(result.model, 'qwen3.8-flash-next');
    assert.equal(result.execution_state, 'worker_started');
    assert.equal(result.context_transport, 'brief');
    const call = S.requestLog.find((r) => r.path === '/api/sessions/delegate');
    assert.equal(call.body.route, 'box-a-flash');
    assert.equal(call.body.model, 'qwen3.8-flash-next');
  });

  S.it('memda_delegate_implementation: route given alone uses that route\'s own default model', async () => {
    S.responsePlan = {
      'GET /api/models/providers': { status: 200, body: { providers: [
        { id: 'zai-default', name: 'Z.ai', type: 'zai', base_url: 'https://api.z.ai', enabled: true, upstream_apis: ['openai-chat'] },
      ] } },
      'GET /api/models/registry': { status: 200, body: { models: [
        { id: 'reg-zai-1', provider_id: 'zai-default', model_id: 'glm-5.2', display_name: 'GLM-5.2', enabled: 1 },
      ] } },
      'POST /api/sessions/delegate': { status: 201, body: {
        ctm_session_id: 'worker-2b', agent_session_id: 'worker-2b', report_path: '/tmp/worker-2b.md',
        route: 'zai-default', model: 'glm-5.2', agent: 'claude',
      } },
    };
    await S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo', route: 'zai-default' });
    const call = S.requestLog.find((r) => r.path === '/api/sessions/delegate');
    assert.equal(call.body.route, 'zai-default');
    assert.equal(call.body.model, 'glm-5.2');
  });

  S.it('memda_delegate_implementation: model phrase restricted to the given route rejects a model from a different route', async () => {
    S.responsePlan = {
      'GET /api/models/providers': { status: 200, body: { providers: [
        { id: 'zai-default', name: 'Z.ai', type: 'zai', base_url: 'https://api.z.ai', enabled: true, upstream_apis: ['openai-chat'] },
        { id: 'openai-env', name: 'OpenAI', type: 'openai', base_url: 'https://api.openai.com', enabled: true, upstream_apis: ['openai-responses', 'openai-chat'] },
      ] } },
      'GET /api/models/registry': { status: 200, body: { models: [
        { id: 'reg-zai-1', provider_id: 'zai-default', model_id: 'glm-5.2', display_name: 'GLM-5.2', enabled: 1 },
        { id: 'reg-openai-1', provider_id: 'openai-env', model_id: 'gpt-5.6-terra', display_name: 'GPT 5.6 Terra', enabled: 1 },
      ] } },
      'POST /api/sessions/delegate': { status: 201, body: { ctm_session_id: 'should-not-be-called' } },
    };
    await assert.rejects(
      () => S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo', route: 'zai-default', model: 'terra' }),
      (err) => {
        const body = JSON.parse(err.message);
        assert.equal(body.error, 'model_unknown');
        return true;
      },
    );
    const call = S.requestLog.find((r) => r.path === '/api/sessions/delegate');
    assert.equal(call, undefined);
  });

  // The daemon never substitutes its own env identity. The
  // stdio proxy injects the caller before the message reaches the daemon, and these
  // tests drive executeTool directly (no proxy), so even with CODEX_THREAD_ID /
  // CTM_SESSION_ID set in the daemon env the create body carries no identity.
  S.it('memda_delegate_implementation: no supplied parent identity resolves to empty even with CODEX_THREAD_ID/CTM_SESSION_ID in the daemon env', async () => {
    psetup.useBuiltInRoutedDefault();
    process.env.CODEX_THREAD_ID = 'daemon-owned-thread';
    process.env.CTM_SESSION_ID = 'daemon-ctm-session';
    S.responsePlan = {
      ...psetup.baseRoutesPlan(),
      'POST /api/sessions/delegate': { status: 201, body: {
        ctm_session_id: 'worker-3', agent_session_id: 'worker-3', report_path: '/tmp/worker-3.md',
        route: 'anthropic-oauth', model: 'claude-sonnet-5', agent: 'claude',
      } },
    };
    await S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo' });
    const call = S.requestLog.find((r) => r.path === '/api/sessions/delegate');
    assert.equal(call.body.parent_agent_session_id, '');
  });

  S.it('memda_delegate_implementation: explicit parent_agent_session_id still rides the CTM body after trimming (bearer-gated at the HTTP door)', async () => {
    psetup.useBuiltInRoutedDefault();
    process.env.CODEX_THREAD_ID = 'codex-thread-env';
    process.env.CTM_SESSION_ID = 'ctm-session-env';
    S.responsePlan = {
      ...psetup.baseRoutesPlan(),
      // This fixture is about the IDENTITY that rides the create body, so the parent
      // mapping the routed call needs is stubbed explicitly -- an implicit 404 here would be
      // answered with the new typed delegate_parent_lookup_unavailable refusal, not a launch.
      'GET /api/sessions/delegate/parent': { status: 200, body: { parent_ctm_session_id: 'ctm-caller-42', parent_resolution: 'owner' } },
      'POST /api/sessions/delegate': { status: 201, body: { ctm_session_id: 'worker-explicit' } },
    };
    await S.executeTool('memda_delegate_implementation', {
      brief_path: '/repo/brief.md', cwd: '/repo', parent_agent_session_id: '  caller-thread-42  ',
    });
    assert.equal(S.requestLog.find((r) => r.path === '/api/sessions/delegate/parent').query.agent_session_id, 'caller-thread-42',
      'the lookup uses the trimmed caller identity');
    const call = S.requestLog.find((r) => r.path === '/api/sessions/delegate');
    assert.equal(call.body.parent_agent_session_id, 'caller-thread-42');
  });

  S.it('memda_delegate_implementation: empty explicit parent identity stays empty — the daemon env is no fallback', async () => {
    psetup.useBuiltInRoutedDefault();
    process.env.CODEX_THREAD_ID = 'codex-thread-fallback';
    process.env.CTM_SESSION_ID = 'ctm-session-fallback';
    S.responsePlan = {
      ...psetup.baseRoutesPlan(),
      'POST /api/sessions/delegate': { status: 201, body: { ctm_session_id: 'worker-fallback' } },
    };
    await S.executeTool('memda_delegate_implementation', {
      brief_path: '/repo/brief.md', cwd: '/repo', parent_agent_session_id: '   ',
    });
    const call = S.requestLog.find((r) => r.path === '/api/sessions/delegate');
    assert.equal(call.body.parent_agent_session_id, '');
  });

  S.it('memda_delegate_implementation: invalid explicit parent identity is rejected before CTM create', async () => {
    S.responsePlan = { ...psetup.baseRoutesPlan(), 'POST /api/sessions/delegate': { status: 201, body: { ctm_session_id: 'should-not-be-created' } } };
    for (const parent_agent_session_id of [42, 'bad\nidentity', 'x'.repeat(161), ' '.repeat(161)]) {
      await assert.rejects(
        () => S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo', parent_agent_session_id }),
        /parent_agent_session_id/,
      );
    }
    assert.equal(S.requestLog.some((r) => r.path === '/api/sessions/delegate'), false);
  });

  S.it('memda_delegate_implementation: 400 brief_missing becomes "brief_missing: ..." in the thrown error', async () => {
    psetup.useBuiltInRoutedDefault();
    S.responsePlan = {
      ...psetup.baseRoutesPlan(),
      'POST /api/sessions/delegate': { status: 400, body: { error: 'brief_missing', detail: 'brief_path does not exist: /repo/brief.md' } },
    };
    await assert.rejects(
      () => S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo' }),
      (err) => {
        assert.equal(err.message, 'brief_missing: brief_path does not exist: /repo/brief.md');
        return true;
      },
    );
  });

  S.it('memda_delegate_implementation: 503 upstream_unready propagates the code and detail', async () => {
    psetup.useBuiltInRoutedDefault();
    S.responsePlan = {
      ...psetup.baseRoutesPlan(),
      'POST /api/sessions/delegate': { status: 503, body: { error: 'upstream_unready', detail: 'upstream not reachable: https://box-a.test' } },
    };
    await assert.rejects(
      () => S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo' }),
      (err) => {
        assert.equal(err.message, 'upstream_unready: upstream not reachable: https://box-a.test');
        return true;
      },
    );
  });

  S.it('memda_delegate_implementation: 400 feature_off is surfaced, not hidden', async () => {
    psetup.useBuiltInRoutedDefault();
    S.responsePlan = {
      ...psetup.baseRoutesPlan(),
      'POST /api/sessions/delegate': { status: 400, body: { error: 'feature_off', detail: 'CTM_DELEGATED_WORKERS is off' } },
    };
    await assert.rejects(
      () => S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo' }),
      (err) => {
        assert.equal(err.message, 'feature_off: CTM_DELEGATED_WORKERS is off');
        return true;
      },
    );
  });

  // A 503 route_throttled body's
  // hold fields -- dropped by the generic `err.message`-only
  // catch every other DelegateError code relies on above -- must reach the lead verbatim so
  // it can honor the skill templates' "report retry_after_ms" instruction.
  S.it('memda_delegate_implementation: 503 route_throttled relays the hold fields verbatim', async () => {
    psetup.useBuiltInRoutedDefault();
    S.responsePlan = {
      ...psetup.baseRoutesPlan(),
      'POST /api/sessions/delegate': { status: 503, body: {
        error: 'route_throttled', detail: 'route "anthropic-oauth" is held',
        reason: 'recent_429s', retry_after_ms: 45000, until: '2026-10-10T00:00:45.000Z', recent_throttles: 2, route: 'anthropic-oauth', inflight: 2,
      } },
    };
    await assert.rejects(
      () => S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo' }),
      (err) => {
        const body = JSON.parse(err.message);
        assert.equal(body.error, 'route_throttled');
        assert.equal(body.retry_after_ms, 45000);
        assert.equal(body.recent_throttles, 2);
        assert.equal(body.reason, 'recent_429s');
        assert.equal(body.until, '2026-10-10T00:00:45.000Z');
        assert.equal(body.route, 'anthropic-oauth');
        assert.ok(!('inflight' in body));
        return true;
      },
    );
  });

  S.it('memda_worker_status: passes through status fields and requests include_report=1', async () => {
    S.responsePlan = {
      'GET /api/sessions/worker-1/worker-status': { status: 200, body: {
        status: 'working', report_path: '/tmp/worker-1.md', report_present: false, turns: 0, last_activity_at: 123,
      } },
    };
    // The default answer is the LEAD VIEW -- the status and the report path, not the
    // bookkeeping (report_present is dropped; report_truncated is what survives of the text flags).
    const result = await S.executeTool('memda_worker_status', { ctm_session_id: 'worker-1' });
    assert.equal(result.status, 'working');
    assert.equal(result.report_path, '/tmp/worker-1.md');
    assert.equal(result.report_truncated, false);
    assert.equal('report_present' in result, false, 'the lead view carries no bookkeeping');
    // The verbose call is today's payload, byte-for-byte.
    const verbose = await S.executeTool('memda_worker_status', { ctm_session_id: 'worker-1', verbose: true });
    assert.equal(verbose.report_present, false);
    assert.equal(verbose.turns, 0);
    const call = S.requestLog.find((r) => r.path === '/api/sessions/worker-1/worker-status');
    assert.equal(call.query.include_report, '1');
  });

  S.it('memda_worker_status: defaults to a 30000 ms HTTP timeout and respects an override', async () => {
    const originalWorkerStatus = S.ctmContextClient.workerStatus;
    const optionsSeen = [];
    S.ctmContextClient.workerStatus = async (_sessionId, options) => {
      optionsSeen.push(options);
      return { status: 'working' };
    };
    try {
      await S.executeTool('memda_worker_status', { ctm_session_id: 'worker-1' });
      await S.executeTool('memda_worker_status', { ctm_session_id: 'worker-1', timeout_ms: 8500 });
      assert.deepEqual(optionsSeen.map((options) => options.timeoutMs), [30000, 8500]);
      assert.ok(optionsSeen.every((options) => options.includeReport === true));
    } finally {
      S.ctmContextClient.workerStatus = originalWorkerStatus;
    }
  });

  S.it('memda_worker_status: returns report_ready with report_text when present', async () => {
    S.responsePlan = {
      'GET /api/sessions/worker-1/worker-status': { status: 200, body: {
        status: 'report_ready', report_path: '/tmp/worker-1.md', report_present: true, turns: 3,
        last_activity_at: 456, report_text: '# Worker report\n\nDone.', report_text_truncated: false,
      } },
    };
    const result = await S.executeTool('memda_worker_status', { ctm_session_id: 'worker-1' });
    assert.equal(result.status, 'report_ready');
    assert.equal(result.report_text, '# Worker report\n\nDone.');
    // The lead view names the flag report_truncated (CTM's report_text_truncated is
    // the verbose-payload spelling).
    assert.equal(result.report_truncated, false);
    assert.equal('report_text_truncated' in result, false);
  });

  S.it('memda_worker_status: caps an oversized report_text at 64 KB', async () => {
    const oversized = 'x'.repeat(64 * 1024 + 500);
    S.responsePlan = {
      'GET /api/sessions/worker-1/worker-status': { status: 200, body: {
        status: 'report_ready', report_path: '/tmp/worker-1.md', report_present: true, turns: 1,
        last_activity_at: 789, report_text: oversized, report_text_truncated: false,
      } },
    };
    const result = await S.executeTool('memda_worker_status', { ctm_session_id: 'worker-1' });
    assert.equal(result.report_text.length, 64 * 1024);
    assert.equal(result.report_truncated, true);
  });

  S.it('memda_worker_status: 404 unknown session propagates the code', async () => {
    S.responsePlan = {
      'GET /api/sessions/missing/worker-status': { status: 404, body: { error: 'worker_status_failed', detail: 'no such session' } },
    };
    await assert.rejects(
      () => S.executeTool('memda_worker_status', { ctm_session_id: 'missing' }),
      (err) => {
        assert.equal(err.message, 'worker_status_failed: no such session');
        return true;
      },
    );
  });

  // Lead-aware wait: memda_worker_wait with an id passes the injected
  // parent identity through as lead_agent_session_id; without one it calls the whole-set
  // route; with neither it returns CTM's 400 wait_scope_unresolved body as a result.
  S.it('memda_worker_wait: with ctm_session_id it forwards parent_agent_session_id as the lead_agent_session_id query param', async () => {
    S.responsePlan = {
      'GET /api/sessions/worker-1/worker-status': { status: 200, body: { status: 'failed', generation: 1, woke_on: 'terminal', waited_ms: 5 } },
    };
    const result = await S.executeTool('memda_worker_wait', { ctm_session_id: 'worker-1', wait_ms: 60000, parent_agent_session_id: 'lead-thread-1' });
    assert.equal(result.woke_on, 'terminal');
    const call = S.requestLog.find((r) => r.path === '/api/sessions/worker-1/worker-status');
    assert.equal(call.query.lead_agent_session_id, 'lead-thread-1');
    assert.equal(call.query.wait_ms, '60000');
    assert.equal(call.query.include_report, '1');
  });

  S.it('memda_worker_wait: with no ctm_session_id it calls the whole-set route with the lead identity', async () => {
    S.responsePlan = {
      'GET /api/sessions/workers/wait': { status: 200, body: {
        woke_on: 'terminal', waited_ms: 42,
        worker: { status: 'failed', generation: 1, ctm_session_id: 'worker-2', report_path: '/tmp/w2.md', report_present: true },
        workers: [{ ctm_session_id: 'worker-2', status: 'failed', generation: 1, terminal: true }],
        // CTM's next-step text rides the whole-set answer unchanged.
        lead_next_step: 'Worker worker-3 is still working. Call memda_worker_wait again to keep waiting -- ending your turn with no wait in flight leaves you idle until your user types -- or memda_stop_worker if you no longer need it.',
      } },
    };
    const result = await S.executeTool('memda_worker_wait', { wait_ms: 60000, parent_agent_session_id: 'lead-thread-1' });
    assert.equal(result.woke_on, 'terminal');
    // The whole-set wait's lead view hoists the woken worker's status/identity to the
    // top level and narrows workers[] to id/status/terminal -- the nested `worker` payload itself
    // is not carried (the verbose call is where that stays).
    assert.equal(result.ctm_session_id, 'worker-2');
    assert.equal(result.status, 'failed');
    assert.equal('worker' in result, false);
    assert.deepEqual(result.workers, [{ ctm_session_id: 'worker-2', status: 'failed', terminal: true }]);
    const verbose = await S.executeTool('memda_worker_wait', { wait_ms: 60000, parent_agent_session_id: 'lead-thread-1', verbose: true });
    assert.equal(verbose.worker.ctm_session_id, 'worker-2');
    assert.deepEqual(verbose.workers, [{ ctm_session_id: 'worker-2', status: 'failed', generation: 1, terminal: true }]);
    assert.equal(result.lead_next_step, 'Worker worker-3 is still working. Call memda_worker_wait again to keep waiting -- ending your turn with no wait in flight leaves you idle until your user types -- or memda_stop_worker if you no longer need it.');
    const call = S.requestLog.find((r) => r.path === '/api/sessions/workers/wait');
    assert.equal(call.query.lead_agent_session_id, 'lead-thread-1');
    assert.equal(call.query.wait_ms, '60000');
  });

  S.it('memda_worker_wait: route forwards route= to the whole-set route and returns the route_clear answer', async () => {
    S.responsePlan = {
      'GET /api/sessions/workers/wait': { status: 200, body: { woke_on: 'route_clear', waited_ms: 7, route: 'A', admission: null } },
    };
    const result = await S.executeTool('memda_worker_wait', { route: 'A', wait_ms: 60000, parent_agent_session_id: 'lead-thread-1' });
    assert.equal(result.woke_on, 'route_clear');
    assert.equal(result.route, 'A');
    const call = S.requestLog.find((r) => r.path === '/api/sessions/workers/wait');
    assert.equal(call.query.route, 'A');
    assert.equal(call.query.lead_agent_session_id, 'lead-thread-1');
  });

  S.it('memda_worker_wait: ctm_session_id plus route is a wait_args_conflict result, not a throw', async () => {
    const before = S.requestLog.length;
    const result = await S.executeTool('memda_worker_wait', { ctm_session_id: 'x', route: 'A' });
    assert.equal(result.error, 'wait_args_conflict');
    assert.equal(S.requestLog.length, before, 'no CTM call is made');
  });

  S.it('memda_worker_wait: with neither id it returns the 400 wait_scope_unresolved body as a result', async () => {
    S.responsePlan = {
      'GET /api/sessions/workers/wait': { status: 400, body: { error: 'wait_scope_unresolved' } },
    };
    const result = await S.executeTool('memda_worker_wait', { wait_ms: 60000 });
    assert.deepEqual(result, { error: 'wait_scope_unresolved' });
    const call = S.requestLog.find((r) => r.path === '/api/sessions/workers/wait');
    assert.equal(call.query.lead_agent_session_id, undefined, 'no identity means no query param; CTM answers the 400');
  });

  S.it('memda_resume_worker: forwards parent_agent_session_id to the CTM POST body', async () => {
    S.responsePlan = {
      'POST /api/sessions/worker-1/worker-resume': { status: 202, body: { accepted: true, status: 'starting', generation: 2 } },
    };
    await S.executeTool('memda_resume_worker', { ctm_session_id: 'worker-1', message: 'continue', parent_agent_session_id: 'lead-thread-1' });
    const call = S.requestLog.find((r) => r.path === '/api/sessions/worker-1/worker-resume');
    assert.equal(call.body.parent_agent_session_id, 'lead-thread-1');
  });

  S.it('memda_resume_worker: sends the message and returns accepted:true', async () => {
    S.responsePlan = {
      'POST /api/sessions/worker-1/worker-resume': { status: 202, body: { accepted: true, status: 'starting', generation: 2, agent_consumed: false } },
    };
    const result = await S.executeTool('memda_resume_worker', { ctm_session_id: 'worker-1', message: 'please also fix the lint' });
    assert.deepStrictEqual(result, { accepted: true, code: '', message: '', ctm_session_id: 'worker-1', generation: 2,
      status: 'starting', agent_consumed: false, worker_provider_turn_id: null });
    const call = S.requestLog.find((r) => r.path === '/api/sessions/worker-1/worker-resume');
    assert.equal(call.body.text, 'please also fix the lint');
  });

  S.it('memda_resume_worker: projects bounded invocation identity fields and keeps malformed optional IDs unknown', async () => {
    S.responsePlan = {
      'POST /api/sessions/worker-1/worker-resume': { status: 202, body: {
        accepted: true, ctm_session_id: 'worker-1', status: 'starting', generation: 2, agent_consumed: false,
        delegation_invocation_id: 'invocation-resume-2', client_message_id: 'client-message-2',
        worker_provider_turn_id: 'provider-turn-2', request_budget: { generation: 2 },
      } },
    };
    const result = await S.executeTool('memda_resume_worker', { ctm_session_id: 'worker-1', message: 'continue' });
    assert.equal(result.delegation_invocation_id, 'invocation-resume-2');
    assert.equal(result.client_message_id, 'client-message-2');
    assert.equal(result.worker_provider_turn_id, 'provider-turn-2');
    assert.deepEqual(result.request_budget, { generation: 2 });

    S.responsePlan = {
      'POST /api/sessions/worker-1/worker-resume': { status: 202, body: {
        accepted: true, delegation_invocation_id: 'contains spaces', client_message_id: 'x'.repeat(161),
        worker_provider_turn_id: 'invalid turn id',
      } },
    };
    const malformed = await S.executeTool('memda_resume_worker', { ctm_session_id: 'worker-1', message: 'continue' });
    assert.equal(Object.hasOwn(malformed, 'delegation_invocation_id'), false);
    assert.equal(Object.hasOwn(malformed, 'client_message_id'), false);
    assert.equal(malformed.worker_provider_turn_id, null);

    const { projectWorkerResumeResult } = require('../../../worker-resume-result');
    const validProjection = projectWorkerResumeResult({ accepted: true, delegation_invocation_id: 'i'.repeat(160),
      client_message_id: 'client-1', worker_provider_turn_id: null }, { ctmSessionId: 'worker-1' });
    assert.equal(validProjection.delegation_invocation_id, 'i'.repeat(160), 'the 160-character boundary remains accepted');
    assert.equal(validProjection.ctm_session_id, 'worker-1');
    assert.equal(validProjection.worker_provider_turn_id, null);
    const invalidProjection = projectWorkerResumeResult({ delegation_invocation_id: 'i'.repeat(161),
      client_message_id: 'has space', worker_provider_turn_id: 'has space' }, { ctmSessionId: 'bad session id' });
    assert.equal(Object.hasOwn(invalidProjection, 'delegation_invocation_id'), false);
    assert.equal(Object.hasOwn(invalidProjection, 'client_message_id'), false);
    assert.equal(invalidProjection.worker_provider_turn_id, null);
    assert.equal(Object.hasOwn(invalidProjection, 'ctm_session_id'), false);
  });

  S.it('memda_resume_worker: forwards a caller-stable client_message_id for timeout-safe retry', async () => {
    S.responsePlan = {
      'POST /api/sessions/worker-1/worker-resume': { status: 202, body: { accepted: true, status: 'starting', generation: 2 } },
    };
    await S.executeTool('memda_resume_worker', {
      ctm_session_id: 'worker-1', message: 'continue same fix', client_message_id: 'lead-retry-key-2',
    });
    const call = S.requestLog.find((r) => r.path === '/api/sessions/worker-1/worker-resume');
    assert.equal(call.body.clientMessageId, 'lead-retry-key-2');
  });

  S.it('memda_resume_worker: forwards an explicit implementation profile', async () => {
    S.responsePlan = {
      'POST /api/sessions/worker-1/worker-resume': { status: 202, body: {
        accepted: true, status: 'starting', generation: 2, worker_profile: 'implementation', capability_revision: '9',
        request_budget: { generation: 2, capabilityRevision: '9', policyRevision: 'policy-1' },
      } },
    };
    const result = await S.executeTool('memda_resume_worker', {
      ctm_session_id: 'worker-1', message: 'continue same fix', client_message_id: 'profile-resume-1', worker_profile: 'implementation',
    });
    const call = S.requestLog.find((r) => r.path === '/api/sessions/worker-1/worker-resume');
    assert.equal(call.body.worker_profile, 'implementation');
    assert.equal(result.worker_profile, 'implementation');
    assert.equal(result.capability_revision, '9');
    assert.deepEqual(result.request_budget, { generation: 2, capabilityRevision: '9', policyRevision: 'policy-1' });
  });

  S.it('memda_resume_worker: an accepted envelope response without accepted:true does not claim a process started', async () => {
    S.responsePlan = {
      'POST /api/sessions/worker-1/worker-resume': { status: 202, body: { ok: true, status: 'accepted' } },
    };
    const result = await S.executeTool('memda_resume_worker', { ctm_session_id: 'worker-1', message: 'continue' });
    assert.equal(result.accepted, false);
    assert.equal(result.status, 'accepted');
  });

  // extra_leases reaches the CTM POST body,
  // and a task_lease_ceiling 409 relays its refusal evidence (next_step/lease/task_requests/
  // base_requests) so the lead can put the user's decision in front of the user.
  S.it('memda_resume_worker: forwards extra_leases to the CTM body and relays a task_lease_ceiling 409 with its evidence', async () => {
    S.responsePlan = {
      'POST /api/sessions/worker-1/worker-resume': { status: 202, body: { accepted: true, status: 'starting', generation: 6, agent_consumed: false } },
    };
    const result = await S.executeTool('memda_resume_worker', { ctm_session_id: 'worker-1', message: 'continue', extra_leases: 2 });
    assert.equal(result.accepted, true);
    const call = S.requestLog.find((r) => r.path === '/api/sessions/worker-1/worker-resume');
    assert.equal(call.body.extra_leases, 2, 'extra_leases rides the CTM POST body');

    S.responsePlan = {
      'POST /api/sessions/worker-1/worker-resume': { status: 409, body: {
        accepted: false, code: 'task_lease_ceiling', status: 'blocked', http_status: 409,
        message: 'This task used every lease it is allowed (8 of 8).',
        next_step: 'This helper has used every request it may use without the owner (lease.headroom_requests is 0). Tell the user in one plain sentence what the helper is working on, what it has finished, and what it has cost (spend_usd), and ask whether to keep it running; only on their yes, resume with extra_leases.',
        lease: { current: 8, ceiling: 8 }, task_requests: 2592, base_requests: 324, spend_usd: 2.48,
      } },
    };
    const refused = await S.executeTool('memda_resume_worker', { ctm_session_id: 'worker-1', message: 'continue' });
    assert.equal(refused.accepted, false);
    assert.equal(refused.code, 'task_lease_ceiling');
    assert.equal(refused.next_step, 'This helper has used every request it may use without the owner (lease.headroom_requests is 0). Tell the user in one plain sentence what the helper is working on, what it has finished, and what it has cost (spend_usd), and ask whether to keep it running; only on their yes, resume with extra_leases.');
    assert.deepEqual(refused.lease, { current: 8, ceiling: 8 });
    assert.equal(refused.task_requests, 2592);
    assert.equal(refused.base_requests, 324);
    assert.equal(refused.spend_usd, 2.48); // The lead can tell the owner what the helper cost
  });

  // Every resume mints its own clientMessageId matching the kernel
  // regex, and two calls never collide.
  S.it('memda_resume_worker: mints a clientMessageId matching the kernel regex; two calls differ', async () => {
    S.responsePlan = {
      'POST /api/sessions/worker-1/worker-resume': { status: 202, body: { accepted: true, status: 'starting', generation: 2 } },
    };
    await S.executeTool('memda_resume_worker', { ctm_session_id: 'worker-1', message: 'first' });
    await S.executeTool('memda_resume_worker', { ctm_session_id: 'worker-1', message: 'second' });
    const calls = S.requestLog.filter((r) => r.path === '/api/sessions/worker-1/worker-resume');
    assert.equal(calls.length, 2);
    const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
    for (const call of calls) {
      assert.match(call.body.clientMessageId, idPattern);
    }
    assert.notEqual(calls[0].body.clientMessageId, calls[1].body.clientMessageId);
  });

  // A 409 blocker body is relayed as {accepted:false, code, message}, never thrown.
  S.it('memda_resume_worker: 409 conflict is relayed as {accepted:false, code, message}', async () => {
    S.responsePlan = {
      'POST /api/sessions/worker-1/worker-resume': { status: 409, body: { accepted: false, code: 'worker_busy', status: 'blocked', retryable: true, message: 'a worker process is already running' } },
    };
    const result = await S.executeTool('memda_resume_worker', { ctm_session_id: 'worker-1', message: 'retry' });
    assert.deepStrictEqual(result, { accepted: false, code: 'worker_busy', message: 'a worker process is already running',
      ctm_session_id: 'worker-1', worker_provider_turn_id: null, retryable: true, status: 'blocked' });
  });

  // A throttled resume's 503
  // body has no `ok` field at all -- memda_resume_worker must not read that as accepted:true,
  // and retry_after_ms must reach the lead.
  S.it('memda_resume_worker: a 503 route_throttled body is relayed as {accepted:false, code:"route_throttled", retry_after_ms}', async () => {
    S.responsePlan = {
      'POST /api/sessions/worker-1/worker-resume': { status: 503, body: {
        error: 'route_throttled', detail: 'route "anthropic-oauth" is throttled or at capacity',
        reason: 'provider_retry_after', retry_after_ms: 30000, until: '2026-10-10T00:00:30.000Z', route: 'anthropic-oauth', recent_throttles: 2,
      } },
    };
    const result = await S.executeTool('memda_resume_worker', { ctm_session_id: 'worker-1', message: 'keep going' });
    assert.equal(result.accepted, false);
    assert.equal(result.code, 'route_throttled');
    assert.equal(result.retry_after_ms, 30000);
    assert.match(result.message, /throttled or at capacity/);
    assert.equal(result.reason, 'provider_retry_after');
    assert.equal(result.until, '2026-10-10T00:00:30.000Z');
    assert.equal(result.route, 'anthropic-oauth');
  });

  S.it('memda_delegate_implementation: 500 session_setup_failed propagates as a 5xx code', async () => {
    psetup.useBuiltInRoutedDefault();
    S.responsePlan = {
      ...psetup.baseRoutesPlan(),
      'POST /api/sessions/delegate': { status: 500, body: { error: 'session_setup_failed', detail: 'could not create worker-reports dir: EACCES' } },
    };
    await assert.rejects(
      () => S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo' }),
      (err) => {
        assert.equal(err.message, 'session_setup_failed: could not create worker-reports dir: EACCES');
        return true;
      },
    );
  });

  // memda_list_worker_routes({query, agent}) previews the
  // same resolution the delegate handler would apply, with zero delegate POSTs.
  S.it('memda_list_worker_routes: query resolves for the requesting agent only; every row carries type', async () => {
    S.responsePlan = {
      'GET /api/models/providers': { status: 200, body: { providers: [
        { id: 'openai-env', name: 'OpenAI', type: 'openai', base_url: 'https://api.openai.com', enabled: true, routable: true, upstream_apis: ['openai-responses'] },
      ] } },
      'GET /api/models/registry': { status: 200, body: { models: [
        { id: 'reg-openai-1', provider_id: 'openai-env', model_id: 'gpt-5.6-terra', display_name: 'GPT 5.6 Terra', enabled: 1 },
      ] } },
    };
    const result = await S.executeTool('memda_list_worker_routes', { query: 'terra', agent: 'codex' });
    assert.equal(result.resolution.ok, true);
    assert.equal(result.resolution.route, 'openai-env');
    assert.equal(result.resolution.model, 'gpt-5.6-terra');
    for (const row of result.routes) assert.equal(typeof row.type, 'string', `${row.route} must carry type`);
  });

  S.it('memda_list_worker_routes normalizes harness-only Codex before model servability resolution', async () => {
    S.responsePlan = {
      'GET /api/models/providers': { status: 200, body: { providers: [
        { id: 'codex-only', name: 'Codex route', type: 'openai-compatible-chat', base_url: 'https://codex.example/v1', enabled: true, routable: true, upstream_apis: ['openai-responses'] },
      ] } },
      'GET /api/models/registry': { status: 200, body: { models: [
        { id: 'reg-codex-only', provider_id: 'codex-only', model_id: 'gpt-5.6-terra', display_name: 'GPT 5.6 Terra', enabled: 1 },
      ] } },
    };
    const result = await S.executeTool('memda_list_worker_routes', { query: 'terra', harness: 'codex-cli' });
    assert.equal(result.resolution.ok, true, JSON.stringify(result.resolution));
    assert.equal(result.resolution.route, 'codex-only');
  });

  S.it('memda_delegate_implementation rejects conflicting harness and agent before listing or creating', async () => {
    await assert.rejects(
      () => S.executeTool('memda_delegate_implementation', {
        brief_path: '/repo/brief.md', cwd: '/repo', agent: 'claude', harness: 'codex-cli',
      }),
      (err) => {
        const body = JSON.parse(err.message);
        assert.equal(body.error, 'harness_conflict');
        return true;
      },
    );
    assert.equal(S.requestLog.length, 0, 'conflict is rejected before route lookup and delegate POST');
  });

  S.it('memda_delegate_implementation defaults to bounded implementation and preserves explicit profiles', async () => {
    S.responsePlan = {
      'GET /api/models/providers': { status: 200, body: { providers: [
        { id: 'codex-only', name: 'Codex route', type: 'openai-compatible-chat', base_url: 'https://codex.example/v1', enabled: true, routable: true, upstream_apis: ['openai-responses'] },
      ] } },
      'GET /api/models/registry': { status: 200, body: { models: [
        { id: 'reg-codex-only', provider_id: 'codex-only', model_id: 'gpt-5.6-terra', display_name: 'GPT 5.6 Terra', enabled: 1 },
      ] } },
      'POST /api/sessions/delegate': { status: 201, body: { ctm_session_id: 'worker-harness-profile' } },
    };
    const result = await S.executeTool('memda_delegate_implementation', {
      brief_path: '/repo/brief.md', cwd: '/repo', route: 'codex-only', model: 'gpt-5.6-terra',
      harness: 'codex-cli',
    });
    const call = S.requestLog.find((r) => r.path === '/api/sessions/delegate');
    assert.equal(call.body.agent, 'codex');
    assert.equal(call.body.harness, 'codex-cli');
    assert.equal(call.body.worker_profile, 'implementation');
    assert.equal(result.harness, 'codex-cli');
    assert.equal(result.worker_profile, 'implementation');
    await S.executeTool('memda_delegate_implementation', {
      brief_path: '/repo/brief.md', cwd: '/repo', route: 'codex-only', model: 'gpt-5.6-terra',
      harness: 'codex-cli', worker_profile: 'legacy',
    });
    const legacyCall = S.requestLog.filter((r) => r.path === '/api/sessions/delegate').at(-1);
    assert.equal(legacyCall.body.worker_profile, 'legacy');
  });

  // No secret material leaks through any result/error text produced by this block.
  S.it('secrets never leak through a delegated-worker tool result or thrown error', async () => {
    const haystacks = [];
    S.responsePlan = {
      'GET /api/models/providers': { status: 200, body: { providers: [
        { id: 'zai-default', name: 'Z.ai', type: 'zai', base_url: 'https://api.z.ai', enabled: true, api_key: 'ctmw_should_never_appear' },
      ] } },
      'GET /api/models/registry': { status: 200, body: { models: [
        { id: 'reg-zai-1', provider_id: 'zai-default', model_id: 'glm-4.7', display_name: 'GLM-4.7', enabled: 1 },
        { id: 'reg-zai-2', provider_id: 'zai-default', model_id: 'glm-5.2', display_name: 'GLM-5.2', enabled: 1 },
      ] } },
      'POST /api/sessions/delegate': { status: 201, body: { ctm_session_id: 'should-not-be-called' } },
    };
    haystacks.push(JSON.stringify(await S.executeTool('memda_list_worker_routes', { query: 'glm' })));
    try {
      await S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo', model: 'glm' });
    } catch (err) {
      haystacks.push(err.message);
    }
    const blob = haystacks.join('\n');
    for (const secret of ['api_key', 'x-portkey', 'Bearer', 'ctmw_']) {
      assert.ok(!blob.includes(secret), `must not leak "${secret}"`);
    }
  });
}
exports.delegatedWorkerExactIdAndLifecycleTests = delegatedWorkerExactIdAndLifecycleTests;

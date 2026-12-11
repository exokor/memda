const S = require('../state');
const psetup = require('./01-setup');
const assert = require('node:assert/strict');
const WP0_CIRCUIT_KEY = 'provider_model_circuit_breakers';



function delegatedWorkerLeadLadderTests() {
  // An OpenCode lead's stored ladder is keyed default:opencode / session:<id> -- the
  // LEAD's own agent -- while the worker it launches is still an ordinary claude-code process (the
  // tool does not accept `opencode` as a worker harness). A native pick keeps the existing refusal.
  S.describe('memda_delegate_implementation: an OpenCode lead keys the ladder on its own agent', () => {
    const LEAD = 'ctm-lead-opencode';
    const leadArgs = { brief_path: '/repo/brief.md', cwd: '/repo', parent_agent_session_id: LEAD };
    const OPENCODE_LEAD = { state: 'unknown', agent: 'opencode' };
    const ZAI_PROVIDERS = { providers: [
      { id: 'zai-default', name: 'Z.ai', type: 'zai', base_url: 'https://api.z.ai', enabled: true, upstream_apis: ['openai-chat'] },
    ] };
    const ZAI_REGISTRY = { models: [
      { id: 'zai-default:glm-5.2', provider_id: 'zai-default', model_id: 'glm-5.2', display_name: 'GLM-5.2', enabled: 1 },
    ] };

    function planOpenCode(launch = OPENCODE_LEAD, worker = {}) {
      S.responsePlan = {
        'GET /api/sessions/delegate/parent': { status: 200, body: {
          parent_ctm_session_id: LEAD, parent_resolution: 'live', native_subagent_launch: launch,
        } },
        'GET /api/models/providers': { status: 200, body: ZAI_PROVIDERS },
        'GET /api/models/registry': { status: 200, body: ZAI_REGISTRY },
        'POST /api/sessions/delegate': { status: 201, body: {
          ctm_session_id: 'worker-oc', agent_session_id: 'worker-oc', report_path: '/tmp/worker-oc.md',
          route: 'zai-default', model: 'glm-5.2', agent: 'claude', ...worker,
        } },
      };
    }

    async function refusalOf(args) {
      const error = await S.executeTool('memda_delegate_implementation', args).then(
        () => { throw new Error('expected a typed native refusal'); },
        (err) => err,
      );
      assert.equal(S.requestLog.some((r) => r.method === 'POST'), false, 'a native refusal posts no worker');
      return { error, body: JSON.parse(error.message) };
    }

    S.it('a routed default:opencode pick is what an opencode lead reads -- never default:claude', async () => {
      psetup.storeDelegatePref('default:opencode', 'routed', 'glm-5.2', 'zai-default');
      // A DIFFERENT stored claude default: if the ladder were still keyed on the worker harness,
      // this native row would answer instead of the opencode one.
      psetup.storeDelegatePref('default:claude', 'native', 'claude-sonnet-5');
      planOpenCode();
      const routed = await S.executeTool('memda_delegate_implementation', { ...leadArgs, agent: 'claude' });
      assert.equal(routed.lane, 'routed');
      assert.equal(routed.source, 'default', 'the answer names the DEFAULT rung, not a fallback');
      assert.equal(routed.model, 'glm-5.2', 'the opencode row\'s model, never the claude default');
      assert.equal(routed.route, 'zai-default');
      assert.equal(routed.execution_state, 'worker_started');
      assert.equal(routed.ctm_session_id, 'worker-oc');
      const posted = S.requestLog.find((r) => r.path === '/api/sessions/delegate' && r.method === 'POST');
      assert.equal(posted.body.parent_agent_session_id, LEAD, 'the worker parent is the OpenCode session');
      assert.equal(posted.body.agent, 'claude', 'the worker harness is still the claude-code lane');
      assert.equal(posted.body.harness, 'claude-code');
    });

    S.it('with nothing stored the opencode vendor rung answers natively (inherit) and launches nothing', async () => {
      planOpenCode();
      const answer = await S.executeTool('memda_delegate_implementation', { ...leadArgs, agent: 'claude' });
      assert.deepEqual(answer, psetup.nativeAnswer('claude', {
        ok: true, lane: 'native', model: 'inherit', source: 'vendor', effort: '',
        // The lead's own harness is a separate fact from the pin: an opencode lead reports opencode
        // even with no pick at all (the projection admits it).
        native_launch_constraints: { state: 'unknown', agent: 'opencode' },
      }));
      assert.equal(S.requestLog.some((r) => r.method === 'POST'), false, 'a native answer launches nothing');
      assert.equal(S.requestLog.some((r) => r.path === '/api/models/providers'), false, 'and lists no routes');
    });

    S.it('a saved native pick the running opencode lead pins differently refuses native_selection_requires_relaunch', async () => {
      psetup.storeDelegatePref(`session:${LEAD}`, 'native', 'model-b');
      planOpenCode({ state: 'known', agent: 'opencode', kind: 'native', model: 'model-a', effort: null });
      const { body } = await refusalOf({ ...leadArgs, agent: 'claude' });
      assert.deepEqual(body, {
        error: 'native_selection_requires_relaunch',
        requested_model: 'model-b',
        configured_model: 'model-a',
        reason: 'model_pinned',
        next_step: 'Relaunch the lead to apply its native pick, or explicitly choose a routed worker.',
      });
      // The same opencode lead relaunched ON its pick resolves natively, reporting its own harness
      // and pin -- the refusal above is about the pin, never about opencode being unrepresentable.
      psetup.storeDelegatePref(`session:${LEAD}`, 'native', 'model-a');
      planOpenCode({ state: 'known', agent: 'opencode', kind: 'native', model: 'model-a', effort: null });
      assert.deepEqual(await S.executeTool('memda_delegate_implementation', { ...leadArgs, agent: 'claude' }),
        psetup.nativeAnswer('claude', {
          ok: true, lane: 'native', model: 'model-a', source: 'session', effort: '',
          native_launch_constraints: { state: 'known', agent: 'opencode', kind: 'native', model: 'model-a', effort: null },
        }));
      assert.equal(S.requestLog.some((r) => r.method === 'POST'), false);
    });
  });

  // A parent lookup
  // that FAILS is not evidence that the lead has no stored pick -- it means the session row was
  // never read. Before this change the raw-id fallback came up empty and the ladder silently folded to
  // the agent default (observed: session row model-a under ctm-owner-a, native default model-b,
  // provider-thread caller, thrown lookup -> model-b/source default, refusal null). Now that call
  // is refused BEFORE any default is chosen, no route is listed and nothing is launched.
  S.describe('memda_delegate_implementation: an unreadable parent lookup refuses instead of substituting a model', () => {
    const CALLER = 'provider-thread-wp5b';
    // Everything a lossy/hostile CTM failure could carry into an error string: requestJson renders
    // `<code>: <detail>` into the thrown message, so this body really can reach a log line.
    const SENSITIVE = ['sk-live-lookup-sentinel', 'ctmw_lookup_token_sentinel', 'https://ctm.internal/secret?token=3'];
    const callArgs = { brief_path: '/repo/brief.md', cwd: '/repo' };
    const unavailableBody = {
      error: 'delegate_parent_lookup_unavailable',
      parent_resolution: 'lookup_failed',
      next_step: 'Restore the CTM connection and retry the same delegation.',
    };

    function planLookupFailure() {
      S.responsePlan = {
        'GET /api/sessions/delegate/parent': { status: 503, body: {
          error: 'ctm_unavailable', detail: SENSITIVE[0], url: SENSITIVE[2], token: SENSITIVE[1],
        } },
        'POST /api/sessions/delegate': { status: 201, body: { ctm_session_id: 'should-not-be-called' } },
      };
    }

    // console.warn is process-global: capture it for exactly the call under test and always put it
    // back, so a failure inside the call cannot leak a patched console into the next test.
    async function withCapturedWarnings(run) {
      const warnings = [];
      const warn = console.warn;
      console.warn = (...parts) => { warnings.push(parts.map((part) => String(part)).join(' ')); };
      try {
        return await run(warnings);
      } finally {
        console.warn = warn;
      }
    }

    async function refusalOf(args) {
      return withCapturedWarnings((warnings) => S.executeTool('memda_delegate_implementation', args).then(
        () => { throw new Error('expected a delegate_parent_lookup_unavailable refusal'); },
        (err) => ({ error: err, warnings }),
      ));
    }

    S.it('a failed lookup with a NATIVE default refuses typed, with zero POSTs and no route listing', async () => {
      psetup.storeDelegatePref('session:ctm-owner-a', 'native', 'model-a'); // the pick the lead really made
      psetup.storeDelegatePref('default:codex', 'native', 'model-b'); // a DIFFERENT model on the default rung
      planLookupFailure();
      const { error, warnings } = await refusalOf({ ...callArgs, agent: 'codex', parent_agent_session_id: CALLER });
      assert.equal(error.code, 'delegate_parent_lookup_unavailable');
      assert.deepEqual(JSON.parse(error.message), unavailableBody);
      assert.equal(S.requestLog.some((r) => r.method === 'POST'), false, 'a refused delegation launches nothing');
      assert.equal(S.requestLog.some((r) => r.path.startsWith('/api/models/')), false, 'a refused delegation lists no routes');
      assert.equal(S.requestLog.find((r) => r.path === '/api/sessions/delegate/parent').query.agent_session_id, CALLER,
        'the lookup used exactly the caller identity it was given');
      // The refusal names the condition and nothing else: no caller id, no model id, no key, no URL.
      for (const sentinel of [...SENSITIVE, CALLER, 'model-a', 'model-b']) {
        assert.equal(error.message.includes(sentinel), false, sentinel);
      }
      assert.deepEqual(warnings.filter((line) => line.includes('[delegate-prefs]')),
        ['[delegate-prefs] lead session lookup failed (lookup_failed)']);
    });

    S.it('the same refusal comes before a ROUTED default is listed or launched', async () => {
      psetup.storeDelegatePref('session:ctm-owner-a', 'routed', 'glm-5.2', 'zai-default');
      psetup.storeDelegatePref('default:claude', 'routed', 'claude-sonnet-5', 'anthropic-oauth');
      planLookupFailure();
      // Both listing endpoints answer normally: nothing may consult them.
      S.responsePlan['GET /api/models/providers'] = { status: 200, body: { providers: [
        { id: 'zai-default', name: 'Z.ai', type: 'zai', base_url: 'https://api.z.ai', enabled: true, upstream_apis: ['openai-chat'] },
      ] } };
      S.responsePlan['GET /api/models/registry'] = { status: 200, body: { models: [
        { id: 'zai-default:glm-5.2', provider_id: 'zai-default', model_id: 'glm-5.2', display_name: 'GLM-5.2', enabled: 1 },
      ] } };
      const { error } = await refusalOf({ ...callArgs, parent_agent_session_id: CALLER });
      assert.equal(error.code, 'delegate_parent_lookup_unavailable');
      assert.deepEqual(JSON.parse(error.message), unavailableBody);
      assert.equal(S.requestLog.some((r) => r.method === 'POST'), false, 'the routed default never launches');
      assert.equal(S.requestLog.some((r) => r.path.startsWith('/api/models/')), false, 'the routed default is never even listed');
    });

    S.it('the exact raw-id session row still resolves after the same failure, constraints unknown', async () => {
      psetup.storeDelegatePref('session:ctm-lead-wp5b', 'native', 'model-a');
      psetup.storeDelegatePref('default:claude', 'native', 'model-b');
      planLookupFailure();
      const { result, warnings } = await withCapturedWarnings(async (captured) => ({
        result: await S.executeTool('memda_delegate_implementation', { ...callArgs, parent_agent_session_id: 'ctm-lead-wp5b' }),
        warnings: captured,
      }));
      assert.deepEqual(result, psetup.nativeAnswer('claude', {
        ok: true, lane: 'native', model: 'model-a', source: 'session', effort: '',
        native_launch_constraints: { state: 'unknown' },
      }));
      assert.equal(S.requestLog.some((r) => r.method === 'POST'), false);
      assert.ok(warnings.includes('[delegate-prefs] lead session lookup failed (lookup_failed)'),
        'the failure is still reported, not silently ignored');
    });

    S.it('no caller id, an authoritative unresolved result and an explicit pair never reach the refusal', async () => {
      psetup.storeDelegatePref('default:codex', 'native', 'model-b');
      planLookupFailure();
      // (a) no caller identity -> the lookup is not even attempted, so the default rung answers.
      assert.deepEqual(await S.executeTool('memda_delegate_implementation', { ...callArgs, agent: 'codex' }),
        psetup.nativeAnswer('codex', { ok: true, lane: 'native', model: 'model-b', source: 'default', effort: '' }));
      assert.equal(S.requestLog.some((r) => r.path === '/api/sessions/delegate/parent'), false,
        'no caller identity means no parent lookup at all');

      // (b) a SUCCESSFUL lookup that resolved no session row is authoritative: default behavior stays.
      S.requestLog = [];
      S.responsePlan = { 'GET /api/sessions/delegate/parent': { status: 200, body: { parent_ctm_session_id: '', parent_resolution: 'unresolved' } } };
      assert.deepEqual(await S.executeTool('memda_delegate_implementation', { ...callArgs, agent: 'codex', parent_agent_session_id: CALLER }),
        psetup.nativeAnswer('codex', { ok: true, lane: 'native', model: 'model-b', source: 'default', effort: '' }));

      // (c) an explicit route/model still skips the lookup entirely (needSession === false).
      S.requestLog = [];
      S.responsePlan = {
        'GET /api/models/providers': { status: 200, body: { providers: [
          { id: 'box-a-flash', name: 'Box A', type: 'openai-compatible-chat', base_url: 'https://box-a.test/v1', enabled: true },
        ] } },
        'GET /api/models/registry': { status: 200, body: { models: [
          { id: 'reg-box-a-1', provider_id: 'box-a-flash', model_id: 'qwen3.8-flash-next', display_name: 'Qwen3.8 Flash Next', enabled: 1 },
        ] } },
        'POST /api/sessions/delegate': { status: 201, body: {
          ctm_session_id: 'worker-wp5b', agent_session_id: 'worker-wp5b', report_path: '/tmp/worker-wp5b.md',
          route: 'box-a-flash', model: 'qwen3.8-flash-next', agent: 'claude',
        } },
      };
      const explicit = await S.executeTool('memda_delegate_implementation', {
        ...callArgs, route: 'box-a-flash', model: 'qwen3.8-flash-next', parent_agent_session_id: CALLER,
      });
      assert.equal(explicit.lane, 'routed');
      assert.equal(explicit.source, 'explicit');
      assert.equal(explicit.ctm_session_id, 'worker-wp5b');
      assert.equal(S.requestLog.some((r) => r.path === '/api/sessions/delegate/parent'), false,
        'an explicit pair never depends on the parent lookup');
    });

    S.it('the REPORT line is static and bounded -- no exception text, URL, key or caller id reaches the error or the log', async () => {
      psetup.storeDelegatePref('session:ctm-owner-a', 'native', 'model-a');
      planLookupFailure();
      const { error, warnings } = await refusalOf({ ...callArgs, agent: 'codex', parent_agent_session_id: CALLER });
      assert.deepEqual(warnings.filter((line) => line.includes('[delegate-prefs]')),
        ['[delegate-prefs] lead session lookup failed (lookup_failed)'],
        'the warning is one static line, never the exception message');
      assert.equal(error.message.includes('ctm_unavailable'), false, 'the underlying CTM code is not echoed either');
      for (const sentinel of [...SENSITIVE, CALLER]) {
        assert.equal(error.message.includes(sentinel), false, `error: ${sentinel}`);
        assert.equal(JSON.stringify(warnings).includes(sentinel), false, `log: ${sentinel}`);
      }
      assert.deepEqual(Object.keys(JSON.parse(error.message)), ['error', 'parent_resolution', 'next_step']);
    });
  });

  S.it('memda_delegate_implementation: with no session pick the agent default decides; inherit answers per agent; an unresolved lead falls to the default', async () => {
    process.env.CTM_SESSION_ID = 'ctm-lead-2';
    psetup.storeDelegatePref('default:claude', 'inherit', '');
    S.responsePlan = { 'GET /api/sessions/delegate/parent': { status: 200, body: { parent_ctm_session_id: 'ctm-lead-2', parent_resolution: 'live' } } };
    assert.deepEqual(await S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo' }),
      psetup.nativeAnswer('claude', { ok: true, lane: 'native', model: 'inherit', source: 'default', effort: '' }));
    S.delegatePrefStore.putDelegatePref(S.brain.getDb(), { scope_key: 'default:codex', lane: 'inherit', model: '' });
    S.responsePlan = { 'GET /api/sessions/delegate/parent': { status: 200, body: { parent_ctm_session_id: '', parent_resolution: 'unresolved' } } };
    assert.deepEqual(await S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo', agent: 'codex' }),
      psetup.nativeAnswer('codex', { ok: true, lane: 'native', model: null, source: 'default', effort: '' }));
  });

  S.it('memda_delegate_implementation: the parent lookup failing (CTM unreachable for it) still reads the session row under the raw id', async () => {
    process.env.CTM_SESSION_ID = 'ctm-lead-3'; // Daemon env is NOT a lead identity anymore; kept to prove it never leaks.
    psetup.storeDelegatePref('session:ctm-lead-3', 'native', 'haiku');
    S.responsePlan = {}; // GET /api/sessions/delegate/parent -> 404 no_stub
    assert.deepEqual(await S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo', parent_agent_session_id: 'ctm-lead-3' }),
      psetup.nativeAnswer('claude', { ok: true, lane: 'native', model: 'haiku', source: 'session', effort: '' }));
  });

  S.it('memda_delegate_implementation: a routed session pick launches through the resolver and the result names lane and source', async () => {
    process.env.CTM_SESSION_ID = 'ctm-lead-4'; // Daemon env is NOT a lead identity anymore; kept to prove it never leaks.
    psetup.storeDelegatePref('session:ctm-lead-4', 'routed', 'glm-5.2', 'zai-default');
    S.responsePlan = {
      'GET /api/sessions/delegate/parent': { status: 200, body: { parent_ctm_session_id: 'ctm-lead-4', parent_resolution: 'live' } },
      'GET /api/models/providers': { status: 200, body: { providers: [
        { id: 'zai-default', name: 'Z.ai', type: 'zai', base_url: 'https://api.z.ai', enabled: true, upstream_apis: ['openai-chat'] },
      ] } },
      'GET /api/models/registry': { status: 200, body: { models: [
        { id: 'zai-default:glm-5.2', provider_id: 'zai-default', model_id: 'glm-5.2', display_name: 'GLM-5.2', enabled: 1 },
      ] } },
      'POST /api/sessions/delegate': { status: 201, body: { ctm_session_id: 'worker-s', agent_session_id: 'worker-s', report_path: '/tmp/worker-s.md', route: 'zai-default', model: 'glm-5.2', agent: 'claude' } },
    };
    const result = await S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo', parent_agent_session_id: 'ctm-lead-4' });
    assert.equal(result.lane, 'routed');
    assert.equal(result.source, 'session');
    // A launched worker is worker_started carrying the brief as its context boundary.
    assert.equal(result.execution_state, 'worker_started');
    assert.equal(result.context_transport, 'brief');
    const call = S.requestLog.find((r) => r.path === '/api/sessions/delegate' && r.method === 'POST');
    assert.equal(call.body.route, 'zai-default');
    assert.equal(call.body.model, 'glm-5.2');
  });
}

function delegatedWorkerCircuitAndPhraseTests() {
  S.it('memda_delegate_implementation: a stored session pick on a KV-open, not-due circuit is delegate_pref_unresolvable with cause route_unavailable and zero POSTs', async () => {
    const savedCircuits = S.brain.getKv(WP0_CIRCUIT_KEY);
    psetup.storeDelegatePref('session:ctm-lead-wp0', 'routed', 'glm-5.2', 'zai-default');
    S.responsePlan = {
      'GET /api/sessions/delegate/parent': { status: 200, body: { parent_ctm_session_id: 'ctm-lead-wp0', parent_resolution: 'live' } },
      'GET /api/models/providers': { status: 200, body: { providers: [
        { id: 'zai-default', name: 'Z.ai', type: 'zai', base_url: 'https://api.z.ai', enabled: true, upstream_apis: ['openai-chat'] },
      ] } },
      'GET /api/models/registry': { status: 200, body: { models: [
        { id: 'zai-default:glm-5.2', provider_id: 'zai-default', model_id: 'glm-5.2', display_name: 'GLM-5.2', enabled: 1 },
      ] } },
      'POST /api/sessions/delegate': { status: 201, body: { ctm_session_id: 'should-not-be-called' } },
    };
    try {
      // Row-keyed, not due for 10 minutes -- the delegation must be refused.
      S.brain.setKv(WP0_CIRCUIT_KEY, JSON.stringify({ 'zai-default:glm-5.2': S.wp0CircuitEntry(new Date(Date.now() + 10 * 60_000).toISOString()) }));
      await assert.rejects(
        () => S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo', parent_agent_session_id: 'ctm-lead-wp0' }),
        (err) => {
          const body = JSON.parse(err.message);
          assert.equal(body.error, 'delegate_pref_unresolvable');
          assert.equal(body.source, 'session');
          assert.equal(body.cause, 'route_unavailable');
          assert.equal(body.excluded[0].registry_id, 'zai-default');
          assert.equal(body.excluded[0].reason, 'circuit_open');
          assert.ok(body.excluded[0].retry_after_ms > 0 && body.excluded[0].retry_after_ms <= 10 * 60_000, JSON.stringify(body.excluded[0]));
          assert.match(body.detail, /stored session delegate route "zai-default" has an open circuit \(retry in /);
          return true;
        },
      );
      assert.equal(S.requestLog.some((r) => r.path === '/api/sessions/delegate' && r.method === 'POST'), false, 'an open, not-due circuit must never reach CTM');
    } finally {
      S.brain.setKv(WP0_CIRCUIT_KEY, savedCircuits || '{}');
    }
  });

  S.it('memda_delegate_implementation: a DUE probe passes the gate and the handler reserves the probe exactly once before POSTing', async () => {
    const savedCircuits = S.brain.getKv(WP0_CIRCUIT_KEY);
    const phs = require('../../../llm/provider-health-state');
    const calls = [];
    const originalReserve = phs.reserveProviderModelCircuitProbe;
    phs.reserveProviderModelCircuitProbe = (route, model, opts) => { calls.push({ route, model, hasBrain: Boolean(opts && opts.brain) }); return null; };
    psetup.storeDelegatePref('session:ctm-lead-wp0b', 'routed', 'glm-5.2', 'zai-default');
    S.responsePlan = {
      'GET /api/sessions/delegate/parent': { status: 200, body: { parent_ctm_session_id: 'ctm-lead-wp0b', parent_resolution: 'live' } },
      'GET /api/models/providers': { status: 200, body: { providers: [
        { id: 'zai-default', name: 'Z.ai', type: 'zai', base_url: 'https://api.z.ai', enabled: true, upstream_apis: ['openai-chat'] },
      ] } },
      'GET /api/models/registry': { status: 200, body: { models: [
        { id: 'zai-default:glm-5.2', provider_id: 'zai-default', model_id: 'glm-5.2', display_name: 'GLM-5.2', enabled: 1 },
      ] } },
      'POST /api/sessions/delegate': { status: 201, body: { ctm_session_id: 'worker-wp0b', agent_session_id: 'worker-wp0b', report_path: '/tmp/worker-wp0b.md', route: 'zai-default', model: 'glm-5.2', agent: 'claude' } },
    };
    try {
      // Row-keyed, DUE (next_probe_at 2 minutes in the past) -- the delegation is the half-open trial.
      S.brain.setKv(WP0_CIRCUIT_KEY, JSON.stringify({ 'zai-default:glm-5.2': S.wp0CircuitEntry(new Date(Date.now() - 2 * 60_000).toISOString()) }));
      const result = await S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo', parent_agent_session_id: 'ctm-lead-wp0b' });
      assert.equal(result.lane, 'routed');
      assert.equal(result.source, 'session');
      assert.equal('probe_due' in result, false, 'probe_due is consumed by the handler, never forwarded to the lead');
      const call = S.requestLog.find((r) => r.path === '/api/sessions/delegate' && r.method === 'POST');
      assert.equal(call.body.route, 'zai-default');
      assert.equal('probe_due' in call.body, false, 'the delegate POST body is an explicit field list -- probe_due never rides it');
      assert.deepEqual(calls, [{ route: 'zai-default', model: 'glm-5.2', hasBrain: true }], 'exactly ONE reservation with (route, model, {brain}), before the POST');
      assert.ok(S.requestLog.indexOf(call) >= 0, 'the POST happened');
    } finally {
      phs.reserveProviderModelCircuitProbe = originalReserve;
      S.brain.setKv(WP0_CIRCUIT_KEY, savedCircuits || '{}');
    }
  });

  S.it('memda_delegate_implementation: a stored routed pick that no longer resolves is delegate_pref_unresolvable with its rung, zero POSTs, no fallback', async () => {
    psetup.useBuiltInRoutedDefault();
    psetup.storeDelegatePref('default:claude', 'routed', 'glm-9.9', 'zai-default');
    S.responsePlan = {
      'GET /api/models/providers': { status: 200, body: { providers: [
        { id: 'zai-default', name: 'Z.ai', type: 'zai', base_url: 'https://api.z.ai', enabled: true, upstream_apis: ['openai-chat'] },
      ] } },
      'GET /api/models/registry': { status: 200, body: { models: [
        { id: 'zai-default:glm-5.2', provider_id: 'zai-default', model_id: 'glm-5.2', display_name: 'GLM-5.2', enabled: 1 },
      ] } },
      'POST /api/sessions/delegate': { status: 201, body: { ctm_session_id: 'should-not-be-called' } },
    };
    await assert.rejects(
      () => S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo' }),
      (err) => {
        const body = JSON.parse(err.message);
        assert.equal(body.error, 'delegate_pref_unresolvable');
        assert.equal(body.source, 'default');
        assert.equal(body.cause, 'model_unknown');
        return true;
      },
    );
    assert.equal(S.requestLog.some((r) => r.method === 'POST'), false);
  });

  S.it('memda_delegate_implementation: a model named in the call outranks a stored session pick and skips the parent lookup', async () => {
    process.env.CTM_SESSION_ID = 'ctm-lead-5';
    psetup.storeDelegatePref('session:ctm-lead-5', 'native', 'opus');
    S.responsePlan = {
      ...psetup.baseRoutesPlan(),
      'POST /api/sessions/delegate': { status: 201, body: { ctm_session_id: 'worker-x', agent_session_id: 'worker-x', report_path: '/tmp/x.md', route: 'anthropic-oauth', model: 'claude-sonnet-5', agent: 'claude' } },
    };
    const result = await S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo', model: 'claude-sonnet-5' });
    assert.equal(result.lane, 'routed');
    assert.equal(result.source, 'explicit');
    assert.equal(S.requestLog.some((r) => r.path === '/api/sessions/delegate/parent'), false);
  });

  S.it('memda_delegate_implementation: a codex whose stored default is the claude-only built-in route is default_route_not_servable and CTM receives no delegate request', async () => {
    psetup.useBuiltInRoutedDefault('codex');
    S.responsePlan = {
      'GET /api/models/providers': { status: 200, body: { providers: [
        { id: 'zai-default', name: 'Z.ai', type: 'zai', base_url: 'https://api.z.ai', enabled: true, upstream_apis: ['openai-chat'] },
      ] } },
      'GET /api/models/registry': { status: 200, body: { models: [
        { id: 'reg-zai-1', provider_id: 'zai-default', model_id: 'glm-5.2', display_name: 'GLM-5.2', enabled: 1 },
      ] } },
      'POST /api/sessions/delegate': { status: 201, body: { ctm_session_id: 'should-not-be-called' } },
    };
    await assert.rejects(
      () => S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo', agent: 'codex' }),
      (err) => {
        const body = JSON.parse(err.message);
        assert.equal(body.error, 'default_route_not_servable');
        assert.equal(body.agent, 'codex');
        assert.deepEqual(body.default, { route: 'anthropic-oauth', model: 'claude-sonnet-5', agents: ['claude'] });
        assert.deepEqual(body.eligible.map((e) => [e.route, e.model, e.models]), [['zai-default', '', ['glm-5.2']]]);
        return true;
      },
    );
    assert.equal(S.requestLog.find((r) => r.path === '/api/sessions/delegate'), undefined, 'CTM receives no delegate request');
  });

  S.it('memda_delegate_implementation: eligible[] orders keyed direct, keyed gateway, keyless from the provider rows presence flags', async () => {
    psetup.useBuiltInRoutedDefault('codex');
    const p = (id, extra) => ({ id, name: id, type: 'openai-compatible', enabled: true, upstream_apis: ['openai-chat'], ...extra });
    S.responsePlan = {
      'GET /api/models/providers': { status: 200, body: { providers: [
        p('a-keyless', { has_credential: false, connection_kind: 'direct' }),
        p('b-gateway', { has_credential: true, connection_kind: 'portkey' }),
        p('c-direct', { has_credential: true, connection_kind: 'direct' }),
      ] } },
      'GET /api/models/registry': { status: 200, body: { models: ['a-keyless', 'b-gateway', 'c-direct'].map((id, i) => (
        { id: `reg-${i}`, provider_id: id, model_id: `${id}-m`, display_name: id, enabled: 1 })) } },
    };
    await assert.rejects(
      () => S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo', agent: 'codex' }),
      (err) => {
        const body = JSON.parse(err.message);
        assert.deepEqual(body.eligible.map((e) => e.route), ['c-direct', 'b-gateway', 'a-keyless']);
        assert.deepEqual(body.eligible[0].models, ['c-direct-m']);
        assert.equal(body.eligible[0].model, '');
        return true;
      },
    );
  });

  S.it('memda_delegate_implementation: nothing given -- a routed default pref is used instead of the vendor default', async () => {
    psetup.storeDelegatePref('default:claude', 'routed', 'glm-5.2', 'zai-default');
    S.responsePlan = {
      'GET /api/models/providers': { status: 200, body: { providers: [
        { id: 'zai-default', name: 'Z.ai', type: 'zai', base_url: 'https://api.z.ai', enabled: true, upstream_apis: ['openai-chat'] },
      ] } },
      'GET /api/models/registry': { status: 200, body: { models: [
        { id: 'zai-default:glm-5.2', provider_id: 'zai-default', model_id: 'glm-5.2', display_name: 'GLM-5.2', enabled: 1 },
      ] } },
      'POST /api/sessions/delegate': { status: 201, body: {
        ctm_session_id: 'worker-1b', agent_session_id: 'worker-1b', report_path: '/tmp/worker-1b.md',
        route: 'zai-default', model: 'glm-5.2', agent: 'claude',
      } },
    };
    const result = await S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo' });
    assert.equal(result.lane, 'routed');
    assert.equal(result.source, 'default');
    assert.equal(result.execution_state, 'worker_started');
    assert.equal(result.context_transport, 'brief');
    const call = S.requestLog.find((r) => r.path === '/api/sessions/delegate' && r.method === 'POST');
    assert.equal(call.body.route, 'zai-default');
    assert.equal(call.body.model, 'glm-5.2');
    assert.ok(S.requestLog.some((r) => r.path === '/api/models/registry' && r.query.projection === 'worker'), 'listWorkerRoutes requests the lean worker projection');
  });

  S.it('memda_delegate_implementation: a spoken model phrase resolves via the family match', async () => {
    S.responsePlan = {
      'GET /api/models/providers': { status: 200, body: { providers: [
        { id: 'zai-default', name: 'Z.ai', type: 'zai', base_url: 'https://api.z.ai', enabled: true, upstream_apis: ['openai-chat'] },
      ] } },
      'GET /api/models/registry': { status: 200, body: { models: [
        { id: 'reg-zai-1', provider_id: 'zai-default', model_id: 'glm-5.2', display_name: 'GLM-5.2', enabled: 1 },
      ] } },
      'POST /api/sessions/delegate': { status: 201, body: {
        ctm_session_id: 'worker-1c', agent_session_id: 'worker-1c', report_path: '/tmp/worker-1c.md',
        route: 'zai-default', model: 'glm-5.2', agent: 'claude',
      } },
    };
    await S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo', model: 'glm 5.2' });
    const call = S.requestLog.find((r) => r.path === '/api/sessions/delegate');
    assert.equal(call.body.route, 'zai-default');
    assert.equal(call.body.model, 'glm-5.2');
  });

  // Delegation-time verify-and-correct pre-step.
  // These two exercise resolveDelegateArgs's REAL identity tier against the
  // real brain DB (identityCtx.identityRows is read straight off it, never
  // the mocked CTM HTTP plan) -- same pattern as the policyByMaker test
  // above. verifyPending's llmCaller is injected via
  // _setDelegateVerifyLlmCallerForTests, a test-only seam (mcp-server.js has
  // no other way to reach inside the delegate handler's own verify call);
  // it is NEVER a real network call (hard rule) and is always reset to null
  // in `finally` so it can't bleed into an unrelated test.
  S.it('memda_delegate_implementation: a chosen grammar row below 0.9 confidence runs verifyPending for exactly that row and sets identity_verified', async () => {
    const { rebuildIdentityMap } = require('../../../llm/model-identity');
    const { _setDelegateVerifyLlmCallerForTests } = require('../../../mcp-server');
    try {
      S.brain.upsertModelProvider({ id: 'i10-modal-eval', name: 'Modal Eval', type: 'modal', baseUrl: 'https://modal.test', enabled: true });
      S.brain.upsertModelRegistryEntry({ id: 'i10-modal-eval:glm-5.2', providerId: 'i10-modal-eval', modelId: 'glm-5.2', displayName: 'GLM eval', enabled: true });
      // A verdict naming the row's CURRENT identity is 'unchanged';
      // a second registry row makes zai/glm-5 an offered, different candidate.
      S.brain.upsertModelRegistryEntry({ id: 'i10-modal-eval:glm-5', providerId: 'i10-modal-eval', modelId: 'glm-5', displayName: 'GLM 5 eval', enabled: true });
      rebuildIdentityMap(S.brain);
      const before = S.brain.getDb().prepare('SELECT status, confidence FROM model_identity_map WHERE registry_id = ?').get('i10-modal-eval:glm-5.2');
      assert.equal(before.status, 'grammar');
      assert.ok(before.confidence < 0.9, 'fixture row must be low-confidence for this test to be meaningful');

      let calls = 0;
      _setDelegateVerifyLlmCallerForTests(async () => {
        calls += 1;
        return JSON.stringify({
          same_as: 'zai/glm-5',
          proposed: { maker: 'zai', family: 'glm', version: '5', tier: '', variant: '', revision: '' },
          confidence: 0.95,
          evidence: [{ kind: 'grammar_rule', ref: 'modal-freeform' }],
        });
      });

      S.responsePlan = {
        ...psetup.baseRoutesPlan(),
        'POST /api/sessions/delegate': { status: 201, body: {
          ctm_session_id: 'worker-i10a', agent_session_id: 'worker-i10a', report_path: '/tmp/worker-i10a.md',
          route: 'i10-modal-eval', model: 'glm-5.2', agent: 'claude',
        } },
      };

      const result = await S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo', model: 'glm 5.2' });
      assert.equal(calls, 2, 'exactly two swap-order completions for the one delegation-time verify');
      assert.equal(result.identity_verified, true);

      const after = S.brain.getDb().prepare('SELECT status FROM model_identity_map WHERE registry_id = ?').get('i10-modal-eval:glm-5.2');
      assert.equal(after.status, 'proposed', 'the delegation-time verify actually wrote the correction, not just observed it');
    } finally {
      _setDelegateVerifyLlmCallerForTests(null);
      S.brain.deleteModelRegistryEntry('i10-modal-eval:glm-5.2');
      S.brain.deleteModelRegistryEntry('i10-modal-eval:glm-5');
      S.brain.deleteModelProvider('i10-modal-eval');
      rebuildIdentityMap(S.brain);
    }
  });

  S.it('memda_delegate_implementation: a high-confidence grammar row never triggers the delegation-time verify', async () => {
    const { rebuildIdentityMap } = require('../../../llm/model-identity');
    const { _setDelegateVerifyLlmCallerForTests } = require('../../../mcp-server');
    try {
      S.brain.upsertModelProvider({ id: 'i10-zai-default', name: 'Z.ai', type: 'zai', baseUrl: 'https://api.z.ai', enabled: true });
      S.brain.upsertModelRegistryEntry({ id: 'i10-zai-default:glm-5.2', providerId: 'i10-zai-default', modelId: 'glm-5.2', displayName: 'GLM-5.2', enabled: true });
      rebuildIdentityMap(S.brain);
      const before = S.brain.getDb().prepare('SELECT status, confidence FROM model_identity_map WHERE registry_id = ?').get('i10-zai-default:glm-5.2');
      assert.equal(before.status, 'grammar');
      assert.ok(before.confidence >= 0.9, 'a clean canonical spelling is high-confidence by construction');

      _setDelegateVerifyLlmCallerForTests(async () => { throw new Error('must never be called -- confidence >= 0.9'); });

      S.responsePlan = {
        ...psetup.baseRoutesPlan(),
        'POST /api/sessions/delegate': { status: 201, body: {
          ctm_session_id: 'worker-i10b', agent_session_id: 'worker-i10b', report_path: '/tmp/worker-i10b.md',
          route: 'i10-zai-default', model: 'glm-5.2', agent: 'claude',
        } },
      };

      const result = await S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo', model: 'glm 5.2' });
      assert.equal(result.identity_verified, undefined, 'a high-confidence chosen row must never set identity_verified');
    } finally {
      _setDelegateVerifyLlmCallerForTests(null);
      S.brain.deleteModelRegistryEntry('i10-zai-default:glm-5.2');
      S.brain.deleteModelProvider('i10-zai-default');
      rebuildIdentityMap(S.brain);
    }
  });

  S.it('memda_delegate_implementation: an ambiguous phrase is rejected with candidates and posts ZERO delegate calls', async () => {
    S.responsePlan = {
      'GET /api/models/providers': { status: 200, body: { providers: [
        { id: 'zai-default', name: 'Z.ai', type: 'zai', base_url: 'https://api.z.ai', enabled: true, upstream_apis: ['openai-chat'] },
        { id: 'modal-default', name: 'Modal', type: 'openai-compatible', base_url: 'https://modal.test', enabled: true, upstream_apis: ['openai-chat'] },
      ] } },
      'GET /api/models/registry': { status: 200, body: { models: [
        { id: 'reg-zai-1', provider_id: 'zai-default', model_id: 'glm-4.7', display_name: 'GLM-4.7', enabled: 1 },
        { id: 'reg-zai-2', provider_id: 'zai-default', model_id: 'glm-5.2', display_name: 'GLM-5.2', enabled: 1 },
        { id: 'reg-modal-1', provider_id: 'modal-default', model_id: 'glm-5-2-fp8', display_name: 'GLM-5-2-FP8', enabled: 1 },
      ] } },
      'POST /api/sessions/delegate': { status: 201, body: { ctm_session_id: 'should-not-be-called' } },
    };
    await assert.rejects(
      () => S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo', model: 'glm' }),
      (err) => {
        const body = JSON.parse(err.message);
        assert.equal(body.error, 'model_ambiguous');
        assert.ok(Array.isArray(body.candidates) && body.candidates.length >= 2, 'candidates must be visible');
        return true;
      },
    );
    const call = S.requestLog.find((r) => r.path === '/api/sessions/delegate');
    assert.equal(call, undefined, 'zero POSTs to delegate on resolution failure');
  });

  S.it('memda_delegate_implementation: an exact model id passes through with no resolver call', async () => {
    S.responsePlan = {
      ...psetup.baseRoutesPlan(),
      'POST /api/sessions/delegate': { status: 201, body: {
        ctm_session_id: 'worker-1d', agent_session_id: 'worker-1d', report_path: '/tmp/worker-1d.md',
        route: 'anthropic-oauth', model: 'claude-sonnet-5', agent: 'claude',
      } },
    };
    await S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo', model: 'claude-sonnet-5' });
    const call = S.requestLog.find((r) => r.path === '/api/sessions/delegate');
    assert.equal(call.body.route, 'anthropic-oauth');
    assert.equal(call.body.model, 'claude-sonnet-5');
  });
}
exports.delegatedWorkerLeadLadderTests = delegatedWorkerLeadLadderTests;
exports.delegatedWorkerCircuitAndPhraseTests = delegatedWorkerCircuitAndPhraseTests;

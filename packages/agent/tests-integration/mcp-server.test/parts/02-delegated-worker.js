const S = require('../state');
const psetup = require('./01-setup');
const assert = require('node:assert/strict');



function delegatedWorkerDelegateCoreTests() {
  S.it('memda_delegate_implementation: nothing given and nothing stored -- the vendor default answers natively: no route listing, no CTM POST', async () => {
    S.responsePlan = { ...psetup.baseRoutesPlan(), 'POST /api/sessions/delegate': { status: 201, body: { ctm_session_id: 'should-not-be-called' } } };
    const claude = await S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo' });
    assert.deepEqual(claude, psetup.nativeAnswer('claude', { ok: true, lane: 'native', model: 'sonnet', source: 'vendor', effort: '' }));
    const codex = await S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo', agent: 'codex' });
    assert.deepEqual(codex, psetup.nativeAnswer('codex', { ok: true, lane: 'native', model: 'gpt-5.6-terra', source: 'vendor', effort: '' }));
    assert.equal(S.requestLog.some((r) => r.path === '/api/sessions/delegate' && r.method === 'POST'), false, 'a native answer posts nothing to CTM');
    assert.equal(S.requestLog.some((r) => r.path.startsWith('/api/models/')), false, 'a native answer needs no route listing');
    // The tool's outputSchema must admit the native answer (a host validating structuredContent would reject it otherwise).
    const { DELEGATE_IMPLEMENTATION_OUTPUT_SCHEMA: schema } = require('../../../mcp-worker-schemas');
    for (const answer of [claude, codex]) {
      assert.ok(schema.anyOf.some((alt) => alt.required.every((key) => key in answer)), 'the native answer satisfies an outputSchema alternative');
      assert.ok(schema.properties.lane.enum.includes(answer.lane) && schema.properties.source.enum.includes(answer.source));
    }
  });

  // Correction (lead review): the native answer's shape is a pure builder owned beside the
  // output schema it must satisfy, not an inline constructor in the dispatcher. Exercised directly
  // here; the dispatch test below covers the same shape end to end.
  S.it('memda_delegate_implementation: buildNativeDelegateResult is the one native selection shape', () => {
    const { buildNativeDelegateResult, DELEGATE_IMPLEMENTATION_OUTPUT_SCHEMA: schema } = require('../../../mcp-worker-schemas');
    const codex = { agent: 'codex', harness: 'codex-cli', workerProfile: 'implementation' };
    assert.deepEqual(buildNativeDelegateResult({ model: 'gpt-5.6-terra', source: 'vendor' }, codex, undefined), {
      ok: true, lane: 'native', model: 'gpt-5.6-terra', source: 'vendor', effort: '',
      execution_state: 'resolved_native', context_transport: 'brief',
      agent: 'codex', harness: 'codex-cli', worker_profile: 'implementation',
      native_launch_constraints: { state: 'unknown' },
    });
    // A known lead-side launch descriptor rides along verbatim (already sanitized), and
    // anything the builder is handed that is not one reads as unknown -- never a guessed pin.
    const known = { state: 'known', agent: 'codex', kind: 'native', model: 'model-a', effort: 'high' };
    assert.deepEqual(buildNativeDelegateResult({ model: 'model-a', source: 'session' }, codex, undefined, known).native_launch_constraints, known);
    for (const junk of [undefined, null, { state: 'known' }, 'known', 7]) {
      assert.deepEqual(buildNativeDelegateResult({ model: 'model-a', source: 'session' }, codex, undefined, junk).native_launch_constraints,
        { state: 'unknown' }, JSON.stringify(junk));
    }
    // An explicit effort wins; the resolving rung's stored effort is the fallback; neither is invented.
    assert.equal(buildNativeDelegateResult({ model: 'opus', source: 'session', effort: 'high' }, codex, 'low').effort, 'low');
    assert.equal(buildNativeDelegateResult({ model: 'opus', source: 'session', effort: 'high' }, codex, undefined).effort, 'high');
    // A null model (Codex "inherit") stays null -- the lead omits its own spawn override.
    const inherited = buildNativeDelegateResult({ model: null, source: 'default' }, codex, undefined);
    assert.equal(inherited.model, null);
    assert.equal(inherited.effort, '');
    // A selection carries no worker/report identity, and satisfies the native schema variant
    // (including its ok:true / lane / execution_state / context_transport constants).
    for (const key of ['ctm_session_id', 'report_path', 'route']) {
      assert.equal(key in inherited, false, `a native selection must not invent ${key}`);
    }
    const variant = schema.anyOf.find((alt) => alt.required.every((key) => key in inherited)
      && Object.entries(alt.properties).every(([key, rule]) => rule.const === undefined || inherited[key] === rule.const));
    assert.equal(variant && variant.properties.execution_state.const, 'resolved_native');
  });

  // The two execution states are discriminated end to end through
  // the REAL dispatcher -- a native answer launches nothing (zero delegate POSTs, no route
  // listing, no invented worker/report identity), a routed answer starts a worker with exactly
  // the payload CTM is asked to run, and both validate against the tool's own output schema.
  S.it('memda_delegate_implementation: native is resolved_native with zero POSTs; routed is worker_started with the exact payload', async () => {
    const { DELEGATE_IMPLEMENTATION_OUTPUT_SCHEMA: schema } = require('../../../mcp-worker-schemas');
    // A minimal JSON-Schema check of just what this change adds: the variant's required keys are
    // present and every constant it pins matches (the real alternative-list dispatch).
    const variantFor = (answer) => schema.anyOf.find((variant) => (
      variant.required.every((key) => key in answer)
      && Object.entries(variant.properties).every(([key, rule]) => !(key in answer) || rule.const === undefined || answer[key] === rule.const)
    ));

    // --- native: a bare ask with nothing stored resolves to the vendor default and posts nothing.
    S.responsePlan = { ...psetup.baseRoutesPlan(), 'POST /api/sessions/delegate': { status: 201, body: { ctm_session_id: 'should-not-be-called' } } };
    const native = await S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo' });
    assert.equal(native.lane, 'native');
    assert.equal(native.execution_state, 'resolved_native');
    assert.equal(native.context_transport, 'brief');
    assert.equal(native.source, 'vendor');
    assert.equal(native.model, 'sonnet');
    assert.equal(native.effort, '');
    assert.equal(native.agent, 'claude');
    assert.equal(native.harness, 'claude-code');
    assert.equal(native.worker_profile, 'implementation');
    assert.equal('ctm_session_id' in native, false, 'a selection invents no worker identity');
    assert.equal('report_path' in native, false, 'a selection invents no report path');
    assert.equal('route' in native, false, 'a selection names no route it did not launch');
    assert.equal(variantFor(native)?.properties.lane.const, 'native',
      'the native answer satisfies the native output variant');
    assert.equal(S.requestLog.some((r) => r.method === 'POST'), false, 'a native answer posts nothing to CTM');
    assert.equal(S.requestLog.some((r) => r.path.startsWith('/api/models/')), false, 'a native answer needs no route listing');

    // --- routed: an explicit route/model pair runs the worker the caller named, verbatim.
    S.requestLog = [];
    S.responsePlan = {
      'GET /api/models/providers': { status: 200, body: { providers: [
        { id: 'box-a-flash', name: 'Box A', type: 'openai-compatible-chat', base_url: 'https://box-a.test/v1', enabled: true },
      ] } },
      'GET /api/models/registry': { status: 200, body: { models: [
        { id: 'reg-box-a-1', provider_id: 'box-a-flash', model_id: 'qwen3.8-flash-next', display_name: 'Qwen3.8 Flash Next', enabled: 1 },
      ] } },
      'POST /api/sessions/delegate': { status: 201, body: {
        ctm_session_id: 'worker-wp2', agent_session_id: 'worker-wp2', report_path: '/tmp/worker-wp2.md',
        route: 'box-a-flash', model: 'qwen3.8-flash-next', agent: 'claude',
        // Every field CTM's accepted response carries survives verbatim -- the two new
        // state fields are the ONLY thing this change adds to a launched result.
        original_brief_sha256: 'o'.repeat(64), rendered_brief_sha256: 'r'.repeat(64),
        rendered_brief_path: '/tmp/worker-wp2.brief.md',
        execution_profile: { profile: 'implementation', provider: 'box-a-flash' },
      } },
    };
    const routed = await S.executeTool('memda_delegate_implementation', {
      brief_path: '/repo/brief.md', cwd: '/repo', route: 'box-a-flash', model: 'qwen3.8-flash-next',
      agent: 'claude', worker_profile: 'legacy', effort: 'high', title: 'wp2',
    });
    const picked = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));
    assert.deepEqual(picked(routed, ['lane', 'execution_state', 'context_transport', 'source', 'route', 'model', 'ctm_session_id', 'agent_session_id',
      'report_path', 'agent', 'harness', 'worker_profile', 'original_brief_sha256', 'rendered_brief_sha256', 'rendered_brief_path', 'execution_profile']), {
      lane: 'routed', execution_state: 'worker_started', context_transport: 'brief', source: 'explicit', route: 'box-a-flash', model: 'qwen3.8-flash-next',
      ctm_session_id: 'worker-wp2', agent_session_id: 'worker-wp2', report_path: '/tmp/worker-wp2.md', agent: 'claude', harness: 'claude-code', worker_profile: 'legacy',
      original_brief_sha256: 'o'.repeat(64), rendered_brief_sha256: 'r'.repeat(64), rendered_brief_path: '/tmp/worker-wp2.brief.md',
      execution_profile: { profile: 'implementation', provider: 'box-a-flash' },
    });
    // A process start is never dressed up as task completion.
    for (const key of ['ok', 'accepted', 'completed', 'task_complete']) assert.equal(key in routed, false, `a launch must not claim ${key}`);
    assert.equal(variantFor(routed)?.properties.lane.const, 'routed', 'the routed answer satisfies the routed output variant');

    const posts = S.requestLog.filter((r) => r.path === '/api/sessions/delegate' && r.method === 'POST');
    assert.equal(posts.length, 1);
    assert.deepEqual(posts[0].body, {
      brief_path: '/repo/brief.md',
      cwd: '/repo',
      route: 'box-a-flash',
      model: 'qwen3.8-flash-next',
      agent: 'claude',
      harness: 'claude-code',
      worker_profile: 'legacy',
      parent_agent_session_id: '',
      title: 'wp2',
      effort: 'high',
      task: { class: 'implement', size: null, risk: null, files: [], summary: '' }, // the validated card (profile default)
      route_reason: '', route_source: 'explicit', // Override reason; route_source -> launch_json.routeDecision.source
      // An explicit call also hands CTM
      // the champion the fold produced (nothing stored here -> the claude vendor rung's native sonnet),
      // whether it is servable right now, and the owner's own words (absent here). A call that named no
      // route/model sends NONE of these -- see the champion-call assertion below.
      champion_route: '', champion_model: 'sonnet', champion_servable: true, owner_words: '',
    }, 'the routed payload is exactly the fields CTM is asked to run -- nothing invented');

    // ONE delegate_route_decisions row per launch, through the real brain-write seam, read back from the real brain.
    assert.deepEqual(routed.route_decision, { source: 'override', reason: 'override' }, 'the lead named the pair, so the record says override');
    assert.match(routed.chosen_reason, /^override/, 'chosen.reason starts with its source');
    const decisions = S.brain.getDb().prepare('SELECT * FROM delegate_route_decisions WHERE worker_id = ?').all('worker-wp2');
    assert.equal(decisions.length, 1, 'one launch, one decisions row');
    assert.deepEqual({ ...picked(decisions[0], ['source', 'reason', 'chosen_route', 'chosen_model', 'task_class', 'harness']), inputs: JSON.parse(decisions[0].inputs_json) },
      { source: 'override', reason: 'override', chosen_route: 'box-a-flash', chosen_model: 'qwen3.8-flash-next', task_class: 'implement', harness: 'claude-code', inputs: { candidates: [] } },
      'no stored stats for this pair yet -- candidates [], never null');
  });

  //   * CTM's 409 `override_unbased` reaches the lead as a tool error carrying CTM's own code,
  //     message and champion -- never a bare `code: detail` string (mirrors briefRefusalError).
  //   * The four extra fields ride the EXPLICIT path only: a champion (folded-pick) launch sends
  //     none of them, so an unchanged call stays byte-identical on the wire.
  S.it('memda_delegate_implementation: an override 409 surfaces as a typed tool error, and the extra fields ride explicit calls only', async () => {
    // --- explicit override: CTM refuses with 409 override_unbased and the champion it holds.
    const champion = { route: 'example-gateway', model: 'example-model-9' };
    S.responsePlan = {
      'GET /api/models/providers': { status: 200, body: { providers: [
        { id: 'anthropic-oauth', name: 'Anthropic', type: 'anthropic', base_url: 'https://api.anthropic.com', enabled: true },
      ] } },
      'GET /api/models/registry': { status: 200, body: { models: [
        { id: 'anthropic-oauth:claude-sonnet-5', provider_id: 'anthropic-oauth', model_id: 'claude-sonnet-5', display_name: 'Claude Sonnet 5', enabled: 1 },
      ] } },
      'POST /api/sessions/delegate': { status: 409, body: {
        error: 'override_unbased',
        message: `A model/route that differs from the stored pick needs the owner's exact words (owner_words) or an owner ruling naming it, or an unservable pick (example-gateway:example-model-9).`,
        champion,
      } },
    };
    const error = await S.executeTool('memda_delegate_implementation', {
      brief_path: '/repo/brief.md', cwd: '/repo', route: 'anthropic-oauth', model: 'claude-sonnet-5', agent: 'claude',
    }).then(() => { throw new Error('expected a typed override_unbased refusal'); }, (err) => err);
    assert.equal(error.code, 'override_unbased', 'CTM\'s code travels verbatim');
    assert.deepEqual(JSON.parse(error.message), {
      error: 'override_unbased',
      message: `A model/route that differs from the stored pick needs the owner's exact words (owner_words) or an owner ruling naming it, or an unservable pick (example-gateway:example-model-9).`,
      champion,
    }, 'the tool error parses to code + message + champion');

    // --- a champion launch (the folded stored pick, nothing named): none of the extra fields ride.
    S.requestLog = [];
    psetup.storeDelegatePref('default:claude', 'routed', 'glm-5.2', 'zai-default');
    S.responsePlan = {
      'GET /api/models/providers': { status: 200, body: { providers: [
        { id: 'zai-default', name: 'Z.ai', type: 'zai', base_url: 'https://api.z.ai', enabled: true, upstream_apis: ['openai-chat'] },
      ] } },
      'GET /api/models/registry': { status: 200, body: { models: [
        { id: 'zai-default:glm-5.2', provider_id: 'zai-default', model_id: 'glm-5.2', display_name: 'GLM-5.2', enabled: 1 },
      ] } },
      'POST /api/sessions/delegate': { status: 201, body: {
        ctm_session_id: 'worker-champ', agent_session_id: 'worker-champ', report_path: '/tmp/worker-champ.md',
        route: 'zai-default', model: 'glm-5.2', agent: 'claude',
      } },
    };
    const launched = await S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo', agent: 'claude' });
    assert.equal(launched.lane, 'routed');
    const posted = S.requestLog.find((r) => r.path === '/api/sessions/delegate' && r.method === 'POST');
    assert.equal(posted.body.route, 'zai-default');
    assert.equal(posted.body.model, 'glm-5.2');
    for (const key of ['champion_route', 'champion_model', 'champion_servable', 'owner_words']) {
      assert.equal(key in posted.body, false, `a champion launch sends no ${key}`);
    }
  });

  // The third worker profile, `review`,
  // rides the REAL dispatcher verbatim -- Memda normalizes it, never renames or drops it, so CTM
  // sees the exact profile the caller named.
  S.it('memda_delegate_implementation: a review worker profile is forwarded to CTM verbatim', async () => {
    S.requestLog = [];
    S.responsePlan = {
      'GET /api/models/providers': { status: 200, body: { providers: [
        { id: 'box-a-flash', name: 'Box A', type: 'openai-compatible-chat', base_url: 'https://box-a.test/v1', enabled: true },
      ] } },
      'GET /api/models/registry': { status: 200, body: { models: [
        { id: 'reg-box-a-1', provider_id: 'box-a-flash', model_id: 'qwen3.8-flash-next', display_name: 'Qwen3.8 Flash Next', enabled: 1 },
      ] } },
      'POST /api/sessions/delegate': { status: 201, body: {
        ctm_session_id: 'worker-review', agent_session_id: 'worker-review', report_path: '/tmp/worker-review.md',
        route: 'box-a-flash', model: 'qwen3.8-flash-next', agent: 'claude',
      } },
    };
    const routed = await S.executeTool('memda_delegate_implementation', {
      brief_path: '/repo/brief.md', cwd: '/repo', route: 'box-a-flash', model: 'qwen3.8-flash-next',
      agent: 'claude', worker_profile: 'review',
    });
    assert.equal(routed.lane, 'routed');
    assert.equal(routed.worker_profile, 'review');
    const posts = S.requestLog.filter((r) => r.path === '/api/sessions/delegate' && r.method === 'POST');
    assert.equal(posts.length, 1);
    assert.equal(posts[0].body.worker_profile, 'review', 'the review profile is forwarded to CTM unchanged');
  });

  S.it('memda_delegate_implementation: a native session pick, found through the parent lookup, is returned without a CTM POST', async () => {
    // The daemon no longer reads its own env for the lead
    // identity -- the stdio proxy supplies it as an explicit argument. Daemon-env
    // junk below proves it never leaks into the lookup.
    process.env.CODEX_THREAD_ID = 'daemon-owned-thread';
    process.env.CTM_SESSION_ID = 'stale-ctm-session';
    psetup.storeDelegatePref('session:ctm-lead-1', 'native', 'opus');
    psetup.storeDelegatePref('default:codex', 'native', 'default-codex-model');
    S.responsePlan = {
      'GET /api/sessions/delegate/parent': { status: 200, body: { parent_ctm_session_id: 'ctm-lead-1', parent_resolution: 'owner' } },
      'POST /api/sessions/delegate': { status: 201, body: { ctm_session_id: 'should-not-be-called' } },
    };
    const result = await S.executeTool('memda_delegate_implementation', { brief_path: '/repo/brief.md', cwd: '/repo', agent: 'codex', parent_agent_session_id: 'codex-thread-77' });
    assert.deepEqual(result, psetup.nativeAnswer('codex', { ok: true, lane: 'native', model: 'opus', source: 'session', effort: '' }));
    const lookup = S.requestLog.find((r) => r.path === '/api/sessions/delegate/parent');
    assert.equal(lookup.query.agent_session_id, 'codex-thread-77', 'the supplied caller identity is the lead identity, never the daemon env');
    assert.equal(S.requestLog.some((r) => r.method === 'POST'), false);
  });

  S.it('memda_delegate_implementation: a stored pick effort is answered; an explicit effort wins; a routed max is effort_invalid', async () => {
    process.env.CTM_SESSION_ID = 'ctm-lead-eff'; // Daemon env is NOT a lead identity anymore; kept to prove it never leaks.
    S.delegatePrefStore.putDelegatePref(S.brain.getDb(), { scope_key: 'session:ctm-lead-eff', lane: 'native', model: 'opus', effort: 'high' });
    S.responsePlan = { 'GET /api/sessions/delegate/parent': { status: 200, body: { parent_ctm_session_id: 'ctm-lead-eff', parent_resolution: 'live' } } };
    const leadEff = { brief_path: '/repo/brief.md', cwd: '/repo', parent_agent_session_id: 'ctm-lead-eff' };
    assert.deepEqual(await S.executeTool('memda_delegate_implementation', leadEff),
      psetup.nativeAnswer('claude', { ok: true, lane: 'native', model: 'opus', source: 'session', effort: 'high' }));
    assert.deepEqual(await S.executeTool('memda_delegate_implementation', { ...leadEff, effort: 'low' }),
      psetup.nativeAnswer('claude', { ok: true, lane: 'native', model: 'opus', source: 'session', effort: 'low' }));
    S.delegatePrefStore.putDelegatePref(S.brain.getDb(), { scope_key: 'session:ctm-lead-eff', lane: 'routed', model: 'glm-5.2', route_id: 'zai-default' });
    S.responsePlan = {
      'GET /api/sessions/delegate/parent': { status: 200, body: { parent_ctm_session_id: 'ctm-lead-eff', parent_resolution: 'live' } },
      'GET /api/models/providers': { status: 200, body: { providers: [
        { id: 'zai-default', name: 'Z.ai', type: 'zai', base_url: 'https://api.z.ai', enabled: true, upstream_apis: ['openai-chat'] },
      ] } },
      'GET /api/models/registry': { status: 200, body: { models: [
        { id: 'zai-default:glm-5.2', provider_id: 'zai-default', model_id: 'glm-5.2', display_name: 'GLM-5.2', enabled: 1 },
      ] } },
      'POST /api/sessions/delegate': { status: 201, body: { ctm_session_id: 'worker-e', agent_session_id: 'worker-e', report_path: '/tmp/worker-e.md', route: 'zai-default', model: 'glm-5.2', agent: 'claude' } },
    };
    await assert.rejects(() => S.executeTool('memda_delegate_implementation', { ...leadEff, effort: 'max' }), (err) => err.code === 'effort_invalid');
    assert.equal(S.requestLog.some((r) => r.method === 'POST'), false);
    await S.executeTool('memda_delegate_implementation', { ...leadEff, effort: 'xhigh' });
    assert.equal(S.requestLog.find((r) => r.method === 'POST').body.effort, 'xhigh');
  });

  // A lead's
  // native subagent configuration is pinned at its OWN launch (Codex role files, Claude
  // SUBAGENT_MODEL[_FORCE]), so a saved pick changed afterwards can resolve to a model the running
  // process silently overrides. The parent lookup now carries the applied launch metadata, and the
  // native answer is refused (never silently substituted, never a worker POST) when they conflict.
  // Routed delegation is an independent process and is unaffected by any of it.
  S.describe('memda_delegate_implementation: known native launch constraints', () => {
    // What a session object really carries beyond the pick (env, argv, tokens, paths): the
    // descriptor handed back to the lead must contain none of it.
    const LAUNCH_SENTINELS = ['sk-lead-secret-sentinel', 'ctmw_lead_token_sentinel', '/Users/example-lead/.codex/auth.json', '--sandbox-argv-sentinel'];
    const LEAD = 'ctm-lead-3b';
    const leadArgs = { brief_path: '/repo/brief.md', cwd: '/repo', parent_agent_session_id: LEAD };

    function plan({ launch, body } = {}) {
      S.responsePlan = {
        'GET /api/sessions/delegate/parent': { status: 200, body: {
          parent_ctm_session_id: LEAD, parent_resolution: 'live',
          ...(launch === undefined ? {} : { native_subagent_launch: launch }),
        } },
        'POST /api/sessions/delegate': { status: 201, body: body || { ctm_session_id: 'should-not-be-called' } },
      };
    }

    function knownLaunch(agent, kind, model, effort) {
      return { state: 'known', agent, kind, model, effort };
    }

    async function refusalOf(args) {
      const error = await S.executeTool('memda_delegate_implementation', args).then(
        () => { throw new Error('expected a typed native refusal'); },
        (err) => err,
      );
      assert.equal(S.requestLog.some((r) => r.method === 'POST'), false, 'a native refusal posts no worker');
      return { error, body: JSON.parse(error.message) };
    }

    S.it('the tool declares the sanitized descriptor in its output schema and describes the refusal paths', () => {
      const tool = S.MCP_TOOLS.find((item) => item.name === 'memda_delegate_implementation');
      const { DELEGATE_IMPLEMENTATION_OUTPUT_SCHEMA: schema } = require('../../../mcp-worker-schemas');
      assert.equal(schema.properties.native_launch_constraints, tool.outputSchema.properties.native_launch_constraints);
      const descriptor = tool.outputSchema.properties.native_launch_constraints;
      assert.equal(descriptor.type, 'object');
      assert.deepEqual(descriptor.required, ['state']);
      assert.equal(descriptor.additionalProperties, false, 'the descriptor is closed to exactly its declared keys');
      assert.deepEqual(Object.keys(descriptor.properties), ['state', 'agent', 'kind', 'model', 'effort']);
      assert.deepEqual(descriptor.properties.state.enum, ['known', 'unknown']);
      assert.deepEqual(descriptor.properties.agent.enum, ['codex', 'claude', 'opencode']);
      assert.deepEqual(descriptor.properties.kind.enum, ['native', 'routed', 'inherit']);
      assert.deepEqual(descriptor.properties.effort.type, ['string', 'null']);
      assert.match(descriptor.description, /applied pin evidence is unavailable/, 'the unknown pin is described truthfully');

      // The two DOCUMENTED shapes are enforced as nested alternatives, so a host rejects a payload
      // that mixes them. `known` carries all five fields; `unknown` carries only state plus an
      // optional recognized harness -- never a pin field.
      assert.equal(descriptor.anyOf.length, 2);
      const [knownShape, unknownShape] = descriptor.anyOf;
      assert.deepEqual(knownShape.required.slice().sort(), ['agent', 'effort', 'kind', 'model', 'state']);
      assert.deepEqual(Object.keys(knownShape.properties).sort(), ['agent', 'effort', 'kind', 'model', 'state']);
      assert.equal(knownShape.properties.state.const, 'known');
      assert.equal(knownShape.additionalProperties, false);
      assert.deepEqual(unknownShape.required, ['state']);
      assert.deepEqual(Object.keys(unknownShape.properties).sort(), ['agent', 'state']);
      assert.equal(unknownShape.properties.state.const, 'unknown');
      assert.deepEqual(unknownShape.properties.agent.enum, ['codex', 'claude', 'opencode']);
      assert.equal(unknownShape.additionalProperties, false);

      const [native, routed] = tool.outputSchema.anyOf;
      assert.ok(native.required.includes('native_launch_constraints'), 'a native answer always names its launch constraints');
      assert.equal(native.properties.execution_state.const, 'resolved_native');
      assert.equal(native.properties.lane.const, 'native');
      // The routed variant is untouched: an independent worker is not described by lead-side pins.
      assert.equal(routed.required.includes('native_launch_constraints'), false);
      assert.equal(routed.properties.execution_state.const, 'worker_started');

      // The public description teaches the conflict and the unchanged external alternative.
      for (const phrase of ['native_launch_constraints', 'native_selection_requires_relaunch', 'model_pinned',
        'effort_pinned', 'native_delegate_harness_mismatch']) {
        assert.match(tool.description, new RegExp(phrase), phrase);
      }
      assert.match(tool.description, /routed worker is unaffected by these lead-side pins/);
    });

    S.it('a matching known Codex pin resolves natively and reports the sanitized constraints, with no secret property exposed', async () => {
      process.env.CTM_SESSION_ID = LEAD; // never a lead identity -- kept to prove it never leaks
      S.delegatePrefStore.putDelegatePref(S.brain.getDb(), { scope_key: `session:${LEAD}`, lane: 'native', model: 'model-a', effort: 'high' });
      plan({ launch: {
        ...knownLaunch('codex', 'native', 'model-a', 'high'),
        // Junk a hostile/lossy CTM response could carry: whitelisted away, never echoed.
        env: { ANTHROPIC_API_KEY: LAUNCH_SENTINELS[0] }, argv: [LAUNCH_SENTINELS[3]],
        apiKey: LAUNCH_SENTINELS[1], configPath: LAUNCH_SENTINELS[2], source: 'session', origin: 'memda',
      } });
      const result = await S.executeTool('memda_delegate_implementation', { ...leadArgs, agent: 'codex', effort: 'high' });
      assert.deepEqual(result, psetup.nativeAnswer('codex', {
        ok: true, lane: 'native', model: 'model-a', source: 'session', effort: 'high',
        native_launch_constraints: knownLaunch('codex', 'native', 'model-a', 'high'),
      }));
      assert.deepEqual(Object.keys(result.native_launch_constraints), ['state', 'agent', 'kind', 'model', 'effort']);
      for (const sentinel of LAUNCH_SENTINELS) {
        assert.equal(JSON.stringify(result).includes(sentinel), false, sentinel);
      }
      assert.equal(S.requestLog.some((r) => r.method === 'POST'), false, 'a native answer launches nothing');
    });

    S.it('a saved native pick the running lead pins differently is native_selection_requires_relaunch (model_pinned), zero POSTs, no fallback', async () => {
      psetup.storeDelegatePref(`session:${LEAD}`, 'native', 'model-b');
      plan({ launch: knownLaunch('codex', 'native', 'model-a', null) });
      const { body } = await refusalOf({ ...leadArgs, agent: 'codex' });
      assert.deepEqual(body, {
        error: 'native_selection_requires_relaunch',
        requested_model: 'model-b',
        configured_model: 'model-a',
        reason: 'model_pinned',
        next_step: 'Relaunch the lead to apply its native pick, or explicitly choose a routed worker.',
      });
    });

    S.it('a known routed or inherit pin overrides a specific native model; an already-inheriting lead asked to inherit still resolves', async () => {
      psetup.storeDelegatePref(`session:${LEAD}`, 'native', 'opus');
      plan({ launch: knownLaunch('claude', 'routed', 'glm-5.2', null) });
      const routed = await refusalOf(leadArgs);
      assert.equal(routed.body.error, 'native_selection_requires_relaunch');
      assert.equal(routed.body.reason, 'model_pinned');
      assert.equal(routed.body.requested_model, 'opus');
      assert.equal(routed.body.configured_model, 'glm-5.2');

      // The same lead relaunched on its pick: the launch class now IS the request, so it resolves.
      psetup.storeDelegatePref(`session:${LEAD}`, 'inherit', '');
      plan({ launch: knownLaunch('claude', 'inherit', '', null) });
      assert.deepEqual(await S.executeTool('memda_delegate_implementation', leadArgs), psetup.nativeAnswer('claude', {
        ok: true, lane: 'native', model: 'inherit', source: 'session', effort: '',
        native_launch_constraints: knownLaunch('claude', 'inherit', '', null),
      }));
      // ...but a specific model under an inheriting launch still needs the relaunch.
      psetup.storeDelegatePref(`session:${LEAD}`, 'native', 'opus');
      assert.equal((await refusalOf(leadArgs)).body.reason, 'model_pinned');
    });

    // The Codex "same as the
    // lead" rung resolves {lane:'native', model:null}, and Codex applies its role file / a routed
    // alias AFTER the spawn model -- so omitting the call model does not remove the pin. The
    // ordinary delegation call is refused, never silently answered.
    S.it('a Codex session saved as inherit is refused model_pinned under a known pin (isError, zero POSTs, no fallback); unknown/no-model/already-inherit evidence still resolves', async () => {
      const { handleMcpMessage } = require('../../../mcp-server');
      psetup.storeDelegatePref(`session:${LEAD}`, 'inherit', '');
      plan({ launch: knownLaunch('codex', 'native', 'model-a', '') });
      const refused = await refusalOf({ ...leadArgs, agent: 'codex' });
      assert.deepEqual(refused.body, {
        error: 'native_selection_requires_relaunch',
        requested_model: 'inherit',
        configured_model: 'model-a',
        reason: 'model_pinned',
        next_step: 'Relaunch the lead to apply its native pick, or explicitly choose a routed worker.',
      });
      // Through the real MCP envelope the lead sees a typed isError, never a native answer.
      const envelope = await handleMcpMessage({
        jsonrpc: '2.0', id: 51, method: 'tools/call',
        params: { name: 'memda_delegate_implementation', arguments: { ...leadArgs, agent: 'codex' } },
      }, { transport: 'stdio' });
      assert.equal(envelope.response.result.isError, true);
      assert.equal('structuredContent' in envelope.response.result, false, 'a refusal is never a resolved native answer');
      assert.deepEqual(JSON.parse(envelope.response.result.content[0].text.replace(/^Error: /, '')), refused.body);
      assert.equal(S.requestLog.some((r) => r.method === 'POST'), false, 'a refused selection launches nothing');

      // A routed role alias is the same class of conflict, whatever its snapshot model records.
      for (const model of ['', 'glm-5.2']) {
        plan({ launch: knownLaunch('codex', 'routed', model, null) });
        const routed = await refusalOf({ ...leadArgs, agent: 'codex' });
        assert.equal(routed.body.reason, 'model_pinned', `routed pin model=${JSON.stringify(model)}`);
        assert.equal(routed.body.requested_model, 'inherit');
        assert.equal(routed.body.configured_model, model);
      }

      // No launch metadata, an unknown pin, an already-inheriting launch, or a native launch that
      // records no model all leave the same save as the native selection it is.
      for (const [launch, constraints] of [
        [undefined, { state: 'unknown' }],
        [{ state: 'unknown' }, { state: 'unknown' }],
        [{ state: 'unknown', agent: 'codex' }, { state: 'unknown', agent: 'codex' }],
        [knownLaunch('codex', 'inherit', '', null), knownLaunch('codex', 'inherit', '', null)],
        [knownLaunch('codex', 'native', '', null), knownLaunch('codex', 'native', '', null)],
      ]) {
        plan({ launch });
        assert.deepEqual(
          await S.executeTool('memda_delegate_implementation', { ...leadArgs, agent: 'codex' }),
          psetup.nativeAnswer('codex', { ok: true, lane: 'native', model: null, source: 'session', effort: '', native_launch_constraints: constraints }),
          JSON.stringify(launch),
        );
      }
      assert.equal(S.requestLog.some((r) => r.method === 'POST'), false, 'an inherit selection launches nothing');
    });

    S.it('a known NON-EMPTY Codex role effort refuses a different (or default) requested effort; an empty/null configured effort refuses nothing', async () => {
      // The saved pick names no effort, so the call names no per-call effort ('') either -- the
      // lead CLI's own inheritance/default would decide it. The role file's non-empty effort is
      // what conflicts.
      psetup.storeDelegatePref(`session:${LEAD}`, 'native', 'model-a');
      plan({ launch: knownLaunch('codex', 'native', 'model-a', 'high') });
      const { body } = await refusalOf({ ...leadArgs, agent: 'codex' });
      assert.deepEqual(body, {
        error: 'native_selection_requires_relaunch',
        requested_effort: '',
        configured_effort: 'high',
        reason: 'effort_pinned',
        next_step: 'Relaunch the lead to apply its native pick, or explicitly choose a routed worker.',
      });
      assert.equal((await refusalOf({ ...leadArgs, agent: 'codex', effort: 'low' })).body.reason, 'effort_pinned');
      // The matching effort is not a conflict: the native answer comes back instead of a refusal.
      const matched = await S.executeTool('memda_delegate_implementation', { ...leadArgs, agent: 'codex', effort: 'high' });
      assert.equal(matched.lane, 'native');
      assert.equal(matched.effort, 'high');
    });

    S.it('a matching Codex effort resolves; an empty configured role effort lets an explicit effort through; null stays unknown', async () => {
      S.delegatePrefStore.putDelegatePref(S.brain.getDb(), { scope_key: `session:${LEAD}`, lane: 'native', model: 'model-a', effort: 'high' });
      plan({ launch: knownLaunch('codex', 'native', 'model-a', 'high') });
      const matched = await S.executeTool('memda_delegate_implementation', { ...leadArgs, agent: 'codex' });
      assert.equal(matched.effort, 'high');
      assert.deepEqual(matched.native_launch_constraints, knownLaunch('codex', 'native', 'model-a', 'high'));
      // '' = a known "no role effort override" -- an explicit per-call effort still lands.
      plan({ launch: knownLaunch('codex', 'native', 'model-a', '') });
      assert.equal((await S.executeTool('memda_delegate_implementation', { ...leadArgs, agent: 'codex', effort: 'low' })).effort, 'low');
      // null = unknown: never claimed equal to, or different from, the requested effort.
      plan({ launch: knownLaunch('codex', 'native', 'model-a', null) });
      const unknownEffort = await S.executeTool('memda_delegate_implementation', { ...leadArgs, agent: 'codex', effort: 'low' });
      assert.equal(unknownEffort.effort, 'low');
      assert.equal(unknownEffort.native_launch_constraints.effort, null);
    });

    S.it('a Claude saved effort is never enforced, and a known cross-harness native request refuses as native_delegate_harness_mismatch', async () => {
      S.delegatePrefStore.putDelegatePref(S.brain.getDb(), { scope_key: `session:${LEAD}`, lane: 'native', model: 'opus', effort: 'low' });
      plan({ launch: knownLaunch('claude', 'native', 'opus', 'high') });
      const claude = await S.executeTool('memda_delegate_implementation', { ...leadArgs, effort: 'low' });
      assert.equal(claude.effort, 'low');
      assert.equal(claude.native_launch_constraints.effort, 'high', 'reported as metadata, never enforced for Claude');

      // A native helper runs on the lead's own harness: asking for the other one cannot be fixed
      // by a relaunch, so the remedy is an explicitly routed worker.
      psetup.storeDelegatePref(`session:${LEAD}`, 'native', 'opus');
      plan({ launch: knownLaunch('codex', 'native', 'opus', null) });
      const cross = await refusalOf({ ...leadArgs, agent: 'claude' });
      assert.equal(cross.body.error, 'native_delegate_harness_mismatch');
      assert.equal(cross.body.requested_agent, 'claude');
      assert.equal(cross.body.configured_agent, 'codex');
      assert.equal(cross.body.reason, 'harness_pinned');
      assert.match(cross.body.next_step, /native helper runs on the lead's own harness \(codex\)/);
      assert.match(cross.body.next_step, /explicitly routed worker/);
    });

    S.it('absence, an unresolved lead and an unreachable lookup all stay unknown -- unknown refuses nothing and is never a fake constraint', async () => {
      psetup.storeDelegatePref(`session:${LEAD}`, 'native', 'model-b');
      // (a) the lookup answered but carried no launch metadata (an older CTM).
      plan({ launch: undefined });
      assert.deepEqual((await S.executeTool('memda_delegate_implementation', { ...leadArgs, agent: 'codex' })).native_launch_constraints,
        { state: 'unknown' });
      // (b) the lead did not resolve at all -- the session row is not even read.
      S.responsePlan = { 'GET /api/sessions/delegate/parent': { status: 200, body: {
        parent_ctm_session_id: '', parent_resolution: 'unresolved',
        native_subagent_launch: knownLaunch('codex', 'native', 'model-a', 'high'),
      } } };
      const unresolved = await S.executeTool('memda_delegate_implementation', { ...leadArgs, agent: 'codex' });
      assert.equal(unresolved.source, 'vendor');
      assert.deepEqual(unresolved.native_launch_constraints, { state: 'unknown' });
      // (c) CTM unreachable for the lookup: the raw id still names the session row, but the
      // launch constraints stay unknown rather than being inferred from the saved pick.
      S.responsePlan = { 'POST /api/sessions/delegate': { status: 201, body: { ctm_session_id: 'should-not-be-called' } } };
      const warn = console.warn;
      console.warn = () => {};
      let failedLookup;
      try {
        failedLookup = await S.executeTool('memda_delegate_implementation', { ...leadArgs, agent: 'codex', effort: 'high' });
      } finally {
        console.warn = warn;
      }
      assert.equal(failedLookup.model, 'model-b');
      assert.deepEqual(failedLookup.native_launch_constraints, { state: 'unknown' });
      assert.equal(S.requestLog.some((r) => r.method === 'POST'), false);
    });

    S.it('a KNOWN lead harness with an UNKNOWN pin is still refused on a cross-harness native request; the same harness resolves with the pin honestly unknown', async () => {
      // The running lead is Codex (its pick is none/lost/unservable), so no pin is claimed -- but
      // the harness IS known, and a native helper cannot be the other CLI: the refusal is about the
      // harness (remedy: routed worker), and it claims nothing about the model.
      psetup.storeDelegatePref(`session:${LEAD}`, 'native', 'opus');
      for (const launch of [
        { state: 'unknown', agent: 'codex' },
        { state: 'known', agent: 'codex', kind: 'none', model: '', effort: null },
        { state: 'known', agent: 'codex', kind: 'unservable', model: '', effort: null, reason: 'codex_lead_not_on_proxy' },
      ]) {
        plan({ launch });
        const cross = await refusalOf({ ...leadArgs, agent: 'claude' });
        assert.equal(cross.body.error, 'native_delegate_harness_mismatch', JSON.stringify(launch));
        assert.equal(cross.body.requested_agent, 'claude');
        assert.equal(cross.body.configured_agent, 'codex');
        assert.equal(cross.body.reason, 'harness_pinned');
        assert.equal('requested_model' in cross.body, false, 'a harness refusal claims nothing about the pin');
        assert.equal('requested_effort' in cross.body, false);
        // The same harness resolves, keeping the unknown pin visible instead of inventing one.
        const same = await S.executeTool('memda_delegate_implementation', { ...leadArgs, agent: 'codex' });
        assert.deepEqual(same.native_launch_constraints, { state: 'unknown', agent: 'codex' }, JSON.stringify(launch));
        assert.equal(same.model, 'opus');
        assert.equal(S.requestLog.some((r) => r.method === 'POST'), false);
      }
      // An older CTM that reported no agent at all cannot refuse on harness: unknown passes.
      plan({ launch: undefined });
      const legacy = await S.executeTool('memda_delegate_implementation', { ...leadArgs, agent: 'claude' });
      assert.deepEqual(legacy.native_launch_constraints, { state: 'unknown' });
      assert.equal(legacy.lane, 'native');
    });

    S.it('routed delegation is independent of the parent\'s native constraints -- the worker still launches, from a folded routed pick and from an explicit route/model', async () => {
      const workerBody = { ctm_session_id: 'worker-3b', agent_session_id: 'worker-3b', report_path: '/tmp/worker-3b.md', route: 'zai-default', model: 'glm-5.2', agent: 'claude' };
      psetup.storeDelegatePref(`session:${LEAD}`, 'routed', 'glm-5.2', 'zai-default');
      plan({
        // A Codex lead pinning its own native model, asked for a Claude native helper -- the
        // native lane would refuse; the routed lane must not care.
        launch: knownLaunch('codex', 'native', 'model-a', 'high'),
        body: workerBody,
      });
      S.responsePlan['GET /api/models/providers'] = { status: 200, body: { providers: [
        { id: 'zai-default', name: 'Z.ai', type: 'zai', base_url: 'https://api.z.ai', enabled: true, upstream_apis: ['openai-chat'] },
      ] } };
      S.responsePlan['GET /api/models/registry'] = { status: 200, body: { models: [
        { id: 'zai-default:glm-5.2', provider_id: 'zai-default', model_id: 'glm-5.2', display_name: 'GLM-5.2', enabled: 1 },
      ] } };
      const folded = await S.executeTool('memda_delegate_implementation', leadArgs);
      assert.equal(folded.lane, 'routed');
      assert.equal(folded.execution_state, 'worker_started');
      assert.equal(folded.ctm_session_id, 'worker-3b');
      assert.equal('native_launch_constraints' in folded, false, 'the native descriptor belongs to a native answer only');
      const posted = S.requestLog.find((r) => r.path === '/api/sessions/delegate' && r.method === 'POST');
      assert.equal(posted.body.route, 'zai-default');
      assert.equal(posted.body.model, 'glm-5.2');

      // An explicit route/model outranks the stored pick, so the parent lookup is not even made.
      S.requestLog = [];
      S.responsePlan = {
        'GET /api/models/providers': { status: 200, body: { providers: [
          { id: 'box-a-flash', name: 'Box A', type: 'openai-compatible-chat', base_url: 'https://box-a.test/v1', enabled: true },
        ] } },
        'GET /api/models/registry': { status: 200, body: { models: [
          { id: 'reg-box-a-1', provider_id: 'box-a-flash', model_id: 'qwen3.8-flash-next', display_name: 'Qwen3.8 Flash Next', enabled: 1 },
        ] } },
        'POST /api/sessions/delegate': { status: 201, body: { ctm_session_id: 'worker-3b-x', agent_session_id: 'worker-3b-x', report_path: '/tmp/worker-3b-x.md', route: 'box-a-flash', model: 'qwen3.8-flash-next', agent: 'claude' } },
      };
      const explicit = await S.executeTool('memda_delegate_implementation', {
        ...leadArgs, route: 'box-a-flash', model: 'qwen3.8-flash-next',
      });
      assert.equal(explicit.lane, 'routed');
      assert.equal(explicit.source, 'explicit');
      assert.equal(explicit.ctm_session_id, 'worker-3b-x');
      assert.equal(S.requestLog.some((r) => r.path === '/api/sessions/delegate/parent'), false, 'an explicit pair needs no lead lookup');
      assert.equal(S.requestLog.filter((r) => r.method === 'POST').length, 1, 'exactly one worker was launched');
    });
  });
}
exports.delegatedWorkerDelegateCoreTests = delegatedWorkerDelegateCoreTests;

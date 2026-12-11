'use strict';
// @test-inputs: ../../../server/parts/32-resume-lifecycle.js
const S = require('../state');
const runLead = require('../parts/01-run-lead');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { registerNativeModelBackfillCases } = require('../../helpers/native-model-backfill-cases');


S.describe('lead route launch', () => {
  const { prepareLeadRoute, revokeLeadRouteForSession } = require('../../../lib/session-create/lead-route-launch');
  const { DelegateError } = require('../../../lib/session-create/proxy-route-readiness');
  const { _applyLeadRouteToSpawn } = require('../../../lib/session-create/provider-process');
  const { stripModelFlags, insertBeforeCodexResume, CODEX_VALUE_FLAGS } = require('../../../lib/launch-model-override');

  // Fake supervisor/readiness: no proxy, no network. Registrations mint a distinct token each call.
  function fakes({ resolveThrows = null, running = true, registerOk = true, metadataMissing = false } = {}) {
    const calls = { started: 0, registered: [], revoked: [], health: 0, push: 0, probe: 0 };
    let seq = 0;
    const supervisor = {
      DEFAULT_PORT: 3459,
      isRunning: () => running,
      start: () => { calls.started += 1; return { ok: true }; },
      registerLeadToken: async ({ ctmSessionId, aliases }) => {
        if (!registerOk) return { ok: false, reason: 'admin_rejected' };
        seq += 1;
        const token = 'ctml_' + String(seq).padStart(4, '0') + 'a'.repeat(28);
        calls.registered.push({ ctmSessionId, aliases, token });
        return { ok: true, token };
      },
      revokeLeadToken: async (token) => { calls.revoked.push(token); return { ok: true }; },
    };
    const profileLoader = async ({ deployment, harness }) => ({
      fingerprint: 'f'.repeat(64), factsRevision: deployment.factsRevision,
      catalogPath: harness === 'codex-cli' ? '/tmp/ctm-test-model-profile.json' : null,
      artifactBytes: 32, effectiveContext: 950000, autoCompactThreshold: 900000,
      historyKinds: ['text'], nativeCompact: 'unsupported', evidenceReceipt: 'test-profile',
      contextEnv: harness === 'claude-code' ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(deployment.contextTokens) } : {},
    });
    const readiness = {
      resolveRoute: async ({ route, model, agent }) => {
        if (resolveThrows) throw resolveThrows;
        const deployment = metadataMissing ? null : {
          version: 1, providerId: route, routeId: route, wireModelId: model, identityId: model,
          factsRevision: 'a'.repeat(64), protocol: agent === 'codex' ? 'openai-responses' : 'anthropic-messages',
          contextTokens: 1000000, inputTokens: null, maxOutputTokens: 65536, limitsSource: 'vendor',
          sourceKey: 'test-vendor', observedAt: '2026-10-13T00:00:00.000Z', inputModalities: ['text'],
          toolCalling: null, reasoningLevels: ['low', 'medium', 'xhigh'],
        };
        return { alias: route, model, agent, baseUrl: 'http://upstream.invalid', upstreamApis: ['anthropic-messages'], deployment, metadataUnavailable: metadataMissing };
      },
      waitForProxyHealth: async () => { calls.health += 1; return true; },
      pushRoutesIfNeeded: async () => { calls.push += 1; },
      probeUpstream: async () => { calls.probe += 1; },
      profileLoader,
    };
    return { supervisor, readiness, calls };
  }

  S.it('Claude: the env (base URL + context window) and --model replaces any existing model flag', async () => {
    const { supervisor, readiness, calls } = fakes();
    const lr = await prepareLeadRoute(
      { sessionId: 'ac1a', agent: 'claude', routeId: 'r1', model: 'deepseek-v4p1-flash', contextWindow: 1000000, plannedGeneration: 1 },
      { supervisor, readiness },
    );
    assert.equal(lr.ok, true);
    assert.equal(lr.token, calls.registered[0].token);
    assert.deepEqual(lr.env, {
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:3459/r/r1',
      ANTHROPIC_AUTH_TOKEN: lr.token,
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-v4p1-flash',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-v4p1-flash',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'deepseek-v4p1-flash',
      ANTHROPIC_DEFAULT_FABLE_MODEL: 'deepseek-v4p1-flash',
      CLAUDE_CODE_SUBAGENT_MODEL: 'deepseek-v4p1-flash',
      CLAUDE_CODE_ALWAYS_ENABLE_EFFORT: '1',
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1000000',
    });
    assert.deepEqual(lr.argsTransform(['--resume', 'x', '--model', 'opus']), ['--resume', 'x', '--model', 'deepseek-v4p1-flash']);
  });

  S.it('missing deployment metadata refuses before minting a token', async () => {
    const { supervisor, readiness, calls } = fakes({ metadataMissing: true });
    const lr = await prepareLeadRoute({ sessionId: 'ac1a-null', agent: 'claude', routeId: 'r1', model: 'm', plannedGeneration: 1 }, { supervisor, readiness });
    assert.equal(lr.reason, 'model_metadata_unavailable');
    assert.equal(calls.registered.length, 0);
  });

  S.it('missing process generation refuses before route resolution or token minting', async () => {
    const { supervisor, readiness, calls } = fakes();
    const lr = await prepareLeadRoute({ sessionId: 'wp2-no-generation', agent: 'claude', routeId: 'r1', model: 'm' }, { supervisor, readiness });
    assert.equal(lr.reason, 'lead_generation_unavailable');
    assert.equal(calls.registered.length, 0);
    assert.equal(calls.health + calls.push + calls.probe, 0);
  });

  S.it('Codex: provider -c block + exact catalog + -m before resume, no approval_policy, env CTM_LEAD_TOKEN', async () => {
    const { supervisor, readiness } = fakes();
    const lr = await prepareLeadRoute(
      { sessionId: 'ac1b', agent: 'codex', routeId: 'r1', model: 'deepseek-v4p1-flash', contextWindow: 1000000, plannedGeneration: 1 },
      { supervisor, readiness },
    );
    assert.equal(lr.ok, true);
    assert.deepEqual(lr.env, { CTM_LEAD_TOKEN: lr.token });
    const out = lr.argsTransform(['--yolo', 'resume', 'T1']);
    assert.equal(out[0], '--yolo');
    assert.equal(out[out.length - 2], 'resume');
    assert.equal(out[out.length - 1], 'T1');
    assert.ok(out.includes('model_provider="ctm-lead"'));
    assert.ok(out.includes('model_providers.ctm-lead.base_url="http://127.0.0.1:3459/r/r1/v1"'));
    assert.ok(out.includes('model_providers.ctm-lead.wire_api="responses"'));
    assert.ok(out.includes('model_providers.ctm-lead.env_key="CTM_LEAD_TOKEN"'));
    assert.ok(out.includes('model_providers.ctm-lead.requires_openai_auth=false'));
    assert.ok(out.includes('model_catalog_json="/tmp/ctm-test-model-profile.json"'));
    assert.equal(out.some((arg) => String(arg).includes('model_context_window=')), false);
    // -m precedes resume
    assert.ok(out.indexOf('-m') < out.indexOf('resume'));
    assert.ok(out.includes('deepseek-v4p1-flash'));
    assert.equal(out.some((a) => String(a).includes('approval_policy')), false);
    // no pre-existing -m survives: the model flag appears exactly once
    assert.equal(out.filter((a) => a === '-m').length, 1);
  });

  S.it('Codex with an existing -m/--model: the stale flag is stripped, exactly one -m remains', () => {
    const extra = ['-c', 'model_provider="ctm-lead"', '-m', 'new-model'];
    assert.deepEqual(
      insertBeforeCodexResume(['--yolo', '-m', 'old', 'resume', 'T1'], extra),
      ['--yolo', ...extra, 'resume', 'T1'],
    );
    assert.deepEqual(
      insertBeforeCodexResume(['--model=old', '--yolo', 'resume', 'T1'], extra),
      ['--yolo', ...extra, 'resume', 'T1'],
    );
    // no resume subcommand: extra lands at the end of the leading option block
    assert.deepEqual(
      insertBeforeCodexResume(['-c', 'x=1', '--cd', '/work', 'exec', 'go'], extra),
      ['-c', 'x=1', '--cd', '/work', ...extra, 'exec', 'go'],
    );
  });

  // -------------------------------------------------------------------------------------------
  // Regression (routed codex lane exited 2 in 0.2 s): `codexOptionBlockEnd` anchored its insert on
  // a value-flag table that omitted `--add-dir`, so the lead-route `-c`/`-m` block landed BETWEEN
  // `--add-dir` and its directory (`error: a value is required for '--add-dir <DIR>' but none was
  // supplied`). launch-model-override.js's table is now the complete `codex --help` 0.172.0 set.
  // -------------------------------------------------------------------------------------------
  S.it('insertBeforeCodexResume never splits --add-dir from its directory (the routed-lane incident)', () => {
    assert.deepEqual(
      insertBeforeCodexResume(['--sandbox', 'workspace-write', '--add-dir', '/g', 'brief text'], ['-c', 'x=1', '-m', 'M']),
      ['--sandbox', 'workspace-write', '--add-dir', '/g', '-c', 'x=1', '-m', 'M', 'brief text'],
    );
  });

  S.it('insertBeforeCodexResume keeps EVERY codex value flag paired with its operand (shared table)', () => {
    // `-m`/`--model` are the ONE deliberate exception: insertBeforeCodexResume STRIPS a stale model
    // flag (and its operand) before inserting the replacement block, so the pair is removed, not
    // carried -- the case above pins that. Every other value flag keeps its operand attached,
    // which is the property the --add-dir incident violated.
    const strippedModelFlags = new Set(['-m', '--model']);
    let checked = 0;
    for (const flag of CODEX_VALUE_FLAGS) {
      if (strippedModelFlags.has(flag)) continue;
      checked += 1;
      const out = insertBeforeCodexResume([flag, 'V', 'prompt'], ['-c', 'k=v']);
      assert.deepEqual(out, [flag, 'V', '-c', 'k=v', 'prompt'],
        `${flag}: the flag keeps its operand and the inserted block lands after the option block`);
    }
    assert.equal(checked, CODEX_VALUE_FLAGS.size - strippedModelFlags.size,
      'every value flag except the two model spells is covered');
    for (const flag of strippedModelFlags) {
      assert.deepEqual(insertBeforeCodexResume([flag, 'V', 'prompt'], ['-c', 'k=v']), ['-c', 'k=v', 'prompt'],
        `${flag}: a stale model flag and its operand are both dropped`);
    }
  });

  // The two independent Codex argv scanners (launch-model-override.js#codexOptionBlockEnd and
  // codex-no-daemon-arg.js#firstCodexPositional) each keep their own value-flag set. They describe
  // the SAME `codex --help` (0.172.0) grammar, so a drift between them is a bug -- the --add-dir
  // incident was exactly such a drift. Pin them to identical membership.
  S.it('launch-model-override and codex-no-daemon-arg keep IDENTICAL codex value-flag sets', () => {
    const { CODEX_VALUE_FLAGS: noDaemonFlags } = require('../../../lib/codex-no-daemon-arg');
    assert.deepEqual([...CODEX_VALUE_FLAGS].sort(), [...noDaemonFlags].sort(),
      'the two scanners must agree on every value-taking Codex option');
    // Both complete sets carry the option whose omission caused the incident, in both consumers.
    for (const flag of ['--add-dir', '--remote', '--remote-auth-token-env']) {
      assert.equal(CODEX_VALUE_FLAGS.has(flag), true, `launch-model-override carries ${flag}`);
      assert.equal(noDaemonFlags.has(flag), true, `codex-no-daemon-arg carries ${flag}`);
    }
  });

  S.it('readiness route_not_servable refuses and mints no token', async () => {
    const { supervisor, readiness, calls } = fakes({ resolveThrows: new DelegateError('route_not_servable', 400, 'nope') });
    const lr = await prepareLeadRoute({ sessionId: 'ac1c', agent: 'claude', routeId: 'r1', model: 'm', plannedGeneration: 1 }, { supervisor, readiness });
    assert.equal(lr.ok, false);
    assert.equal(lr.reason, 'route_not_servable');
    assert.equal(calls.registered.length, 0);
  });

  S.it('refuses a changed deployment revision before readiness side effects or token minting', async () => {
    const { supervisor, readiness, calls } = fakes();
    const oldDeployment = { version: 1, providerId: 'r1', routeId: 'r1', wireModelId: 'm', factsRevision: 'a'.repeat(64) };
    const currentDeployment = { ...oldDeployment, factsRevision: 'b'.repeat(64) };
    readiness.resolveRoute = async () => ({ alias: 'r1', model: 'm', baseUrl: 'https://example.invalid/v1', deployment: currentDeployment, routeMetadataRevision: 'c'.repeat(64) });
    let profileCalls = 0;
    const lr = await prepareLeadRoute(
      { sessionId: 'wp1-revision-drift', agent: 'claude', routeId: 'r1', model: 'm', deployment: oldDeployment, metadataRevision: 'c'.repeat(64), plannedGeneration: 1 },
      { supervisor, readiness, profileLoader: async () => { profileCalls += 1; return {}; } },
    );
    assert.equal(lr.reason, 'model_metadata_revision_changed');
    assert.equal(profileCalls, 0);
    assert.equal(calls.health + calls.push + calls.probe + calls.registered.length, 0);
  });

  // An explicit readiness:null means DISABLED. It must win over whatever singleton another
  // bundled test configured earlier in this process -- the pre-fix fall-through made null
  // resolve to the singleton and return route_unavailable instead of proxy_unconfigured.
  S.it('readiness:null is proxy_unconfigured even with a configured singleton, and touches nothing', async () => {
    const { setLeadRouteReadiness, getLeadRouteReadiness } = require('../../../lib/session-create/proxy-route-readiness');
    const saved = getLeadRouteReadiness();
    const singletonCalls = { resolveRoute: 0 };
    const { supervisor, calls } = fakes();
    try {
      setLeadRouteReadiness({
        resolveRoute: async () => { singletonCalls.resolveRoute += 1; throw new DelegateError('route_unknown', 404, 'singleton must not be consulted'); },
        waitForProxyHealth: async () => { throw new Error('singleton waitForProxyHealth must not run'); },
        pushRoutesIfNeeded: async () => { throw new Error('singleton pushRoutesIfNeeded must not run'); },
        probeUpstream: async () => { throw new Error('singleton probeUpstream must not run'); },
      });
      const lr = await prepareLeadRoute({ sessionId: 'ac1c-nc', agent: 'claude', routeId: 'r1', model: 'm', plannedGeneration: 1 }, { supervisor, readiness: null });
      assert.deepEqual(lr, { ok: false, reason: 'proxy_unconfigured' });
      assert.equal(singletonCalls.resolveRoute, 0, 'the configured singleton was never consulted');
      assert.deepEqual(calls, { started: 0, registered: [], revoked: [], health: 0, push: 0, probe: 0 }, 'no readiness/supervisor activity');
    } finally {
      setLeadRouteReadiness(saved);
    }
  });

  // The other half of the distinction: readiness omitted (or explicitly undefined) is NOT disabled
  // -- it means "use the configured singleton". The singleton here throws a known DelegateError
  // before any token/store work, which proves it was reached instead of short-circuiting.
  S.it('readiness omitted or explicitly undefined resolves to the configured singleton', async () => {
    const { setLeadRouteReadiness, getLeadRouteReadiness } = require('../../../lib/session-create/proxy-route-readiness');
    const saved = getLeadRouteReadiness();
    const seen = [];
    const { supervisor, calls } = fakes();
    try {
      setLeadRouteReadiness({
        resolveRoute: async () => { seen.push('resolveRoute'); throw new DelegateError('route_unknown', 404, 'singleton consulted'); },
        waitForProxyHealth: async () => { seen.push('waitForProxyHealth'); return true; },
        pushRoutesIfNeeded: async () => { seen.push('pushRoutesIfNeeded'); },
        probeUpstream: async () => { seen.push('probeUpstream'); },
      });
      const omitted = await prepareLeadRoute({ sessionId: 'ac1c-omitted', agent: 'claude', routeId: 'r1', model: 'm', plannedGeneration: 1 }, { supervisor });
      assert.equal(omitted.ok, false);
      assert.equal(omitted.reason, 'route_unknown', 'omitted readiness used the singleton, not proxy_unconfigured');
      assert.deepEqual(seen, ['resolveRoute'], 'the singleton threw before any health/push/probe work');
      const explicitUndefined = await prepareLeadRoute({ sessionId: 'ac1c-undefined', agent: 'claude', routeId: 'r1', model: 'm', plannedGeneration: 1 }, { supervisor, readiness: undefined });
      assert.equal(explicitUndefined.ok, false);
      assert.equal(explicitUndefined.reason, 'route_unknown', 'explicit undefined readiness used the singleton');
      assert.deepEqual(seen, ['resolveRoute', 'resolveRoute']);
      assert.deepEqual(calls.registered, [], 'no token minted: the singleton threw before register');
    } finally {
      setLeadRouteReadiness(saved);
    }
  });

  S.it('two launches of one session: the second revokes the first token; revokeLeadRouteForSession revokes the second', async () => {
    const { supervisor, readiness, calls } = fakes();
    const first = await prepareLeadRoute({ sessionId: 'ac1d', agent: 'claude', routeId: 'r1', model: 'm', plannedGeneration: 1 }, { supervisor, readiness });
    assert.equal(first.ok, true);
    const second = await prepareLeadRoute({ sessionId: 'ac1d', agent: 'claude', routeId: 'r1', model: 'm', plannedGeneration: 2 }, { supervisor, readiness });
    assert.equal(second.ok, true);
    assert.notEqual(second.token, first.token);
    assert.deepEqual(calls.revoked, [first.token], 'the second launch revokes the first token');
    revokeLeadRouteForSession('ac1d', { supervisor });
    assert.deepEqual(calls.revoked, [first.token, second.token]);
  });

  S.it('_applyLeadRouteToSpawn merges route env, deletes ANTHROPIC_API_KEY, never mutates the input env', async () => {
    const { supervisor, readiness } = fakes();
    const lr = await prepareLeadRoute({ sessionId: 'ac1f', agent: 'claude', routeId: 'r1', model: 'm', plannedGeneration: 1 }, { supervisor, readiness });
    const env = { ANTHROPIC_API_KEY: 'sk-stale', FOO: '1' };
    const { launchArgs, spawnEnv } = _applyLeadRouteToSpawn({ launchArgs: ['--resume', 'x'], env, leadRoute: lr });
    assert.deepEqual(env, { ANTHROPIC_API_KEY: 'sk-stale', FOO: '1' }, 'input env untouched');
    assert.equal('ANTHROPIC_API_KEY' in spawnEnv, false);
    assert.equal(spawnEnv.FOO, '1');
    assert.equal(spawnEnv.ANTHROPIC_BASE_URL, lr.env.ANTHROPIC_BASE_URL);
    assert.deepEqual(launchArgs, ['--resume', 'x', '--model', 'm']);
    // no route -> env copied, args untouched, nothing added
    const plain = _applyLeadRouteToSpawn({ launchArgs: ['--resume', 'x'], env, leadRoute: null });
    assert.deepEqual(plain.launchArgs, ['--resume', 'x']);
    assert.deepEqual(plain.spawnEnv, { ANTHROPIC_API_KEY: 'sk-stale', FOO: '1' });
  });

  S.it('stripModelFlags is exported and drops every model flag form', () => {
    assert.deepEqual(stripModelFlags(['--model', 'a', '-m', 'b', '--model=c', '-m=d', 'keep']), ['keep']);
  });

  // -------------------------------------------------------------------------------------------
  // Shared launch-route logic:
  // an OpenCode routed lead runs the SAME prepareLeadRoute as Claude/Codex. Only the
  // last step differs: env.CTM_LEAD_TOKEN plus a `ctm-lead` configPatch (never the token in config
  // text), and the FIXED `ctm-lead/lead` model ref appended as `--model` on the v1 line only.
  // -------------------------------------------------------------------------------------------
  S.it('OpenCode: CTM_LEAD_TOKEN env, exact ctm-lead configPatch, --model only on the v1 line, readiness asked of the claude wire', async () => {
    const { supervisor, readiness, calls } = fakes();
    const seenAgents = [];
    const origResolve = readiness.resolveRoute;
    readiness.resolveRoute = async (args) => { seenAgents.push(args.agent); return origResolve(args); };
    let line = 'v1';
    const lr = await prepareLeadRoute(
      { sessionId: 'ac2a', agent: 'opencode', routeId: 'r1', model: 'deepseek-v4p1-flash', display: 'DeepSeek V4', plannedGeneration: 1 },
      { supervisor, readiness, peekOpencodeLine: () => line },
    );
    assert.equal(lr.ok, true);
    assert.equal(lr.env.CTM_LEAD_TOKEN, lr.token);
    assert.deepEqual(Object.keys(lr.env), ['CTM_LEAD_TOKEN'], 'env is the token ONLY -- no base URL, no context env');
    assert.deepEqual(lr.configPatch, {
      provider: {
        'ctm-lead': {
          npm: '@ai-sdk/anthropic',
          name: 'CTM lead route',
          options: { baseURL: 'http://127.0.0.1:3459/r/r1/v1', authToken: '{env:CTM_LEAD_TOKEN}' },
          models: { lead: { id: 'deepseek-v4p1-flash', name: 'DeepSeek V4', limit: { context: 1000000, output: 65536 } } },
        },
      },
      model: 'ctm-lead/lead',
    });
    assert.deepEqual(lr.argsTransform(['--continue', '--model', 'opus']), ['--continue', '--model', 'ctm-lead/lead'], 'v1 line: stale model flag stripped, ref appended');
    assert.deepEqual(seenAgents, ['claude'], 'readiness.resolveRoute is asked of the claude wire for an opencode lead');
    line = 'v2'; // the 2.x TUI rejects --model, so the ref is never appended
    assert.deepEqual(lr.argsTransform(['--continue', '--model', 'opus']), ['--continue'], 'v2 line: no --model flag at all');
    line = null; // nothing detected yet
    assert.deepEqual(lr.argsTransform(['--continue', '--model', 'opus']), ['--continue'], 'unknown line appends nothing');
    assert.equal(calls.registered.length, 1, 'exactly one token minted');
  });

  // The SPAWN path merges the lead's configPatch into the SAME OPENCODE_CONFIG_CONTENT the
  // subagent pick and the Memda MCP server ride, and does it AFTER both so neither overwrites it --
  // one document holding provider['ctm-lead'], agent.general/explore AND mcp['memda'].
  S.it('spawn: ONE OPENCODE_CONFIG_CONTENT holds provider[ctm-lead] + agent.general/explore + mcp[memda]', async () => {
    const out = await runLead.runLeadRouteLaunch(
      { _launchLeadRoute: { routeId: 'r1', model: 'deepseek-v4p1-flash', display: 'DeepSeek V4', contextWindow: 1000000 } },
      {
        createAgentType: 'opencode',
        stateOverrides: { cmd: 'opencode', args: ['run', 'say ok'] },
        resolveSubagentPick: async () => ({ kind: 'native', agent: 'opencode', model: 'zai/glm', effort: '', source: 'session' }),
        dependencyOverrides: { opencodeMemdaMcp: () => ({ command: '/n', args: ['/s.js'] }) },
      },
    );
    assert.ok(out.spawn, 'the opencode routed lead spawned a PTY');
    const content = out.spawn.env.OPENCODE_CONFIG_CONTENT;
    assert.equal(typeof content, 'string');
    const blob = JSON.parse(content);
    assert.deepEqual(Object.keys(blob).sort(), ['agent', 'mcp', 'model', 'provider'], 'one document: provider + pick + mcp + model ref');
    assert.equal(blob.provider['ctm-lead'].options.baseURL, 'http://127.0.0.1:3459/r/r1/v1');
    assert.equal(blob.provider['ctm-lead'].options.authToken, '{env:CTM_LEAD_TOKEN}');
    assert.deepEqual(blob.agent, { general: { model: 'zai/glm' }, explore: { model: 'zai/glm' } }, 'the subagent pick survived');
    assert.deepEqual(blob.mcp['memda'], { type: 'local', command: ['/n', '/s.js'], enabled: true }, 'the Memda MCP entry survived');
    assert.equal(blob.model, 'ctm-lead/lead');
    // The token is env-substituted, never written into the config text.
    assert.equal(content.includes(out.spawn.env.CTM_LEAD_TOKEN), false, 'the literal lead token never rides the config text');
    assert.equal(content.includes('ctml_'), false);
  });

  // The session object carries a `lead_route`
  // projection ({ route_id, model }) so the client's toolbar chip / Lead "Provider:" line has the
  // route, and a native launch carries null (never a stale route). Seam: drives the REAL
  // prepareProviderSession with injected deps and a stubbed readiness singleton + supervisor
  // module (no proxy, no network), then reads the session object it hands back on providerState.

  function issueHostDeferredRestoreAttempt(owner, launchPlan, transitionClaim, transitionSignal = null) {
    const { issueDeferredRestoreAttempt } = require('../../../lib/deferred-restore-attempt');
    owner._activationStartPromise = new Promise(() => {});
    owner._activationAdmissionPromise = new Promise(() => {});
    let coordinatorState = Object.freeze({ sessionId: owner.id, generation: launchPlan.generation, status: 'spawning' });
    const registry = new Map([[owner.id, owner]]);
    const coordinator = { getState: () => coordinatorState };
    const attempt = { sessionId: owner.id, ptyProcess: null, reservation: null, attached: false };
    const issued = issueDeferredRestoreAttempt({ attempt, sourceSession: owner, launchPlan,
      generation: launchPlan.generation, coordinator, getSession: (sessionId) => registry.get(sessionId),
      transitionSignal, transitionClaim });
    assert.equal(issued, true, 'the host coordinator issues authority for its exact spawning attempt before placeholder teardown');
    return {
      attempt,
      coordinator,
      setRegistryOwner: (value) => {
        if (value === undefined) registry.delete(owner.id);
        else registry.set(owner.id, value);
      },
      getRegistryOwner: () => registry.get(owner.id),
      setCoordinatorState: (value) => { coordinatorState = Object.freeze(value); },
    };
  }

  function createParkedPlaceholderFromLiveSource(source) {
    const { captureDeferredRestoreLaunchOwnership, transferDeferredRestoreLaunchOwnership } = require('../../../lib/deferred-restore-attempt');
    const snapshot = captureDeferredRestoreLaunchOwnership(source);
    assert.ok(snapshot, 'the live source has a host-captured launch ownership snapshot');
    const placeholder = { id: source.id, _restoreDeferred: true,
      _launchPlanGeneration: snapshot.launchPlanGeneration };
    assert.notEqual(placeholder, source, 'the parked placeholder is a distinct session object');
    assert.equal(transferDeferredRestoreLaunchOwnership(snapshot, placeholder), true,
      'the park transfer copies private source ownership onto the new placeholder');
    assert.equal(placeholder._modelProcessGeneration, snapshot.processGeneration);
    assert.equal(placeholder._modelExecutionRecipe?.providerThreadId, source._modelExecutionRecipe.providerThreadId);
    assert.equal(placeholder._modelTransitionLaunchContext?.nativeConfigReceipt?.sha256,
      source._modelTransitionLaunchContext?.nativeConfigReceipt?.sha256);
    assert.deepEqual(placeholder._launchEnvOverrides, source._launchEnvOverrides || {});
    assert.deepEqual(placeholder._leadRouteTokenOwnership, source._leadRouteTokenOwnership || null);
    return placeholder;
  }

  S.it('cancellation during the Codex config-read await fences target spawn and recovers the original source launch', async (t) => {
    const targetThreadId = '11111111-1111-4111-8111-111111111111';
    const sourceThreadId = '22222222-2222-4222-8222-222222222222';
    const transitionId = 'transition-config-await-fence';
    const profileFingerprint = 'a'.repeat(64), factsRevision = 'b'.repeat(64);
    const token = `ctml_${'c'.repeat(32)}`;
    const ownership = { token, processGeneration: 2, transitionId, staged: true, routeId: 'target-route',
      model: 'target-model', providerThreadId: targetThreadId, profileFingerprint, factsRevision };
    const preparedPlan = { alias: 'target-route', model: 'target-model', env: { CTM_LEAD_TOKEN: token },
      profile: { fingerprint: profileFingerprint, factsRevision }, ownership };
    const transition = { transition_id: transitionId, ctm_session_id: 'tab-lr', revision: 4, state: 'handing_off',
      source_generation: 1, target_generation: 2,
      source_recipe: { providerThreadId: sourceThreadId, processGeneration: 1 },
      target_recipe: { providerThreadId: targetThreadId, processGeneration: 2, routeId: 'target-route',
        wireModelId: 'target-model', profileFingerprint, factsRevision },
      request: { modelId: 'target-model' } };
    const stagedToken = { token, transition_id: transitionId, process_generation: 2, route_id: 'target-route',
      alias: 'target-route', model: 'target-model', provider_thread_id: targetThreadId,
      profile_fingerprint: profileFingerprint, facts_revision: factsRevision };
    const emptyConfigSha = require('node:crypto').createHash('sha256').update(Buffer.alloc(0)).digest('hex');
    const sourceSession = { id: 'tab-lr', _launchPlanGeneration: 1, _modelProcessGeneration: 1,
      _modelTransitionLaunchContext: { processGeneration: 1, nativeConfigReceipt: { state: 'present', sha256: emptyConfigSha },
        args: ['--model', 'source-model', 'resume', sourceThreadId] },
      _launchEnvOverrides: { HOME: '/tmp/source-home', CODEX_HOME: '/tmp/source-codex-home' },
      _modelExecutionRecipe: { processGeneration: 1, providerThreadId: sourceThreadId, harness: 'codex-cli' },
      _leadRouteTokenOwnership: { token: 'source-route-token', routeId: null, processGeneration: 1 } };
    const owner = createParkedPlaceholderFromLiveSource(sourceSession);
    owner._launchPlanGeneration = 2; // activation reserves the target generation after parking.
    const controller = new AbortController();
    // Codex anchors its `-m` flag on the real `resume` subcommand, and the pre-spawn check re-derives
    // the target thread from that same argv, so this uses the Codex argv shape the other Codex spawn
    // cases prove.
    const launchPlan = { generation: 2, agentType: 'codex', args: ['--yolo', 'resume', targetThreadId], sessionId: 'tab-lr',
      resume: { sessionId: targetThreadId, providerResumeId: targetThreadId } };
    const transitionClaim = { transitionId, revision: 4, sourceGeneration: 1, targetGeneration: 2 };
    const hostAttempt = issueHostDeferredRestoreAttempt(owner, launchPlan, transitionClaim, controller.signal);
    hostAttempt.setRegistryOwner(undefined); // Map.get returns undefined after server teardown removes the placeholder.
    let resolveOpenReached, releaseOpen;
    const openReached = new Promise((resolve) => { resolveOpenReached = resolve; });
    const configGate = new Promise((resolve) => { releaseOpen = resolve; });
    const originalOpen = fsp.open;
    fsp.open = async () => {
      resolveOpenReached();
      await configGate;
      return { stat: async () => ({ isFile: () => true, size: 0, dev: 1, ino: 2, mtimeMs: 3 }),
        readFile: async () => Buffer.alloc(0), close: async () => {} };
    };
    t.after(() => { fsp.open = originalOpen; });
    const targetPromise = runLead.runLeadRouteLaunch({ _isRestore: true,
      _transitionSignal: controller.signal,
      _leadModelTransition: transitionClaim,
      _launchLeadRoute: { routeId: 'target-route', model: 'target-model', transitionId,
        transitionRevision: 4, sourceGeneration: 1, targetGeneration: 2, providerThreadId: targetThreadId,
        profileFingerprint, factsRevision, preparedPlan },
      _ptyStartupAttempt: hostAttempt.attempt,
      _launchModelOverride: 'target-model' }, {
      createAgentType: 'codex',
      stateOverrides: { id: 'tab-lr', cmd: '/opt/codex', args: ['--resume', targetThreadId], cwd: '/work',
        env: { HOME: '/tmp/ctm-config-await-home', CODEX_HOME: '/tmp/ctm-config-await-home/.codex' },
        preparedLaunchPlan: launchPlan },
      dependencyOverrides: { getSession: () => null,
        dbModule: { getCodingModelTransition: () => transition,
          getCodingModelTransitionStagedToken: () => stagedToken,
          clearStagedSessionLeadToken: async () => true,
          getSessionLeadEffort: () => null } },
    });
    await openReached;
    controller.abort();
    releaseOpen();
    const target = await targetPromise;
    assert.equal(target.providerState, null, 'the cancelled staged target did not install a provider session');
    assert.deepEqual(target.spawnCalls, [], 'the post-config and pre-spawn fences prevent target PTY creation');

    const recovery = await runLead.runLeadRouteLaunch({ _isRestore: true, _launchLeadRoute: null,
      _launchModelOverride: 'source-model' }, {
      createAgentType: 'codex',
      stateOverrides: { id: 'tab-lr', cmd: '/opt/codex', args: ['--skip-git-repo-check', 'resume', sourceThreadId],
        cwd: '/work', env: { HOME: '/tmp/ctm-config-await-home', CODEX_HOME: '/tmp/ctm-config-await-home/.codex' },
        preparedLaunchPlan: { generation: 1, agentType: 'codex', args: ['--skip-git-repo-check', 'resume', sourceThreadId],
          resume: { sessionId: sourceThreadId, providerResumeId: sourceThreadId } } },
      dependencyOverrides: { getSession: () => null, dbModule: { getSessionLeadEffort: () => null } },
    });
    assert.equal(recovery.spawnCalls.length, 1, 'the original source recovery launches successfully after the target is fenced');
    assert.ok(recovery.spawnCalls[0].args.includes(sourceThreadId));
    assert.ok(recovery.spawnCalls[0].args.includes('source-model'));
  });

  for (const sourceGeneration of [1, 0]) S.it(`a claimed Claude target from raw source ${sourceGeneration} uses its native auth env and launches without a Codex config receipt`, async () => {
    const sourceThreadId = '22222222-2222-4222-8222-222222222222';
    const targetThreadId = '11111111-1111-4111-8111-111111111111';
    const transitionId = 'transition-claude-target-fence';
    const token = `ctml_${'d'.repeat(32)}`;
    const profileFingerprint = 'f'.repeat(64), factsRevision = 'a'.repeat(64);
    const ownership = { token, processGeneration: 2, transitionId, staged: true, routeId: 'target-route',
      model: 'target-model', providerThreadId: targetThreadId, profileFingerprint, factsRevision };
    const preparedPlan = { alias: 'target-route', model: 'target-model',
      env: { ANTHROPIC_AUTH_TOKEN: token },
      profile: { fingerprint: profileFingerprint, factsRevision }, ownership };
    const transition = { transition_id: transitionId, ctm_session_id: 'tab-lr', revision: 5, state: 'handing_off',
      source_generation: sourceGeneration, target_generation: 2,
      source_recipe: { providerThreadId: sourceThreadId, processGeneration: sourceGeneration, harness: 'claude-code' },
      target_recipe: { providerThreadId: targetThreadId, processGeneration: 2, harness: 'claude-code',
        routeId: 'target-route', wireModelId: 'target-model', profileFingerprint, factsRevision },
      request: { modelId: 'target-model' } };
    const stagedToken = { token, transition_id: transitionId, process_generation: 2, route_id: 'target-route',
      alias: 'target-route', model: 'target-model', provider_thread_id: targetThreadId,
      profile_fingerprint: profileFingerprint, facts_revision: factsRevision };
    const sourceSession = { id: 'tab-lr', _launchPlanGeneration: 1, _modelProcessGeneration: sourceGeneration,
      _modelExecutionRecipe: { processGeneration: sourceGeneration, providerThreadId: sourceThreadId, harness: 'claude-code',
        routeId: 'source-route', wireModelId: 'source-model', profileFingerprint: 'e'.repeat(64), factsRevision: 'c'.repeat(64) },
      _modelTransitionLaunchContext: null, _launchEnvOverrides: { HOME: '/tmp/source-home' },
      lead_route: { route_id: 'source-route', model: 'source-model' },
      _leadRouteTokenOwnership: { token: 'private-source-token', routeId: 'source-route', processGeneration: sourceGeneration } };
    const owner = createParkedPlaceholderFromLiveSource(sourceSession);
    owner._launchPlanGeneration = 2;
    const launchPlan = { generation: 2, agentType: 'claude', args: ['--resume', targetThreadId], sessionId: 'tab-lr',
      resume: { sessionId: targetThreadId, providerResumeId: targetThreadId } };
    const transitionClaim = { transitionId, revision: 5, sourceGeneration, targetGeneration: 2 };
    const hostAttempt = issueHostDeferredRestoreAttempt(owner, launchPlan, transitionClaim);
    hostAttempt.setRegistryOwner(undefined);
    const result = await runLead.runLeadRouteLaunch({ _isRestore: true,
      _leadModelTransition: transitionClaim,
      _launchLeadRoute: { routeId: 'target-route', model: 'target-model', transitionId,
        transitionRevision: 5, sourceGeneration, targetGeneration: 2, providerThreadId: targetThreadId,
        profileFingerprint, factsRevision, preparedPlan },
      _ptyStartupAttempt: hostAttempt.attempt,
      _launchModelOverride: 'target-model' }, {
      createAgentType: 'claude',
      stateOverrides: { id: 'tab-lr', cmd: '/opt/claude', args: ['--resume', targetThreadId], cwd: '/work',
        env: {}, preparedLaunchPlan: launchPlan },
      dependencyOverrides: { getSession: () => null,
        dbModule: { getSessionLeadEffort: () => null,
          getCodingModelTransition: () => transition,
          getCodingModelTransitionStagedToken: () => stagedToken } },
    });
    assert.equal(result.spawnCalls.length, 1, 'the exact handed-off Claude target reaches PTY creation');
    assert.equal(result.spawnCalls[0].env.ANTHROPIC_AUTH_TOKEN, token, 'the staged credential is forwarded only under Claude auth');
    assert.equal(result.spawnCalls[0].env.CTM_LEAD_TOKEN, undefined, 'the Codex-only token field is absent');
    assert.ok(result.spawnCalls[0].args.includes(targetThreadId));
    assert.ok(result.spawnCalls[0].args.includes('target-model'));
  });

  S.it('a claimed Codex target from raw source 0 passes the fence against its genuine captured config receipt', async (t) => {
    const sourceThreadId = '22222222-2222-4222-8222-222222222222';
    const targetThreadId = '11111111-1111-4111-8111-111111111111';
    const transitionId = 'transition-codex-zero-source';
    const token = `ctml_${'b'.repeat(32)}`;
    const profileFingerprint = 'a'.repeat(64), factsRevision = 'b'.repeat(64);
    // The SAME genuine checker fixture the Codex config-read fence cases use: the real
    // readCodexConfigReceipt runs against a zero-byte config.toml, so the receipt it reports is a real
    // sha256 of real bytes rather than an always-true private verifier.
    const emptyConfigSha = require('node:crypto').createHash('sha256').update(Buffer.alloc(0)).digest('hex');
    const ownership = { token, processGeneration: 2, transitionId, staged: true, routeId: 'target-route',
      model: 'target-model', providerThreadId: targetThreadId, profileFingerprint, factsRevision };
    const preparedPlan = { alias: 'target-route', model: 'target-model', env: { CTM_LEAD_TOKEN: token },
      profile: { fingerprint: profileFingerprint, factsRevision }, ownership };
    const transition = { transition_id: transitionId, ctm_session_id: 'tab-lr', revision: 8, state: 'handing_off',
      source_generation: 0, target_generation: 2,
      source_recipe: { providerThreadId: sourceThreadId, processGeneration: 0, harness: 'codex-cli' },
      target_recipe: { providerThreadId: targetThreadId, processGeneration: 2, harness: 'codex-cli',
        routeId: 'target-route', wireModelId: 'target-model', profileFingerprint, factsRevision },
      request: { modelId: 'target-model' } };
    const stagedToken = { token, transition_id: transitionId, process_generation: 2, route_id: 'target-route',
      alias: 'target-route', model: 'target-model', provider_thread_id: targetThreadId,
      profile_fingerprint: profileFingerprint, facts_revision: factsRevision };
    const sourceSession = { id: 'tab-lr', _launchPlanGeneration: 1, _modelProcessGeneration: 0,
      _claudeSessionId: sourceThreadId,
      _modelExecutionRecipe: { processGeneration: 0, providerThreadId: sourceThreadId, harness: 'codex-cli' },
      _modelTransitionLaunchContext: { processGeneration: 0,
        nativeConfigReceipt: { state: 'present', sha256: emptyConfigSha } },
      _launchEnvOverrides: { HOME: '/tmp/source-home', CODEX_HOME: '/tmp/source-codex-home' } };
    const owner = createParkedPlaceholderFromLiveSource(sourceSession);
    owner._launchPlanGeneration = 2;
    const launchPlan = { generation: 2, agentType: 'codex', args: ['--resume', targetThreadId], sessionId: 'tab-lr',
      resume: { sessionId: targetThreadId, providerResumeId: targetThreadId } };
    const transitionClaim = { transitionId, revision: 8, sourceGeneration: 0, targetGeneration: 2 };
    const hostAttempt = issueHostDeferredRestoreAttempt(owner, launchPlan, transitionClaim);
    hostAttempt.setRegistryOwner(undefined);
    const originalOpen = fsp.open;
    fsp.open = async () => ({ stat: async () => ({ isFile: () => true, size: 0, dev: 1, ino: 2, mtimeMs: 3 }),
      readFile: async () => Buffer.alloc(0), close: async () => {} });
    t.after(() => { fsp.open = originalOpen; });
    const result = await runLead.runLeadRouteLaunch({ _isRestore: true, _leadModelTransition: transitionClaim,
      _launchLeadRoute: { routeId: 'target-route', model: 'target-model', transitionId,
        transitionRevision: 8, sourceGeneration: 0, targetGeneration: 2, providerThreadId: targetThreadId,
        profileFingerprint, factsRevision, preparedPlan },
      _ptyStartupAttempt: hostAttempt.attempt, _launchModelOverride: 'target-model' }, {
      createAgentType: 'codex',
      stateOverrides: { id: 'tab-lr', cmd: '/opt/codex', args: ['--yolo', 'resume', targetThreadId], cwd: '/work',
        env: { HOME: '/tmp/ctm-codex-zero-home', CODEX_HOME: '/tmp/ctm-codex-zero-home/.codex' },
        preparedLaunchPlan: launchPlan },
      dependencyOverrides: { getSession: hostAttempt.getRegistryOwner,
        dbModule: { getSessionLeadEffort: () => null,
          getCodingModelTransition: () => transition,
          getCodingModelTransitionStagedToken: () => stagedToken } },
    });
    assert.equal(result.spawnCalls.length, 1, 'a canonical source 0 authorizes its strictly newer Codex target');
    assert.equal(result.spawnCalls[0].env.CTM_LEAD_TOKEN, token, 'the staged Codex token is forwarded');
    assert.equal(result.spawnCalls[0].env.ANTHROPIC_AUTH_TOKEN, undefined, 'no Claude auth is invented for a Codex target');
    assert.ok(result.spawnCalls[0].args.includes(targetThreadId));
  });

  S.it('refuses a malformed raw source or target generation at the real transition fence, never coercing it', async () => {
    const sourceThreadId = '22222222-2222-4222-8222-222222222222';
    const targetThreadId = '11111111-1111-4111-8111-111111111111';
    const transitionId = 'transition-raw-generation-matrix';
    const token = `ctml_${'e'.repeat(32)}`;
    const profileFingerprint = 'c'.repeat(64), factsRevision = 'd'.repeat(64);
    // Every iteration builds a genuine capture -> park transfer -> host-issued attempt and only THEN
    // mutates the real claim/row generation, so a refusal can only come from the provider fence.
    const fixture = () => {
      const ownership = { token, processGeneration: 2, transitionId, staged: true, routeId: 'target-route',
        model: 'target-model', providerThreadId: targetThreadId, profileFingerprint, factsRevision };
      const preparedPlan = { alias: 'target-route', model: 'target-model', env: { ANTHROPIC_AUTH_TOKEN: token },
        profile: { fingerprint: profileFingerprint, factsRevision }, ownership };
      const transition = { transition_id: transitionId, ctm_session_id: 'tab-lr', revision: 9, state: 'handing_off',
        source_generation: 0, target_generation: 2,
        source_recipe: { providerThreadId: sourceThreadId, processGeneration: 0, harness: 'claude-code' },
        target_recipe: { providerThreadId: targetThreadId, processGeneration: 2, harness: 'claude-code',
          routeId: 'target-route', wireModelId: 'target-model', profileFingerprint, factsRevision },
        request: { modelId: 'target-model' } };
      const stagedToken = { token, transition_id: transitionId, process_generation: 2, route_id: 'target-route',
        alias: 'target-route', model: 'target-model', provider_thread_id: targetThreadId,
        profile_fingerprint: profileFingerprint, facts_revision: factsRevision };
      const sourceSession = { id: 'tab-lr', _launchPlanGeneration: 1, _modelProcessGeneration: 0,
        _claudeSessionId: sourceThreadId,
        _modelExecutionRecipe: { processGeneration: 0, providerThreadId: sourceThreadId, harness: 'claude-code' },
        _modelTransitionLaunchContext: { processGeneration: 0 }, _launchEnvOverrides: {} };
      const owner = createParkedPlaceholderFromLiveSource(sourceSession);
      owner._launchPlanGeneration = 2;
      const launchPlan = { generation: 2, agentType: 'claude', args: ['--resume', targetThreadId], sessionId: 'tab-lr',
        resume: { sessionId: targetThreadId, providerResumeId: targetThreadId } };
      const claim = { transitionId, revision: 9, sourceGeneration: 0, targetGeneration: 2 };
      const route = { routeId: 'target-route', model: 'target-model', transitionId,
        transitionRevision: 9, sourceGeneration: 0, targetGeneration: 2, providerThreadId: targetThreadId,
        profileFingerprint, factsRevision, preparedPlan };
      const hostAttempt = issueHostDeferredRestoreAttempt(owner, launchPlan, claim);
      hostAttempt.setRegistryOwner(undefined);
      return { claim, route, launchPlan, transition, stagedToken, hostAttempt };
    };
    const run = (built) => runLead.runLeadRouteLaunch({ _isRestore: true,
      _leadModelTransition: built.claim, _launchLeadRoute: built.route,
      _ptyStartupAttempt: built.hostAttempt.attempt, _launchModelOverride: 'target-model' }, {
      createAgentType: 'claude',
      stateOverrides: { id: 'tab-lr', cmd: '/opt/claude', args: ['--resume', targetThreadId], cwd: '/work',
        env: {}, preparedLaunchPlan: built.launchPlan },
      dependencyOverrides: { getSession: built.hostAttempt.getRegistryOwner,
        dbModule: { getSessionLeadEffort: () => null,
          getCodingModelTransition: () => built.transition,
          getCodingModelTransitionStagedToken: () => built.stagedToken } },
    });
    const malformed = {
      'raw-string claim source': (b) => { b.claim.sourceGeneration = '0'; },
      'missing claim source': (b) => { b.claim.sourceGeneration = undefined; },
      'negative claim source': (b) => { b.claim.sourceGeneration = -1; },
      'fractional claim source': (b) => { b.claim.sourceGeneration = 0.5; },
      'unsafe claim source': (b) => { b.claim.sourceGeneration = Number.MAX_SAFE_INTEGER + 1; },
      'zero claim target': (b) => { b.claim.targetGeneration = 0; },
      'fractional claim target': (b) => { b.claim.targetGeneration = 2.5; },
      'raw-string claim target': (b) => { b.claim.targetGeneration = '2'; },
      'raw-string journal source': (b) => { b.transition.source_generation = '0'; },
      'raw-string journal target': (b) => { b.transition.target_generation = '2'; },
      'raw-string target recipe generation': (b) => { b.transition.target_recipe.processGeneration = '2'; },
      'raw-string routed transition target source': (b) => { b.route.sourceGeneration = '0'; },
      'raw-string routed transition target target': (b) => { b.route.targetGeneration = '2'; },
      'raw-string staged token generation': (b) => { b.stagedToken.process_generation = '2'; },
    };
    for (const [label, mutate] of Object.entries(malformed)) {
      const built = fixture();
      mutate(built);
      const result = await run(built);
      assert.deepEqual(result.spawnCalls, [], `${label} never reaches PTY creation`);
      assert.ok(result.diagnostics.some((entry) => entry.event === 'lead-transition-spawn-fenced'),
        `${label} is refused by the transition fence itself, not an earlier missing-metadata refusal`);
    }
    // Positive unchanged control: the same fixture, untouched, still reaches the PTY through that fence.
    const control = await run(fixture());
    assert.equal(control.spawnCalls.length, 1, 'the unchanged raw zero source still reaches PTY creation');
    assert.equal(control.spawnCalls[0].env.ANTHROPIC_AUTH_TOKEN, token);
  });

  S.it('captured native source env reaches recovery privately while existing sanitizer policy remains authoritative', async (t) => {
    const { capturePrivateSourceEnvironment, attachPrivateSourceRecoveryEnvironment,
      carryPrivateSourceRecoveryEnvironment, projectDeferredRestoreLaunch } = require('../../../lib/lead-model-restore-reconciliation');
    const { resolveCreateLaunchParams } = require('../../../lib/create/resolve-launch-params');
    const threadId = '22222222-2222-4222-8222-222222222222';
    // The env override is set in the test, restored in its own t.after, never at module top level. The launch env
    // is built as {...process.env, ...} (lib/create/resolve-launch-params.js), and
    // lib/sanitize-anthropic-auth.js classifies an env carrying the worker pair
    // (ctmw_<32 hex> ANTHROPIC_AUTH_TOKEN + http://127.0.0.1:<port>/r/ base URL, or CTM_WORKER_TOKEN)
    // as a WORKER spawn, which strips OPENAI_API_KEY/OPENAI_BASE_URL unconditionally --
    // CTM_KEEP_OPENAI_ENV_FOR_CODEX does not exempt it. Run from a delegated CTM worker session, the
    // caller's own identity flips that classification and the captured per-session key never survives.
    // Clear the three worker-recognition inputs so this case measures the sanitizer policy, never the
    // caller's identity.
    const workerIdentityKeys = ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CTM_WORKER_TOKEN'];
    const savedEnv = Object.fromEntries(['CTM_KEEP_OPENAI_ENV_FOR_CODEX', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', ...workerIdentityKeys]
      .map((key) => [key, process.env[key]]));
    t.after(() => {
      for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    for (const key of workerIdentityKeys) delete process.env[key];
    process.env.CTM_KEEP_OPENAI_ENV_FOR_CODEX = '1';
    process.env.OPENAI_API_KEY = 'sk-global-key';
    process.env.OPENAI_BASE_URL = 'https://global.example/v1';
    const sourceEnv = { OPENAI_API_KEY: 'sk-source-session-key', OPENAI_BASE_URL: 'https://source.example/v1',
      CTM_SOURCE_TENANT: 'source-tenant' };
    const captured = capturePrivateSourceEnvironment(sourceEnv);
    assert.equal(captured.state, 'captured');
    const recoveryOptions = { expectedProviderThreadId: threadId, launchModelOverride: 'gpt-5.6-sol',
      launchArgsOverride: ['--skip-git-repo-check', 'resume', threadId], launchCmdOverride: '/opt/codex',
      launchCwdOverride: '/work', launchEnvironmentOverrides: { HOME: '/tmp/source-home',
        CODEX_HOME: '/tmp/source-home/.codex' } };
    assert.equal(attachPrivateSourceRecoveryEnvironment(recoveryOptions, { ctmSessionId: 'tab-lr', agent: 'codex',
      modelId: 'gpt-5.6-sol', providerThreadId: threadId, environment: captured }), true);
    const projection = projectDeferredRestoreLaunch({ task: { session_id: 'tab-lr', model_id: 'target-model',
      cmd: '/opt/codex', args: ['resume', 'target-thread'], cwd: '/target' },
    sessionLaunchContext: { homeDir: '/tmp/old-target-home', codexHome: '/tmp/old-target-home/.codex' },
    sessionLaunchOverrides: { OPENAI_API_KEY: 'sk-target-session-key' }, options: recoveryOptions });
    assert.equal(projection.sourceRecoveryEnvironmentInvalid, false);
    const msg = { id: 'tab-lr', _isRestore: true, _launchModelOverride: 'gpt-5.6-sol', env: projection.env };
    assert.equal(carryPrivateSourceRecoveryEnvironment(projection.env, msg), true);
    assert.equal(JSON.stringify(msg).includes('sk-source-session-key'), false,
      'the captured credential is held in private metadata rather than an enumerable create message');
    const launchPlan = { generation: 2, agentType: 'codex', cmd: '/opt/codex', args: recoveryOptions.launchArgsOverride,
      resume: { sessionId: threadId, providerResumeId: threadId } };
    Object.assign(msg, { cmd: '/opt/codex', cwd: '/work', args: launchPlan.args });
    const resolved = resolveCreateLaunchParams({ msg,
      ws: null, id: 'tab-lr', preparedLaunchPlan: launchPlan, serverConfig: { SHELL: '/bin/zsh' }, cwd: '/work', PORT: 3456,
      codexResumeCwdGuardEnabled: false, nativeAgentModelArgsEnabled: false, nativeModelArgsTraceEnabled: false,
      codexSandboxFlagEnabled: false, approvalHookSandboxFlagEnabled: false, wsSend: () => {}, detachOwnerMutation: () => {},
      recordCodexResumeCwdMismatch: () => {}, withCodexResumeCd: (args) => args, isResumeLaunchFn: () => false,
      prependMemdaBinToSessionPath: () => {}, executionLocalityEnv: () => ({}), recordSessionDiagnostic: () => {} });
    const result = await runLead.runLeadRouteLaunch(msg, { createAgentType: 'codex', stateOverrides: {
      id: 'tab-lr', cmd: resolved.cmd, args: resolved.args, cwd: resolved.cwd,
      env: resolved.env, preparedLaunchPlan: launchPlan,
    } });
    assert.equal(result.spawnCalls.length, 1, 'the normal provider recovery path created a PTY');
    assert.equal(result.spawnCalls[0].env.OPENAI_API_KEY, 'sk-source-session-key',
      'the captured per-session key wins after global-env sanitation');
    assert.equal(result.spawnCalls[0].env.OPENAI_BASE_URL, 'https://source.example/v1');
    assert.equal(result.spawnCalls[0].env.CTM_SOURCE_TENANT, 'source-tenant');

    process.env.CTM_KEEP_OPENAI_ENV_FOR_CODEX = '';
    const defaultPolicyProjection = projectDeferredRestoreLaunch({ task: { session_id: 'tab-lr', model_id: 'target-model',
      cmd: '/opt/codex', args: ['resume', 'target-thread'], cwd: '/target' },
    sessionLaunchContext: { homeDir: '/tmp/old-target-home', codexHome: '/tmp/old-target-home/.codex' },
    sessionLaunchOverrides: {}, options: recoveryOptions });
    const defaultPolicyMsg = { id: 'tab-lr', _isRestore: true, _launchModelOverride: 'gpt-5.6-sol',
      env: defaultPolicyProjection.env };
    assert.equal(carryPrivateSourceRecoveryEnvironment(defaultPolicyProjection.env, defaultPolicyMsg), true);
    Object.assign(defaultPolicyMsg, { cmd: '/opt/codex', cwd: '/work', args: recoveryOptions.launchArgsOverride });
    const defaultPolicyLaunch = resolveCreateLaunchParams({ msg: defaultPolicyMsg, ws: null, id: 'tab-lr', preparedLaunchPlan: launchPlan,
    serverConfig: { SHELL: '/bin/zsh' }, cwd: '/work', PORT: 3456, codexResumeCwdGuardEnabled: false,
    nativeAgentModelArgsEnabled: false, nativeModelArgsTraceEnabled: false, codexSandboxFlagEnabled: false,
    approvalHookSandboxFlagEnabled: false, wsSend: () => {}, detachOwnerMutation: () => {},
    recordCodexResumeCwdMismatch: () => {}, withCodexResumeCd: (args) => args, isResumeLaunchFn: () => false,
    prependMemdaBinToSessionPath: () => {}, executionLocalityEnv: () => ({}), recordSessionDiagnostic: () => {} });
    assert.equal(defaultPolicyLaunch.env.OPENAI_API_KEY, undefined,
      'the source credential does not bypass the existing default sanitizer policy');
    const defaultPolicySpawn = await runLead.runLeadRouteLaunch(defaultPolicyMsg, { createAgentType: 'codex', stateOverrides: {
      id: 'tab-lr', cmd: defaultPolicyLaunch.cmd, args: defaultPolicyLaunch.args, cwd: defaultPolicyLaunch.cwd,
      env: defaultPolicyLaunch.env, preparedLaunchPlan: launchPlan,
    } });
    assert.equal(defaultPolicySpawn.spawnCalls[0].env.OPENAI_API_KEY, undefined,
      'the provider spawn does not reintroduce the credential after sanitation');
  });

  S.it('spawn receipt records empty versus private-required override availability without values', async () => {
    const threadId = '22222222-2222-4222-8222-222222222222';
    const plan = { generation: 4, agentType: 'codex', cmd: '/opt/codex', args: ['resume', threadId],
      resume: { sessionId: threadId, providerResumeId: threadId } };
    const empty = await runLead.runLeadRouteLaunch({ id: 'tab-lr', env: {} }, { createAgentType: 'codex', stateOverrides: {
      id: 'tab-lr', cmd: '/opt/codex', args: plan.args, cwd: '/work', env: {}, preparedLaunchPlan: plan,
    } });
    assert.equal(JSON.parse(empty.spawnCalls[0].env.CTM_MODEL_EXECUTION_RECIPE).sourceEnvironmentReference, 'captured-empty');

    const secret = 'sk-private-source-only';
    const privateRequired = await runLead.runLeadRouteLaunch({ id: 'tab-lr', env: { OPENAI_API_KEY: secret } }, {
      createAgentType: 'codex', stateOverrides: { id: 'tab-lr', cmd: '/opt/codex', args: plan.args, cwd: '/work',
        env: { OPENAI_API_KEY: secret }, preparedLaunchPlan: plan },
    });
    const privateRecipe = privateRequired.spawnCalls[0].env.CTM_MODEL_EXECUTION_RECIPE;
    assert.equal(JSON.parse(privateRecipe).sourceEnvironmentReference, 'private-owner-required');
    assert.equal(privateRecipe.includes(secret), false, 'the host recipe records availability only, never environment values');

    // A projected launch context is not a private environment. A lead-model switch relaunches
    // the session with `launchEnvironmentOverrides {HOME, TMPDIR}`; those two keys reach the child but
    // must never turn an otherwise empty override set into one only a surviving private owner can
    // reproduce -- otherwise the adopted session is frozen at `source_launch_environment_unavailable`.
    const { PROJECTED_LAUNCH_CONTEXT_KEYS, modelStorageRootsFromEnv, modelStorageRootsMetadata,
      privateOverridesFromEnv } = require('../../../lib/host-handoff');
    const launchWith = async (env) => {
      const registry = new Map();
      const result = await runLead.runLeadRouteLaunch({ id: 'tab-lr', env }, { createAgentType: 'codex',
        dependencyOverrides: { sessionRegistry: registry },
        stateOverrides: { id: 'tab-lr', cmd: '/opt/codex', args: plan.args, cwd: '/work', env, preparedLaunchPlan: plan } });
      return { ...result, session: registry.get('tab-lr') };
    };
    const referenceOf = (result) => JSON.parse(result.spawnCalls[0].env.CTM_MODEL_EXECUTION_RECIPE).sourceEnvironmentReference;

    const projected = await launchWith({ HOME: '/h', TMPDIR: '/t' });
    assert.equal(referenceOf(projected), 'captured-empty',
      'projected HOME/TMPDIR alone do not make the per-session override set private');
    assert.equal(projected.session._launchEnvOverridesCaptureState, 'captured-empty',
      'the adopted session is therefore recoverable after a CTM restart');
    assert.equal(projected.spawnCalls[0].env.HOME, '/h', 'the child still receives the projected HOME');
    assert.equal(projected.spawnCalls[0].env.TMPDIR, '/t', 'the child still receives the projected TMPDIR');

    const mixed = await launchWith({ HOME: '/h', OPENAI_API_KEY: secret });
    const mixedRecipe = mixed.spawnCalls[0].env.CTM_MODEL_EXECUTION_RECIPE;
    assert.equal(JSON.parse(mixedRecipe).sourceEnvironmentReference, 'private-owner-required',
      'a genuinely private key still requires a surviving private owner');
    assert.equal(mixedRecipe.includes(secret), false, 'the projected key is dropped, the private value is never recorded');

    for (const key of PROJECTED_LAUNCH_CONTEXT_KEYS) {
      const alone = await launchWith({ [key]: `/abs/${key.toLowerCase()}` });
      assert.equal(referenceOf(alone), 'captured-empty', `${key} alone is projected launch context, not a private override`);
    }

    // The host-carried record is built from
    // the SAME input the spawn receipt is, so for every receipt case its `state` agrees with
    // `sourceEnvironmentReference` and its `values` never hold a projected launch-context key.
    const recordOf = (result) => result.spawnCalls[0].launchEnvironment;
    for (const [label, result, expectedState] of [
      ['an empty env', empty, 'captured-empty'],
      ['a projected-only env', projected, 'captured-empty'],
      ['a real private key', privateRequired, 'captured'],
      ['a mixed projected/private env', mixed, 'captured'],
    ]) {
      const record = recordOf(result);
      assert.ok(record && typeof record === 'object', `the ${label} spawn carries a launch-environment record`);
      assert.equal(record.rule, 2);
      assert.equal(record.state, expectedState, `the ${label} record state`);
      assert.equal(record.reason, null);
      assert.equal(record.state, referenceOf(result) === 'captured-empty' ? 'captured-empty' : 'captured',
        `the ${label} record agrees with sourceEnvironmentReference=${referenceOf(result)}`);
      for (const key of ['HOME', 'CODEX_HOME', 'TMPDIR']) {
        assert.equal(key in (record.values || {}), false, `the ${label} record never captures the projected ${key}`);
      }
    }
    assert.deepEqual(recordOf(privateRequired).values, { OPENAI_API_KEY: secret },
      'a real private key is captured by value in the host-carried record');
    assert.deepEqual(recordOf(projected).values, {},
      'projected-only HOME/TMPDIR round-trip as captured-empty with no values');

    const input = { HOME: '/h', OPENAI_API_KEY: secret, TMPDIR: '/t' };
    assert.deepEqual(privateOverridesFromEnv(input), { OPENAI_API_KEY: secret });
    assert.deepEqual(input, { HOME: '/h', OPENAI_API_KEY: secret, TMPDIR: '/t' }, 'privateOverridesFromEnv never mutates its input');
    for (const value of [undefined, null, 'HOME=/h', 7, true, []]) {
      assert.deepEqual(privateOverridesFromEnv(value), {}, `${String(value)} is not an environment object`);
    }

    // Private storage-root recovery (repair): ONLY the three keys a restore/lead switch
    // genuinely reconstruct are PROJECTED launch context. `projectDeferredRestoreLaunch` rebuilds
    // HOME/CODEX_HOME from the launch context (with TMPDIR alongside them), and the provider restore
    // block deletes every storage root that is not part of the captured private override set. When
    // the other provider storage roots are classified as projected they are filtered out of that
    // capture, so the session is mislabelled `captured-empty` (adoptable without a private owner) and
    // the root is then deleted from the child launch overrides -- the genuine private override is lost.
    assert.deepEqual([...PROJECTED_LAUNCH_CONTEXT_KEYS], ['HOME', 'CODEX_HOME', 'TMPDIR'],
      'only the three keys a restore or lead switch actually reconstruct are projected launch context');
    const privateRootKeys = ['CTM_CODEX_SESSIONS_DIR', 'CLAUDE_CONFIG_DIR', 'GEMINI_CLI_HOME',
      'OPENCODE_DATA_DIR', 'XDG_DATA_HOME'];
    // MODEL_STORAGE_ROOT_KEYS keeps HOME and CODEX_HOME plus these five roots
    // (metadata behavior unchanged); projected TMPDIR is not a model storage root.
    const storageRootEnv = { HOME: '/synthetic/root/home', CODEX_HOME: '/synthetic/root/codex',
      CTM_CODEX_SESSIONS_DIR: '/synthetic/root/codex-sessions', CLAUDE_CONFIG_DIR: '/synthetic/root/claude-config',
      GEMINI_CLI_HOME: '/synthetic/root/gemini-home', OPENCODE_DATA_DIR: '/synthetic/root/opencode-data',
      XDG_DATA_HOME: '/synthetic/root/xdg-data', NOT_A_STORAGE_ROOT: '/synthetic/not-a-root' };
    const { NOT_A_STORAGE_ROOT, ...storageRoots } = storageRootEnv;
    assert.deepEqual(modelStorageRootsFromEnv(storageRootEnv), storageRoots,
      'the five private roots are still model storage roots');
    assert.deepEqual(modelStorageRootsMetadata(storageRootEnv), { modelStorageRoots: storageRoots });
    for (const key of privateRootKeys) {
      assert.equal(PROJECTED_LAUNCH_CONTEXT_KEYS.includes(key), false,
        `${key} is a private per-session override, never projected launch context`);
    }

    // The REAL restore seam end to end: capture the private source environment, attach it to the
    // recovery options, project the deferred restore, carry the capture onto the restore message,
    // resolve the launch params and actually spawn through `runLeadRouteLaunch`.
    const restoreThreadId = '44444444-4444-4444-8444-444444444444';
    const restoreModelId = 'gpt-5.6-sol';
    const restoreWithPrivateSourceEnvironment = async (sourceEnvironment, messageOverrides = {}) => {
      const { capturePrivateSourceEnvironment, attachPrivateSourceRecoveryEnvironment,
        carryPrivateSourceRecoveryEnvironment, projectDeferredRestoreLaunch } = require('../../../lib/lead-model-restore-reconciliation');
      const { resolveCreateLaunchParams } = require('../../../lib/create/resolve-launch-params');
      const captured = capturePrivateSourceEnvironment(sourceEnvironment);
      assert.equal(captured.state, 'captured', 'the synthetic private source environment is capturable');
      const recoveryOptions = { expectedProviderThreadId: restoreThreadId, launchModelOverride: restoreModelId,
        launchArgsOverride: ['--skip-git-repo-check', 'resume', restoreThreadId], launchCmdOverride: '/opt/codex',
        launchCwdOverride: '/work', launchEnvironmentOverrides: { HOME: '/synthetic/projected-home',
          CODEX_HOME: '/synthetic/projected-home/.codex' } };
      assert.equal(attachPrivateSourceRecoveryEnvironment(recoveryOptions, { ctmSessionId: 'tab-lr', agent: 'codex',
        modelId: restoreModelId, providerThreadId: restoreThreadId, environment: captured }), true);
      const projection = projectDeferredRestoreLaunch({ task: { session_id: 'tab-lr', model_id: 'target-model',
        cmd: '/opt/codex', args: ['resume', 'target-thread'], cwd: '/target' },
      sessionLaunchContext: { homeDir: '/synthetic/target-home', codexHome: '/synthetic/target-home/.codex' },
      sessionLaunchOverrides: { HOME: '/synthetic/target-home' }, options: recoveryOptions });
      assert.equal(projection.sourceRecoveryEnvironmentInvalid, false,
        'the private source recovery environment is accepted for this owner');
      const msg = { id: 'tab-lr', _isRestore: true, _launchModelOverride: restoreModelId,
        env: { ...projection.env, ...messageOverrides } };
      assert.equal(carryPrivateSourceRecoveryEnvironment(projection.env, msg), true);
      const launchPlan = { generation: 2, agentType: 'codex', cmd: '/opt/codex', args: recoveryOptions.launchArgsOverride,
        resume: { sessionId: restoreThreadId, providerResumeId: restoreThreadId } };
      Object.assign(msg, { cmd: '/opt/codex', cwd: '/work', args: launchPlan.args });
      const resolved = resolveCreateLaunchParams({ msg, ws: null, id: 'tab-lr', preparedLaunchPlan: launchPlan,
        serverConfig: { SHELL: '/bin/zsh' }, cwd: '/work', PORT: 3456, codexResumeCwdGuardEnabled: false,
        nativeAgentModelArgsEnabled: false, nativeModelArgsTraceEnabled: false, codexSandboxFlagEnabled: false,
        approvalHookSandboxFlagEnabled: false, wsSend: () => {}, detachOwnerMutation: () => {},
        recordCodexResumeCwdMismatch: () => {}, withCodexResumeCd: (args) => args, isResumeLaunchFn: () => false,
        prependMemdaBinToSessionPath: () => {}, executionLocalityEnv: () => ({}), recordSessionDiagnostic: () => {} });
      const registry = new Map();
      const result = await runLead.runLeadRouteLaunch(msg, { createAgentType: 'codex',
        dependencyOverrides: { sessionRegistry: registry }, stateOverrides: { id: 'tab-lr', cmd: resolved.cmd,
          args: resolved.args, cwd: resolved.cwd, env: resolved.env, preparedLaunchPlan: launchPlan } });
      return { ...result, session: registry.get('tab-lr') };
    };

    for (const key of privateRootKeys) {
      const value = `/synthetic/private-root/${key.toLowerCase()}`;
      assert.deepEqual(privateOverridesFromEnv({ [key]: value }), { [key]: value },
        `${key} is captured as a private per-session override`);
      const normal = await launchWith({ [key]: value });
      assert.equal(referenceOf(normal), 'private-owner-required', `${key} alone requires a surviving private owner`);
      assert.equal(normal.spawnCalls[0].env[key], value, `a normal launch still passes ${key} to the child`);

      // A replacement/adopted launch also carries the session's own overrides on the message, so the
      // root arrives through BOTH the message env and the private source recovery environment.
      const restored = await restoreWithPrivateSourceEnvironment({ [key]: value }, { [key]: value });
      assert.equal(JSON.parse(restored.spawnCalls[0].env.CTM_MODEL_EXECUTION_RECIPE).sourceEnvironmentReference,
        'private-owner-required', `a restore supplied ${key} privately is not adoptable without its owner`);
      assert.equal(restored.spawnCalls[0].env[key], value, `${key} reaches the restored child spawn environment`);
      assert.equal(restored.session._launchEnvOverrides[key], value,
        `${key} survives in the restored session's private launch overrides`);
      assert.equal(restored.session._launchEnvOverridesCaptureState, 'captured',
        `${key} keeps the restored session's private override state`);
    }

    // Mixed projected/private keys: the reconstructed roots still reach the child (the captured source
    // environment stays authoritative for them), and the private roots stay private overrides.
    const sourceHome = '/synthetic/source-home';
    const mixedRestore = await restoreWithPrivateSourceEnvironment({ HOME: sourceHome,
      CODEX_HOME: `${sourceHome}/.codex`, XDG_DATA_HOME: '/synthetic/private-root/xdg-data-home',
      CLAUDE_CONFIG_DIR: '/synthetic/private-root/claude-config' });
    assert.equal(mixedRestore.spawnCalls[0].env.HOME, sourceHome, 'the captured private source HOME still reaches the child');
    assert.equal(mixedRestore.spawnCalls[0].env.XDG_DATA_HOME, '/synthetic/private-root/xdg-data-home');
    assert.equal(mixedRestore.spawnCalls[0].env.CLAUDE_CONFIG_DIR, '/synthetic/private-root/claude-config');
    assert.equal(mixedRestore.session._launchEnvOverrides.XDG_DATA_HOME, '/synthetic/private-root/xdg-data-home',
      'a private root mixed with projected keys remains part of the private override set');
    assert.equal(mixedRestore.session._launchEnvOverrides.CLAUDE_CONFIG_DIR, '/synthetic/private-root/claude-config');
  });

  // Live on primary (2026-10-21): a Codex session adopted from its surviving host after a CTM restart
  // had no launch-time config receipt, so every lead switch refused source_config_policy_unqualified.
  // The receipt now rides the host recipe and survives adoption with it.
  S.it('the launch-time Codex config receipt rides the host recipe, and a malformed one invalidates it', async () => {
    const crypto = require('node:crypto');
    const { modelExecutionRecipeFromEnv } = require('../../../lib/model-execution-recipe-metadata');
    const threadId = '33333333-3333-4333-8333-333333333333';
    const plan = { generation: 4, agentType: 'codex', cmd: '/opt/codex', args: ['resume', threadId],
      resume: { sessionId: threadId, providerResumeId: threadId } };
    // The launch reads CODEX_HOME/config.toml before spawn; the receipt must reach the host recipe.
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-config-receipt-'));
    const launch = () => runLead.runLeadRouteLaunch({ id: 'tab-lr', env: { CODEX_HOME: codexHome } }, { createAgentType: 'codex',
      stateOverrides: { id: 'tab-lr', cmd: '/opt/codex', args: plan.args, cwd: '/work',
        env: { CODEX_HOME: codexHome }, preparedLaunchPlan: plan } });
    try {
      const missing = await launch();
      assert.deepEqual(modelExecutionRecipeFromEnv(missing.spawnCalls[0].env).nativeConfigReceipt,
        { state: 'missing', sha256: null });
      const toml = 'model = "gpt-fixture"\n';
      fs.writeFileSync(path.join(codexHome, 'config.toml'), toml);
      const present = await launch();
      assert.deepEqual(modelExecutionRecipeFromEnv(present.spawnCalls[0].env).nativeConfigReceipt,
        { state: 'present', sha256: crypto.createHash('sha256').update(toml).digest('hex') });
    } finally {
      fs.rmSync(codexHome, { recursive: true, force: true });
    }

    const recipe = { version: 1, ctmSessionId: 'receipt-recipe', processGeneration: 3, harness: 'codex-cli',
      providerThreadId: threadId, routeId: null, wireModelId: null, profileFingerprint: null,
      factsRevision: null, transitionId: null };
    for (const bad of [{ state: 'present', sha256: 'nothex' }, { state: 'missing', sha256: 'a'.repeat(64) },
      { state: 'unknown', sha256: null }, { state: 'present' }, { state: 'missing', sha256: null, extra: 1 }]) {
      assert.equal(modelExecutionRecipeFromEnv({ CTM_MODEL_EXECUTION_RECIPE:
        JSON.stringify({ ...recipe, nativeConfigReceipt: bad }) }), undefined, JSON.stringify(bad));
    }
    assert.equal(Object.hasOwn(modelExecutionRecipeFromEnv({ CTM_MODEL_EXECUTION_RECIPE: JSON.stringify(recipe) }),
      'nativeConfigReceipt'), false, 'a host recipe without a receipt stays without one');
  });

  // native-same-thread-model-switch (rollback boundary): the SAME private launch capture the Codex
  // path records must ride a native Claude session, because `recoverSource` replays exactly this
  // capture when a switch rolls back. This drives the REAL prepare+create producer
  // (`runLeadRouteLaunch`) rather than a hand-built context, and pins the Claude contract: the
  // canonical thread is the launch recipe's own `providerThreadId` (a resume OR an explicit
  // `--session-id`, never the CTM id), the argv is a COPY of the prepared plan's, and no Codex
  // receipt/config field is claimed.
  S.it('a real Claude launch records its private source launch capture without claiming a Codex receipt', async () => {
    const resumedThread = '44444444-4444-4444-8444-444444444444';
    const freshThread = '55555555-5555-4555-8555-555555555555';
    const claudeHome = '/tmp/ctm-claude-home';
    const claudeConfigDir = '/tmp/ctm-claude-config';
    const run = (plan, env) => runLead.runLeadRouteLaunch({ id: 'tab-lr', env }, { createAgentType: 'claude',
      stateOverrides: { id: 'tab-lr', cmd: plan.cmd, args: plan.args, cwd: '/work', env, preparedLaunchPlan: plan } });
    const captureOf = (out) => out.providerState.session._modelTransitionLaunchContext;

    // (1) A resumed launch: the thread identity comes from the prepared plan's own resume field.
    const resumedPlan = { generation: 4, agentType: 'claude', cmd: '/opt/claude',
      args: ['--resume', resumedThread, '--permission-mode', 'plan'], resume: { sessionId: resumedThread } };
    const resumedEnv = { HOME: claudeHome, CLAUDE_CONFIG_DIR: claudeConfigDir };
    const resumed = await run(resumedPlan, resumedEnv);
    assert.equal(resumed.spawnCalls.length, 1, 'the native Claude launch really reached the PTY seam');
    const resumedSession = resumed.providerState.session;
    assert.equal(resumedSession._modelExecutionRecipe.providerThreadId, resumedThread);
    const resumedCapture = captureOf(resumed);
    assert.ok(resumedCapture, 'a Claude session carries its private launch capture (the rollback boundary)');
    assert.equal(resumedCapture.providerThreadId, resumedThread,
      'the captured thread is the launch recipe thread, never something inferred from the CTM id');
    assert.equal(resumedCapture.processGeneration, resumedSession._modelProcessGeneration,
      'the exact spawn generation is captured raw');
    assert.equal(resumedCapture.executablePath, '/opt/claude');
    assert.equal(resumedCapture.workingDirectory, '/work');
    assert.equal(resumedCapture.homeDir, claudeHome, 'the ACTUAL launch HOME is captured');
    // The spawn argv is the captured (prepared-plan) argv plus the CLI's own `--add-dir
    // <dataDir>/worker-reports` pair (lib/agent-bundle/spawn.js#leadReportsDir), inserted at the spawn
    // site only -- the private capture keeps the prepared plan's argv exactly.
    assert.deepEqual(resumed.spawnCalls[0].args, [...runLead.leadReportsAddDir(), ...resumedCapture.args],
      'the spawn argv is the captured plan argv plus the lead report directory');
    assert.notEqual(resumedCapture.args, resumed.spawnCalls[0].args, 'the captured argv is a copy, not an alias');
    assert.notEqual(resumedCapture.args, resumedPlan.args, 'the prepared plan argv is copied, never aliased');
    // Native-only Claude fields claim no Codex receipt/config at all.
    assert.equal(resumedCapture.codexHome, null);
    assert.equal(resumedCapture.nativeStorageRootReceipt, null, 'no Codex storage-root receipt is claimed');
    assert.equal(resumedCapture.nativeConfigReceipt, null, 'no Codex config.toml receipt is claimed');
    assert.equal(resumedCapture.nativeStorageRootConfiguredPath, path.join(claudeConfigDir, 'projects'),
      'the configured root is the Claude projects dir under the ACTUAL CLAUDE_CONFIG_DIR');

    // (2) The capture describes the ACTUAL child env: a child that blanks CLAUDE_CONFIG_DIR falls back
    // to its own `HOME/.claude` even while the parent process carries a config root, and a child with
    // neither HOME nor CLAUDE_CONFIG_DIR stays unknown. The parent env is pinned for this case only.
    const parentConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = '/synthetic-parent';
    try {
      const blanked = await run(resumedPlan, { HOME: claudeHome, CLAUDE_CONFIG_DIR: '' });
      assert.equal(captureOf(blanked).nativeStorageRootConfiguredPath, path.join(claudeHome, '.claude', 'projects'),
        'an intentionally blank child CLAUDE_CONFIG_DIR uses the child HOME, not the parent root');
      assert.notEqual(captureOf(blanked).nativeStorageRootConfiguredPath,
        path.join('/synthetic-parent', 'projects'), 'the parent config root is never borrowed');
      const bare = await run(resumedPlan, {});
      assert.equal(captureOf(bare).homeDir, null, 'a missing HOME is captured as unknown, not invented');
      assert.equal(captureOf(bare).nativeStorageRootConfiguredPath, null,
        'with neither HOME nor CLAUDE_CONFIG_DIR the configured root stays unknown, never a guess');
    } finally {
      if (parentConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = parentConfigDir;
    }

    // (3) An explicit fresh identity: `--session-id` (never a CTM id) is the canonical thread.
    const freshPlan = { generation: 5, agentType: 'claude', cmd: '/opt/claude', resume: null,
      args: ['--session-id', freshThread, '--permission-mode', 'acceptEdits', 'first task'] };
    const fresh = await run(freshPlan, resumedEnv);
    const freshSession = fresh.providerState.session;
    assert.equal(freshSession._modelExecutionRecipe.providerThreadId, freshThread,
      'the explicit --session-id is this launch\'s recipe thread');
    assert.equal(captureOf(fresh).providerThreadId, freshThread);
    assert.equal(captureOf(fresh).processGeneration, freshSession._modelProcessGeneration);
    assert.deepEqual(fresh.spawnCalls[0].args, [...runLead.leadReportsAddDir(), ...captureOf(fresh).args]);

    // (4) The Codex half of the same shared block is unchanged.
    const codexThread = '66666666-6666-4666-8666-666666666666';
    const codexHome = '/tmp/ctm-codex-home';
    const codexPlan = { generation: 6, agentType: 'codex', cmd: '/opt/codex', args: ['resume', codexThread],
      resume: { sessionId: codexThread, providerResumeId: codexThread } };
    const codex = await runLead.runLeadRouteLaunch({ id: 'tab-lr', env: { CODEX_HOME: codexHome } }, { createAgentType: 'codex',
      stateOverrides: { id: 'tab-lr', cmd: '/opt/codex', args: codexPlan.args, cwd: '/work',
        env: { CODEX_HOME: codexHome }, preparedLaunchPlan: codexPlan } });
    const codexCapture = codex.providerState.session._modelTransitionLaunchContext;
    assert.equal(codexCapture.providerThreadId, codexThread);
    assert.equal(codexCapture.codexHome, codexHome, 'the Codex capture still names its own codex home');
    assert.equal(Object.hasOwn(codexCapture, 'nativeConfigReceipt'), true);
  });

  S.it('rebind stays authoritative through launch-health resolution and the actual Codex PTY argv', async () => {
    const { rebindCodexForkLaunchPlan } = require('../../../lib/launch-model-override');
    const { resolveCreateLaunchParams } = require('../../../lib/create/resolve-launch-params');
    const sourceThreadId = '22222222-2222-4222-8222-222222222222';
    const targetThreadId = '11111111-1111-4111-8111-111111111111';
    const checkpointId = '33333333-3333-4333-8333-333333333333';
    const sourceArgs = ['--yolo', 'resume', sourceThreadId];
    const launchPlan = { generation: 2, agentType: 'codex', cmd: 'codex', args: sourceArgs,
      resume: { sessionId: sourceThreadId, providerResumeId: sourceThreadId },
      maintenance: { codexHealth: { args: sourceArgs, mcpReport: { disabled: [] }, skillReport: { repaired: [], invalid: [] } } } };
    const targetSnapshot = { complete: true, sourceThreadId: targetThreadId, generation: 'a'.repeat(64),
      checkpoint: { kind: 'codex-last-turn', id: checkpointId },
      rolloutInfo: { rolloutPath: '/tmp/target-rollout.jsonl', fileSize: 1, modifiedAt: '2026-10-14T00:00:00.000Z' },
      resolved: { ctmSessionId: 'tab-lr', agent_session_id: targetThreadId,
        provider_resume_id: targetThreadId, jsonl_path: '/tmp/target-rollout.jsonl' } };
    const rebound = rebindCodexForkLaunchPlan({ launchPlan, sourceProviderThreadId: sourceThreadId,
      targetProviderThreadId: targetThreadId, sourceCheckpointId: checkpointId, targetSnapshot });
    assert.equal(rebound.ok, true);
    const msg = { id: 'tab-lr', cmd: 'codex', cwd: '/work', args: rebound.launchPlan.args };
    const resolved = resolveCreateLaunchParams({ msg, ws: null, id: 'tab-lr', preparedLaunchPlan: rebound.launchPlan,
      serverConfig: { SHELL: '/bin/zsh' }, cwd: '/work', PORT: 3456, codexResumeCwdGuardEnabled: false,
      nativeAgentModelArgsEnabled: false, nativeModelArgsTraceEnabled: false, codexSandboxFlagEnabled: false,
      approvalHookSandboxFlagEnabled: false, wsSend: () => {}, detachOwnerMutation: () => {},
      recordCodexResumeCwdMismatch: () => {}, withCodexResumeCd: (args) => args, isResumeLaunchFn: () => false,
      prependMemdaBinToSessionPath: () => {}, executionLocalityEnv: () => {}, recordSessionDiagnostic: () => {} });
    assert.deepEqual(resolved.args, ['--yolo', 'resume', targetThreadId],
      'resolveCreateLaunchParams consumes the rebound health argv, not stale source argv');
    const spawned = await runLead.runLeadRouteLaunch({ ...msg, _isRestore: true }, { createAgentType: 'codex', stateOverrides: {
      id: 'tab-lr', cmd: resolved.cmd, args: resolved.args, cwd: resolved.cwd, env: resolved.env,
      preparedLaunchPlan: rebound.launchPlan,
    } });
    assert.equal(spawned.spawnCalls.length, 1);
    assert.deepEqual(spawned.spawnCalls[0].args, ['--yolo', 'resume', targetThreadId],
      'the actual PTY argv remains on the fork target after all launch projections');
    assert.equal(spawned.spawnCalls[0].args.includes(sourceThreadId), false);
  });

  // The launch-plan
  // worker applies Codex launch health and then prepends its MCP transport guard to the argv it returns
  // (lib/launch-plan-worker.js:432/:436/:649); this resolver copies that complete argv and injects the resume
  // directory, while `maintenance.codexHealth` stays the PRE-transport DIAGNOSTIC snapshot -- re-assigning it
  // threw the transport flags and the resume `--cd` away. The real helper comes from safe function extraction.
  S.it('codex-resume-directory: the resolver --cd and the post-health transport argv reach the real Codex PTY', async () => {
    const { rebindCodexForkLaunchPlan } = require('../../../lib/launch-model-override');
    const { resolveCreateLaunchParams } = require('../../../lib/create/resolve-launch-params');
    const { extractFunctionSource, readLogicalSource } = require('../../helpers/source-slice');
    const src = readLogicalSource(path.join(require('../../../../../tools/lib-repo-layout').projectDirs().ctm, 'server/parts/32-resume-lifecycle.js'));
    const slice = (name) => extractFunctionSource(src, name, { kind: 'function' }).text;
    const withCodexResumeCd = new Function('context', `with (context) { return (${slice('_withCodexResumeCd')}); }`)({
      _codexArgsHaveExplicitCd: new Function(`return (${slice('_codexArgsHaveExplicitCd')});`)() });
    const sourceThreadId = '22222222-2222-4222-8222-222222222222', targetThreadId = '11111111-1111-4111-8111-111111111111';
    const checkpointId = '33333333-3333-4333-8333-333333333333';
    const cdSpellings = [['-C', '/elsewhere'], ['--cd', '/elsewhere'], ['--cd=/elsewhere']];
    // The worker's shape: launch health's argv, then the transport guard prepended AFTER health (:432 -> :436).
    const healthArgs = ['--yolo', 'resume', sourceThreadId];
    const guardArgs = ['-c', 'mcp_servers.memda.command="node"', '-c', 'mcp_servers.memda.enabled=false'];
    const expectedArgs = [...guardArgs, '--yolo', '--cd', '/work', 'resume', targetThreadId];
    const targetSnapshot = { complete: true, sourceThreadId: targetThreadId, generation: 'a'.repeat(64), checkpoint: { kind: 'codex-last-turn', id: checkpointId } };
    const rebound = rebindCodexForkLaunchPlan({ launchPlan: { generation: 2, agentType: 'codex', cmd: 'codex', args: [...guardArgs, ...healthArgs],
      resume: { sessionId: sourceThreadId, providerResumeId: sourceThreadId }, maintenance: { codexHealth: { args: [...healthArgs], mcpReport: { disabled: [] } } } },
      sourceProviderThreadId: sourceThreadId, targetProviderThreadId: targetThreadId, sourceCheckpointId: checkpointId, targetSnapshot });
    assert.equal(rebound.ok, true);
    const plan = rebound.launchPlan, planArgs = [...plan.args], healthSnapshot = [...plan.maintenance.codexHealth.args];
    const msg = { id: 'tab-lr', cmd: 'codex', cwd: '/work', args: [...plan.args] };
    const resolve = (preparedLaunchPlan, guardEnabled) => resolveCreateLaunchParams({ msg, ws: null, id: 'tab-lr', preparedLaunchPlan, serverConfig: { SHELL: '/bin/zsh' },
      cwd: '/work', PORT: 3456, codexResumeCwdGuardEnabled: guardEnabled, nativeAgentModelArgsEnabled: false, nativeModelArgsTraceEnabled: false, codexSandboxFlagEnabled: false,
      approvalHookSandboxFlagEnabled: false, wsSend: () => {}, detachOwnerMutation: () => {}, recordCodexResumeCwdMismatch: () => {}, withCodexResumeCd,
      isResumeLaunchFn: () => false, prependMemdaBinToSessionPath: () => {}, executionLocalityEnv: () => {}, recordSessionDiagnostic: () => {} });

    const resolved = resolve(plan, true);
    assert.deepEqual(resolved.args, expectedArgs, 'the post-health transport argv survives, one --cd is injected, the fork target is exact');
    assert.deepEqual([resolved.args.filter((arg) => arg === '--cd').length, resolved.args.includes(sourceThreadId)], [1, false]);
    assert.deepEqual([plan.args, plan.maintenance.codexHealth.args, msg.args, resolved.args === plan.args], [planArgs, healthSnapshot, planArgs, false],
      'the plan argv, the diagnostic health snapshot and the message argv are all left as given, and the resolved argv is a copy');
    const spawned = await runLead.runLeadRouteLaunch({ ...msg, _isRestore: true }, { createAgentType: 'codex', stateOverrides: {
      id: 'tab-lr', cmd: resolved.cmd, args: resolved.args, cwd: resolved.cwd, env: resolved.env, preparedLaunchPlan: plan } });
    assert.equal(spawned.spawnCalls.length, 1, 'the resume reached the PTY seam');
    assert.deepEqual([spawned.spawnCalls[0].args, spawned.spawnCalls[0].args.filter((arg) => arg === '--cd').length], [resolved.args, 1],
      'the spawned argv is exactly the resolved argv, with one --cd');
    for (const args of cdSpellings.map((explicit) => [...guardArgs, ...explicit, 'resume', targetThreadId])) {
      assert.deepEqual(resolve({ ...plan, args }, true).args, args, 'an explicit directory is never doubled');
    }
    assert.deepEqual(resolve(plan, false).args, [...guardArgs, '--yolo', 'resume', targetThreadId], 'guard off: no --cd is injected');
    assert.deepEqual(resolve({ ...plan, maintenance: undefined }, true).args, expectedArgs, 'a plan with no health snapshot still keeps its resume directory');
  });

  S.it('replacement owner and later coordinator generation during Codex config read fence target spawn', async (t) => {
    const targetThreadId = '11111111-1111-4111-8111-111111111111';
    const sourceThreadId = '22222222-2222-4222-8222-222222222222';
    const transitionId = 'transition-config-owner-fence';
    const profileFingerprint = 'a'.repeat(64), factsRevision = 'b'.repeat(64);
    const token = `ctml_${'f'.repeat(32)}`;
    const ownership = { token, processGeneration: 2, transitionId, staged: true, routeId: 'target-route',
      model: 'target-model', providerThreadId: targetThreadId, profileFingerprint, factsRevision };
    const preparedPlan = { alias: 'target-route', model: 'target-model', env: { CTM_LEAD_TOKEN: token },
      profile: { fingerprint: profileFingerprint, factsRevision }, ownership };
    const transition = { transition_id: transitionId, ctm_session_id: 'tab-lr', revision: 7, state: 'handing_off',
      source_generation: 1, target_generation: 2,
      source_recipe: { providerThreadId: sourceThreadId, processGeneration: 1, harness: 'codex-cli' },
      target_recipe: { providerThreadId: targetThreadId, processGeneration: 2, harness: 'codex-cli',
        routeId: 'target-route', wireModelId: 'target-model', profileFingerprint, factsRevision },
      request: { modelId: 'target-model' } };
    const stagedToken = { token, transition_id: transitionId, process_generation: 2, route_id: 'target-route',
      alias: 'target-route', model: 'target-model', provider_thread_id: targetThreadId,
      profile_fingerprint: profileFingerprint, facts_revision: factsRevision };
    const launchPlan = { generation: 2, agentType: 'codex', args: ['--resume', targetThreadId], sessionId: 'tab-lr',
      resume: { sessionId: targetThreadId, providerResumeId: targetThreadId } };
    const transitionClaim = { transitionId, revision: 7, sourceGeneration: 1, targetGeneration: 2 };
    for (const staleKind of ['replacement-owner', 'later-generation']) {
      const emptyConfigSha = require('node:crypto').createHash('sha256').update(Buffer.alloc(0)).digest('hex');
      const sourceSession = { id: 'tab-lr', _launchPlanGeneration: 1, _modelProcessGeneration: 1,
        _modelExecutionRecipe: { processGeneration: 1, providerThreadId: sourceThreadId, harness: 'codex-cli' },
        _modelTransitionLaunchContext: { processGeneration: 1,
          nativeConfigReceipt: { state: 'present', sha256: emptyConfigSha } } };
      const owner = createParkedPlaceholderFromLiveSource(sourceSession);
      owner._launchPlanGeneration = 2;
      const controller = new AbortController();
      const hostAttempt = issueHostDeferredRestoreAttempt(owner, launchPlan, transitionClaim, controller.signal);
      hostAttempt.setRegistryOwner(undefined);
      let resolveOpenReached, releaseOpen;
      const openReached = new Promise((resolve) => { resolveOpenReached = resolve; });
      const configGate = new Promise((resolve) => { releaseOpen = resolve; });
      const originalOpen = fsp.open;
      fsp.open = async () => {
        resolveOpenReached();
        await configGate;
        return { stat: async () => ({ isFile: () => true, size: 0, dev: 1, ino: 2, mtimeMs: 3 }),
          readFile: async () => Buffer.alloc(0), close: async () => {} };
      };
      const targetPromise = runLead.runLeadRouteLaunch({ _isRestore: true, _leadModelTransition: transitionClaim,
        _launchLeadRoute: { routeId: 'target-route', model: 'target-model', transitionId,
          transitionRevision: 7, sourceGeneration: 1, targetGeneration: 2, providerThreadId: targetThreadId,
          profileFingerprint, factsRevision, preparedPlan },
        _ptyStartupAttempt: hostAttempt.attempt, _launchModelOverride: 'target-model' }, {
        createAgentType: 'codex',
        stateOverrides: { id: 'tab-lr', cmd: '/opt/codex', args: ['--resume', targetThreadId], cwd: '/work',
          env: { HOME: '/tmp/ctm-config-await-home', CODEX_HOME: '/tmp/ctm-config-await-home/.codex' },
          preparedLaunchPlan: launchPlan, transitionSignal: controller.signal },
        dependencyOverrides: { getSession: hostAttempt.getRegistryOwner,
          dbModule: { getSessionLeadEffort: () => null,
            getCodingModelTransition: () => transition,
            getCodingModelTransitionStagedToken: () => stagedToken } },
      });
      try {
        await openReached;
        if (staleKind === 'replacement-owner') hostAttempt.setRegistryOwner({ id: 'tab-lr', _restoreDeferred: true });
        else hostAttempt.setCoordinatorState({ sessionId: 'tab-lr', generation: 3, status: 'preparing' });
        releaseOpen();
        const result = await targetPromise;
        assert.deepEqual(result.spawnCalls, [], `${staleKind} discovered after config read prevents target PTY spawn`);
      } finally {
        releaseOpen();
        fsp.open = originalOpen;
      }
    }
  });

  S.it('a replaced registry owner or later coordinator generation refuses a deleted-placeholder attempt', async () => {
    const sourceThreadId = '22222222-2222-4222-8222-222222222222';
    const targetThreadId = '11111111-1111-4111-8111-111111111111';
    const transitionId = 'transition-replaced-deferred-attempt';
    const token = `ctml_${'e'.repeat(32)}`;
    const profileFingerprint = 'f'.repeat(64), factsRevision = 'a'.repeat(64);
    const preparedPlan = { alias: 'target-route', model: 'target-model', env: { ANTHROPIC_AUTH_TOKEN: token },
      profile: { fingerprint: profileFingerprint, factsRevision },
      ownership: { token, processGeneration: 2, transitionId, staged: true, routeId: 'target-route',
        model: 'target-model', providerThreadId: targetThreadId, profileFingerprint, factsRevision } };
    const transition = { transition_id: transitionId, ctm_session_id: 'tab-lr', revision: 6, state: 'handing_off',
      source_generation: 1, target_generation: 2,
      source_recipe: { providerThreadId: sourceThreadId, processGeneration: 1, harness: 'claude-code' },
      target_recipe: { providerThreadId: targetThreadId, processGeneration: 2, harness: 'claude-code',
        routeId: 'target-route', wireModelId: 'target-model', profileFingerprint, factsRevision },
      request: { modelId: 'target-model' } };
    const stagedToken = { token, transition_id: transitionId, process_generation: 2, route_id: 'target-route',
      alias: 'target-route', model: 'target-model', provider_thread_id: targetThreadId,
      profile_fingerprint: profileFingerprint, facts_revision: factsRevision };
    const launchPlan = { generation: 2, agentType: 'claude', args: ['--resume', targetThreadId], sessionId: 'tab-lr',
      resume: { sessionId: targetThreadId, providerResumeId: targetThreadId } };
    const transitionClaim = { transitionId, revision: 6, sourceGeneration: 1, targetGeneration: 2 };
    for (const staleKind of ['replacement-owner', 'later-generation']) {
      const owner = { id: 'tab-lr', _restoreDeferred: true, _launchPlanGeneration: 2, _modelProcessGeneration: 1,
        _modelExecutionRecipe: { processGeneration: 1 } };
      const hostAttempt = issueHostDeferredRestoreAttempt(owner, launchPlan, transitionClaim);
      if (staleKind === 'replacement-owner') hostAttempt.setRegistryOwner({ id: 'tab-lr', _restoreDeferred: true });
      else hostAttempt.setCoordinatorState({ sessionId: 'tab-lr', generation: 3, status: 'preparing' });
      const result = await runLead.runLeadRouteLaunch({ _isRestore: true,
        _leadModelTransition: transitionClaim,
        _launchLeadRoute: { routeId: 'target-route', model: 'target-model', transitionId,
          transitionRevision: 6, sourceGeneration: 1, targetGeneration: 2, providerThreadId: targetThreadId,
          profileFingerprint, factsRevision, preparedPlan },
        _ptyStartupAttempt: hostAttempt.attempt, _launchModelOverride: 'target-model' }, {
        createAgentType: 'claude',
        stateOverrides: { id: 'tab-lr', cmd: '/opt/claude', args: ['--resume', targetThreadId], cwd: '/work',
          env: {}, preparedLaunchPlan: launchPlan },
        dependencyOverrides: { getSession: hostAttempt.getRegistryOwner,
          dbModule: { getSessionLeadEffort: () => null,
            getCodingModelTransition: () => transition,
            getCodingModelTransitionStagedToken: () => stagedToken } },
      });
      assert.deepEqual(result.spawnCalls, [], `${staleKind} invalidates the host-issued attempt before target PTY spawn`);
    }
  });

  S.it('a routed launch projects session.lead_route { route_id, model } and never the token/env', async () => {
    const out = await runLead.runLeadRouteLaunch({ _launchLeadRoute: { routeId: 'r1', model: 'deepseek-v4p1-flash', contextWindow: 1000000 } });
    assert.ok(out.providerState && out.providerState.session, 'the launch produced a session');
    assert.deepEqual(out.providerState.session.lead_route, { route_id: 'r1', model: 'deepseek-v4p1-flash' });
    // The token / env / base URL must never be projected onto the session object.
    const json = JSON.stringify(out.providerState.session.lead_route);
    assert.equal(json.includes('ctml_'), false, 'no lead token on the projection');
    assert.equal(json.includes('ANTHROPIC_BASE_URL'), false, 'no base URL on the projection');
    assert.equal(json.includes('upstream.invalid'), false, 'no upstream host on the projection');
  });

  S.it('stored route read failure refuses creation instead of falling through to a native launch', async () => {
    const out = await runLead.runLeadRouteLaunch({}, { storedRouteReadFailure: true });
    assert.equal(out.handled, false);
    assert.equal(out.providerState, null);
  });

  S.it('msg._launchLeadRoute === null projects session.lead_route null even though a readiness route exists', async () => {
    const out = await runLead.runLeadRouteLaunch({ _launchLeadRoute: null });
    assert.equal(out.providerState.session.lead_route, null);
  });

  S.it('a plain launch with no _launchLeadRoute at all also projects null (no DB row)', async () => {
    const out = await runLead.runLeadRouteLaunch({});
    assert.equal(out.providerState.session.lead_route, null);
  });

  // -------------------------------------------------------------------------------------------
  // A ROUTED lead (already on the proxy) with a ROUTED pick. It must NOT register a second lead token
  // -- the per-session route token already reaches the proxy -- so ONLY the subagent model changes,
  // from the route model to the reserved worker alias, plus the force flag. Uses this block's fixture.
  // -------------------------------------------------------------------------------------------
  S.it('routed lead + routed pick changes only the subagent model and never calls prepareLeadWorkerProxy', async () => {
    const lead = { _launchLeadRoute: { routeId: 'r1', model: 'deepseek-v4p1-flash', contextWindow: 1000000 } };
    const baseline = await runLead.runLeadRouteLaunch({ ...lead });
    assert.ok(baseline.spawn, 'the routed-lead baseline spawned a PTY');
    assert.equal(baseline.providerState.session.lead_route.route_id, 'r1', 'the baseline really is a routed lead');
    assert.deepEqual(baseline.registrations[0], {
      ctmSessionId: 'tab-lr', purpose: 'routed-primary', delegateScope: true, aliases: ['r1'],
      bindings: [{ alias: 'r1', wireModelId: 'deepseek-v4p1-flash', harness: 'claude-code', metadataRevision: 'a'.repeat(64) }],
      processGeneration: 1, providerThreadId: 'x', harness: 'claude-code',
    }, 'trusted routed lead registration keeps exact primary tuple and grants only stored-pick scope');

    let proxyCalls = 0;
    const routed = await runLead.runLeadRouteLaunch(
      { ...lead },
      {
        resolveSubagentPick: async () => ({ kind: 'routed', agent: 'claude', model: 'deepseek-x', routeId: 'r1', alias: 'r1', effort: '', source: 'session', metadataRevision: 'a'.repeat(64) }),
        prepareLeadWorkerProxy: async () => { proxyCalls += 1; return { ok: true, token: 'ctml_test', env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1/r/anthropic-oauth', ANTHROPIC_AUTH_TOKEN: 'ctml_test' } }; },
      },
    );

    assert.equal(proxyCalls, 0, 'a routed lead already reaches the proxy -- no second registration');
    assert.deepEqual(routed.spawn.args, baseline.spawn.args, 'a routed-lead pick never touches argv');
    assert.deepEqual(routed.providerState.session.subagent_pick, { kind: 'routed', model: 'deepseek-x', effort: null, source: 'session', origin: '' });

    // Exactly two keys differ: the subagent model (route model -> worker alias) and the new force
    // flag. Every other key -- including the lead's own ANTHROPIC_DEFAULT_*_MODEL pins -- is
    // byte-identical, which is what "only the subagent model changes" means.
    const norm = (env) => { const e = { ...env }; delete e.CTM_MODEL_PROCESS_GENERATION; return e; };
    const before = norm(baseline.spawn.env);
    const after = norm(routed.spawn.env);
    const changed = {};
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (before[key] !== after[key]) changed[key] = [before[key], after[key]];
    }
    assert.deepEqual(changed, {
      CLAUDE_CODE_SUBAGENT_MODEL: ['deepseek-v4p1-flash', 'memda-worker'],
      CLAUDE_CODE_SUBAGENT_MODEL_FORCE: [undefined, '1'],
    });
  });

  registerNativeModelBackfillCases({ S, runLead, assert, fs, os, path });
});
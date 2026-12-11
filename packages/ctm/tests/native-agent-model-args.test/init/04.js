'use strict';
const S = require('../state');
const assert = require('node:assert/strict');



S.describe('target launch-plan rebind contract', () => {
  const { rebindCodexForkLaunchPlan } = require('../../../lib/launch-model-override');
  const sourceThreadId = '5e55bc70-5e55-7207-8442-60e79425879a';
  const targetThreadId = '5e550684-5e55-7453-8f28-3846bca381f1';
  const sourceCheckpointId = '5e5560bf-5e55-7046-8247-86fdc5b00c9f';
  const targetSnapshot = {
    complete: true, sourceThreadId: targetThreadId, generation: 'a'.repeat(64),
    checkpoint: { kind: 'codex-last-turn', id: sourceCheckpointId },
    rolloutInfo: { rolloutPath: '/tmp/codex-target-rollout.jsonl', fileSize: 4096, modifiedAt: '2026-10-14T00:00:00.000Z', mtimeMs: 1791936000000 },
    resolved: { ctmSessionId: 'wp4b-session', agent_session_id: targetThreadId,
      provider_resume_id: targetThreadId, jsonl_path: '/tmp/codex-target-rollout.jsonl' },
  };

  S.it('rebinds the exact source resume and target metadata without changing the reserved plan or generation', () => {
    const launchPlan = Object.freeze({
      generation: 17, agentType: 'codex',
      args: Object.freeze(['--yolo', '-m', 'target-model', 'resume', sourceThreadId]),
      resume: Object.freeze({ sessionId: sourceThreadId, providerResumeId: sourceThreadId,
        rolloutInfo: Object.freeze({ rolloutPath: '/tmp/source-rollout.jsonl', fileSize: 512 }) }),
      maintenance: Object.freeze({ codexHealth: Object.freeze({
        args: Object.freeze(['--yolo', '-m', 'target-model', 'resume', sourceThreadId]),
        mcpReport: Object.freeze({ disabled: [] }), skillReport: Object.freeze({ repaired: ['skill-a'], invalid: [] }),
      }) }),
    });
    const before = structuredClone(launchPlan);
    const result = rebindCodexForkLaunchPlan({ launchPlan, sourceProviderThreadId: sourceThreadId,
      targetProviderThreadId: targetThreadId, sourceCheckpointId, targetSnapshot });
    assert.equal(result.ok, true);
    assert.notEqual(result.launchPlan, launchPlan);
    assert.equal(result.launchPlan.generation, 17);
    assert.deepEqual(result.launchPlan.args, ['--yolo', '-m', 'target-model', 'resume', targetThreadId]);
    assert.deepEqual(result.launchPlan.maintenance.codexHealth.args,
      ['--yolo', '-m', 'target-model', 'resume', targetThreadId],
    'the argv projection consumed by resolve-launch-params is rebound with the final plan');
    assert.deepEqual(result.launchPlan.maintenance.codexHealth.skillReport,
      { repaired: ['skill-a'], invalid: [] }, 'health reports survive the argv rebind');
    assert.equal(result.launchPlan.resume.sessionId, targetThreadId);
    assert.equal(result.launchPlan.resume.providerResumeId, targetThreadId);
    assert.equal(result.launchPlan.resume.rolloutInfo, targetSnapshot.rolloutInfo);
    assert.deepEqual(result.launchPlan.resume.resolved, targetSnapshot.resolved);
    assert.deepEqual(launchPlan, before, 'the reserved source recipe remains unchanged');
  });

  S.it('uses the exact source provider recipe to replace --last, converts only plain interactive plans, and refuses unknown subcommands', () => {
    const last = rebindCodexForkLaunchPlan({
      launchPlan: { generation: 17, agentType: 'codex', args: ['--yolo', 'resume', '--last'],
        resume: { sessionId: sourceThreadId, providerResumeId: sourceThreadId } },
      sourceProviderThreadId: sourceThreadId, targetProviderThreadId: targetThreadId,
      sourceCheckpointId, targetSnapshot,
    });
    assert.equal(last.ok, true);
    assert.deepEqual(last.launchPlan.args, ['--yolo', 'resume', targetThreadId]);
    const plain = rebindCodexForkLaunchPlan({
      launchPlan: { generation: 17, agentType: 'codex', args: ['--yolo', '-c', 'model=source'], resume: null },
      sourceProviderThreadId: sourceThreadId, targetProviderThreadId: targetThreadId,
      sourceCheckpointId, targetSnapshot,
    });
    assert.equal(plain.ok, true);
    assert.deepEqual(plain.launchPlan.args, ['--yolo', '-c', 'model=source', 'resume', targetThreadId]);
    assert.equal(rebindCodexForkLaunchPlan({
      launchPlan: { generation: 17, agentType: 'codex', args: ['exec', 'resume', sourceThreadId] },
      sourceProviderThreadId: sourceThreadId, targetProviderThreadId: targetThreadId,
      sourceCheckpointId, targetSnapshot,
    }).reason, 'codex_resume_recipe_unsupported');
  });

  S.it('reconstructs a native Codex source resume from a plain interactive launch without dropping policy/config args', () => {
    const { ensureCodexResumeTarget } = require('../../../lib/launch-model-override');
    const threadId = '01234567-89ab-cdef-0123-456789abcdef';
    const plainArgs = ['--yolo', '-c', 'sandbox_mode="workspace-write"', '-c', 'model=x'];
    const result = ensureCodexResumeTarget(plainArgs, threadId);
    assert.equal(result.ok, true);
    assert.deepEqual(result.args, [...plainArgs, 'resume', threadId]);
    assert.deepEqual(plainArgs, ['--yolo', '-c', 'sandbox_mode="workspace-write"', '-c', 'model=x'], 'captured source args stay immutable');
    assert.deepEqual(ensureCodexResumeTarget(['--yolo', 'resume', '--last'], threadId), {
      ok: true, args: ['--yolo', 'resume', threadId],
    });
    assert.equal(ensureCodexResumeTarget(['exec', 'resume', '--last'], threadId).ok, false);
  });

  S.it('refuses stale source ownership, mismatched last-turn checkpoints, and non-Codex launch plans', () => {
    const base = { launchPlan: { generation: 17, agentType: 'codex', args: ['resume', sourceThreadId],
      resume: { sessionId: sourceThreadId } }, sourceProviderThreadId: sourceThreadId,
    targetProviderThreadId: targetThreadId, sourceCheckpointId, targetSnapshot };
    assert.equal(rebindCodexForkLaunchPlan({ ...base, sourceProviderThreadId: targetThreadId }).reason,
      'source_thread_mismatch');
    assert.equal(rebindCodexForkLaunchPlan({ ...base,
      targetSnapshot: { ...targetSnapshot, checkpoint: { id: 'other-turn' } } }).reason,
    'fork_checkpoint_mismatch');
    assert.equal(rebindCodexForkLaunchPlan({
      ...base, launchPlan: { ...base.launchPlan, agentType: 'claude' },
    }).reason, 'fork_harness_unsupported');
  });
});

// ---------------------------------------------------------------------------------------------
// The PURE Claude
// same-thread resume normalizer. A Claude lead changing model/route continues its own native
// transcript, so the recorded argv must name the CANONICAL source thread -- never an old startup
// selector -- and the original positional startup prompt must never be replayed.
// ---------------------------------------------------------------------------------------------
S.describe('Claude same-thread resume normalization', () => {
  const { ensureClaudeResumeTarget } = require('../../../lib/launch-model-override');
  const canonical = '5e55b4c0-5e55-4b89-87e5-fabb4a03faa9';
  const staleParent = '11111111-2222-3333-4444-555555555555';
  const otherThread = '99999999-8888-7777-6666-555555555555';

  S.it('normalizes a fresh --session-id startup into exactly --resume <canonical> and drops the startup prompt', () => {
    const argv = ['--session-id', canonical, 'fix the failing build'];
    const result = ensureClaudeResumeTarget(argv, canonical);
    assert.deepEqual(result, { ok: true, args: ['--resume', canonical] });
    assert.deepEqual(argv, ['--session-id', canonical, 'fix the failing build'], 'the caller argv is never mutated');
  });

  S.it('replaces every conversation alias with the canonical owner thread, stale parent selectors included', () => {
    for (const argv of [
      ['--resume', canonical],
      ['--resume'],
      ['--continue'],
      ['-c'],
      ['--session-id=' + canonical],
      ['--resume', otherThread],
      ['--resume', staleParent, 'a prompt'],
      ['-r', otherThread],
      ['-r' + otherThread],
      ['--session-id', canonical, '--resume', otherThread],
    ]) {
      const result = ensureClaudeResumeTarget(argv, canonical);
      assert.deepEqual(result, { ok: true, args: ['--resume', canonical] }, JSON.stringify(argv));
    }
    // No new id is ever minted: the produced resume id is the canonical one, byte for byte.
    assert.equal(ensureClaudeResumeTarget(['--continue'], canonical).args[1], canonical);
  });

  S.it('preserves permission/settings/MCP/model/effort options and their operand boundaries', () => {
    const argv = ['--permission-mode', 'plan', '--settings', '/tmp/s.json', '--setting-sources', 'user,project',
      '--mcp-config', '/tmp/m.json', '--strict-mcp-config', '--model', 'opus', '--effort', 'high', '--add-dir', '/tmp',
      '--session-id', canonical, 'the original task'];
    const result = ensureClaudeResumeTarget(argv, canonical);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.args, ['--resume', canonical, '--permission-mode', 'plan', '--settings', '/tmp/s.json',
      '--setting-sources', 'user,project', '--mcp-config', '/tmp/m.json', '--strict-mcp-config', '--model', 'opus',
      '--effort', 'high', '--add-dir', '/tmp']);
  });

  S.it('never reads an option operand that merely spells --resume/--session-id as a selector', () => {
    // `--settings` is `required`, so its operand is the literal text `--resume` -- an operand, not a
    // selector to strip, and the canonical resume is still added exactly once.
    const result = ensureClaudeResumeTarget(['--settings', '--resume'], canonical);
    assert.equal(result.ok, true);
    assert.deepEqual(result.args, ['--resume', canonical, '--settings', '--resume']);
    // A short cluster's attached remainder is its value (`combineFlagAndOptionalValue`), so `-dc`
    // is `-d c`, not a `-c` continue selector.
    assert.deepEqual(ensureClaudeResumeTarget(['-dc'], canonical), { ok: true, args: ['--resume', canonical, '-dc'] });
    assert.deepEqual(ensureClaudeResumeTarget(['-n', 'a title', '--session-id', canonical], canonical),
      { ok: true, args: ['--resume', canonical, '-n', 'a title'] });
    // The produced argv is what the EXISTING reader must see: the canonical id is the FIRST
    // `--resume` operand, even when another option's own operand spells `--resume`/`--session-id`.
    const tricky = ensureClaudeResumeTarget(['--append-system-prompt', '--resume', '--session-id', canonical, 'old task'], canonical);
    assert.deepEqual(tricky, { ok: true,
      args: ['--resume', canonical, '--append-system-prompt', '--resume'] });
    assert.equal(S.extractResumeTarget('claude', tricky.args).sessionId, canonical);
  });

  S.it('handles inline, cluster and attached selector forms', () => {
    assert.deepEqual(ensureClaudeResumeTarget(['-cr', canonical], canonical), { ok: true, args: ['--resume', canonical] });
    assert.deepEqual(ensureClaudeResumeTarget(['-r=' + canonical], canonical), { ok: true, args: ['--resume', canonical] });
    assert.deepEqual(ensureClaudeResumeTarget(['--session-id=' + canonical, 'prompt'], canonical),
      { ok: true, args: ['--resume', canonical] });
  });

  S.it('drops a fork modifier for a recorded thread, keeps an output-replay flag, and removes --from-pr', () => {
    assert.deepEqual(ensureClaudeResumeTarget(['--fork-session', '--model', 'opus'], canonical),
      { ok: true, args: ['--resume', canonical, '--model', 'opus'] });
    // `--replay-user-messages` names no conversation identity: it is preserved with every other option.
    assert.deepEqual(ensureClaudeResumeTarget(['--replay-user-messages', '--session-id', canonical], canonical),
      { ok: true, args: ['--resume', canonical, '--replay-user-messages'] });
    assert.deepEqual(ensureClaudeResumeTarget(['--from-pr', '123', '--session-id', canonical], canonical),
      { ok: true, args: ['--resume', canonical] });
    assert.deepEqual(ensureClaudeResumeTarget(['--model', 'opus', '--', 'prompt'], canonical),
      { ok: true, args: ['--resume', canonical, '--model', 'opus'] });
    assert.deepEqual(ensureClaudeResumeTarget(['--', '--resume', canonical], canonical),
      { ok: true, args: ['--resume', canonical] }, 'a selector after the terminator is a prompt, not an option');
    assert.deepEqual(ensureClaudeResumeTarget(['--resume', canonical], canonical),
      { ok: true, args: ['--resume', canonical] });
  });

  S.it('keeps a mixed short cluster’s non-selector members and their operands instead of dropping flags', () => {
    assert.deepEqual(ensureClaudeResumeTarget(['-pc'], canonical), { ok: true, args: ['--resume', canonical, '-p'] });
    assert.deepEqual(ensureClaudeResumeTarget(['-cd', 'foo'], canonical), { ok: true, args: ['--resume', canonical, '-d', 'foo'] });
    assert.deepEqual(ensureClaudeResumeTarget(['-cdfoo'], canonical), { ok: true, args: ['--resume', canonical, '-dfoo'] });
    // `d` takes the attached `p` as its VALUE, so there is no selector in this token at all.
    assert.deepEqual(ensureClaudeResumeTarget(['-dp'], canonical), { ok: true, args: ['--resume', canonical, '-dp'] });
    assert.deepEqual(ensureClaudeResumeTarget(['-cr', canonical], canonical), { ok: true, args: ['--resume', canonical] });
  });

  S.it('refuses a non-UUID canonical id, an unknown option, a malformed operand and a subcommand instead of guessing', () => {
    assert.deepEqual(ensureClaudeResumeTarget(['--resume', canonical], 'not-a-uuid'),
      { ok: false, reason: 'claude_resume_target_invalid' });
    assert.deepEqual(ensureClaudeResumeTarget(['--resume', canonical], ''), { ok: false, reason: 'claude_resume_target_invalid' });
    assert.deepEqual(ensureClaudeResumeTarget(null, canonical), { ok: false, reason: 'claude_resume_target_invalid' });
    for (const argv of [['--not-an-option'], ['doctor'], ['mcp', 'list'], ['--session-id'], ['--resume', canonical, 42]]) {
      assert.deepEqual(ensureClaudeResumeTarget(argv, canonical), { ok: false, reason: 'claude_resume_argv_unsupported' },
        JSON.stringify(argv));
    }
  });

  S.it('is idempotent: normalizing an already-normalized argv changes nothing', () => {
    const once = ensureClaudeResumeTarget(['--session-id', canonical, 'prompt'], canonical);
    const twice = ensureClaudeResumeTarget(once.args, canonical);
    assert.deepEqual(twice, once);
  });
});

S.describe('child model execution recipe', () => {
  const { applyModelExecutionRecipeToSpawnEnv } = require('../../../lib/session-create/provider-process');
  S.it('overwrites user supplied recipe data from the actual spawn plan and deletes stale invalid metadata', () => {
    const env = { CTM_MODEL_EXECUTION_RECIPE: 'user-forged', FOO: 'bar' };
    const recipe = { version: 1, ctmSessionId: 'session-1', processGeneration: 9, harness: 'codex-cli',
      providerThreadId: '5e55bc70-5e55-7207-8442-60e79425879a', routeId: null, wireModelId: null,
      profileFingerprint: null, factsRevision: null, transitionId: 'transition-1' };
    assert.deepEqual(applyModelExecutionRecipeToSpawnEnv(env, recipe), {
      FOO: 'bar', CTM_MODEL_EXECUTION_RECIPE: JSON.stringify(recipe),
    });
    assert.deepEqual(env, { CTM_MODEL_EXECUTION_RECIPE: 'user-forged', FOO: 'bar' });
    assert.deepEqual(applyModelExecutionRecipeToSpawnEnv(env, { ...recipe, processGeneration: 0 }), { FOO: 'bar' });
  });
});

// ---------------------------------------------------------------------------------------------
// The persisted session_lead_token row
// is what lets a CTM restart that ADOPTS a surviving PTY host re-register the lead's token. The
// launch path writes it on register and deletes it on revoke; adopt puts the same token back into
// the supervisor registry, restores the session-to-token map, and returns { route_id, model }.
// Injected fakes only -- no real proxy, no DB, no network. Added here, not a new file.
// ---------------------------------------------------------------------------------------------
S.describe('lead token persistence + adoption', () => {
  const { prepareLeadRoute, revokeLeadRouteForSession, adoptLeadRouteForSession,
    adoptStagedLeadRouteForSession, actualLeadRouteOwner, _internals } = require('../../../lib/session-create/lead-route-launch');

  // Fake supervisor/readiness: no proxy, no network. Registrations mint a distinct token each call.
  function fakes({ adoptOk = true, adoptThrows = false, running = true } = {}) {
    const calls = { registered: [], revoked: [], adopted: [], started: 0 };
    let seq = 0;
    const supervisor = {
      DEFAULT_PORT: 3459,
      isRunning: () => running,
      start: () => { calls.started += 1; return { ok: true }; },
      registerLeadToken: async ({ ctmSessionId, aliases }) => {
        seq += 1;
        const token = 'ctml_' + String(seq).padStart(4, '0') + 'a'.repeat(28);
        calls.registered.push({ ctmSessionId, aliases, token });
        return { ok: true, token };
      },
      revokeLeadToken: async (token) => { calls.revoked.push(token); return { ok: true }; },
      adoptLeadToken: async (arg) => {
        if (adoptThrows) throw new Error('boom');
        calls.adopted.push(arg);
        return adoptOk ? { ok: true } : { ok: false, reason: 'proxy_unavailable' };
      },
    };
    const readiness = {
      resolveRoute: async ({ route, model, agent }) => ({ alias: route, model, agent, baseUrl: 'http://upstream.invalid', upstreamApis: ['anthropic-messages'], deployment: {
        version: 1, providerId: route, routeId: route, wireModelId: model, identityId: model,
        factsRevision: 'a'.repeat(64), protocol: 'anthropic-messages', contextTokens: 1000000,
        inputTokens: null, maxOutputTokens: 65536, limitsSource: 'vendor', sourceKey: 'test-vendor',
        observedAt: '2026-10-13T00:00:00.000Z', inputModalities: ['text'], toolCalling: null, reasoningLevels: [],
      } }),
      waitForProxyHealth: async () => true,
      pushRoutesIfNeeded: async () => {},
      probeUpstream: async () => {},
      profileLoader: async ({ deployment }) => ({ fingerprint: 'f'.repeat(64), factsRevision: deployment.factsRevision,
        catalogPath: null, artifactBytes: 0, effectiveContext: 1000000, autoCompactThreshold: null,
        historyKinds: ['text'], nativeCompact: 'unsupported', evidenceReceipt: 'test-profile',
        contextEnv: { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(deployment.contextTokens) } }),
    };
    return { supervisor, readiness, calls };
  }

  function fakeStore({ row = null, throwOnSet = false } = {}) {
    const calls = { set: [], deleted: [] };
    return {
      calls,
      store: {
        setSessionLeadToken: (arg) => { calls.set.push(arg); if (throwOnSet) throw new Error('db down'); return arg; },
        deleteSessionLeadToken: (id) => { calls.deleted.push(id); return 1; },
        getSessionLeadRoute: () => null,
        getCodingModelTransition: () => null,
        getSessionLeadToken: () => row,
      },
    };
  }

  S.it('a successful launch persists exact profile, generation and route binding ownership', async () => {
    const { supervisor, readiness, calls } = fakes();
    const { store, calls: storeCalls } = fakeStore();
    const lr = await prepareLeadRoute(
      { sessionId: 'wp6a', agent: 'claude', routeId: 'portkey-openai', model: 'gpt-5-codex', plannedGeneration: 1 },
      { supervisor, readiness, store },
    );
    assert.equal(lr.ok, true);
    assert.equal(lr.alias, 'portkey-openai');
    assert.deepEqual(storeCalls.set, [{
      ctmSessionId: 'wp6a', agent: 'claude', routeId: 'portkey-openai', alias: 'portkey-openai', model: 'gpt-5-codex', token: lr.token,
      bindings: [{ alias: 'portkey-openai', wireModelId: 'gpt-5-codex', harness: 'claude-code', metadataRevision: 'a'.repeat(64) }],
      profileFingerprint: 'f'.repeat(64), factsRevision: 'a'.repeat(64), processGeneration: 1, transitionId: null, providerThreadId: null,
    }]);
    assert.equal(calls.registered.length, 1);
    revokeLeadRouteForSession('wp6a', { supervisor, store });
    assert.deepEqual(storeCalls.deleted, [{ ctmSessionId: 'wp6a', token: lr.token, processGeneration: 1, transitionId: null }]);
  });

  S.it('a token persistence failure revokes the target token and refuses launch', async () => {
    const { supervisor, readiness, calls } = fakes();
    const { store } = fakeStore({ throwOnSet: true });
    const lr = await prepareLeadRoute(
      { sessionId: 'wp6a-throw', agent: 'claude', routeId: 'r1', model: 'm', plannedGeneration: 1 },
      { supervisor, readiness, store },
    );
    assert.equal(lr.ok, false);
    assert.equal(lr.reason, 'token_persist_failed');
    assert.equal(calls.registered.length, 1);
    assert.equal(calls.revoked.length, 1);
  });

  S.it('adoption with exact replay fields forwards tuple and generation', async () => {
    const token = 'ctml_' + 'c'.repeat(32);
    const { supervisor, calls } = fakes();
    const bindings = [{ alias: 'portkey-openai', wireModelId: 'gpt-5-codex', harness: 'claude-code', metadataRevision: 'a'.repeat(64) }];
    const transitionId = 'transition-wp6b';
    const row = { ctm_session_id: 'wp6b', agent: 'claude', route_id: 'portkey-openai', alias: 'portkey-openai', model: 'gpt-5-codex', token, bindings, process_generation: 4, profile_fingerprint: 'f'.repeat(64), facts_revision: 'a'.repeat(64), transition_id: transitionId, provider_thread_id: 'thread-4', created_at: 'now' };
    const { store } = fakeStore({ row });
    store.getSessionLeadRoute = () => ({ route_id: row.route_id, model: row.model, profile_fingerprint: row.profile_fingerprint, facts_revision: row.facts_revision, process_generation: 4, transition_id: transitionId });
    store.getCodingModelTransition = () => ({ state: 'committed', target_generation: 4, target_recipe: { providerThreadId: 'thread-4', routeId: row.route_id, wireModelId: row.model, profileFingerprint: row.profile_fingerprint } });
    const actual = actualLeadRouteOwner('wp6b', { version: 1, ctmSessionId: 'wp6b', processGeneration: 4,
      harness: 'claude-code', providerThreadId: 'thread-4', routeId: row.route_id, wireModelId: row.model,
      profileFingerprint: row.profile_fingerprint, factsRevision: row.facts_revision, transitionId }, () => true);
    const route = await adoptLeadRouteForSession('wp6b', { supervisor, store }, actual);
    assert.equal(route.route_id, 'portkey-openai');
    assert.equal(route.model, 'gpt-5-codex');
    assert.deepEqual(calls.adopted, [{ token, ctmSessionId: 'wp6b', purpose: 'routed-primary', delegateScope: true,
      aliases: ['portkey-openai'], bindings, processGeneration: 4, harness: 'claude-code',
      providerThreadId: 'thread-4', transitionId }]);
    // The map is restored: the following revoke revokes that same token.
    revokeLeadRouteForSession('wp6b', { supervisor, store });
    assert.deepEqual(calls.revoked, [token]);
    _internals._leadTokensBySession.delete('wp6b');
  });

  S.it('restart adopts only an exact matching awaiting target recipe and staged token', async () => {
    const token = 'ctml_' + 'e'.repeat(32);
    const { supervisor, calls } = fakes();
    const transition = { transition_id: 'transition-awaiting-1', ctm_session_id: 'wp4b-stage',
      revision: 5, source_generation: 4, target_generation: 5, state: 'awaiting_turn',
      target_recipe: { id: 'target-recipe', sessionId: 'wp4b-stage', providerThreadId: 'target-thread',
        harness: 'codex-cli', providerId: 'r1', routeId: 'r1', wireModelId: 'target-model',
        processGeneration: 5, profileFingerprint: 'f'.repeat(64), factsRevision: 'a'.repeat(64) } };
    const staged = { ctm_session_id: 'wp4b-stage', agent: 'codex', route_id: 'r1', alias: 'r1',
      model: 'target-model', token, bindings: [{ alias: 'r1', wireModelId: 'target-model', harness: 'codex-cli', metadataRevision: 'a'.repeat(64) }],
      process_generation: 5, transition_id: transition.transition_id, profile_fingerprint: 'f'.repeat(64),
      facts_revision: 'a'.repeat(64), provider_thread_id: 'target-thread' };
    const actual = actualLeadRouteOwner('wp4b-stage', { version: 1, ctmSessionId: 'wp4b-stage', processGeneration: 5,
      harness: 'codex-cli', providerThreadId: 'target-thread', routeId: 'r1', wireModelId: 'target-model',
      profileFingerprint: 'f'.repeat(64), factsRevision: 'a'.repeat(64), transitionId: transition.transition_id }, () => true);
    const route = await adoptStagedLeadRouteForSession('wp4b-stage', { supervisor }, { actual, transition, staged });
    assert.equal(route.route_id, 'r1');
    assert.equal(route.ownership.staged, true);
    assert.deepEqual(calls.adopted, [{ token, ctmSessionId: 'wp4b-stage', purpose: 'routed-primary', delegateScope: true,
      aliases: ['r1'], bindings: staged.bindings, processGeneration: 5, harness: 'codex-cli',
      providerThreadId: 'target-thread', transitionId: transition.transition_id }]);
    const mismatch = await adoptStagedLeadRouteForSession('wp4b-stage', { supervisor }, {
      actual: { ...actual, providerThreadId: 'source-thread' }, transition, staged,
    });
    assert.equal(mismatch, null);
    assert.equal(calls.adopted.length, 1, 'the host receipt mismatch never replays staged credentials');
    _internals._leadTokensBySession.delete('wp4b-stage');
  });

  S.it('legacy adoption without exact replay fields refuses and does not restore the token map', async () => {
    const token = 'ctml_' + 'b'.repeat(32);
    const { supervisor, calls } = fakes();
    const { store } = fakeStore({ row: { ctm_session_id: 'wp2-legacy', agent: 'claude', route_id: 'r1', alias: 'r1', model: 'm', token } });
    assert.equal(await adoptLeadRouteForSession('wp2-legacy', { supervisor, store }), null);
    assert.equal(calls.adopted.length, 0);
    _internals._leadTokensBySession.delete('wp2-legacy');
  });

  S.it('no row: adopt returns null and never calls the supervisor', async () => {
    const { supervisor, calls } = fakes();
    const { store } = fakeStore({ row: null });
    assert.equal(await adoptLeadRouteForSession('wp6b-none', { supervisor, store }), null);
    assert.equal(calls.adopted.length, 0);
  });

  S.it('an adopt failure returns null and never rejects (ok:false and a throw)', async () => {
    const token = 'ctml_' + 'd'.repeat(32);
    const row = { ctm_session_id: 'wp6b-fail', agent: 'claude', route_id: 'r1', alias: 'r1', model: 'm', token, created_at: 'now' };
    const refused = fakes({ adoptOk: false });
    assert.equal(await adoptLeadRouteForSession('wp6b-fail', { supervisor: refused.supervisor, store: fakeStore({ row }).store }), null);
    const threw = fakes({ adoptThrows: true });
    assert.equal(await adoptLeadRouteForSession('wp6b-fail2', { supervisor: threw.supervisor, store: fakeStore({ row }).store }), null);
  });

  // server.js's two PTY-exit handlers call revokeLeadRouteForSession for every non-worker
  // session, so it MUST be a silent no-op for the (many) sessions that never had a lead token --
  // no supervisor call and no store write, and it never throws.
  S.it('revokeLeadRouteForSession on a session with no live token is a no-op: no supervisor and no store calls', () => {
    const { supervisor, calls } = fakes();
    const { store, calls: storeCalls } = fakeStore();
    assert.doesNotThrow(() => revokeLeadRouteForSession('wp6f-never-had-a-token', { supervisor, store }));
    assert.equal(calls.revoked.length, 0, 'the supervisor is never asked to revoke');
    assert.equal(storeCalls.deleted.length, 0, 'no store delete for a session with no token');
  });
});
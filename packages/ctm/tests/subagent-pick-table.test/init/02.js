'use strict';
// @test-inputs: ../../../lib/native-lead-settings-argv.js
const S = require('../state');
const pfakeSupervisor = require('../parts/01-fake-supervisor');
const assert = require('node:assert/strict');



S.describe('native-Claude-lead proxy registration', () => {
  S.it('prepareLeadWorkerProxy registers/persists the exact native mTLS union and injects NO env', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const fr = pfakeSupervisor.fakeReadiness();
    const sc = pfakeSupervisor.fakeSettingsClient();
    const storeCalls = [];
    const store = { setSessionLeadToken: (row) => { storeCalls.push(row); return row; } };

    const out = await S.prepareLeadWorkerProxy({ sessionId: 'wp4a', plannedGeneration: 12,
      providerThreadId: 'native-wp4a-thread' }, { supervisor: fs.supervisor, readiness: fr.readiness, store: store, settingsClient: sc.client, getNativeBaseUrl: () => S.NATIVE_ENDPOINT });

    assert.equal(out.ok, true);
    const lease = sc.leases[0];
    assert.deepEqual(fs.calls.registered, [{ ctmSessionId: 'wp4a', purpose: 'native-claude-passthrough', delegateScope: true,
      aliases: ['anthropic-oauth'], bindings: [], processGeneration: 12, harness: 'claude-code',
      providerThreadId: 'native-wp4a-thread', nativeTransport: 'mtls-v1',
      nativeCertFingerprint: lease.fingerprint, nativeSettingsRef: lease.settingsRef, token: out.token }]);
    assert.deepEqual(storeCalls, [{
      ctmSessionId: 'wp4a', agent: 'claude', routeId: '@subagent-pick', alias: 'anthropic-oauth', model: 'memda-worker', token: out.token,
      bindings: [], processGeneration: 12, transitionId: null, providerThreadId: 'native-wp4a-thread',
      profileFingerprint: null, factsRevision: null,
      nativeTransport: 'mtls-v1', nativeCertFingerprint: lease.fingerprint, nativeSettingsRef: lease.settingsRef,
    }]);
    assert.equal(out.ownership.purpose, 'native-claude-passthrough');
    assert.equal(out.ownership.routeId, null, 'native auth ownership is not a routed primary');
    assert.equal(out.ownership.nativeTransport, 'mtls-v1');
    assert.equal(out.ownership.nativeCertFingerprint, lease.fingerprint);
    assert.equal(out.ownership.nativeSettingsRef, lease.settingsRef);
    // The four transport values live in the generated `--settings` payload, so
    // NOTHING is injected into the spawn env — in particular no bearer token and no base URL.
    assert.deepEqual(out.env, {}, 'the native carrier injects zero env keys');
    assert.equal(Object.keys(out.env).length, 0, 'the lead model and the caller auth are untouched');
    assert.equal(fr.calls.health, 1);
  });

  S.it('a second call revokes the first token through the owner phases', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const fr = pfakeSupervisor.fakeReadiness();
    // A FULL store fake: the native owner's row phase is a REAL delete now, so a store without the callback
    // would (correctly) make the second prepare refuse instead of revoking.
    const rowDeletes = [];
    let deleted = 0;
    const store = {
      setSessionLeadToken: (row) => row,
      deleteSessionLeadToken: async (row) => { rowDeletes.push(row.token); deleted += 1; return 1; },
    };

    const target = { sessionId: 'wp4b', plannedGeneration: 13, providerThreadId: 'native-wp4b-thread' };
    const first = await S.prepareLeadWorkerProxy(target, { supervisor: fs.supervisor, readiness: fr.readiness, store: store, settingsClient: pfakeSupervisor.fakeSettingsClient().client, getNativeBaseUrl: () => S.NATIVE_ENDPOINT });
    const second = await S.prepareLeadWorkerProxy(target, { supervisor: fs.supervisor, readiness: fr.readiness, store: store, settingsClient: pfakeSupervisor.fakeSettingsClient().client, getNativeBaseUrl: () => S.NATIVE_ENDPOINT });

    assert.equal(second.ok, true, 'a confirmed prior revoke permits the replacement');
    assert.notEqual(second.token, first.token);
    assert.deepEqual(fs.calls.revoked, [first.token], 'the exact first grant is revoked');
    assert.deepEqual(rowDeletes, [first.token], 'and its durable row exactly once');
    assert.equal(deleted, 1);
    assert.equal(S.getLeadTokenOwnership('wp4b').token, second.token, 'the replacement is the current owner');
    await S.revokeLeadRouteForSessionAsync('wp4b', second.ownership, { supervisor: fs.supervisor, store });
  });

  S.it('a registration failure is a typed refusal and persists nothing', async () => {
    const fs = pfakeSupervisor.fakeSupervisor({ registerOk: false });
    const fr = pfakeSupervisor.fakeReadiness();
    const store = { setSessionLeadToken: () => { throw new Error('must not persist'); } };

    const out = await S.prepareLeadWorkerProxy({ sessionId: 'wp4c', plannedGeneration: 14,
      providerThreadId: 'native-wp4c-thread' }, { supervisor: fs.supervisor, readiness: fr.readiness, store: store, settingsClient: pfakeSupervisor.fakeSettingsClient().client, getNativeBaseUrl: () => S.NATIVE_ENDPOINT });
    assert.equal(out.ok, false);
    assert.equal(out.reason, 'token_failed');
  });

  S.it('a failed native owner write refuses injection and revokes the minted token', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const fr = pfakeSupervisor.fakeReadiness();
    const store = { setSessionLeadToken: async () => { throw new Error('owner write failed'); },
      deleteSessionLeadToken: async () => 1 };
    const out = await S.prepareLeadWorkerProxy({ sessionId: 'wp4c-write', plannedGeneration: 141,
      providerThreadId: 'native-wp4c-write-thread' }, { supervisor: fs.supervisor, readiness: fr.readiness, store, settingsClient: pfakeSupervisor.fakeSettingsClient().client, getNativeBaseUrl: () => S.NATIVE_ENDPOINT });
    assert.equal(out.ok, false);
    assert.equal(out.reason, 'token_persist_failed');
    assert.equal(fs.calls.revoked.length, 1, 'the token minted before persistence failure is revoked');
  });

  S.it('an unhealthy proxy is a typed refusal', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const fr = pfakeSupervisor.fakeReadiness({ healthThrows: true });
    const store = { setSessionLeadToken: () => { throw new Error('must not persist'); } };

    const out = await S.prepareLeadWorkerProxy({ sessionId: 'wp4d', plannedGeneration: 15,
      providerThreadId: 'native-wp4d-thread' }, { supervisor: fs.supervisor, readiness: fr.readiness, store: store, settingsClient: pfakeSupervisor.fakeSettingsClient().client, getNativeBaseUrl: () => S.NATIVE_ENDPOINT });
    assert.equal(out.ok, false);
    assert.equal(out.reason, 'proxy_unhealthy');
    assert.deepEqual(fs.calls.registered, [], 'no token is minted when the proxy never becomes healthy');
  });

  S.it('adopt on a @subagent-pick row re-registers the token and returns null', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const token = 'ctml_' + 'e'.repeat(32);
    const store = {
      getSessionLeadToken: () => ({
        ctm_session_id: 'wp4e', agent: 'claude', route_id: S.SUBAGENT_PICK_ROUTE_ID,
        alias: 'anthropic-oauth', model: 'memda-worker', token: token, created_at: 'now',
        process_generation: 16, provider_thread_id: 'native-wp4e-thread', bindings: [],
        profile_fingerprint: null, facts_revision: null, transition_id: null,
      }),
      deleteSessionLeadToken: () => 1,
    };

    const host = pfakeSupervisor.currentHostFixture('wp4e', 16, 'claude-code', 'native-wp4e-thread');
    const actual = S.actualLeadRouteOwner('wp4e', host.recipe, host.current);
    assert.deepEqual(actual, { sessionId: 'wp4e', processGeneration: 16, harness: 'claude-code',
      providerThreadId: 'native-wp4e-thread', routeId: null, model: null, wireModelId: null,
      profileFingerprint: null, factsRevision: null, transitionId: null });
    const route = await S.adoptLeadRouteForSession('wp4e', { supervisor: fs.supervisor, store: store }, actual);

    assert.deepEqual({ route_id: route?.route_id ?? null, model: route?.model ?? null },
      { route_id: null, model: null }, 'a native auth-only adoption has no primary route projection');
    assert.deepEqual(fs.calls.adopted, [{ token, ctmSessionId: 'wp4e', purpose: 'native-claude-passthrough',
      delegateScope: true, aliases: ['anthropic-oauth'], bindings: [], processGeneration: 16,
      harness: 'claude-code', providerThreadId: 'native-wp4e-thread' }]);
    // The token IS live (re-registered above), so a following exit revoke must revoke exactly it.
    const adoptedOwner = S.getLeadTokenOwnership('wp4e');
    assert.equal(adoptedOwner?.purpose, 'native-claude-passthrough');
    assert.equal(adoptedOwner?.routeId, null);
    S.revokeLeadRouteForSession('wp4e', adoptedOwner, { supervisor: fs.supervisor, store: store });
    assert.deepEqual(fs.calls.revoked, [token]);
    S.leadRouteInternals._leadTokensBySession.delete('wp4e');
  });

  S.it('adopt on a normal routed row returns the projection unchanged', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const token = 'ctml_' + 'f'.repeat(32);
    const providerThreadId = 'routed-wp4f-thread';
    const profileFingerprint = 'b'.repeat(64);
    const factsRevision = 'c'.repeat(64);
    const bindings = [{ alias: 'portkey-openai', wireModelId: 'gpt-5-codex', harness: 'claude-code', metadataRevision: factsRevision }];
    const store = {
      getSessionLeadToken: () => ({
        ctm_session_id: 'wp4f', agent: 'claude', route_id: 'portkey-openai',
        alias: 'portkey-openai', model: 'gpt-5-codex', token: token, created_at: 'now',
        bindings, process_generation: 17, provider_thread_id: providerThreadId,
        profile_fingerprint: profileFingerprint, facts_revision: factsRevision, transition_id: null,
      }),
      getSessionLeadRoute: () => ({ route_id: 'portkey-openai', model: 'gpt-5-codex',
        profile_fingerprint: profileFingerprint, facts_revision: factsRevision,
        process_generation: 17, transition_id: null }),
      deleteSessionLeadToken: () => 1,
    };

    const host = pfakeSupervisor.currentHostFixture('wp4f', 17, 'claude-code', providerThreadId,
      'portkey-openai', 'gpt-5-codex', profileFingerprint, factsRevision);
    const actual = S.actualLeadRouteOwner('wp4f', host.recipe, host.current);
    const route = await S.adoptLeadRouteForSession('wp4f', { supervisor: fs.supervisor, store: store }, actual);
    assert.equal(route?.route_id, 'portkey-openai');
    assert.equal(route?.model, 'gpt-5-codex');
    assert.deepEqual(fs.calls.adopted, [{ token, ctmSessionId: 'wp4f', purpose: 'routed-primary', delegateScope: true,
      aliases: ['portkey-openai'], bindings, processGeneration: 17, harness: 'claude-code', providerThreadId }]);
    S.leadRouteInternals._leadTokensBySession.delete('wp4f');
  });

  S.it('an explicitly captured null exit owner cannot revoke a replacement token', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const fr = pfakeSupervisor.fakeReadiness();
    let deletes = 0;
    const store = { setSessionLeadToken: async (row) => row, deleteSessionLeadToken: async () => { deletes += 1; return 1; } };
    const out = await S.prepareLeadWorkerProxy({ sessionId: 'wp4f-null-owner', plannedGeneration: 23,
      providerThreadId: 'native-wp4f-null-owner-thread' }, { supervisor: fs.supervisor, readiness: fr.readiness, store, settingsClient: pfakeSupervisor.fakeSettingsClient().client, getNativeBaseUrl: () => S.NATIVE_ENDPOINT });
    const replacement = S.getLeadTokenOwnership('wp4f-null-owner');
    assert.equal(replacement.token, out.token);
    S.revokeLeadRouteForSession('wp4f-null-owner', null, { supervisor: fs.supervisor, store });
    assert.deepEqual(fs.calls.revoked, [], 'null means this exiting lifetime had no captured owner');
    assert.equal(deletes, 0, 'the null exit did not delete the replacement owner row');
    assert.equal(S.getLeadTokenOwnership('wp4f-null-owner')?.token, out.token, 'replacement ownership stays live');
    await S.revokeLeadRouteForSessionAsync('wp4f-null-owner', replacement, { supervisor: fs.supervisor, store });
  });

  S.it('a native adoption ack after host exit revokes only its captured token', async () => {
    const token = 'ctml_' + '1'.repeat(32);
    let finishAdopt;
    let startedAdopt;
    const adoptStarted = new Promise((resolve) => { startedAdopt = resolve; });
    const fs = pfakeSupervisor.fakeSupervisor({ adoptLeadToken: () => {
      startedAdopt();
      return new Promise((resolve) => { finishAdopt = resolve; });
    } });
    const deleteCalls = [];
    const store = {
      getSessionLeadToken: () => ({ ctm_session_id: 'wp4f-stale-native', agent: 'claude',
        route_id: S.SUBAGENT_PICK_ROUTE_ID, alias: 'anthropic-oauth', model: 'memda-worker', token,
        bindings: [], process_generation: 31, provider_thread_id: 'native-wp4f-stale-thread',
        profile_fingerprint: null, facts_revision: null, transition_id: null }),
      deleteSessionLeadToken: async (input) => { deleteCalls.push(input); return 0; },
    };
    const host = pfakeSupervisor.currentHostFixture('wp4f-stale-native', 31, 'claude-code', 'native-wp4f-stale-thread');
    const actual = S.actualLeadRouteOwner('wp4f-stale-native', host.recipe, host.current);
    const pending = S.adoptLeadRouteForSession('wp4f-stale-native', { supervisor: fs.supervisor, store }, actual);
    await adoptStarted;
    host.lifecycle.exitSeen = true;
    const replacement = { token: 'ctml_' + '2'.repeat(32), processGeneration: 32,
      purpose: 'native-claude-passthrough', routeId: null };
    S.leadRouteInternals._leadTokensBySession.set('wp4f-stale-native', replacement);
    finishAdopt({ ok: true });
    assert.equal(await pending, null, 'the old host no longer owns the session when its registration ack arrives');
    assert.deepEqual(fs.calls.revoked, [token], 'only the stale captured credential is revoked');
    assert.deepEqual(deleteCalls, [{ ctmSessionId: 'wp4f-stale-native', token, processGeneration: 31, transitionId: null }]);
    assert.equal(S.getLeadTokenOwnership('wp4f-stale-native')?.token, replacement.token, 'replacement in-memory owner is preserved');
    const replacementSession = { id: 'wp4f-stale-native' };
    const sessions = new Map([['wp4f-stale-native', replacementSession]]);
    let aborted = 0;
    const sideEffects = [];
    const finalized = await S.finalizeHostedAdoption({ sessionId: 'wp4f-stale-native', session: host.session,
      getCurrentSession: (id) => sessions.get(id),
      removeCapturedSession: (id, expected) => sessions.get(id) === expected && sessions.delete(id),
      startupReservation: { abort: () => { aborted += 1; } }, isCurrentOwner: host.current,
      onCurrent: () => sideEffects.push('announce/ready/owner-attach') });
    assert.equal(finalized, false);
    assert.equal(sessions.get('wp4f-stale-native'), replacementSession, 'stale cleanup preserves the replacement registry owner');
    assert.equal(aborted, 1, 'only the captured startup reservation is aborted');
    assert.deepEqual(sideEffects, [], 'stale adoption performs no ready/announcement/owner-attach effects');
    S.leadRouteInternals._leadTokensBySession.delete('wp4f-stale-native');
  });

  S.it('a staged adoption ack after host exit clears only its captured staged owner', async () => {
    const token = 'ctml_' + '3'.repeat(32);
    const transitionId = 'transition-staged-stale';
    let finishAdopt;
    let startedAdopt;
    const adoptStarted = new Promise((resolve) => { startedAdopt = resolve; });
    const fs = pfakeSupervisor.fakeSupervisor({ adoptLeadToken: () => {
      startedAdopt();
      return new Promise((resolve) => { finishAdopt = resolve; });
    } });
    const clearCalls = [];
    const store = { clearStagedSessionLeadToken: async (input) => { clearCalls.push(input); return 0; } };
    const host = pfakeSupervisor.currentHostFixture('wp4f-stale-staged', 41, 'codex-cli', 'staged-target-thread',
      'r1', 'target-model', 'f'.repeat(64), 'a'.repeat(64), transitionId);
    const actual = S.actualLeadRouteOwner('wp4f-stale-staged', host.recipe, host.current);
    const transition = { transition_id: transitionId, ctm_session_id: 'wp4f-stale-staged', revision: 9,
      state: 'awaiting_turn', source_generation: 40, target_generation: 41,
      target_recipe: { sessionId: 'wp4f-stale-staged', providerThreadId: 'staged-target-thread', harness: 'codex-cli',
        routeId: 'r1', wireModelId: 'target-model', processGeneration: 41,
        profileFingerprint: 'f'.repeat(64), factsRevision: 'a'.repeat(64) } };
    const staged = { token, ctm_session_id: 'wp4f-stale-staged', agent: 'codex', route_id: 'r1', alias: 'r1',
      model: 'target-model', bindings: [{ alias: 'r1', wireModelId: 'target-model', harness: 'codex-cli', metadataRevision: 'a'.repeat(64) }],
      process_generation: 41, transition_id: transitionId, provider_thread_id: 'staged-target-thread',
      profile_fingerprint: 'f'.repeat(64), facts_revision: 'a'.repeat(64) };
    const pending = S.adoptStagedLeadRouteForSession('wp4f-stale-staged', { supervisor: fs.supervisor, store },
      { actual, transition, staged });
    await adoptStarted;
    host.lifecycle.ptyClosed = true;
    const replacement = { token: 'ctml_' + '4'.repeat(32), processGeneration: 42, purpose: 'routed-primary', routeId: 'r2' };
    S.leadRouteInternals._leadTokensBySession.set('wp4f-stale-staged', replacement);
    finishAdopt({ ok: true });
    assert.equal(await pending, null, 'the stale staged receipt cannot become the active source owner');
    assert.deepEqual(fs.calls.revoked, [token]);
    assert.deepEqual(clearCalls, [{ ctmSessionId: 'wp4f-stale-staged', token, generation: 41, transitionId }]);
    assert.equal(S.getLeadTokenOwnership('wp4f-stale-staged')?.token, replacement.token, 'replacement owner survives stale ack cleanup');
    const replacementSession = { id: 'wp4f-stale-staged' };
    const sessions = new Map([['wp4f-stale-staged', replacementSession]]);
    let aborted = 0;
    const sideEffects = [];
    const finalized = await S.finalizeHostedAdoption({ sessionId: 'wp4f-stale-staged', session: host.session,
      getCurrentSession: (id) => sessions.get(id),
      removeCapturedSession: (id, expected) => sessions.get(id) === expected && sessions.delete(id),
      startupReservation: { abort: () => { aborted += 1; } }, isCurrentOwner: host.current,
      onCurrent: () => sideEffects.push('announce/ready/owner-attach') });
    assert.equal(finalized, false);
    assert.equal(sessions.get('wp4f-stale-staged'), replacementSession);
    assert.equal(aborted, 1);
    assert.deepEqual(sideEffects, []);
    S.leadRouteInternals._leadTokensBySession.delete('wp4f-stale-staged');
  });

  S.it('legacy unqualified adoption gets liveness fencing without inferred route authority', () => {
    const host = pfakeSupervisor.legacyHostLivenessFixture('wp4f-legacy-liveness');
    assert.equal(host.current(), true, 'the captured legacy host remains adoptable while its registry route is live');
    host.lifecycle.exitSeen = true;
    assert.equal(host.current(), false, 'legacy adoption is refused after captured host exit without a recipe');
  });

  S.it('finalization effects run synchronously only while the captured owner is current', async () => {
    const host = pfakeSupervisor.currentHostFixture('wp4f-finalize-microtask', 51, 'claude-code', 'finalize-thread');
    const replacement = { id: 'wp4f-finalize-microtask' };
    const sessions = new Map([[host.session.id, host.session]]);
    const effects = [];
    const finalizing = S.finalizeHostedAdoption({ sessionId: host.session.id, session: host.session,
      getCurrentSession: (id) => sessions.get(id),
      removeCapturedSession: (id, expected) => sessions.get(id) === expected && sessions.delete(id),
      startupReservation: { abort: () => effects.push('abort') }, isCurrentOwner: host.current,
      onCurrent: () => effects.push('attach/queue/announce/ready') });
    Promise.resolve().then(() => {
      host.lifecycle.exitSeen = true;
      sessions.set(host.session.id, replacement);
    });
    assert.deepEqual(effects, ['attach/queue/announce/ready'],
      'current-owner attachment and announcements happen synchronously inside the commit boundary');
    assert.equal(await finalizing, true);
    await Promise.resolve();
    assert.deepEqual(effects, ['attach/queue/announce/ready'], 'replacement microtask cannot cause a second stale effect pass');
    assert.equal(sessions.get(host.session.id), replacement, 'later replacement remains registered');
  });

  S.it('stale finalization uses injected canonical lookup and compare-and-remove callbacks', async () => {
    const sessionId = 'wp4f-finalize-callbacks';
    const session = { id: sessionId };
    const registry = new Map([[sessionId, session]]);
    const calls = [];
    const finalized = await S.finalizeHostedAdoption({ sessionId, session,
      getCurrentSession: (id) => { calls.push(['get', id]); return registry.get(id); },
      removeCapturedSession: (id, expected) => {
        calls.push(['remove', id, expected]);
        if (registry.get(id) !== expected) return false;
        return registry.delete(id);
      },
      startupReservation: { abort() {} }, isCurrentOwner: () => false,
    });
    assert.equal(finalized, false);
    assert.deepEqual(calls, [['get', sessionId], ['remove', sessionId, session]]);
    assert.equal(registry.has(sessionId), false, 'the captured session is conditionally removed');
  });

  S.it('captured cleanup uses the injected canonical session lookup', async () => {
    const adapter = {};
    const session = { id: 'wp4f-cleanup-callback', ptyProcess: adapter };
    let lookups = 0;
    let cleanups = 0;
    const cleaned = await S.runCleanupForCapturedHostedSession({ sessionId: session.id, session, adapter,
      getCurrentSession: (id) => { lookups += 1; assert.equal(id, session.id); return session; },
      sessionHostManager: { get: () => adapter }, cleanup: async () => { cleanups += 1; },
    });
    assert.equal(cleaned, true);
    assert.equal(lookups, 1);
    assert.equal(cleanups, 1);
  });

  S.it('onCurrent revoke failure cannot destroy a replacement installed before the server catch', async () => {
    const sessionId = 'wp4f-finalize-failure';
    const adapter = {};
    const session = { id: sessionId, ptyProcess: adapter };
    const replacementAdapter = {};
    const replacement = { id: sessionId, ptyProcess: replacementAdapter };
    const sessions = new Map([[sessionId, session]]);
    let currentAdapter = adapter;
    const sessionHostManager = { get: () => currentAdapter };
    let aborts = 0;
    let startedRevoke;
    let finishRevoke;
    const revokeStarted = new Promise((resolve) => { startedRevoke = resolve; });
    const fs = pfakeSupervisor.fakeSupervisor({ revokeLeadToken: () => new Promise((resolve) => {
      finishRevoke = resolve;
      startedRevoke();
    }) });
    const owner = { token: 'ctml_' + '5'.repeat(32), processGeneration: 61, transitionId: null, staged: false };
    let destroyCalls = 0;
    const finalization = S.finalizeHostedAdoption({ sessionId, session,
      getCurrentSession: (id) => sessions.get(id),
      removeCapturedSession: (id, expected) => sessions.get(id) === expected && sessions.delete(id),
      startupReservation: { abort: () => { aborts += 1; } }, isCurrentOwner: () => true,
      ownership: owner, deps: { supervisor: fs.supervisor, store: { deleteSessionLeadToken: async () => 1 } },
      onCurrent: () => { throw new Error('attach/setup failure'); },
    }).catch(async () => S.runCleanupForCapturedHostedSession({ sessionId, session, adapter,
      getCurrentSession: (id) => sessions.get(id), sessionHostManager, cleanup: async () => { destroyCalls += 1; } }));
    await revokeStarted;
    sessions.set(sessionId, replacement);
    currentAdapter = replacementAdapter;
    finishRevoke({ ok: true });
    assert.equal(await finalization, false, 'the server cleanup predicate refuses the captured owner');
    assert.equal(destroyCalls, 0, 'the catch never destroys the replacement session by id');
    assert.equal(sessions.get(sessionId), replacement);
    assert.equal(aborts, 1);
    assert.deepEqual(fs.calls.revoked, [owner.token]);
  });
});

// lib/native-lead-endpoint.js is the single syntax primitive for the PUBLIC native endpoint
// `https://127.0.0.1:<port>/native-lead/v1` — the transport a native Claude lead is pointed at
// instead of a CTM AUTH_TOKEN. The certificate and its fingerprint are public metadata and TLS proves
// possession of the private key, so the endpoint carries nothing secret; CTM's own registration token
// is never part of it. It owns no registry, no DB and no I/O, so these contracts fix the grammar the
// ingress must consume BEFORE any handler is wired (no ingress exists yet here).
S.describe('native lead endpoint syntax', () => {
  const INVALID = { kind: 'invalid', code: 'native_endpoint_invalid' };
  const parse = (rawOriginTarget) => S.nativeLeadEndpoint.parseNativeLeadRequestUrl(rawOriginTarget);
  const nativeFor = (suffix) => parse(`/native-lead/v1${suffix}`);

  S.it('builds exactly one public loopback TLS endpoint, without a trailing slash or a credential', () => {
    assert.equal(S.nativeLeadEndpoint.NATIVE_LEAD_PREFIX, '/native-lead/v1');
    assert.equal(S.nativeLeadEndpoint.buildNativeLeadBaseUrl({ port: 3459 }), 'https://127.0.0.1:3459/native-lead/v1');
    assert.equal(S.nativeLeadEndpoint.buildNativeLeadBaseUrl({ port: 1 }), 'https://127.0.0.1:1/native-lead/v1');
    assert.equal(S.nativeLeadEndpoint.buildNativeLeadBaseUrl({ port: 65535 }), 'https://127.0.0.1:65535/native-lead/v1');
    for (const built of [S.nativeLeadEndpoint.buildNativeLeadBaseUrl({ port: 3459 }), S.nativeLeadEndpoint.buildNativeLeadBaseUrl({ port: 65535 })]) {
      assert.equal(built.endsWith('/'), false, built);
      assert.equal(built.includes('?'), false, built);
      assert.equal(built.includes('ctml'), false, 'the constructor never appends a registration token to the URL it builds');
      const parsedUrl = new URL(built);
      assert.equal(parsedUrl.protocol, 'https:', 'the native carrier is mTLS, never plaintext');
      assert.equal(parsedUrl.hostname, '127.0.0.1');
      assert.equal(parsedUrl.search, '');
      assert.equal(parsedUrl.hash, '');
    }
  });

  S.it('refuses a port outside 1..65535 with a static message that never echoes the supplied value', () => {
    for (const port of [0, -1, 65536, 1.5, 3459.0000001, '3459', null, undefined, NaN, Infinity, {}, []]) {
      assert.throws(() => S.nativeLeadEndpoint.buildNativeLeadBaseUrl({ port }), TypeError, `port ${String(port)}`);
    }
    const sentinel = 'sentinel-9f3a-not-a-port';
    assert.throws(() => S.nativeLeadEndpoint.buildNativeLeadBaseUrl({ port: sentinel }), (error) => {
      assert.equal(error instanceof TypeError, true);
      assert.equal(error.message.includes(sentinel), false, 'a fixed rejection message never echoes caller input');
      assert.equal(error.message.includes('buildNativeLeadBaseUrl'), true, 'the message names the API, not the value');
      return true;
    });
  });

  S.it('round-trips the built endpoint and keeps the raw suffix and query', () => {
    const built = S.nativeLeadEndpoint.buildNativeLeadBaseUrl({ port: 3459 });
    // The parser consumes the RAW request target — the exact spelling the wire example writes and the
    // one caller hands it as req.url. A client-supplied authority is never part of the input, so it is
    // never part of the output either.
    const target = (suffix = '') => `${new URL(built).pathname}${suffix}`;
    assert.equal(target(), '/native-lead/v1');
    assert.deepEqual(parse(target('/v1/messages')), { kind: 'native', suffix: '/v1/messages', query: '' });
    assert.deepEqual(parse(target('/v1/messages?beta=true')), { kind: 'native', suffix: '/v1/messages', query: '?beta=true' });
    assert.deepEqual(parse(target('/v1/messages/count_tokens')), { kind: 'native', suffix: '/v1/messages/count_tokens', query: '' });
    // The raw query is preserved verbatim, including encoded separators and dots: nothing here is ever
    // decoded, so no decoded form can be smuggled into the forwarded path.
    assert.deepEqual(parse(target('/v1/messages?a=1%2F2&b=%2e%2e')),
      { kind: 'native', suffix: '/v1/messages', query: '?a=1%2F2&b=%2e%2e' });
    assert.deepEqual(parse(target('/v1/messages?')), { kind: 'native', suffix: '/v1/messages', query: '?' });
  });

  S.it('reports not-native only for a request that makes no claim on the namespace', () => {
    for (const rawOriginTarget of ['/r/alias-a/v1/messages', '/v1/messages', '/native-leaded/v1/messages',
      '/api/sessions', '/_admin/tokens', '/native-lead-v1/v1/messages',
      // Absolute-form targets (and the protocol-relative spelling) keep their existing rejection: the
      // upstream constructor refuses them before OAuth, and honouring a client-supplied authority here
      // would weaken that contract, not fix it.
      'https://127.0.0.1:3459/native-lead/v1/v1/messages', 'http://evil.example.com/native-lead/v1/v1/messages',
      '//native-lead/v1/v1/messages', '', undefined, null, 7, {}, []]) {
      assert.deepEqual(parse(rawOriginTarget), { kind: 'not-native' }, JSON.stringify(rawOriginTarget));
    }
  });

  S.it('claims every malformed or encoded spelling of the reserved namespace instead of falling through', () => {
    for (const rawOriginTarget of [
      '/native-lead',
      '/native-lead/',
      '/native-lead?x=1',
      '/native-lead/v1',
      '/native-lead/v1/',
      '/native-lead/v1?x=1',
      '/native-lead/v1foo',
      '/native-lead/v1//v1/messages',
      '/native-lead/v2/v1/messages',
      '/native-lead/v10/v1/messages',
      '/native-lead/v/V1/v1/messages',
      // Percent-encoded spellings of the namespace itself: a claim, never a legacy fallback.
      '/%6Eative-lead/v1/v1/messages',
      '/native-lead%2Fv1/v1/messages',
      '/native%2Dlead/v1/v1/messages',
      // A differently-cased spelling still claims the namespace...
      '/NATIVE-LEAD/v1/v1/messages',
      '/Native-Lead/V1/v1/messages',
      // ...as does an encoded case variant.
      '/%4Eative-lead/v1/v1/messages',
    ]) assert.deepEqual(parse(rawOriginTarget), INVALID, rawOriginTarget);
  });

  // Regression: the claim used to be computed with a single
  // `decodeURIComponent` over the WHOLE target, which throws on the first malformed escape. One bad
  // byte after an encoded prefix therefore turned a reserved-namespace claim into `not-native` and let
  // it fall through to legacy dispatch. Claiming is now a total, tolerant byte-wise scan.
  S.it('claims an encoded namespace even when a later escape or UTF-8 sequence is malformed', () => {
    for (const rawOriginTarget of [
      '/%6eative-lead/v1/v1/messages?x=%zz',
      '/%6Eative-lead/v1/v1/messages?x=%',
      '/%6eative-lead/v1/v1/messages?x=%z1',
      '/%6eative-lead/v1/v1/messages?x=%C3',
      '/%6eative-lead/v1/v1/messages?x=%E2%82',
      '/%6eative-lead/v1/v1/%zz',
      '/native-lead%2Fv1/v1/messages?x=%zz',
      '/native%2Dlead/v1/v1/messages?x=%zz',
      '/NATIVE-LEAD/v1/v1/messages?x=%zz',
    ]) assert.deepEqual(parse(rawOriginTarget), INVALID, rawOriginTarget);

    // The claim is a prefix rule on the raw spelling, and nothing is ever decoded: the same malformed
    // escape in a raw-prefix request parses normally and its query is forwarded verbatim.
    assert.deepEqual(nativeFor('/v1/messages?x=%zz'), { kind: 'native', suffix: '/v1/messages', query: '?x=%zz' });
  });

  S.it('returns one fixed, caller-free shape for an invalid claim', () => {
    for (const rawOriginTarget of ['/native-lead/v1/v1/messages/../admin', '/%6Eative-lead/v1/v1/messages',
      '/native-lead/v2/v1/messages', '/native-lead/v1//v1/messages', '/native-lead/v1/_admin/tokens']) {
      const parsed = parse(rawOriginTarget);
      assert.deepEqual(parsed, INVALID, rawOriginTarget);
      assert.deepEqual(Object.keys(parsed).sort(), ['code', 'kind'], 'an invalid claim exposes no segment at all');
      assert.equal(JSON.stringify(parsed).includes(rawOriginTarget), false, 'a rejection never echoes the caller text');
    }
  });

  // The endpoint is public metadata. The suffix and query are opaque caller DATA — preserved
  // byte-for-byte and never read as authority — so a caller that spells something token-shaped is
  // simply forwarding its own bytes. Nothing here looks it up, upgrades it or refuses it as a special
  // case: the rejected capability-URL transport never shipped, so it needs no compatibility grammar.
  S.it('preserves caller data that is named like a token, as data and never as a grant', () => {
    const named = '/ctml_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/v1/messages';
    assert.deepEqual(nativeFor(named), { kind: 'native', suffix: named, query: '' },
      'a token-shaped path segment is opaque caller data and is preserved verbatim');
    assert.deepEqual(nativeFor(`${named}?token=ctml_${'b'.repeat(32)}`),
      { kind: 'native', suffix: named, query: `?token=ctml_${'b'.repeat(32)}` });
    assert.deepEqual(nativeFor('/v1/messages/ctml_short'), { kind: 'native', suffix: '/v1/messages/ctml_short', query: '' });
    assert.deepEqual(nativeFor('/v1/messages?key=CTML_AAAAAAAA'), { kind: 'native', suffix: '/v1/messages', query: '?key=CTML_AAAAAAAA' });
    // Byte-for-byte, and the same shape a caller would get for any other opaque segment: the parser
    // applies no token rule at all, so two spellings differ only in their data.
    assert.deepEqual(Object.keys(nativeFor(named)).sort(), Object.keys(nativeFor('/v1/messages')).sort());
    assert.equal(nativeFor(named).suffix.endsWith('/v1/messages'), true);
    assert.deepEqual(nativeFor(named), nativeFor(named), 'parsing is a pure function of the raw text');
    // A valid result carries exactly the caller's own suffix/query — no token field, no grant, no
    // looked-up identity — and the constructor never appends a CTM credential either, even if a caller
    // hands it one.
    const parsed = parse('/native-lead/v1/v1/messages?beta=true');
    assert.deepEqual(Object.keys(parsed).sort(), ['kind', 'query', 'suffix']);
    assert.equal('token' in parsed, false);
    const built = S.nativeLeadEndpoint.buildNativeLeadBaseUrl({ port: 3459, token: `ctml_${'c'.repeat(32)}` });
    assert.equal(built, 'https://127.0.0.1:3459/native-lead/v1',
      'the constructor builds one fixed URL: it never adds a credential the caller supplied');
    assert.equal(built.includes('ctml'), false);
  });

  S.it('rejects authority-forming, encoded-separator, traversal and control-byte suffixes', () => {
    for (const suffix of ['', '/', '//evil.example.com/v1/messages', '/..', '/../admin', '/v1/../admin',
      '/%2e%2e/admin', '/v1/messages%2f..%2fadmin', '/v1%5cmessages', '/v1/messages\\..\\admin',
      '/v1/messages\\', '/_admin/tokens', '/_admin', '/_health?x=1', '/_health', '/v1/messages\u0000',
      '/v1/messages\u001fadmin', '/v1/messages\u007f', '/v1/messages/%00', '/v1//messages',
      '/v1/messages/', '/http://evil.example.com', '?beta=true']) {
      assert.deepEqual(nativeFor(suffix), INVALID, JSON.stringify(suffix));
    }
    // The same checks never fire on the query, which is forwarded verbatim to the fixed origin.
    assert.equal(nativeFor('/v1/messages?next=//evil.example.com').kind, 'native');
    assert.deepEqual(nativeFor('/v1/messages?next=//evil.example.com'),
      { kind: 'native', suffix: '/v1/messages', query: '?next=//evil.example.com' });
  });
});

// The bounded argv adapter, the revoke-result guard, the pure merge and
// the value-free inspector DTO. Everything here is a pure in-process contract — the real
// filesystem/crypto/child-process halves live in tests-integration/.

S.describe('native lead settings: prior-owner revoke result', () => {
  // `revokeLeadRouteForSessionAsync` deletes this session's in-memory entry BEFORE its awaited
  // row delete/proxy revoke, so `prepareLeadWorkerProxy`'s old `&& _leadTokensBySession.get(...)
  // === prev` secondary condition made a FALSE revoke result invisible: the map lookup was already
  // undefined and the launch silently registered a REPLACEMENT owner over a prior owner that was
  // still live. The revoke RESULT is the guard, and only the revoke result.
  S.it('prepareLeadWorkerProxy refuses the launch when the captured prior owner revoke reports false', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const fr = pfakeSupervisor.fakeReadiness();
    // This function IS the native carrier, so an unconfigured native client is a typed
    // refusal with zero I/O. The revoke-result guard it exercises therefore needs the client wired,
    // exactly as the server wires it.
    const sc = pfakeSupervisor.fakeSettingsClient();
    // The persisted owner row delete reports "nothing removed" while the proxy revoke succeeds,
    // which is exactly a `revoked === false` return.
    const store = { setSessionLeadToken: (row) => row, deleteSessionLeadToken: async () => 0 };
    const target = { sessionId: 'wp4f-revoke-false', plannedGeneration: 71,
      providerThreadId: 'native-wp4f-revoke-false-thread' };
    const deps = { supervisor: fs.supervisor, readiness: fr.readiness, store,
      settingsClient: sc.client, getNativeBaseUrl: () => S.NATIVE_ENDPOINT };

    const first = await S.prepareLeadWorkerProxy(target, deps);
    assert.equal(first.ok, true);
    const prior = S.getLeadTokenOwnership('wp4f-revoke-false');
    assert.ok(prior && prior.token === first.token, 'the first launch owns the registered token');
    assert.equal(fs.calls.registered.length, 1);

    const second = await S.prepareLeadWorkerProxy(target, deps);
    assert.deepEqual(second, { ok: false, reason: 'prior_owner_revoke_failed' });
    assert.equal(fs.calls.registered.length, 1, 'no replacement owner may be registered over a live prior owner');
    // The guard is now STRONGER than the earlier fix — an unconfirmed row revoke keeps
    // the matching owner in the authoritative map (so the failure is visible to every later attempt) rather
    // than having deleted it, and a repeat prepare declines again without minting anything.
    assert.equal(S.getLeadTokenOwnership('wp4f-revoke-false')?.token, first.token,
      'the failed prior owner is still the current owner');
    const repeated = await S.prepareLeadWorkerProxy(target, deps);
    assert.deepEqual(repeated, { ok: false, reason: 'prior_owner_revoke_failed' });
    assert.equal(fs.calls.registered.length, 1, 'a repeat attempt still mints nothing');
    assert.deepEqual(fs.calls.revoked, [], 'and never reaches the grant phase while the row phase is outstanding');

    // Cleanup so the shared in-memory registry does not leak into a sibling test.
    await S.revokeLeadRouteForSessionAsync('wp4f-revoke-false', prior,
      { supervisor: fs.supervisor, store: { deleteSessionLeadToken: async () => 1 } });
  });
});

S.describe('native lead settings argv adapter', () => {
  const {
    locateClaudeSettingsArg, projectClaudeSettingsArg, replaceClaudeSettingsArg,
    parseClaudeSettingSources, isClaudeRestrictedEnvironment, NativeSettingsArgvError,
  } = require('../../../lib/native-lead-settings-argv');

  const codeOf = (fn) => {
    try {
      fn();
    } catch (error) {
      return error.code;
    }
    return '';
  };

  S.it('last-agreed occurrence wins under BOTH installed parsers', () => {
    const located = locateClaudeSettingsArg(['--append-system-prompt', '--settings', 'tail', '--settings', '{"a":1}']);
    assert.deepEqual(located.source, { index: 3, valueIndex: 4, inlineValue: false, value: '{"a":1}' },
      'a required option operand that literally spells --settings is a value, not a flag');

    assert.deepEqual(locateClaudeSettingsArg(['--settings={"a":1}', '--settings', '{"a":2}']).source,
      { index: 1, valueIndex: 2, inlineValue: false, value: '{"a":2}' });
    assert.deepEqual(locateClaudeSettingsArg(['--allowedTools', '--settings', 'Bash', '--settings', '{}']).source,
      { index: 3, valueIndex: 4, inlineValue: false, value: '{}' });
    assert.deepEqual(locateClaudeSettingsArg(['--debug', 'filter', '--settings', '{}']).source,
      { index: 2, valueIndex: 3, inlineValue: false, value: '{}' });
    assert.deepEqual(locateClaudeSettingsArg(['--debug=--settings', '--settings', '{}']).source,
      { index: 1, valueIndex: 2, inlineValue: false, value: '{}' },
      'the inline optional value of --debug is not a settings flag');
  });

  S.it('a real -- terminator stops the scan; a later spelling is inert', () => {
    const located = locateClaudeSettingsArg(['--settings', '{}', '--', '--settings', 'prompt']);
    assert.equal(located.terminatorIndex, 2);
    assert.deepEqual(located.source, { index: 0, valueIndex: 1, inlineValue: false, value: '{}' });
  });

  S.it('the two vendor parsers must AGREE on the settings span', () => {
    // -dn: Commander reads `-d` (optional) as consuming the attached remainder `n`, so both parsers
    // still see the following --settings as a flag.
    assert.deepEqual(locateClaudeSettingsArg(['-dn', '--settings', '{}']).source,
      { index: 1, valueIndex: 2, inlineValue: false, value: '{}' });
    // -cn: Commander splits `-c` (boolean) and lets the REQUIRED `-n` swallow the literal
    // --settings, while the eager scanner does not expand clusters and still sees a settings flag.
    assert.equal(codeOf(() => locateClaudeSettingsArg(['-cn', '--settings', '{}'])), 'native_settings_argv_ambiguous');
  });

  S.it('an unknown, malformed or subcommand-shaped launch declines rather than guessing', () => {
    // A hidden/unpublished option's arity is unknown, so its operand consumption cannot be modelled.
    assert.equal(codeOf(() => locateClaudeSettingsArg(['--max-turns', '3', '--settings', '{}'])),
      'native_settings_argv_ambiguous');
    assert.equal(codeOf(() => locateClaudeSettingsArg(['-Z', '--settings', '{}'])),
      'native_settings_argv_ambiguous');
    assert.equal(codeOf(() => locateClaudeSettingsArg(['mcp', '--settings', '{}'])),
      'native_settings_argv_ambiguous');
  });

  S.it('the projection is an IMMUTABLE capture: frozen, copied, and never backed by the scanner', () => {
    const args = ['--settings', '{"a":1}', '--setting-sources', 'project,user'];
    const projection = projectClaudeSettingsArg(args, { env: {} });
    // Frozen at the TOP level and for the nested source list, and canonicalized in vendor order — a holder
    // of a projection cannot widen or re-point a capture that `replaceClaudeSettingsArg` and a prepared
    // lease both compare against.
    assert.equal(Object.isFrozen(projection), true);
    assert.equal(Object.isFrozen(projection.settingSources), true);
    assert.deepEqual(projection, {
      present: true, value: '{"a":1}', settingSources: ['user', 'project'], restricted: false,
    });
    assert.throws(() => { projection.settingSources.push('local'); }, TypeError,
      'the captured source list is frozen: no holder of the projection can widen it');
    assert.deepEqual(projection.settingSources, ['user', 'project'], 'and its contents are unchanged');
    // The list is a COPY of the scanner's own array: mutating that array afterwards cannot reach back in.
    const scannerList = locateClaudeSettingsArg(args).settingSources;
    scannerList.push('local');
    assert.deepEqual(projection.settingSources, ['user', 'project'],
      'the projection is not backed by the scanner array it was built from');
    assert.deepEqual(projectClaudeSettingsArg(args, { env: {} }).settingSources, ['user', 'project']);
    // Inputs are never mutated by projecting them (or by comparing against the projection).
    assert.deepEqual(args, ['--settings', '{"a":1}', '--setting-sources', 'project,user']);
    // `undefined` keeps its "this option selected no explicit set" meaning — for the UNRESTRICTED case
    // only. REGRESSION: a restriction with NO explicit `--setting-sources` flag must project the
    // EMPTY lower-source set, never `undefined` (which the inspector would read as default-all).
    assert.equal(projectClaudeSettingsArg(['--verbose'], { env: {} }).settingSources, undefined);
    const restrictedOnly = projectClaudeSettingsArg(['--restricted'], { env: {} });
    assert.deepEqual(restrictedOnly, { present: false, value: null, settingSources: [], restricted: true });
    assert.equal(Object.isFrozen(restrictedOnly.settingSources), true);
    const restrictedEnv = projectClaudeSettingsArg([], { env: { CLAUDE_CODE_RESTRICTED: '1' } });
    assert.deepEqual(restrictedEnv, { present: false, value: null, settingSources: [], restricted: true });
    assert.equal(Object.isFrozen(restrictedEnv.settingSources), true);
    // ...while an unrestricted empty argv keeps `undefined`, and a declared list stays canonical+frozen,
    // including under a restriction (which still wins over the declared list).
    assert.deepEqual(projectClaudeSettingsArg([], { env: {} }),
      { present: false, value: null, settingSources: undefined, restricted: false });
    const declared = projectClaudeSettingsArg(['--setting-sources', 'project,user'], { env: {} });
    assert.deepEqual(declared.settingSources, ['user', 'project']);
    assert.equal(Object.isFrozen(declared.settingSources), true);
    const restricted = projectClaudeSettingsArg(['--setting-sources', 'user'], {
      env: { CLAUDE_CODE_RESTRICTED: 'on' },
    });
    assert.deepEqual(restricted, { present: false, value: null, settingSources: [], restricted: true });
    assert.equal(Object.isFrozen(restricted.settingSources), true);
    // Existing equals/restricted/late-args behaviour is UNCHANGED: an identical source still replaces, a
    // moved-but-identical occurrence still applies, and a widened/re-pointed/removed source still refuses.
    assert.deepEqual(replaceClaudeSettingsArg(args, {
      settingsPath: '/tmp/p/settings.json', expectedSource: projection,
    }), {
      args: ['--settings', '/tmp/p/settings.json', '--setting-sources', 'project,user'],
      inserted: false,
    });
    assert.deepEqual(replaceClaudeSettingsArg(
      ['--model', 'opus', '--settings', '{"a":1}', '--setting-sources', 'project,user'],
      { settingsPath: '/tmp/p/settings.json', expectedSource: projection },
    ).args, ['--model', 'opus', '--settings', '/tmp/p/settings.json', '--setting-sources', 'project,user']);
    assert.equal(codeOf(() => replaceClaudeSettingsArg(['--settings', '{"a":2}', '--setting-sources', 'project,user'],
      { settingsPath: '/tmp/p/settings.json', expectedSource: projection })), 'native_settings_argv_source_changed');
    assert.equal(codeOf(() => replaceClaudeSettingsArg(['--settings', '{"a":1}', '--setting-sources', 'user'],
      { settingsPath: '/tmp/p/settings.json', expectedSource: projection })), 'native_settings_argv_source_changed');
    assert.equal(codeOf(() => replaceClaudeSettingsArg(['--verbose'],
      { settingsPath: '/tmp/p/settings.json', expectedSource: projection })), 'native_settings_argv_source_changed');
  });

  S.it('neither parser selecting settings is a valid "insert" answer, not an error', () => {
    const args = ['--name', '--settings', '{}'];
    const located = locateClaudeSettingsArg(args);
    assert.equal(located.source, null, '--name consumed the literal --settings as its operand');
    assert.equal(located.terminatorIndex, args.length);
    const replaced = replaceClaudeSettingsArg(args, { settingsPath: '/tmp/attempt/settings.json' });
    assert.deepEqual(replaced.args, ['--name', '--settings', '{}', '--settings', '/tmp/attempt/settings.json']);
    assert.equal(replaced.inserted, true);
  });

  S.it('replacement edits only the agreed tokens, never mutates the input, and honours the terminator', () => {
    const args = ['--model', 'opus', '--settings={"a":1}', '--settings', '{"b":2}'];
    const replaced = replaceClaudeSettingsArg(args, { settingsPath: '/tmp/attempt/settings.json' });
    assert.deepEqual(replaced.args, ['--model', 'opus', '--settings={"a":1}', '--settings', '/tmp/attempt/settings.json'],
      'the earlier inert occurrence and every unrelated argument are preserved byte-for-byte');
    assert.deepEqual(args, ['--model', 'opus', '--settings={"a":1}', '--settings', '{"b":2}'], 'the input is not mutated');

    const inline = replaceClaudeSettingsArg(['--settings={"a":1}'], { settingsPath: '/tmp/s.json' });
    assert.deepEqual(inline.args, ['--settings=/tmp/s.json']);

    const beforeTerminator = replaceClaudeSettingsArg(['--verbose', '--', 'prompt'], { settingsPath: '/tmp/s.json' });
    assert.deepEqual(beforeTerminator.args, ['--verbose', '--settings', '/tmp/s.json', '--', 'prompt']);
  });

  S.it('the source projection is positional-agnostic but value- and restriction-exact', () => {
    const args = ['--model', 'opus', '--settings', '{"a":1}'];
    const expected = projectClaudeSettingsArg(args);
    assert.deepEqual(expected, { present: true, value: '{"a":1}', settingSources: undefined, restricted: false });
    // A late effort/model edit may MOVE the option: the same effective source must still be accepted.
    const moved = ['--effort', 'high', '--model', 'sonnet', '--settings', '{"a":1}'];
    const replaced = replaceClaudeSettingsArg(moved, { settingsPath: '/tmp/s.json', expectedSource: expected });
    assert.deepEqual(replaced.args, ['--effort', 'high', '--model', 'sonnet', '--settings', '/tmp/s.json']);
    // A CHANGED effective source must refuse rather than silently spawn a different configuration.
    assert.equal(codeOf(() => replaceClaudeSettingsArg(['--settings', '{"a":2}'],
      { settingsPath: '/tmp/s.json', expectedSource: expected })), 'native_settings_argv_source_changed');
    assert.equal(codeOf(() => replaceClaudeSettingsArg(['--verbose'],
      { settingsPath: '/tmp/s.json', expectedSource: expected })), 'native_settings_argv_source_changed');
  });

  S.it('setting-sources is projected to the canonical vendor order, and refuses anything else', () => {
    assert.deepEqual(parseClaudeSettingSources('project,user,project,local'), ['user', 'project', 'local']);
    assert.deepEqual(parseClaudeSettingSources(''), [], 'the exact empty string means "no sources"');
    assert.deepEqual(parseClaudeSettingSources('local'), ['local']);
    for (const invalid of [' ', 'User', 'user,', ',user', 'user,,local', 'managed', 'all']) {
      assert.equal(codeOf(() => parseClaudeSettingSources(invalid)), 'native_settings_sources_invalid', invalid);
    }
    const located = locateClaudeSettingsArg(['--setting-sources', 'project,user']);
    assert.deepEqual(located.settingSources, ['user', 'project']);
    assert.equal(located.settingSourcesDeclared, true);
    // An invalid DECLARED list is refused even when a restriction would have shortened it to [].
    assert.equal(codeOf(() => locateClaudeSettingsArg(['--restricted', '--setting-sources', 'User'])),
      'native_settings_sources_invalid');
  });

  S.it('--restricted and a truthy CLAUDE_CODE_RESTRICTED both force the empty source set', () => {
    assert.deepEqual(locateClaudeSettingsArg(['--restricted', '--setting-sources', 'user,project']).settingSources, []);
    assert.deepEqual(locateClaudeSettingsArg(['--setting-sources', 'user,project']).settingSources, ['user', 'project']);
    for (const value of ['1', 'true', 'YES', ' On ']) {
      assert.equal(isClaudeRestrictedEnvironment({ CLAUDE_CODE_RESTRICTED: value }), true, value);
      assert.deepEqual(projectClaudeSettingsArg(['--setting-sources', 'user,project'],
        { env: { CLAUDE_CODE_RESTRICTED: value } }).settingSources, []);
    }
    for (const value of ['0', 'false', 'no', 'off', 'enabled', '']) {
      assert.equal(isClaudeRestrictedEnvironment({ CLAUDE_CODE_RESTRICTED: value }), false, value);
    }
    assert.equal(isClaudeRestrictedEnvironment(undefined), false);
  });

  // The vendor's own operand rules must be reproduced by BOTH scanners — an OPERAND is not a
  // positional, so an optional/variadic operand that happens to spell a command name must not be read
  // as a subcommand invocation.
  S.it('an optional or variadic OPERAND is never mistaken for a subcommand', () => {
    for (const args of [
      ['--debug', 'doctor', '--settings', '{}'],
      ['--debug', 'config', '--settings', '{}'],
      ['--tools', 'Read', 'doctor', '--settings', '{}'],
      ['--allowed-tools', 'Read', 'config', '--settings', '{}'],
    ]) {
      const located = locateClaudeSettingsArg(args);
      assert.deepEqual(located.source,
        { index: args.length - 2, valueIndex: args.length - 1, inlineValue: false, value: '{}' },
        JSON.stringify(args));
    }
    // The inline form of the same options consumes nothing extra.
    assert.equal(locateClaudeSettingsArg(['--debug=doctor', '--settings', '{}']).source.index, 1);
    // A lone `-` IS an operand for an optional option (Commander's rule), so it is consumed too.
    assert.deepEqual(locateClaudeSettingsArg(['--debug', '-', '--settings', '{}']).source,
      { index: 2, valueIndex: 3, inlineValue: false, value: '{}' });
    // ...while a genuine FIRST positional that names a command is still a refusal.
    assert.equal(codeOf(() => locateClaudeSettingsArg(['doctor', '--settings', '{}'])), 'native_settings_argv_ambiguous');
    // Only the FIRST positional counts: a later command-named token is part of the prompt's argv.
    assert.equal(codeOf(() => locateClaudeSettingsArg(['--debug', 'x', 'prompt', 'doctor', '--settings', '{}'])), '');
    // A required option still swallows a following `--settings` literal as its VALUE (unchanged).
    assert.equal(locateClaudeSettingsArg(['--append-system-prompt', '--settings', 'tail', '--settings', '{}']).source.index, 3);
  });

  // The installed CLI's top-level commands, read from the root registrations of the shipped
  // 2.1.301 bundle. Knowing the name is what lets the adapter REFUSE to inject a settings operand into
  // a subcommand invocation; nothing here executes one.
  S.it('the pinned top-level commands (including auth) refuse injection', () => {
    for (const command of ['auth', 'gateway', 'setup-token', 'agents', 'auto-mode', 'remote-control',
      'rc', 'sandbox', 'doctor', 'update', 'upgrade', 'install', 'import', 'mcp', 'config',
      'migrate-installer', 'plugin', 'ultrareview']) {
      assert.equal(codeOf(() => locateClaudeSettingsArg([command, '--settings', '{}'])),
        'native_settings_argv_ambiguous', `${command} must not be launched through this adapter`);
    }
    // `auth status` / `auth logout` are subcommands OF `auth`: the first positional is still `auth`.
    for (const sub of ['status', 'logout', 'login']) {
      assert.equal(codeOf(() => locateClaudeSettingsArg(['auth', sub, '--settings', '{}'])),
        'native_settings_argv_ambiguous', `auth ${sub}`);
    }
    // An ordinary positional prompt is untouched by the widened inventory.
    assert.equal(locateClaudeSettingsArg(['write me a script', '--settings', '{}']).source.index, 1);
  });

  // An EXACT empty effective `--settings` is a replaceable occurrence that loads NO explicit
  // settings — and it must not cause the earlier, shadowed occurrence to be read.
  S.it('an exact empty final --settings is replaced and reads nothing earlier', () => {
    const { readExplicitNativeLeadSettings } = require('../../../lib/native-lead-settings');
    for (const args of [
      ['--settings', '/nonexistent/inert.json', '--settings', ''],
      ['--settings=/nonexistent/inert.json', '--settings='],
    ]) {
      const located = locateClaudeSettingsArg(args);
      assert.equal(located.source.value, '', 'the FINAL occurrence is the effective one');
      assert.deepEqual(readExplicitNativeLeadSettings({ launchArgs: args, cwd: '/tmp' }),
        { settings: {}, source: { kind: 'none' } },
        'no file is read and the base is {}');
      const replaced = replaceClaudeSettingsArg(args, { settingsPath: '/tmp/attempt/settings.json' });
      assert.equal(replaced.args[replaced.args.length - 1].endsWith('/tmp/attempt/settings.json'), true);
      assert.equal(replaced.inserted, false, 'the empty occurrence IS the span that was replaced');
      assert.equal(replaced.args.length, args.length, 'the earlier occurrence is neither removed nor duplicated');
      assert.deepEqual(replaced.args.slice(0, args.length - 1), args.slice(0, args.length - 1),
        'every earlier inert token is preserved byte-for-byte');
    }
    // A whitespace-only operand is NOT the empty string: it is a (nonexistent) file operand.
    assert.equal(locateClaudeSettingsArg(['--settings', ' ']).source.value, ' ');
  });

  S.it('the module is pure: no fs, no child process, no worker_threads, no clock', () => {
    const source = require('node:fs').readFileSync(
      require('node:path').join(S.__dirname, '..', 'lib', 'native-lead-settings-argv.js'), 'utf8');
    assert.equal(/require\(\s*['"](?:node:)?(?:fs|child_process|worker_threads)['"]\s*\)/.test(source), false);
    assert.equal(/\bDate\.now\b|\bnew Date\b/.test(source), false);
    assert.ok(NativeSettingsArgvError.prototype instanceof Error);
  });
});
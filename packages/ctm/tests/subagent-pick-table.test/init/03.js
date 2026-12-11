'use strict';
const S = require('../state');
const pfakeSupervisor = require('../parts/01-fake-supervisor');
const assert = require('node:assert/strict');



S.describe('native lead settings merge + inspector DTO', () => {
  const { mergeNativeLeadSettings, nativeLeadGeneratedEnv, NATIVE_LEAD_SETTINGS_CODES } =
    require('../../../lib/native-lead-settings');
  const { summarizeResolvedSettings, collectMinimalEnv, INSPECTOR_MINIMAL_ENV_KEYS } =
    require('../../../lib/native-lead-settings-inspector');

  const generated = nativeLeadGeneratedEnv({ attemptDir: '/private/attempt', endpoint: 'https://127.0.0.1:3460/native-lead/v1' });

  S.it('preserves unknown fields, hooks, model, permissions and custom headers as data', () => {
    const base = {
      model: 'claude-opus-5',
      permissions: { allow: ['Bash(ls:*)'], deny: [] },
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'true' }] }] },
      sandbox: { enabled: true },
      customHeaders: { 'x-fixture': 'keep' },
      futureUnknownField: { nested: [1, 2, 3] },
      env: { KEEP_ME: 'yes' },
    };
    const merged = mergeNativeLeadSettings({ baseSettings: base, generatedEnv: generated });
    assert.equal(merged.model, base.model);
    assert.deepEqual(merged.permissions, base.permissions);
    assert.deepEqual(merged.hooks, base.hooks);
    assert.deepEqual(merged.sandbox, base.sandbox);
    assert.deepEqual(merged.customHeaders, base.customHeaders);
    assert.deepEqual(merged.futureUnknownField, base.futureUnknownField);
    assert.equal(merged.env.KEEP_ME, 'yes');
    for (const [key, value] of Object.entries(generated)) assert.equal(merged.env[key], value);
    // Only the four generated keys are ours: an auth-shaped key is never added.
    for (const forbidden of ['ANTHROPIC_AUTH_TOKEN', 'API_KEY', 'ANTHROPIC_API_KEY', 'OAUTH_TOKEN']) {
      assert.equal(Object.prototype.hasOwnProperty.call(merged.env, forbidden), false, forbidden);
    }
    assert.deepEqual(Object.keys(base.env), ['KEEP_ME'], 'the caller object is not mutated');
  });

  S.it('a hostile __proto__ key stays an inert own data property', () => {
    const base = JSON.parse('{"env":{"__proto__":{"polluted":true},"KEEP":"1"}}');
    const merged = mergeNativeLeadSettings({ baseSettings: base, generatedEnv: generated });
    assert.equal(Object.getPrototypeOf(merged), Object.prototype, 'the prototype is never replaced');
    assert.equal(({}).polluted, undefined, 'no global prototype pollution');
    assert.equal(Object.prototype.hasOwnProperty.call(merged.env, '__proto__'), true,
      'the caller key survives as an own data property, exactly as JSON.parse produced it');
  });

  S.it('an explicit different endpoint or TLS value is a typed conflict, never healed', () => {
    for (const key of ['ANTHROPIC_BASE_URL', 'CLAUDE_CODE_CLIENT_CERT', 'CLAUDE_CODE_CLIENT_KEY',
      'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE', 'NODE_EXTRA_CA_CERTS']) {
      assert.throws(
        () => mergeNativeLeadSettings({ baseSettings: { env: { [key]: '/somewhere/else' } }, generatedEnv: generated }),
        (error) => error.code === NATIVE_LEAD_SETTINGS_CODES.CONFLICT,
        key,
      );
    }
    // `NODE_TLS_REJECT_UNAUTHORIZED` is a DIFFERENT kind of key — it is not an identity/CA
    // composition, it is a verification switch. Only the value that actually DISABLES verification
    // (`0`, the pinned runtime contract) conflicts; every other value is caller data carried through
    // untouched, and CTM never adds the key itself.
    assert.throws(() => mergeNativeLeadSettings({
      baseSettings: { env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' } }, generatedEnv: generated,
    }), (error) => error.code === NATIVE_LEAD_SETTINGS_CODES.CONFLICT, '0 disables verification');
    for (const secure of ['1', ' 1 ', 'true', 'yes']) {
      const kept = mergeNativeLeadSettings({
        baseSettings: { env: { NODE_TLS_REJECT_UNAUTHORIZED: secure } }, generatedEnv: generated,
      });
      assert.equal(kept.env.NODE_TLS_REJECT_UNAUTHORIZED, secure, secure);
      assert.equal(Object.prototype.hasOwnProperty.call(generated, 'NODE_TLS_REJECT_UNAUTHORIZED'), false,
        'the generated record never carries this key');
    }
    // The SAME value already present is not a conflict (idempotent re-serialization).
    const same = mergeNativeLeadSettings({ baseSettings: { env: { NODE_EXTRA_CA_CERTS: generated.NODE_EXTRA_CA_CERTS } },
      generatedEnv: generated });
    assert.equal(same.env.NODE_EXTRA_CA_CERTS, generated.NODE_EXTRA_CA_CERTS);
    assert.equal(mergeNativeLeadSettings({ baseSettings: {}, generatedEnv: generated }).env.ANTHROPIC_BASE_URL,
      generated.ANTHROPIC_BASE_URL);
  });

  S.it('the inspector DTO carries conflict NAMES and provenance only, never a value', () => {
    const dto = summarizeResolvedSettings({
      effective: { env: { CLAUDE_CODE_CLIENT_CERT: '/user/secret.pem', OTHER: 'x' } },
      sources: [
        { source: 'user', settings: { env: { NODE_EXTRA_CA_CERTS: '/user/ca.pem' } } },
        { source: 'managed', settings: { env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' } }, policyOrigin: 'mdm' },
      ],
    });
    assert.deepEqual(dto, {
      version: 1,
      conflicts: [
        { key: 'CLAUDE_CODE_CLIENT_CERT', source: 'unknown' },
        { key: 'NODE_EXTRA_CA_CERTS', source: 'user' },
        { key: 'NODE_TLS_REJECT_UNAUTHORIZED', source: 'managed' },
      ],
      adminPolicyHelper: false,
    });
    assert.equal(JSON.stringify(dto).includes('secret.pem'), false, 'no value may cross the DTO');
    assert.equal(JSON.stringify(dto).includes('ca.pem'), false);
  });

  S.it('only an ADMIN-source policyHelper makes policy unresolved', () => {
    // A raw `policyHelper` in a user tier does NOT prove admin policy (measured in the probe).
    assert.equal(summarizeResolvedSettings({
      effective: { env: {} },
      sources: [{ source: 'user', settings: { policyHelper: { command: 'never-run' } } }],
    }).adminPolicyHelper, false);
    // The same is true of a project/local tier: raw presence there is caller data, not admin policy.
    for (const source of ['project', 'local']) {
      assert.equal(summarizeResolvedSettings({
        effective: { env: {} },
        sources: [{ source, settings: { policyHelper: { command: 'never-run' } } }],
      }).adminPolicyHelper, false, source);
    }
    assert.equal(summarizeResolvedSettings({
      effective: { env: {} },
      sources: [{ source: 'managed', settings: { policyHelper: { command: 'never-run' } } }],
    }).adminPolicyHelper, true);
    // ADMIN PROVENANCE ALONE IS NOT HELPER CONFIGURATION: a managed tier, or an entry the resolver
    // tagged with a policy origin, with NO configured helper is a plain `false`.
    assert.equal(summarizeResolvedSettings({
      effective: { env: {} },
      sources: [{ source: 'project', settings: {}, policyOrigin: 'mdm' }],
    }).adminPolicyHelper, false, 'a resolver-tagged policy origin without a configured helper is not a claim');
    assert.equal(summarizeResolvedSettings({
      effective: { env: {} },
      sources: [{ source: 'managed', settings: {}, policyOrigin: 'mdm' }],
    }).adminPolicyHelper, false, 'a managed tier without a configured helper is not a claim');
    // ...and a helper that IS configured on genuine admin provenance (either spelling) does count.
    assert.equal(summarizeResolvedSettings({
      effective: { env: {} },
      sources: [{ source: 'project', settings: { policyHelper: { command: 'never-run' } }, policyOrigin: 'mdm' }],
    }).adminPolicyHelper, true, 'a configured helper on resolver-tagged admin provenance counts');
    // An explicitly off/absent helper is never read as a configured one.
    for (const helper of [false, null, undefined]) {
      assert.equal(summarizeResolvedSettings({
        effective: { env: {} },
        sources: [{ source: 'managed', settings: { policyHelper: helper } }],
      }).adminPolicyHelper, false, String(helper));
    }
    assert.equal(summarizeResolvedSettings({}).adminPolicyHelper, false, 'an empty result is not a helper claim');
  });

  // The installed SDK 0.3.270 / CLI 2.1.301 support BOTH the singular `policyHelper` and the
  // plural `policyHelpers`. Managed platform entries may name an executable path, a script +
  // interpreter, or static fallback payloads — and the raw resolver neither executes nor composes
  // them. ANY configured supported admin helper is unresolved policy.
  S.it('a configured admin singular OR plural policyHelper is unresolved, in every declared shape', () => {
    const managed = (settings) => summarizeResolvedSettings({
      effective: { env: {} }, sources: [{ source: 'managed', settings }],
    }).adminPolicyHelper;
    for (const settings of [
      { policyHelper: { path: '/usr/local/bin/policy' } },
      { policyHelper: { script: 'policy.js', interpreter: '/usr/bin/node' } },
      { policyHelper: { payload: { allow: ['Bash'] } } },
      { policyHelpers: [{ path: '/usr/local/bin/policy-a' }] },
      { policyHelpers: [{ script: 'a.js', interpreter: '/usr/bin/node' }, { payload: { deny: [] } }] },
      { policyHelper: { path: '/a' }, policyHelpers: [{ path: '/b' }] },
    ]) {
      assert.equal(managed(settings), true, JSON.stringify(settings));
    }
    // An EMPTY managed declaration is not a helper claim...
    for (const settings of [{}, { policyHelper: null }, { policyHelpers: [] }, { policyHelpers: undefined }]) {
      assert.equal(managed(settings), false, JSON.stringify(settings));
    }
    // ...and the same shapes in a user/project/local tier stay false: raw presence is caller data.
    for (const source of ['user', 'project', 'local']) {
      assert.equal(summarizeResolvedSettings({
        effective: { env: {} },
        sources: [{ source, settings: { policyHelpers: [{ path: '/usr/local/bin/policy' }] } }],
      }).adminPolicyHelper, false, source);
    }
    // No helper is ever executed or flattened: the DTO still carries names only.
    const dto = summarizeResolvedSettings({
      effective: { env: {} },
      sources: [{ source: 'managed', settings: { policyHelpers: [{ path: '/usr/local/bin/secret-policy' }] } }],
    });
    assert.deepEqual(dto, { version: 1, conflicts: [], adminPolicyHelper: true });
    assert.equal(JSON.stringify(dto).includes('secret-policy'), false);
  });

  // `NODE_TLS_REJECT_UNAUTHORIZED` is a verification SWITCH, not an identity/CA composition.
  // Only the value that actually disables verification (`0`) is a conflict; an explicit secure `1` is
  // data that must survive, and no value ever reaches the DTO.
  S.it('only a verification-DISABLING value is a conflict; a secure explicit 1 is preserved', () => {
    const conflictFor = (env) => summarizeResolvedSettings({
      effective: { env }, sources: [],
    }).conflicts;
    assert.deepEqual(conflictFor({ NODE_TLS_REJECT_UNAUTHORIZED: '0' }),
      [{ key: 'NODE_TLS_REJECT_UNAUTHORIZED', source: 'unknown' }]);
    // Lead source correction: pinned Node v25.2.1
    // `lib/internal/options.js getAllowUnauthorized()` compares the variable with EXACT equality
    // (`=== '0'`, no trim, no case folding), so a whitespace-wrapped `0` is NOT the disabling value —
    // it is preserved like any other non-`'0'` string and is not a conflict.
    for (const secure of ['1', ' 1 ', ' 0 ', 'true', 'yes', '']) {
      assert.deepEqual(conflictFor({ NODE_TLS_REJECT_UNAUTHORIZED: secure }), [], secure);
    }
    // A tier that merely SETS the secure value is not a conflict source either.
    assert.deepEqual(summarizeResolvedSettings({
      effective: { env: {} },
      sources: [{ source: 'user', settings: { env: { NODE_TLS_REJECT_UNAUTHORIZED: '1' } } }],
    }).conflicts, []);
    // The original-environment PRESENCE list is value-free: the disabling class is carried, no value.
    const envKeys = summarizeResolvedSettings({ effective: { env: {} }, sources: [] },
      { envConflictKeys: ['NODE_TLS_REJECT_UNAUTHORIZED'] });
    // The DTO is compared EXACTLY, as a finite object: a substring search over its JSON is meaningless
    // here (the schema version is itself `1`), and the real property under test is that the object has
    // exactly the three contract keys and emits a bounded typed failure rather than a value.
    assert.deepEqual(envKeys, {
      version: 1,
      conflicts: [{ key: 'NODE_TLS_REJECT_UNAUTHORIZED', source: 'env' }],
      adminPolicyHelper: false,
    });
    assert.deepEqual(Object.keys(envKeys).sort(), ['adminPolicyHelper', 'conflicts', 'version']);
    for (const entry of envKeys.conflicts) {
      assert.deepEqual(Object.keys(entry).sort(), ['key', 'source']);
      assert.equal(Object.prototype.hasOwnProperty.call(entry, 'value'), false, 'no raw value property');
    }
    // Every string the DTO can carry is drawn from the two FINITE sets — which is the real
    // value-free property (a conflict is reported as a key name plus a provenance enum, nothing else).
    const { INSPECTOR_CONFLICT_KEYS, INSPECTOR_SOURCES } = require('../../../lib/native-lead-settings-inspector');
    for (const entry of envKeys.conflicts) {
      assert.equal(INSPECTOR_CONFLICT_KEYS.includes(entry.key), true, entry.key);
      assert.equal(INSPECTOR_SOURCES.includes(entry.source), true, entry.source);
    }
    // A tier that supplies a DIFFERENT value for the same key is still just the key name: the DTO is
    // identical whether the value is '0' or anything else, i.e. no value crosses it.
    const viaTier = summarizeResolvedSettings({
      effective: { env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' } }, sources: [],
    });
    assert.deepEqual(viaTier, {
      version: 1,
      conflicts: [{ key: 'NODE_TLS_REJECT_UNAUTHORIZED', source: 'unknown' }],
      adminPolicyHelper: false,
    });
    // The other five remain explicit composition conflicts.
    for (const key of ['ANTHROPIC_BASE_URL', 'CLAUDE_CODE_CLIENT_CERT', 'CLAUDE_CODE_CLIENT_KEY',
      'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE', 'NODE_EXTRA_CA_CERTS']) {
      assert.deepEqual(conflictFor({ [key]: 'anything' }), [{ key, source: 'unknown' }], key);
    }
  });

  S.it('original-environment conflict PRESENCE is data, reported under its own source', () => {
    const dto = summarizeResolvedSettings({ effective: { env: {} }, sources: [] },
      { envConflictKeys: ['CLAUDE_CODE_CLIENT_KEY', 'NOT_A_CONFLICT_KEY'] });
    assert.deepEqual(dto.conflicts, [{ key: 'CLAUDE_CODE_CLIENT_KEY', source: 'env' }]);
    // A later tier cannot silently downgrade an environment conflict: the env entry wins the name.
    const both = summarizeResolvedSettings({
      effective: { env: {} },
      sources: [{ source: 'user', settings: { env: { CLAUDE_CODE_CLIENT_KEY: '/k.pem' } } }],
    }, { envConflictKeys: ['CLAUDE_CODE_CLIENT_KEY'] });
    assert.deepEqual(both.conflicts, [{ key: 'CLAUDE_CODE_CLIENT_KEY', source: 'env' }]);
  });

  S.it('the minimal child environment keeps only target-home selectors and PATH', () => {
    const env = collectMinimalEnv({
      HOME: '/target/home', CLAUDE_CONFIG_DIR: '/target/config', XDG_CONFIG_HOME: '/target/xdg',
      PATH: '/usr/bin', ANTHROPIC_AUTH_TOKEN: 'secret', NODE_OPTIONS: '--require evil',
      NODE_PATH: '/evil', CLAUDE_CODE_CLIENT_KEY: '/k.pem', LD_PRELOAD: '/evil.so',
    });
    assert.deepEqual(Object.keys(env).sort(), ['CLAUDE_CONFIG_DIR', 'HOME', 'PATH', 'XDG_CONFIG_HOME']);
    assert.equal(JSON.stringify(env).includes('secret'), false);
    assert.equal(JSON.stringify(env).includes('/k.pem'), false);
    assert.ok(INSPECTOR_MINIMAL_ENV_KEYS.includes('PROGRAMDATA'), 'windows selectors stay in the allowlist');
  });
});

// ---------------------------------------------------------------------------------------------
// The launcher side of the native mTLS
// carrier. The launcher's job is to prepare the PRIVATE transport, register the exact union and
// publish it — never to add an auth authority, a token env or a second listener.
// ---------------------------------------------------------------------------------------------

S.describe('native lead preparation: transport only, exact union, exact cleanup', () => {
  const ownerTuple = (sessionId, generation, thread) => ({ ctmSessionId: sessionId, processGeneration: generation, providerThreadId: thread });

  S.it('prepares with the ORIGINAL args/cwd/env/owner and injects no auth into the spawn env', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const fr = pfakeSupervisor.fakeReadiness();
    const sc = pfakeSupervisor.fakeSettingsClient();
    const store = { setSessionLeadToken: async (row) => { store.row = row; return true; } };
    const launchArgs = ['--chrome', '--settings={"hooks":{"PreToolUse":[]},"env":{"A":"1"}}', '--unknown-future-flag'];
    const env = { ANTHROPIC_API_KEY: 'sk-caller-key', KEEP: '1' };
    const signal = new AbortController().signal;

    const result = await S.prepareLeadWorkerProxy({
      sessionId: 'wp1-native-owner', plannedGeneration: 12, providerThreadId: 'wp1-native-thread',
      launchArgs, cwd: '/repo/project', env, signal,
    }, { supervisor: fs.supervisor, readiness: fr.readiness, store, settingsClient: sc.client, getNativeBaseUrl: () => S.NATIVE_ENDPOINT });

    assert.equal(result.ok, true);
    const prepared = sc.calls.prepared[0];
    assert.deepEqual(prepared.launchArgs, launchArgs, 'the ORIGINAL prepared argv is what the carrier inspects');
    assert.equal(prepared.cwd, '/repo/project');
    assert.deepEqual(prepared.env, env, "the caller's env — including its own auth — is passed through untouched");
    assert.deepEqual(prepared.owner, ownerTuple('wp1-native-owner', 12, 'wp1-native-thread'));
    assert.equal(prepared.endpoint, S.NATIVE_ENDPOINT);
    assert.equal(prepared.signal, signal, 'the caller signal is the host-side cancellation input');
    assert.equal(typeof prepared.isCurrent, 'function');
    assert.equal(prepared.isCurrent(), true);

    // No base URL, no bearer token, no TLS value — and no deletion of the caller's key.
    assert.deepEqual(result.env, {}, 'the native plan injects ZERO env values');
    assert.equal('ANTHROPIC_BASE_URL' in result.env, false);
    assert.equal('ANTHROPIC_AUTH_TOKEN' in result.env, false);
    assert.equal('ANTHROPIC_API_KEY' in result.env, false);
    assert.equal(JSON.stringify(result.ownership).includes('ANTHROPIC'), false);
    // The private capture is non-enumerable: a spread copy can never carry a handle.
    assert.equal(Object.keys(result).includes('lifetimeCapture'), false);
    assert.equal(typeof result.lifetimeCapture, 'object');
    assert.equal(JSON.stringify({ ...result.ownership }).includes('lease'), false);
  });

  S.it('registers and persists the SAME immutable mtls union', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const fr = pfakeSupervisor.fakeReadiness();
    const sc = pfakeSupervisor.fakeSettingsClient();
    const store = { setSessionLeadToken: async (row) => { store.row = row; return true; } };

    const result = await S.prepareLeadWorkerProxy({
      sessionId: 'wp1-native-union', plannedGeneration: 13, providerThreadId: 'wp1-union-thread',
    }, { supervisor: fs.supervisor, readiness: fr.readiness, store, settingsClient: sc.client, getNativeBaseUrl: () => S.NATIVE_ENDPOINT });

    const lease = sc.leases[0];
    const registered = fs.calls.registered[0];
    assert.deepEqual(registered.nativeTransport, 'mtls-v1');
    assert.equal(registered.nativeCertFingerprint, lease.fingerprint);
    assert.equal(registered.nativeSettingsRef, lease.settingsRef);
    assert.equal(registered.purpose, 'native-claude-passthrough');
    assert.deepEqual(registered.aliases, ['anthropic-oauth']);
    assert.deepEqual(registered.bindings, [], 'the native carrier carries no route bindings');
    assert.equal(registered.processGeneration, 13);
    assert.equal(registered.providerThreadId, 'wp1-union-thread');

    // The durable row carries the SAME tuple (never a re-derived one), and the row is the native
    // sentinel — an adoption can therefore tell it apart from a routed bearer row.
    assert.equal(store.row.nativeTransport, 'mtls-v1');
    assert.equal(store.row.nativeCertFingerprint, lease.fingerprint);
    assert.equal(store.row.nativeSettingsRef, lease.settingsRef);
    assert.equal(store.row.routeId, S.SUBAGENT_PICK_ROUTE_ID);
    assert.deepEqual(store.row.bindings, []);
    assert.equal(result.ownership.nativeSettingsRef, lease.settingsRef);
    assert.equal(S.getLeadTokenOwnership('wp1-native-union').token, result.token);
    await S.revokeLeadRouteForSessionAsync('wp1-native-union', result.ownership, { supervisor: fs.supervisor, store: { deleteSessionLeadToken: async () => 1 } });
  });

  S.it('an unconfigured native client is a TYPED refusal with ZERO I/O', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const fr = pfakeSupervisor.fakeReadiness();
    const result = await S.prepareLeadWorkerProxy({
      sessionId: 'wp1-native-unconfigured', plannedGeneration: 14, providerThreadId: 'wp1-unconfigured-thread',
    }, { supervisor: fs.supervisor, readiness: fr.readiness, store: {} });
    assert.deepEqual(result, { ok: false, reason: 'native_settings_unavailable' });
    assert.equal(fr.calls.health, 0, 'no proxy health wait for an unconfigured carrier');
    assert.equal(fs.calls.registered.length, 0, 'no token is minted');
    assert.equal(fs.calls.started, 0, 'the proxy is not started either');
  });

  S.it('an EXPLICIT settingsClient:null disables the carrier instead of falling through', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const fr = pfakeSupervisor.fakeReadiness();
    const result = await S.prepareLeadWorkerProxy({
      sessionId: 'wp1-native-null', plannedGeneration: 15, providerThreadId: 'wp1-null-thread',
    }, { supervisor: fs.supervisor, readiness: fr.readiness, store: {}, settingsClient: null, getNativeBaseUrl: () => S.NATIVE_ENDPOINT });
    assert.equal(result.reason, 'native_settings_unavailable');
  });

  S.it('a preparation that goes stale AFTER the client call mints NOTHING and releases the lease', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const fr = pfakeSupervisor.fakeReadiness();
    const gate = { current: true };
    const lease = pfakeSupervisor.fakeLease();
    const sc = pfakeSupervisor.fakeSettingsClient();
    // The fence flips inside the client call, i.e. exactly in the window the launcher's own post-prepare
    // re-check exists for: a coarser client fence, or a mismatch landing between its last check and this
    // continuation, must not be able to mint an owner.
    sc.client.prepare = async () => { gate.current = false; return { ok: true, lease }; };
    const store = { setSessionLeadToken: async () => true };

    const result = await S.prepareLeadWorkerProxy({
      sessionId: 'wp1-native-stale', plannedGeneration: 16, providerThreadId: 'wp1-stale-thread',
    }, { supervisor: fs.supervisor, readiness: fr.readiness, store, settingsClient: sc.client,
      getNativeBaseUrl: () => S.NATIVE_ENDPOINT, isCurrentGeneration: () => gate.current });

    assert.equal(result.reason, 'lead_generation_superseded');
    assert.equal(lease.state.releases, 1, 'the unconsumed lease is released');
    assert.equal(lease.state.commits, 0, 'a superseded attempt never commits');
    assert.equal(fs.calls.registered.length, 0, 'NO token is minted — the post-prepare fence re-checks before registration');
    assert.equal(S.getLeadTokenOwnership('wp1-native-stale'), null, 'a superseded attempt never publishes an owner');
    assert.equal(store.row, undefined, 'and never writes the durable row');
  });

  S.it('a client failure reports a bounded reason and mints nothing', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const fr = pfakeSupervisor.fakeReadiness();
    const sc = pfakeSupervisor.fakeSettingsClient({ prepareResult: () => ({ ok: false, code: 'native_settings_reserve_failed' }) });
    const result = await S.prepareLeadWorkerProxy({
      sessionId: 'wp1-native-reserve-failed', plannedGeneration: 17, providerThreadId: 'wp1-reserve-thread',
    }, { supervisor: fs.supervisor, readiness: fr.readiness, store: {}, settingsClient: sc.client, getNativeBaseUrl: () => S.NATIVE_ENDPOINT });
    assert.deepEqual(result, { ok: false, reason: 'native_settings_prepare_failed', detail: 'native_settings_reserve_failed' });
    assert.equal(fs.calls.registered.length, 0);
  });

  S.it('a THROWING client is a failed preparation, never a thrown launch', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const fr = pfakeSupervisor.fakeReadiness();
    const sc = pfakeSupervisor.fakeSettingsClient({ prepareThrows: true });
    const result = await S.prepareLeadWorkerProxy({
      sessionId: 'wp1-native-throws', plannedGeneration: 18, providerThreadId: 'wp1-throws-thread',
    }, { supervisor: fs.supervisor, readiness: fr.readiness, store: {}, settingsClient: sc.client, getNativeBaseUrl: () => S.NATIVE_ENDPOINT });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'native_settings_prepare_failed');
    assert.equal(fs.calls.registered.length, 0);
  });

  S.it('an abort AFTER the client call releases the lease with the typed abort reason', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const fr = pfakeSupervisor.fakeReadiness();
    const controller = new AbortController();
    const lease = pfakeSupervisor.fakeLease();
    const sc = pfakeSupervisor.fakeSettingsClient();
    sc.client.prepare = async () => { controller.abort(); return { ok: true, lease }; };
    const result = await S.prepareLeadWorkerProxy({
      sessionId: 'wp1-native-abort', plannedGeneration: 19, providerThreadId: 'wp1-abort-thread', signal: controller.signal,
    }, { supervisor: fs.supervisor, readiness: fr.readiness, store: {}, settingsClient: sc.client, getNativeBaseUrl: () => S.NATIVE_ENDPOINT });
    assert.equal(result.reason, 'launch_aborted');
    assert.equal(lease.state.releases, 1);
    assert.equal(S.getLeadTokenOwnership('wp1-native-abort'), null);
  });

  S.it('a failed owner persist revokes the exact minted token and releases the lease', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const fr = pfakeSupervisor.fakeReadiness();
    const sc = pfakeSupervisor.fakeSettingsClient();
    const result = await S.prepareLeadWorkerProxy({
      sessionId: 'wp1-native-persist', plannedGeneration: 20, providerThreadId: 'wp1-persist-thread',
    }, { supervisor: fs.supervisor, readiness: fr.readiness, store: { setSessionLeadToken: async () => false },
      settingsClient: sc.client, getNativeBaseUrl: () => S.NATIVE_ENDPOINT });
    assert.equal(result.reason, 'token_persist_failed');
    assert.equal(sc.leases[0].state.releases, 1);
    assert.deepEqual(fs.calls.revoked, [fs.calls.registered[0].token], 'the exact minted token is revoked');
    assert.equal(S.getLeadTokenOwnership('wp1-native-persist'), null);
  });

  S.it('a brand-new session DEFERS the owner row: nothing is written here, the payload travels privately', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const fr = pfakeSupervisor.fakeReadiness();
    const sc = pfakeSupervisor.fakeSettingsClient();
    const storeCalls = [];
    const store = { setSessionLeadToken: (row) => { storeCalls.push(row); return row; } };

    // 1) The RESTORE/relaunch shape: the parent row already exists, so the write happens here exactly
    //    as it always has. This run also supplies the reference payload for the comparison below.
    const eager = await S.prepareLeadWorkerProxy({
      sessionId: 'wp1-owner-row-eager', plannedGeneration: 22, providerThreadId: 'wp1-owner-row-thread',
    }, { supervisor: fs.supervisor, readiness: fr.readiness, store, settingsClient: sc.client, getNativeBaseUrl: () => S.NATIVE_ENDPOINT });
    assert.equal(eager.ok, true);
    assert.equal(storeCalls.length, 1, 'without the flag the owner row is still persisted before injection');
    assert.equal(eager.ownerRow, undefined, 'and no deferred payload is exposed');

    // 2) The BRAND-NEW-session shape: the ctm_sessions row does not exist yet, so the launcher must NOT
    //    write the FK-carrying row itself; it hands the EXACT payload back for the create transaction.
    const callsBefore = storeCalls.length;
    const deferred = await S.prepareLeadWorkerProxy({
      sessionId: 'wp1-owner-row-deferred', plannedGeneration: 22, providerThreadId: 'wp1-owner-row-thread',
      deferOwnerRowToSessionCreate: true,
    }, { supervisor: fs.supervisor, readiness: fr.readiness, store, settingsClient: sc.client, getNativeBaseUrl: () => S.NATIVE_ENDPOINT });

    assert.equal(deferred.ok, true, 'the preparation still succeeds');
    assert.equal(storeCalls.length, callsBefore, 'NO owner-row write happens at preparation time');
    assert.equal(Object.keys(deferred).includes('ownerRow'), false, 'the payload is not enumerable');
    assert.equal(Object.prototype.propertyIsEnumerable.call(deferred, 'ownerRow'), false);
    assert.equal(JSON.stringify(deferred).includes('ownerRow'), false, 'a JSON copy never carries the owner row');
    assert.equal(JSON.parse(JSON.stringify(deferred)).ownerRow, undefined, 'nor does a JSON round trip');
    assert.equal(deferred.ownerRow.token, deferred.token, 'the deferred payload carries THIS launch token');
    // Byte-identical to what the eager path persists, modulo the session/token identity of this launch.
    assert.deepEqual({ ...deferred.ownerRow, ctmSessionId: 'wp1-owner-row-eager', token: eager.token }, storeCalls[0]);
    assert.equal(deferred.ownerRow.nativeTransport, 'mtls-v1');
    assert.deepEqual(deferred.ownerRow.bindings, []);

    S.leadRouteInternals._leadTokensBySession.delete('wp1-owner-row-deferred');
    S.leadRouteInternals._leadTokensBySession.delete('wp1-owner-row-eager');
  });

  // -------------------------------------------------------------------------------------------
  // The NATIVE carrier (the reproduced live bug: a brand-new native Claude session with a
  // ROUTED pick was the first user of a freshly started proxy child, whose route table is EMPTY —
  // `oauth-proxy-supervisor` only pushes routes on spawn inside `_replayLeadTokens`, which returns
  // early while no lead token exists yet. `validateLeadWorkerTarget` then found no target
  // deployment for the pick's alias and refused the Agent child with `deployment_revision_mismatch`
  // ("The requested model is not authorized for this lead token", model sent: memda-worker).
  // The launcher must therefore PUSH the pick alias's route table after health is proven and
  // BEFORE anything is prepared, registered or persisted — and a failed push is a typed refusal
  // with ZERO side effects, exactly like the health failure beside it.
  //
  // `orderedFakes` records every awaited boundary in ONE array so the ORDER itself is the contract.
  // -------------------------------------------------------------------------------------------
  function orderedFakes(options) {
    const o = options || {};
    const order = [];
    const fs = pfakeSupervisor.fakeSupervisor();
    const sc = pfakeSupervisor.fakeSettingsClient();
    const storeCalls = [];
    const store = {
      setSessionLeadToken: async (row) => { order.push('setSessionLeadToken'); storeCalls.push(row); return true; },
    };
    const calls = { pushedAliases: [], pushedSignals: [] };
    const readiness = {
      waitForProxyHealth: async () => { order.push('waitForProxyHealth'); return true; },
      pushRoutesIfNeeded: async (alias, signal) => {
        order.push('pushRoutesIfNeeded:' + alias);
        calls.pushedAliases.push(alias);
        calls.pushedSignals.push(signal);
        if (o.pushThrows) throw new Error('route push failed: proxy admin unreachable');
      },
    };
    const supervisor = {
      ...fs.supervisor,
      registerLeadToken: async (arg) => { order.push('registerLeadToken'); return fs.supervisor.registerLeadToken(arg); },
    };
    const client = {
      ...sc.client,
      prepare: async (input) => { order.push('prepare'); return sc.client.prepare(input); },
    };
    return { order, calls, storeCalls, supervisor, readiness, client, fs, sc, store };
  }

  S.it('a routed pick PUSHES its alias after health, before prepare/register/persist', async () => {
    const f = orderedFakes();
    const signal = new AbortController().signal;

    const result = await S.prepareLeadWorkerProxy({
      sessionId: 'fb-native-push', plannedGeneration: 30, providerThreadId: 'fb-native-push-thread',
      pickRouteAlias: 'r-pick', signal,
    }, { supervisor: f.supervisor, readiness: f.readiness, store: f.store, settingsClient: f.client,
      getNativeBaseUrl: () => S.NATIVE_ENDPOINT });

    assert.equal(result.ok, true, 'the push is not itself a refusal');
    assert.deepEqual(f.calls.pushedAliases, ['r-pick'], 'the pick alias is pushed EXACTLY once');
    assert.equal(f.calls.pushedSignals[0], signal, 'the caller signal rides the push');
    assert.deepEqual(f.order, [
      'waitForProxyHealth',
      'pushRoutesIfNeeded:r-pick',
      'prepare',
      'registerLeadToken',
      'setSessionLeadToken',
    ], 'the route table is pushed after health is proven and before ANY preparation/registration/persistence');
    assert.equal(f.fs.calls.registered.length, 1, 'the native owner is still registered exactly once');
    assert.equal(f.storeCalls.length, 1, 'and the durable row is still written');

    S.leadRouteInternals._leadTokensBySession.delete('fb-native-push');
  });

  S.it('a FAILED route push is a typed refusal with ZERO side effects', async () => {
    const f = orderedFakes({ pushThrows: true });

    const result = await S.prepareLeadWorkerProxy({
      sessionId: 'fb-native-push-fail', plannedGeneration: 31, providerThreadId: 'fb-native-push-fail-thread',
      pickRouteAlias: 'r-pick',
    }, { supervisor: f.supervisor, readiness: f.readiness, store: f.store, settingsClient: f.client,
      getNativeBaseUrl: () => S.NATIVE_ENDPOINT });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'proxy_unhealthy', 'the push failure reuses the health refusal shape');
    assert.equal(result.detail, 'route push failed: proxy admin unreachable');
    assert.equal(f.sc.calls.prepared.length, 0, 'no private settings preparation is attempted');
    assert.equal(f.fs.calls.registered.length, 0, 'no token is minted');
    assert.equal(f.storeCalls.length, 0, 'no durable row is written');
    assert.equal(S.getLeadTokenOwnership('fb-native-push-fail'), null, 'and nothing is published');
    assert.deepEqual(f.order, ['waitForProxyHealth', 'pushRoutesIfNeeded:r-pick']);
  });

  S.it('no pick alias leaves the launch unchanged: nothing is pushed', async () => {
    const f = orderedFakes();

    const result = await S.prepareLeadWorkerProxy({
      sessionId: 'fb-native-nopick', plannedGeneration: 32, providerThreadId: 'fb-native-nopick-thread',
    }, { supervisor: f.supervisor, readiness: f.readiness, store: f.store, settingsClient: f.client,
      getNativeBaseUrl: () => S.NATIVE_ENDPOINT });

    assert.equal(result.ok, true);
    assert.deepEqual(f.calls.pushedAliases, [], 'a lead with no routed pick pushes no route table here');
    assert.deepEqual(f.order, ['waitForProxyHealth', 'prepare', 'registerLeadToken', 'setSessionLeadToken']);

    S.leadRouteInternals._leadTokensBySession.delete('fb-native-nopick');
  });

  S.it('the launcher holds no authority the caller did not ask for: an unroutable readiness still refuses first', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const sc = pfakeSupervisor.fakeSettingsClient();
    const result = await S.prepareLeadWorkerProxy({
      sessionId: 'wp1-native-unhealthy', plannedGeneration: 21, providerThreadId: 'wp1-unhealthy-thread',
    }, { supervisor: fs.supervisor, readiness: { waitForProxyHealth: async () => { throw new Error('down'); } },
      store: {}, settingsClient: sc.client, getNativeBaseUrl: () => S.NATIVE_ENDPOINT });
    assert.equal(result.reason, 'proxy_unhealthy');
    assert.equal(sc.calls.prepared.length, 0, 'the proxy is proven healthy before any private preparation');
  });
});

// ---------------------------------------------------------------------------------------------
// The failed-revoke guard must PERSIST across attempts, and a persisted
// mTLS row must be adopted through the SAME private transport it was launched with — read-only
// verification, exact endpoint, exact union replay and a private claim — while a legacy row keeps its
// legacy replay byte-for-byte.
// ---------------------------------------------------------------------------------------------
S.describe('native owner durability and mTLS adoption', () => {
  const lifetime = require('../../../lib/session-create/native-lead-lifetime');
  const FP = 'b'.repeat(64);
  const REF = 'c'.repeat(32);

  S.it('an unconfirmed prior revoke blocks EVERY attempt and stays visible until it succeeds', async () => {
    const fs = pfakeSupervisor.fakeSupervisor();
    const fr = pfakeSupervisor.fakeReadiness();
    const sc = pfakeSupervisor.fakeSettingsClient();
    let failRow = true;
    let rowDeletes = 0;
    const store = {
      setSessionLeadToken: async () => true,
      deleteSessionLeadToken: async () => { rowDeletes += 1; return failRow ? 0 : 1; },
    };
    const deps = { supervisor: fs.supervisor, readiness: fr.readiness, store, settingsClient: sc.client, getNativeBaseUrl: () => S.NATIVE_ENDPOINT };
    const target = { sessionId: 'wp1-prior-revoke', plannedGeneration: 30, providerThreadId: 'wp1-prior-thread' };

    const first = await S.prepareLeadWorkerProxy(target, deps);
    assert.equal(first.ok, true);
    // A delete that removes nothing means the prior owner is NOT revoked: it stays the authoritative
    // in-memory owner, so neither a second nor a third attempt may register a replacement over it.
    assert.deepEqual(await S.prepareLeadWorkerProxy(target, deps), { ok: false, reason: 'prior_owner_revoke_failed' });
    assert.deepEqual(await S.prepareLeadWorkerProxy(target, deps), { ok: false, reason: 'prior_owner_revoke_failed' });
    assert.equal(fs.calls.registered.length, 1, 'no additional registration while the prior revoke is unconfirmed');
    assert.equal(sc.leases.length, 1, 'a refused attempt never prepares a second lease');
    assert.equal(S.getLeadTokenOwnership('wp1-prior-revoke').token, first.token, 'the failed owner is still visible');
    // A FAILED row phase must not be followed by the grant phase (that is what keeps the failed owner
    // visible AND avoids revoking a grant whose durable row is still there).
    assert.deepEqual(fs.calls.revoked, [], 'the grant phase never runs while the row phase is outstanding');

    failRow = false;
    const replacement = await S.prepareLeadWorkerProxy(target, deps);
    assert.equal(replacement.ok, true, 'a confirmed revoke permits the replacement');
    assert.equal(fs.calls.registered.length, 2);
    assert.equal(S.getLeadTokenOwnership('wp1-prior-revoke').token, replacement.token, 'the replacement is published');
    assert.equal(rowDeletes >= 3, true);

    // The OLD attempt's real exit completes only its own file phase, exactly once, and never touches the
    // replacement owner or its files. The proof is the RECORD's own latch, delivered by an actual hosted
    // exit event on the independent observer — never a caller-supplied boolean.
    lifetime.commitLeadRouteLifetime(first.lifetimeCapture);
    const oldExits = [];
    const oldPty = { pid: 11, onData() {}, onExit(handler) { oldExits.push(handler); return { dispose() {} }; }, kill() {} };
    assert.equal(lifetime.bindLeadRouteLifetimeToProcess(first.lifetimeCapture, oldPty, { hosted: true }).ok, true);
    oldExits[0]({ exitCode: 0, signal: 0, spawnFailed: false, exitSource: 'eof' });
    const released = await lifetime.releaseLeadRouteLifetime(first.lifetimeCapture, { proof: true });
    assert.equal(released.filesRemoved, true);
    assert.equal(sc.leases[0].state.releases, 1, 'the old files are removed exactly once');
    assert.equal(sc.leases[1].state.releases, 0, 'the replacement keeps its files');
    assert.equal(S.getLeadTokenOwnership('wp1-prior-revoke').token, replacement.token,
      'a stale exit never evicts the replacement owner');
    await lifetime.releaseLeadRouteLifetime(replacement.lifetimeCapture, { preserveFiles: true });
  });

  // Every adoption case gets its OWN valid tuple. Sharing one tuple made a second
  // case reuse the first case's coalesced record (and its cached verification), so a changed configuration
  // was never even looked at — a fixture artefact, not a production behaviour.
  let adoptSequence = 0;
  function adoptTarget(label) {
    adoptSequence += 1;
    return { sessionId: `wp1-${label}-${adoptSequence}`, generation: 41 + adoptSequence, thread: `wp1-${label}-thread-${adoptSequence}` };
  }

  function mtlsRow(target, overrides = {}) {
    return {
      ctm_session_id: target.sessionId, agent: 'claude', route_id: S.SUBAGENT_PICK_ROUTE_ID, alias: 'anthropic-oauth',
      model: 'memda-worker', token: `ctml_${target.sessionId}_${target.generation}`, process_generation: target.generation,
      provider_thread_id: target.thread, bindings: [], profile_fingerprint: null, facts_revision: null,
      transition_id: null, native_transport: 'mtls-v1', native_cert_fingerprint: FP, native_settings_ref: REF,
      ...overrides,
    };
  }

  function adoptOnce(target, row, settingsClient, storeExtra = {}) {
    const store = { getSessionLeadToken: () => row, deleteSessionLeadToken: async () => 1, ...storeExtra };
    const host = pfakeSupervisor.currentHostFixture(target.sessionId, target.generation, 'claude-code', target.thread);
    const actual = S.actualLeadRouteOwner(target.sessionId, host.recipe, host.current);
    return S.adoptLeadRouteForSession(target.sessionId,
      { supervisor: pfakeSupervisor.fakeSupervisor().supervisor, store, settingsClient, getNativeBaseUrl: () => S.NATIVE_ENDPOINT }, actual);
  }

  S.it('an mtls row is verified read-only, replayed with the exact union, and claimed privately', async () => {
    const sc = pfakeSupervisor.fakeSettingsClient();
    const adoptedCalls = [];
    const lease = pfakeSupervisor.fakeLease();
    sc.client.adopt = async (input) => { adoptedCalls.push(input); return { ok: true, lease }; };
    const target = adoptTarget('adopt');
    const route = await adoptOnce(target, mtlsRow(target), sc.client);

    assert.ok(route, 'the mTLS row adopts through its own carrier');
    assert.equal(route.route_id, null);
    assert.equal(route.ownership.nativeTransport, 'mtls-v1');
    assert.equal(route.ownership.nativeCertFingerprint, FP);
    assert.equal(route.ownership.nativeSettingsRef, REF);
    assert.equal(adoptedCalls.length, 1, 'exactly one read-only verification');
    assert.deepEqual(adoptedCalls[0].owner, { ctmSessionId: target.sessionId, processGeneration: target.generation, providerThreadId: target.thread });
    assert.equal(adoptedCalls[0].fingerprint, FP);
    assert.equal(adoptedCalls[0].settingsRef, REF);
    assert.equal(lease.state.commits, 0, 'an adopted lease is never committed');
    assert.equal(typeof route.lifetimeClaim, 'object');
    assert.equal(Object.keys(route).includes('lifetimeClaim'), false, 'the claim is non-enumerable');
    assert.equal(JSON.stringify(route).includes('lease'), false, 'and no lease handle is ever published');
    // The launcher does NOT publish the owner — publication is the finalizer's job,
    // inside its validated current-owner boundary.
    assert.equal(S.getLeadTokenOwnership(target.sessionId), null,
      'the authoritative owner is still unpublished when the adoption result is returned');
    assert.equal(lifetime.attachLeadRouteAdoptionClaim(route.lifetimeClaim), true);
    await lifetime.abandonLeadRouteAdoption(route.lifetimeClaim);
    assert.deepEqual(lease.state.removeFilesArgs, [false], 'the abandoned claim keeps the survivor files');
  });

  S.it('a changed endpoint declines with no durable rewrite and no registration', async () => {
    const sc = pfakeSupervisor.fakeSettingsClient();
    const calls = { adopted: 0 };
    sc.client.adopt = async () => {
      calls.adopted += 1;
      return { ok: true, lease: pfakeSupervisor.fakeLease({ endpoint: S.nativeLeadEndpoint.buildNativeLeadBaseUrl({ port: 3999 }) }) };
    };
    let revoked = 0;
    const target = adoptTarget('endpoint');
    const row = mtlsRow(target);
    const store = {
      getSessionLeadToken: () => row, deleteSessionLeadToken: async () => { revoked += 1; return 1; },
    };
    const host = pfakeSupervisor.currentHostFixture(target.sessionId, target.generation, 'claude-code', target.thread);
    const actual = S.actualLeadRouteOwner(target.sessionId, host.recipe, host.current);
    const route = await S.adoptLeadRouteForSession(target.sessionId,
      { supervisor: pfakeSupervisor.fakeSupervisor().supervisor, store, settingsClient: sc.client, getNativeBaseUrl: () => S.NATIVE_ENDPOINT }, actual);
    assert.equal(route, null, 'a different port is a typed relaunch requirement, not a silent adoption');
    assert.equal(calls.adopted, 1);
    assert.equal(revoked, 0, 'no durable row is deleted or rewritten');
  });

  S.it('a row that CLAIMS an unknown/incomplete carrier fails closed instead of downgrading to legacy', async () => {
    const sc = pfakeSupervisor.fakeSettingsClient();
    let adoptCalls = 0;
    sc.client.adopt = async () => { adoptCalls += 1; return { ok: true, lease: pfakeSupervisor.fakeLease() }; };
    const fs = pfakeSupervisor.fakeSupervisor();
    const target = adoptTarget('malformed');
    // Unknown carrier spelling, and a partial union: BOTH are refusals, never a legacy replay.
    for (const overrides of [
      { native_transport: 'mtls-v2' },
      { native_cert_fingerprint: null },
      { native_settings_ref: 'not-hex' },
    ]) {
      const row = mtlsRow(target, overrides);
      const store = { getSessionLeadToken: () => row, deleteSessionLeadToken: async () => 1 };
      const host = pfakeSupervisor.currentHostFixture(target.sessionId, target.generation, 'claude-code', target.thread);
      const actual = S.actualLeadRouteOwner(target.sessionId, host.recipe, host.current);
      const route = await S.adoptLeadRouteForSession(target.sessionId,
        { supervisor: fs.supervisor, store, settingsClient: sc.client, getNativeBaseUrl: () => S.NATIVE_ENDPOINT }, actual);
      assert.equal(route, null, `${JSON.stringify(overrides)} must fail closed`);
    }
    assert.equal(adoptCalls, 0, 'a malformed claimed union never reaches the mTLS verifier');
    assert.equal(fs.calls.adopted.length, 0, 'and is never re-registered as a legacy bearer');
  });

  S.it('a row without the mTLS union keeps the legacy replay byte-for-byte', async () => {
    const sc = pfakeSupervisor.fakeSettingsClient();
    let adoptCalls = 0;
    sc.client.adopt = async () => { adoptCalls += 1; return { ok: true, lease: pfakeSupervisor.fakeLease() }; };
    const target = adoptTarget('legacy');
    const legacyRow = mtlsRow(target, { native_transport: null, native_cert_fingerprint: null, native_settings_ref: null });
    const fs = pfakeSupervisor.fakeSupervisor();
    const store = { getSessionLeadToken: () => legacyRow, deleteSessionLeadToken: async () => 1 };
    const host = pfakeSupervisor.currentHostFixture(target.sessionId, target.generation, 'claude-code', target.thread);
    const actual = S.actualLeadRouteOwner(target.sessionId, host.recipe, host.current);
    const route = await S.adoptLeadRouteForSession(target.sessionId,
      { supervisor: fs.supervisor, store, settingsClient: sc.client, getNativeBaseUrl: () => S.NATIVE_ENDPOINT }, actual);
    assert.ok(route, 'the legacy row still adopts');
    assert.equal(adoptCalls, 0, 'a legacy row is NEVER sent to the mTLS verifier');
    assert.equal(route.ownership.nativeTransport, undefined, 'and is never upgraded implicitly');
    assert.deepEqual(fs.calls.adopted, [{ token: legacyRow.token, ctmSessionId: target.sessionId,
      purpose: 'native-claude-passthrough', delegateScope: true, aliases: ['anthropic-oauth'], bindings: [],
      processGeneration: target.generation, harness: 'claude-code', providerThreadId: target.thread }]);
  });
});

// ---------------------------------------------------------------------------------------------
// The FOUR reproduced ownership state-machine races, as regressions in the
// production helpers. The winner/stale case is the root probe's exact scenario (two claims on ONE
// shared owner tuple, one winner finalized, one stale finalization afterwards).
// ---------------------------------------------------------------------------------------------
S.describe('native lifetime state machine', () => {
  const lifetime = require('../../../lib/session-create/native-lead-lifetime');
  const FP = 'b'.repeat(64);
  const REF = 'c'.repeat(32);
  const HOSTED_EXIT = Object.freeze({ exitCode: 0, signal: 0, spawnFailed: false, exitSource: 'eof' });

  S.it('a STALE finalization never clears the winner\'s record, grant or files', async () => {
    const target = { sessionId: 'wp4-shared-winner', generation: 61, thread: 'wp4-shared-winner-thread' };
    const ownership = { token: 'ctml_shared_winner', ctmSessionId: target.sessionId, processGeneration: target.generation,
      providerThreadId: target.thread, nativeTransport: 'mtls-v1', nativeCertFingerprint: FP, nativeSettingsRef: REF,
      purpose: 'native-claude-passthrough', alias: 'anthropic-oauth', routeId: null, model: null, staged: false };
    const phases = [];
    const state = { files: 0 };
    const lease = { fingerprint: FP, settingsRef: REF, endpoint: S.NATIVE_ENDPOINT,
      commit: () => true, isCommitted: () => true,
      async release() { state.files += 1; return { ok: true, filesRemoved: true }; } };
    const options = {
      sessionId: target.sessionId, ownership,
      rowRevoke: async () => { phases.push('row'); return true; },
      grantRevoke: async () => { phases.push('grant'); return true; },
      verify: async () => ({ ok: true, lease }),
    };
    const [a, b] = await Promise.all([lifetime.claimLeadRouteAdoption(options), lifetime.claimLeadRouteAdoption(options)]);
    assert.equal(a.ok, true);
    assert.equal(b.ok, true);

    const adapter = { onExit: () => ({ dispose() {} }), onData() {}, kill() {} };
    const winner = { id: target.sessionId, ptyProcess: adapter };
    const loser = { id: target.sessionId, ptyProcess: adapter };
    const reservation = () => ({ getBufferedExitEvent: () => null, abort: () => true });

    // The winner finalizes first: it publishes the owner, attaches its claim and binds the observer.
    assert.equal(await S.finalizeHostedAdoption({ sessionId: target.sessionId, session: winner, getCurrentSession: () => winner,
      startupReservation: reservation(), isCurrentOwner: () => true, ownership, lifetimeClaim: b.capture, onCurrent: () => {} }), true);
    // The PUBLIC getter documents a fresh SPREAD copy per call, so object identity must
    // be asserted against the test-only internal map (the same one the production code reads/writes), while
    // the public getter is used for the metadata comparison.
    const winnerPublication = S.leadRouteInternals._leadTokensBySession.get(target.sessionId);
    assert.ok(winnerPublication, 'the winner is the current owner');
    assert.deepEqual(S.getLeadTokenOwnership(target.sessionId), { ...winnerPublication },
      'the public getter reports the winner\'s metadata');

    // The LOSER finalizes afterwards and is stale. It must clear NOTHING.
    assert.equal(await S.finalizeHostedAdoption({ sessionId: target.sessionId, session: loser, getCurrentSession: () => winner,
      startupReservation: reservation(), isCurrentOwner: () => false, ownership, lifetimeClaim: a.capture }), false);
    assert.equal(S.leadRouteInternals._leadTokensBySession.get(target.sessionId), winnerPublication,
      'the winner\'s EXACT internal map object survives the stale attempt');
    assert.deepEqual(S.getLeadTokenOwnership(target.sessionId), { ...winnerPublication },
      'and its published metadata is unchanged');
    assert.equal(state.files, 0, 'and its files were never touched');
    assert.deepEqual(phases, [], 'nor was the shared owner phase run by the stale attempt');

    // The winner's own real exit still completes the cleanup exactly once.
    lifetime.releaseLeadRouteLifetime(b.capture, { preserveFiles: true });
    S.leadRouteInternals._leadTokensBySession.delete(target.sessionId);
  });

  S.it('an observer install failure reports through the INJECTED diagnostic channel and retains the files', async () => {
    const target = { sessionId: 'wp4-observer-fail', generation: 62, thread: 'wp4-observer-fail-thread' };
    const ownership = { token: 'ctml_observer_fail', ctmSessionId: target.sessionId, processGeneration: target.generation,
      providerThreadId: target.thread, nativeTransport: 'mtls-v1', nativeCertFingerprint: FP, nativeSettingsRef: REF,
      purpose: 'native-claude-passthrough', alias: 'anthropic-oauth', routeId: null, model: null, staged: false };
    const state = { files: 0 };
    const lease = { fingerprint: FP, settingsRef: REF, endpoint: S.NATIVE_ENDPOINT,
      commit: () => true, isCommitted: () => true,
      async release() { state.files += 1; return { ok: true, filesRemoved: true }; } };
    const claim = await lifetime.claimLeadRouteAdoption({
      sessionId: target.sessionId, ownership, verify: async () => ({ ok: true, lease }),
      rowRevoke: async () => true, grantRevoke: async () => true,
    });
    assert.equal(claim.ok, true);

    const diagnostics = [];
    // An adapter with NO exit API at all: the independent observer cannot be installed.
    const session = { id: target.sessionId, ptyProcess: { onData() {}, kill() {} } };
    const reservation = () => ({ getBufferedExitEvent: () => null, abort: () => true });
    assert.equal(await S.finalizeHostedAdoption({ sessionId: target.sessionId, session, getCurrentSession: () => session,
      startupReservation: reservation(), isCurrentOwner: () => true, ownership, lifetimeClaim: claim.capture,
      deps: { recordSessionDiagnostic: (id, event, detail) => diagnostics.push([id, event, detail]) }, onCurrent: () => {} }), true);

    assert.deepEqual(diagnostics.map((entry) => entry[1]), ['native-lead-adopt-observer-unavailable'],
      'the failure is reported through the injected channel, not a module-level identifier');
    assert.equal(state.files, 0, 'an unknown exit state retains the files');
    const metadata = lifetime.getLeadRouteLifetimeMetadata(ownership);
    assert.equal(metadata.exitProven, false);
    assert.ok(metadata.obligations.some((entry) => entry.code === 'observer_install_unavailable'),
      'and the record keeps the durable obligation');
    S.leadRouteInternals._leadTokensBySession.delete(target.sessionId);
    await lifetime.releaseLeadRouteLifetime(claim.capture, { preserveFiles: true });
  });
});
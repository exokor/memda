'use strict';
// @test-inputs: ../../fixtures/codex-builtin-roles/role-descriptions-322bbf4d848.json ../../../lib/**/*.js
const S = require('../state');
const pclientReturning = require('../parts/01-client-returning');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { migrateToV60 } = require('../../../lib/migrations/v60-delegate-pref-mirror-dsh');
const MIRROR_NOW = '2026-10-14T12:00:00.000Z';



// The OpenCode 2.x inline plugin projection (`plugins`, a directory entry) and the PURE
// spawn decision that arms it on every v2 lead launch.
S.describe('opencodeV2PluginProjection / opencodeV2PluginEnv', () => {
  const OPTS = { ctm_port: '4321', ctm_session_id: 'tab-test', process_generation: '1', session_id: 'ses_x' };

  S.it('the plugin dir is an absolute directory of server.js that exists in the repo', () => {
    assert.ok(path.isAbsolute(S.OPENCODE_V2_PLUGIN_DIR), 'absolute (OpenCode skips a relative/other path)');
    assert.ok(fs.existsSync(path.join(S.OPENCODE_V2_PLUGIN_DIR, 'server.js')), 'the directory loads its server.js (P-S3b)');
    assert.ok(S.OPENCODE_V2_PLUGIN_DIR.endsWith(path.join('lib', 'opencode-v2-plugin')));
  });

  S.it('keeps provider/mcp/agent/model and appends exactly one plugins entry with the options', () => {
    const existing = JSON.stringify({ provider: { openai: {} }, mcp: { 'memda': {} }, agent: {}, model: 'ctm-lead/lead', plugin: ['file:///other.js'] });
    const merged = JSON.parse(S.opencodeV2PluginProjection({ existingConfigContent: existing, options: OPTS }));
    assert.deepEqual(Object.keys(merged).sort(), ['agent', 'mcp', 'model', 'plugin', 'plugins', 'provider']);
    assert.equal(merged.model, 'ctm-lead/lead', 'the existing model survives when there is no switch_model');
    assert.deepEqual(merged.plugin, ['file:///other.js'], 'the 1.x key is untouched');
    assert.deepEqual(merged.plugins, [{ package: S.OPENCODE_V2_PLUGIN_DIR, options: OPTS }]);
  });

  S.it('two calls leave exactly one CTM entry, and any other plugins entry survives', () => {
    const other = { package: '/some/other/plugin', options: { a: 1 } };
    const first = S.opencodeV2PluginProjection({ existingConfigContent: JSON.stringify({ plugins: [other] }), options: OPTS });
    const second = S.opencodeV2PluginProjection({ existingConfigContent: first, options: OPTS });
    assert.deepEqual(JSON.parse(second).plugins, [other, { package: S.OPENCODE_V2_PLUGIN_DIR, options: OPTS }]);
  });

  S.it('options.switch_model sets model = providerID/id', () => {
    const merged = JSON.parse(S.opencodeV2PluginProjection({
      existingConfigContent: '{}',
      options: { ...OPTS, switch_model: { sessionID: 's', model: { providerID: 'p', id: 'm' } } },
    }));
    assert.equal(merged.model, 'p/m');
  });

  S.it('an unparseable blob is replaced by {} and reported', () => {
    const chunks = [];
    const originalWrite = process.stderr.write;
    process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
    try {
      const merged = JSON.parse(S.opencodeV2PluginProjection({ existingConfigContent: 'not json', options: OPTS }));
      assert.deepEqual(Object.keys(merged), ['plugins']);
      assert.deepEqual(merged.plugins, [{ package: S.OPENCODE_V2_PLUGIN_DIR, options: OPTS }]);
      assert.equal(chunks.length, 1);
      assert.match(chunks[0], /existing_config_unparseable/);
    } finally { process.stderr.write = originalWrite; }
  });

  S.it('a non-array plugins list is replaced by [] and reported', () => {
    const chunks = [];
    const originalWrite = process.stderr.write;
    process.stderr.write = (chunk) => { chunks.push(String(chunk)); return true; };
    try {
      const merged = JSON.parse(S.opencodeV2PluginProjection({ existingConfigContent: JSON.stringify({ plugins: 'nope', theme: 'dark' }), options: OPTS }));
      assert.deepEqual(merged.plugins, [{ package: S.OPENCODE_V2_PLUGIN_DIR, options: OPTS }]);
      assert.equal(merged.theme, 'dark', 'every other key is kept verbatim');
      assert.equal(chunks.length, 1);
      assert.match(chunks[0], /plugins_not_array/);
    } finally { process.stderr.write = originalWrite; }
  });

  S.it('a v2 lead spawn with --session ses_x arms the plugin env from the spawn env', () => {
    const spawnEnv = { PATH: '/usr/bin', CTM_PORT: '4321', CTM_SESSION_ID: 'tab-test', CTM_MODEL_PROCESS_GENERATION: '1', OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { openai: {} }, mcp: { 'memda': {} }, agent: {}, model: 'ctm-lead/lead', plugin: ['file:///other.js'] }) };
    const out = S.opencodeV2PluginEnv({ agentType: 'opencode', isRestore: false, agentRole: 'lead', line: 'v2', launchArgs: ['--standalone', '--session', 'ses_x'], spawnEnv });
    assert.notEqual(out, spawnEnv, 'a new env object is returned');
    assert.equal(out.PATH, '/usr/bin', 'the other env keys survive');
    const config = JSON.parse(out.OPENCODE_CONFIG_CONTENT);
    assert.deepEqual(config.plugins, [{ package: S.OPENCODE_V2_PLUGIN_DIR, options: { ctm_port: '4321', ctm_session_id: 'tab-test', process_generation: '1', session_id: 'ses_x' } }]);
    assert.deepEqual(Object.keys(config).sort(), ['agent', 'mcp', 'model', 'plugin', 'plugins', 'provider']);
    assert.equal(config.model, 'ctm-lead/lead', 'a fresh launch sets no switch_model, so the existing model survives');
    assert.equal(out.CTM_OPENCODE_SWITCH_MODEL, undefined, 'and never arms the 1.x carrier env');
  });

  S.it('every non-v2-lead case returns the SAME env object (no-op), with no switch_model', () => {
    const base = { PATH: '/usr/bin', CTM_PORT: '4321', CTM_SESSION_ID: 'tab-test' };
    const args = ['--standalone', '--session', 'ses_x'];
    const call = (over) => S.opencodeV2PluginEnv({ agentType: 'opencode', isRestore: false, agentRole: 'lead', line: 'v2', nativeModel: undefined, launchLeadRoute: null, launchArgs: args, spawnEnv: base, ...over });
    assert.notEqual(call({}), base, 'the armed case is the only one that changes the object — sanity');
    assert.equal(call({ agentRole: 'worker' }), base, 'a worker');
    assert.equal(call({ line: 'v1' }), base, 'a v1 binary');
    assert.equal(call({ line: null }), base, 'an unreadable binary');
    assert.equal(call({ agentType: 'claude' }), base, 'not an OpenCode tab');
    assert.equal(call({ launchArgs: ['--continue'] }), base, 'a launch with no session id');
    assert.equal(call({ launchArgs: [] }), base, 'no args at all');
    assert.equal(call({ spawnEnv: undefined }), undefined, 'no env to modify');
    const armed = call({});
    assert.equal(JSON.parse(armed.OPENCODE_CONFIG_CONTENT).plugins.length, 1);
  });

  // The switch half -- a RESTORE derives `switch_model` from the one-shot target and the projection then
  // sets the inline `model` too, so a never-prompted tab is seeded and an existing one switched.

  S.it('a native v2 restore splits `provider/id` at the FIRST / and sets the inline model', () => {
    const spawnEnv = { CTM_PORT: '4321', CTM_SESSION_ID: 'tab-test', CTM_MODEL_PROCESS_GENERATION: '1' };
    const out = S.opencodeV2PluginEnv({ agentType: 'opencode', isRestore: true, agentRole: 'lead', line: 'v2',
      nativeModel: 'zai/glm-5.3', launchLeadRoute: null, launchArgs: ['--standalone', '--session', 'ses_x'], spawnEnv });
    const config = JSON.parse(out.OPENCODE_CONFIG_CONTENT);
    assert.deepEqual(config.plugins[0].options.switch_model,
      { sessionID: 'ses_x', model: { providerID: 'zai', id: 'glm-5.3' } });
    assert.equal(config.model, 'zai/glm-5.3', 'the inline config model is the same target (P-S6a: a fresh tab takes it)');
    assert.equal(out.CTM_OPENCODE_SWITCH_MODEL, undefined, 'a v2 restore never arms the 1.x carrier env');
    assert.equal(out.CTM_OPENCODE_SWITCH_SESSION, undefined);
  });

  S.it('a routed v2 restore (no native target) uses the fixed ref ctm-lead/lead', () => {
    const spawnEnv = { CTM_PORT: '4321', CTM_SESSION_ID: 'tab-test' };
    const out = S.opencodeV2PluginEnv({ agentType: 'opencode', isRestore: true, agentRole: 'lead', line: 'v2',
      nativeModel: null, launchLeadRoute: {}, launchArgs: ['--session', 'ses_x'], spawnEnv });
    const config = JSON.parse(out.OPENCODE_CONFIG_CONTENT);
    assert.deepEqual(config.plugins[0].options.switch_model,
      { sessionID: 'ses_x', model: { providerID: 'ctm-lead', id: 'lead' } });
    assert.equal(config.model, 'ctm-lead/lead');
  });

  S.it('the 2.x plugin entry is merged into a blob that ALREADY has the routed ctm-lead provider', () => {
    // The spawn path applies the routed projection first, then this call -- so the provider block
    // and the plugin entry must coexist in the one OPENCODE_CONFIG_CONTENT the tab is launched with.
    const routed = JSON.stringify({ provider: { 'ctm-lead': { models: { lead: {} } } }, model: 'ctm-lead/lead' });
    const out = S.opencodeV2PluginEnv({ agentType: 'opencode', isRestore: true, agentRole: 'lead', line: 'v2',
      nativeModel: null, launchLeadRoute: {}, launchArgs: ['--session', 'ses_x'],
      spawnEnv: { CTM_PORT: '1', CTM_SESSION_ID: 'tab', OPENCODE_CONFIG_CONTENT: routed } });
    const config = JSON.parse(out.OPENCODE_CONFIG_CONTENT);
    assert.deepEqual(config.provider['ctm-lead'], { models: { lead: {} } }, 'the routed provider survives');
    assert.equal(config.model, 'ctm-lead/lead');
    assert.deepEqual(config.plugins[0].options.switch_model.model, { providerID: 'ctm-lead', id: 'lead' });
  });

  S.it('an unqualified target or no session id yields no switch_model (never a guess)', () => {
    const spawnEnv = { CTM_PORT: '1', CTM_SESSION_ID: 'tab' };
    const rest = (over) => S.opencodeV2PluginEnv({ agentType: 'opencode', isRestore: true, agentRole: 'lead', line: 'v2',
      launchArgs: ['--session', 'ses_x'], spawnEnv, ...over });
    for (const nativeModel of ['noslash', '/leading', 'trailing/', '', null]) {
      const config = JSON.parse(rest({ nativeModel }).OPENCODE_CONFIG_CONTENT);
      assert.equal(config.plugins[0].options.switch_model, undefined, `${JSON.stringify(nativeModel)}: no switch_model`);
      assert.equal(config.model, undefined, `${JSON.stringify(nativeModel)}: no inline model`);
    }
    assert.equal(S.opencodeV2SwitchModel('noslash', 's'), null);
    assert.equal(S.opencodeV2SwitchModel('a/', 's'), null);
    assert.equal(S.opencodeV2SwitchModel('/b', 's'), null);
    assert.equal(S.opencodeV2SwitchModel('a/b', ''), null);
    assert.equal(S.opencodeV2SwitchModel('', 's'), null);
    assert.deepEqual(S.opencodeV2SwitchModel('a/b/c', 's'), { sessionID: 's', model: { providerID: 'a', id: 'b/c' } });
    assert.equal(S.opencodeV2SwitchModelOf(undefined), null, 'no env, no switch to report');
    assert.equal(S.opencodeV2SwitchModelOf({}), null, 'no inline config, no switch to report');
    assert.equal(S.opencodeV2SwitchModelOf({ OPENCODE_CONFIG_CONTENT: 'not json' }), null);
    assert.deepEqual(S.opencodeV2SwitchModelOf(rest({ nativeModel: 'zai/glm-5.3' })),
      { sessionID: 'ses_x', model: { providerID: 'zai', id: 'glm-5.3' } },
      'the diagnostic reads the SAME blob the plugin was handed');
  });

  S.it('a v2 env never derives a switch on a FRESH launch and never takes the v1 path', () => {
    const spawnEnv = { CTM_PORT: '1', CTM_SESSION_ID: 'tab' };
    const base = { agentType: 'opencode', agentRole: 'lead', launchArgs: ['--standalone', '--session', 'ses_x'], spawnEnv };
    const fresh = S.opencodeV2PluginEnv({ ...base, isRestore: false, line: 'v2', nativeModel: 'zai/glm-5.3' });
    assert.equal(JSON.parse(fresh.OPENCODE_CONFIG_CONTENT).plugins[0].options.switch_model, undefined);
    const v1 = S.opencodeV2PluginEnv({ ...base, isRestore: true, line: 'v1', nativeModel: 'zai/glm-5.3' });
    assert.equal(v1, spawnEnv, 'a v1 restore is the 1.x carrier’s business — the v2 env is a no-op');
    assert.equal(S.opencodeV2SwitchModelOf(v1), null);
  });
});

S.describe('opencodeV2SwitchTarget', () => {
  S.it('is a native target, else the routed fixed ref, else empty — and only on a restore', () => {
    assert.equal(S.opencodeV2SwitchTarget({ isRestore: true, nativeModel: 'zai/glm-5.3' }), 'zai/glm-5.3');
    assert.equal(S.opencodeV2SwitchTarget({ isRestore: true, nativeModel: '', launchLeadRoute: {} }), 'ctm-lead/lead');
    assert.equal(S.opencodeV2SwitchTarget({ isRestore: true, nativeModel: null, launchLeadRoute: null }), '');
    assert.equal(S.opencodeV2SwitchTarget({ isRestore: false, nativeModel: 'zai/glm-5.3' }), '', 'a fresh launch has no switch');
    assert.equal(S.opencodeV2SwitchTarget({}), '');
  });
});

S.describe('CODEX_BUILTIN_ROLE_DESCRIPTIONS', () => {
  S.it('is verbatim role.rs:349-381 @ 322bbf4d848', () => {
    const fixture = JSON.parse(fs.readFileSync(S.FIXTURE, 'utf8'));
    assert.deepEqual(S.CODEX_BUILTIN_ROLE_DESCRIPTIONS, fixture.descriptions);
    assert.deepEqual(Object.keys(S.CODEX_BUILTIN_ROLE_DESCRIPTIONS), ['default', 'explorer', 'worker']);
  });
});

// ---------------------------------------------------------------------------
// The mirror store. An in-memory core.db carries the real v48 DDL, so the store is exercised through
// its production SQL rather than a mock; the Memda fold is required as a test-only oracle.
// ---------------------------------------------------------------------------

S.OPEN_MIRROR_DBS = [];

S.after(() => {
  for (const db of S.OPEN_MIRROR_DBS) {
    try {
      db.close();
    } catch (err) {
      /* expected: an already-closed fixture db */
    }
  }
});

S.describe('mirror store: upsertFromLadder', () => {
  S.it('mirrors the session + default rungs as two rows; the vendor rung never', () => {
    const { db, store } = pclientReturning.mirrorFixture();
    const result = store.upsertFromLadder('claude', 'sess-1', [
      { rung: 'session', value: pclientReturning.ladderRungValue({ model: 'haiku' }) },
      { rung: 'default', value: pclientReturning.ladderRungValue({ lane: 'routed', model: 'm', route_id: 'r1', effort: 'high' }) },
      { rung: 'vendor', value: pclientReturning.ladderRungValue({ model: 'sonnet' }) },
    ]);
    assert.deepEqual(result, { upserted: 2, deleted: 0 });
    assert.deepEqual(pclientReturning.mirrorScopeKeys(db), ['default:claude', 'session:sess-1']);
    const sessionRow = db.prepare("SELECT * FROM delegate_pref_mirror WHERE scope_key = 'session:sess-1'").get();
    assert.equal(sessionRow.lane, 'native');
    assert.equal(sessionRow.mirrored_at, MIRROR_NOW, 'mirrored_at is CTM write time');
    assert.equal(sessionRow.updated_at, '2026-10-14T11:00:00.000Z', "Memda's updated_at is stored verbatim");
  });

  S.it('a cleared session rung deletes that row and keeps the default', () => {
    const { db, store } = pclientReturning.mirrorFixture();
    store.upsertFromLadder('claude', 'sess-1', [
      { rung: 'session', value: pclientReturning.ladderRungValue() },
      { rung: 'default', value: pclientReturning.ladderRungValue({ lane: 'routed', model: 'm', route_id: 'r1' }) },
    ]);
    const cleared = store.upsertFromLadder('claude', 'sess-1', [
      { rung: 'session', value: null },
      { rung: 'default', value: pclientReturning.ladderRungValue({ lane: 'routed', model: 'm', route_id: 'r1' }) },
    ]);
    assert.deepEqual(cleared, { upserted: 1, deleted: 1 });
    assert.deepEqual(pclientReturning.mirrorScopeKeys(db), ['default:claude']);
    // Idempotent: a second identical read has nothing left to delete.
    assert.deepEqual(
      store.upsertFromLadder('claude', 'sess-1', [{ rung: 'session', value: null }]),
      { upserted: 0, deleted: 0 },
    );
  });

  S.it('an empty ctmSessionId never writes a session: row', () => {
    const { db, store } = pclientReturning.mirrorFixture();
    const result = store.upsertFromLadder('claude', '', [
      { rung: 'session', value: pclientReturning.ladderRungValue() },
      { rung: 'default', value: pclientReturning.ladderRungValue() },
    ]);
    assert.deepEqual(result, { upserted: 1, deleted: 0 });
    assert.deepEqual(pclientReturning.mirrorScopeKeys(db), ['default:claude']);
  });

  S.it('a rung whose value fails validation is skipped, never thrown', () => {
    const { db, store } = pclientReturning.mirrorFixture();
    const result = store.upsertFromLadder('claude', 's1', [
      { rung: 'session', value: pclientReturning.ladderRungValue({ lane: 'bogus' }) },
      { rung: 'default', value: pclientReturning.ladderRungValue({ model: 'x'.repeat(201) }) },
    ]);
    assert.deepEqual(result, { upserted: 0, deleted: 0 });
    assert.deepEqual(pclientReturning.mirrorScopeKeys(db), []);
  });
});

S.describe('mirror store: fold scope isolation', () => {
  S.it('a session row for ANOTHER session never folds', () => {
    const { store } = pclientReturning.mirrorFixture();
    store.upsertFromLadder('claude', 'OTHER', [{ rung: 'session', value: pclientReturning.ladderRungValue() }]);
    assert.equal(store.fold({ ctmSessionId: 'this', agent: 'claude' }), null);
  });
});

S.describe('resolveSubagentPick: fold the mirror on a failed read', () => {
  function mirrorWithClaudeDefault() {
    const fixture = pclientReturning.mirrorFixture();
    fixture.store.upsertFromLadder('claude', '', [{ rung: 'default', value: pclientReturning.ladderRungValue({ model: 'haiku' }) }]);
    return fixture;
  }
  const MIRRORED_NATIVE = {
    kind: 'native', agent: 'claude', model: 'haiku', effort: '', source: 'default', origin: 'mirror', mirroredAt: MIRROR_NOW,
  };

  S.it('a timed-out read folds the mirrored default', async () => {
    const { store } = mirrorWithClaudeDefault();
    const spy = pclientReturning.timerSpy();
    const pending = S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude' }, {
      memdaClient: { requestJson: () => new Promise(() => {}) },
      setTimeout: spy.setTimeout,
      clearTimeout: spy.clearTimeout,
      mirror: store,
    });
    spy.fire();
    assert.deepEqual(await pending, MIRRORED_NATIVE);
    assert.equal(spy.captured.cleared, 1, 'the read budget is still armed and cleared');
  });

  S.it('a rejected read folds the mirrored default', async () => {
    const { store } = mirrorWithClaudeDefault();
    const client = {
      requestJson: () => Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })),
    };
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude' }, { memdaClient: client, mirror: store });
    assert.deepEqual(pick, MIRRORED_NATIVE);
  });

  S.it('a failed read with no rows is exactly today read_failed result', async () => {
    const { store } = pclientReturning.mirrorFixture();
    const spy = pclientReturning.timerSpy();
    const pending = S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude' }, {
      memdaClient: { requestJson: () => new Promise(() => {}) },
      setTimeout: spy.setTimeout,
      clearTimeout: spy.clearTimeout,
      mirror: store,
    });
    spy.fire();
    const pick = await pending;
    assert.deepEqual(pick, { kind: 'none', reason: 'read_failed', detail: 'timeout' });
    assert.equal('origin' in pick, false, 'a no-pick result carries no origin');
  });

  S.it('a throwing fold is reported and degrades to today result', async () => {
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude' }, {
      memdaClient: pclientReturning.clientReturning(404, null),
      mirror: { fold: () => { throw new Error('mirror exploded'); } },
    });
    assert.deepEqual(pick, { kind: 'none', reason: 'read_failed', detail: 'status 404' });
  });

  S.it('a failed read with only another session row yields read_failed', async () => {
    const { store } = pclientReturning.mirrorFixture();
    store.upsertFromLadder('claude', 'OTHER', [{ rung: 'session', value: pclientReturning.ladderRungValue() }]);
    const client = {
      requestJson: () => Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })),
    };
    const pick = await S.resolveSubagentPick({ ctmSessionId: 'this', agent: 'claude' }, { memdaClient: client, mirror: store });
    assert.equal(pick.kind, 'none');
    assert.equal(pick.reason, 'read_failed');
    assert.equal('origin' in pick, false);
  });

  S.it('a mirrored routed rung still resolves through readiness', async () => {
    const { store } = pclientReturning.mirrorFixture();
    store.upsertFromLadder('claude', '', [
      { rung: 'default', value: pclientReturning.ladderRungValue({ lane: 'routed', model: 'deepseek-v4', route_id: 'route-7' }) },
    ]);
    const client = { requestJson: () => Promise.reject(new Error('ECONNREFUSED')) };
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude', leadRoute: { alias: 'anthropic-oauth' } }, {
      memdaClient: client,
      mirror: store,
      readiness: pclientReturning.readinessStub(() => Promise.resolve({ alias: 'rt-deepseek', deployment: { factsRevision: 'c'.repeat(64) } })),
    });
    assert.deepEqual(pick, {
      kind: 'routed', agent: 'claude', model: 'deepseek-v4', routeId: 'route-7', alias: 'rt-deepseek',
      metadataRevision: 'c'.repeat(64), effort: '', source: 'default', origin: 'mirror', mirroredAt: MIRROR_NOW,
    });
  });

  S.it('a successful read sets origin memda on the pick and mirrors ladder[]', async () => {
    const { db, store } = pclientReturning.mirrorFixture();
    const client = pclientReturning.clientReturning(200, {
      effective: { lane: 'native', model: 'haiku', source: 'session' },
      ladder: [
        { rung: 'session', value: pclientReturning.ladderRungValue({ model: 'haiku' }) },
        { rung: 'default', value: pclientReturning.ladderRungValue({ lane: 'routed', model: 'm', route_id: 'r1' }) },
        { rung: 'vendor', value: pclientReturning.ladderRungValue({ model: 'sonnet' }) },
      ],
    });
    const pick = await S.resolveSubagentPick({ ctmSessionId: 'sess-1', agent: 'claude' }, { memdaClient: client, mirror: store });
    assert.deepEqual(pick, { kind: 'native', agent: 'claude', model: 'haiku', effort: '', source: 'session', origin: 'memda' });
    assert.equal('mirroredAt' in pick, false, 'a live read carries no mirroredAt');
    assert.deepEqual(pclientReturning.mirrorScopeKeys(db), ['default:claude', 'session:sess-1']);
  });

  S.it('observes rejection without changing the successful live read', async () => {
    const stderrChunks = [];
    const originalWrite = process.stderr.write;
    process.stderr.write = (chunk) => { stderrChunks.push(String(chunk)); return true; };
    try {
      const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude' }, {
        memdaClient: pclientReturning.clientReturning(200, { effective: { lane: 'native', model: 'haiku', source: 'session' }, ladder: [] }),
        mirror: { upsertFromLadder: async () => { throw new Error('owner offline'); } },
      });
      assert.deepEqual(pick, { kind: 'native', agent: 'claude', model: 'haiku', effort: '', source: 'session', origin: 'memda' });
      assert.ok(stderrChunks.some((line) => line.includes('mirror upsert failed: owner offline')));
    } finally {
      process.stderr.write = originalWrite;
    }
  });

  S.it('and reports its later rejection', async () => {
    let releaseWrite;
    let announceWriteStarted;
    const writeStarted = new Promise((resolve) => { announceWriteStarted = resolve; });
    let announceFailureReported;
    const failureReported = new Promise((resolve) => { announceFailureReported = resolve; });
    const originalWrite = process.stderr.write;
    process.stderr.write = (chunk) => {
      if (String(chunk).includes('mirror upsert failed: owner offline')) announceFailureReported();
      return true;
    };
    try {
      let resolvedPick = null;
      const resolving = S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude' }, {
        memdaClient: pclientReturning.clientReturning(200, { effective: { lane: 'native', model: 'haiku', source: 'session' }, ladder: [] }),
        mirror: { upsertFromLadder: () => new Promise((_resolve, reject) => {
          releaseWrite = reject;
          announceWriteStarted();
        }) },
      }).then((pick) => { resolvedPick = pick; return pick; });
      await writeStarted;
      await Promise.resolve();
      assert.deepEqual(resolvedPick, { kind: 'native', agent: 'claude', model: 'haiku', effort: '', source: 'session', origin: 'memda' },
        'the live read resolves while the local backfill is still held');
      releaseWrite(new Error('owner offline'));
      await failureReported;
      assert.deepEqual(await resolving, resolvedPick);
    } finally {
      if (releaseWrite) releaseWrite(new Error('owner offline'));
      process.stderr.write = originalWrite;
    }
  });

  S.it('a vendor (no-pick) read still carries no origin', async () => {
    const pick = await S.resolveSubagentPick({ ctmSessionId: 's1', agent: 'claude' }, {
      memdaClient: pclientReturning.clientReturning(200, { effective: { lane: 'native', model: 'sonnet', source: 'vendor' } }),
    });
    assert.deepEqual(pick, { kind: 'none', reason: 'vendor' });
  });
});

S.describe('mirror fold parity with Memda', () => {
  const sessionValue = pclientReturning.ladderRungValue({ lane: 'native', model: 'haiku' });
  const defaultValue = pclientReturning.ladderRungValue({ lane: 'routed', model: 'worker-alias', route_id: 'r1', effort: 'high' });
  const CASES = [
    { name: 'session only', session: sessionValue, def: null },
    { name: 'default only', session: null, def: defaultValue },
    { name: 'both', session: sessionValue, def: defaultValue },
    { name: 'neither', session: null, def: null },
  ];

  for (const testCase of CASES) {
    S.it(`fold parity: ${testCase.name}`, () => {
      const { store } = pclientReturning.mirrorFixture();
      store.upsertFromLadder('claude', 'sess-1', [
        { rung: 'session', value: testCase.session },
        { rung: 'default', value: testCase.def },
      ]);
      const folded = store.fold({ ctmSessionId: 'sess-1', agent: 'claude' });
      const oracle = S.MEMDA_DELEGATE_VENDOR_DEFAULT.foldDelegateLadder({ session: testCase.session, default: testCase.def }, 'claude');
      if (oracle.effective.source === 'vendor') {
        // The vendor rung is never mirrored: no stored row must fold to null.
        assert.equal(folded, null);
        return;
      }
      assert.deepEqual(folded.effective, oracle.effective);
      assert.equal(folded.mirrored_at, MIRROR_NOW);
    });
  }
});

// `mirrorFixture()` builds the
// v48 tables and stops there -- it never ran v57 or v60 -- so its `delegate_pref_mirror` still carries
// `CHECK (agent IN ('claude','codex'))` and REFUSES a dsh row with a raw SQLITE_CONSTRAINT_CHECK.
// A live install is past both steps, so bring the fixture's database to the schema production has
// before a test asserts the dsh scope; the store reads its handle through `getCoreDb()` per call, so
// the rebuild is invisible to it.
function withLiveMirrorSchema(db) {
  const migrationDeps = { getDb: () => db, setSchemaVersion: () => {}, log: { log: () => {} } };
  S.migrateToV57(migrationDeps);
  migrateToV60(migrationDeps);
  return db;
}

S.describe('reconcileMirrorDefaults', () => {
  S.it('one GET per agent, mirrors each ok ladder, reports per-agent success', async () => {
    const { db, store } = pclientReturning.mirrorFixture();
    withLiveMirrorSchema(db);
    const seen = [];
    const client = {
      requestJson: (pathname) => {
        seen.push(pathname);
        if (pathname.includes('agent=codex')) {
          return Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
        }
        return Promise.resolve({
          status: 200,
          json: {
            effective: { lane: 'native', model: 'haiku', source: 'default' },
            ladder: [
              { rung: 'default', value: pclientReturning.ladderRungValue({ model: 'haiku' }) },
              { rung: 'vendor', value: pclientReturning.ladderRungValue({ model: 'sonnet' }) },
            ],
          },
        });
      },
    };
    const result = await S.reconcileMirrorDefaults({ mirror: store, memdaClient: client });
    // 'dsh' is reconciled
    // alongside claude/codex, so the dsh rung is read and mirrored like the other two.
    assert.deepEqual(result, { claude: true, codex: false, dsh: true });
    assert.deepEqual(seen, [
      '/api/models/delegate-prefs?ctm_session_id=&agent=claude',
      '/api/models/delegate-prefs?ctm_session_id=&agent=codex',
      '/api/models/delegate-prefs?ctm_session_id=&agent=dsh',
    ]);
    // The fake answers the same default rung for every agent that is not codex, so BOTH the claude
    // and the dsh scope are mirrored.
    assert.deepEqual(pclientReturning.mirrorScopeKeys(db), ['default:claude', 'default:dsh']);
  });

  S.it('awaits owner-facade writes before returning success', async () => {
    let startWrite;
    const pendingWrites = [];
    let releaseOnArrival = false;
    let done = false;
    const reconciliation = S.reconcileMirrorDefaults({
      memdaClient: { requestJson: (pathname) => pathname.includes('agent=codex')
        ? Promise.reject(new Error('offline'))
        : Promise.resolve({ status: 200, json: { effective: { lane: 'native', model: 'haiku', source: 'default' }, ladder: [] } }) },
      // claude AND dsh now read ok, so the facade is handed TWO writes. The stub
      // must be able to release every one of them -- parking each until the test releases it, then
      // releasing on arrival. (A single-shot release left the second write pending forever, which
      // hung this file rather than failing it.)
      mirror: { upsertFromLadder: () => new Promise((resolve) => {
        const release = () => { done = true; resolve(); };
        if (releaseOnArrival) { release(); return; }
        pendingWrites.push(release);
        startWrite();
      }) },
    }).then((result) => { done = true; return result; });
    await new Promise((resolve) => { startWrite = resolve; });
    assert.equal(done, false, 'the success receipt waits for the database-owner backfill');
    releaseOnArrival = true;
    pendingWrites.forEach((release) => release());
    assert.deepEqual(await reconciliation, { claude: true, codex: false, dsh: true });
    assert.equal(done, true);
  });

  S.it('a broken client still resolves per-agent false', async () => {
    const result = await S.reconcileMirrorDefaults({
      memdaClient: { requestJson: () => { throw new Error('boom'); } },
    });
    assert.deepEqual(result, { claude: false, codex: false, dsh: false });
  });
});

S.describe('mirror store: launch truth + degrade', () => {
  S.it('setLaunch/getLaunch/deleteLaunch for every kind', () => {
    const { db, store } = pclientReturning.mirrorFixture();
    // The launch row is written at spawn, before the session's ctm_sessions row exists (the link
    // upsert is asynchronous on the DB-owner worker), so it must not reference that table. There is
    // deliberately no ctm_sessions fixture here: the writes below are the real launch-time situation.
    assert.equal(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ctm_sessions'").get(),
      undefined,
    );
    const kinds = ['none', 'native', 'inherit', 'routed', 'unservable'];
    const expected = kinds.map((kind, i) => {
      const id = `sess-${i}`;
      const agent = i % 2 ? 'codex' : 'claude';
      const ownerFields = { processGeneration: i + 1, harness: agent === 'codex' ? 'codex-cli' : 'claude-code',
        providerThreadId: i === 1 ? null : `thread-${i}` };
      const row = store.setLaunch({
        ctmSessionId: id, agent, kind, model: `m${i}`, source: 'default', origin: 'mirror',
        reason: 'read_failed', routeId: `r${i}`, launchedAt: MIRROR_NOW, ...ownerFields,
      });
      assert.deepEqual(row, {
        ctm_session_id: id, agent, kind, model: `m${i}`, source: 'default', origin: 'mirror',
        reason: 'read_failed', route_id: `r${i}`, launched_at: MIRROR_NOW,
        process_generation: ownerFields.processGeneration, harness: ownerFields.harness,
        provider_thread_id: ownerFields.providerThreadId,
        effort: null,
        native_subagents: null,
      });
      assert.deepEqual(store.getLaunch(id), row);
      return row;
    });
    assert.equal(expected.length, 5);
    // One row per session: a re-launch upserts in place (and defaults launched_at to now()).
    const updated = store.setLaunch({ ctmSessionId: 'sess-1', agent: 'codex', kind: 'routed', model: 'x',
      processGeneration: 2, harness: 'codex-cli', providerThreadId: null });
    assert.equal(updated.kind, 'routed');
    assert.equal(updated.model, 'x');
    assert.equal(updated.launched_at, MIRROR_NOW);
    assert.equal(updated.source, '');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_subagent_pick_launch').get().n, 5);
    assert.equal(store.deleteLaunch('sess-0'), 1);
    assert.equal(store.getLaunch('sess-0'), null);
    assert.equal(store.deleteLaunch('sess-0'), 0);
  });

  S.it('a 201-char field or an unknown agent/kind throws TypeError', () => {
    const { store } = pclientReturning.mirrorFixture();
    const claudeOwner = { processGeneration: 1, harness: 'claude-code', providerThreadId: 'thread-s1' };
    assert.throws(() => store.setLaunch({ ctmSessionId: 's1', agent: 'claude', kind: 'native', ...claudeOwner, model: 'x'.repeat(201) }), TypeError);
    assert.throws(() => store.setLaunch({ ctmSessionId: 's1', agent: 'claude', kind: 'native', ...claudeOwner, routeId: 'x'.repeat(201) }), TypeError);
    assert.throws(() => store.setLaunch({ ctmSessionId: 's1', agent: 'gemini', kind: 'native', ...claudeOwner }), TypeError);
    assert.throws(() => store.setLaunch({ ctmSessionId: 's1', agent: 'claude', kind: 'bogus', ...claudeOwner }), TypeError);
    assert.throws(() => store.setLaunch({ agent: 'claude', kind: 'native' }), TypeError);
  });

  S.it('every method degrades to null/0/empty on an unmigrated db', () => {
    const { store } = pclientReturning.mirrorFixture({ migrate: false });
    assert.deepEqual(store.upsertFromLadder('claude', 's1', [{ rung: 'default', value: pclientReturning.ladderRungValue() }]), { upserted: 0, deleted: 0 });
    assert.equal(store.fold({ ctmSessionId: 's1', agent: 'claude' }), null);
    assert.equal(store.deleteSession('s1'), 0);
    assert.equal(store.getLaunch('s1'), null);
    assert.equal(store.setLaunch({ ctmSessionId: 's1', agent: 'claude', kind: 'native', processGeneration: 1,
      harness: 'claude-code', providerThreadId: null }), null);
    assert.equal(store.deleteLaunch('s1'), 0);
  });
});

// ---------------------------------------------------------------------------
// The native launch row's native-role effort. null = unknown (pre-v50 rows, or a launch that installs no role
// file), '' = a KNOWN "no role effort override" (the role file has no effort line -- NOT a promise of
// the child model default), and a bounded identifier = the effort CTM actually wrote into the Codex
// native-child role file. Pre-v50 rows stay NULL forever (no '' backfill), and the token
// grammar/maximum field length are enforced on write.
// ---------------------------------------------------------------------------
S.describe('mirror store: native launch effort', () => {
  const OWNER = { processGeneration: 4, harness: 'codex-cli', providerThreadId: 'thread-effort' };

  S.it('null, the known no-override marker and a bounded identifier all persist verbatim', () => {
    const { db, store } = pclientReturning.mirrorFixture();
    const cases = [
      { id: 'eff-null', effort: undefined, expected: null },
      { id: 'eff-default', effort: '', expected: '' },
      { id: 'eff-high', effort: 'high', expected: 'high' },
    ];
    for (const c of cases) {
      const row = store.setLaunch({ ctmSessionId: c.id, agent: 'codex', kind: 'native', model: 'gpt-6-luna',
        source: 'session', origin: 'memda', launchedAt: MIRROR_NOW, effort: c.effort, ...OWNER });
      assert.equal(row.effort, c.expected, `${c.id}: setLaunch returns the stored effort verbatim`);
      assert.equal(store.getLaunch(c.id).effort, c.expected, `${c.id}: getLaunch reads it back`);
      assert.equal(db.prepare('SELECT effort FROM session_subagent_pick_launch WHERE ctm_session_id = ?').get(c.id).effort,
        c.expected, `${c.id}: the column holds it`);
    }
    // An upsert of the same owner row replaces the effort (same lifetime, new applied fact).
    const replaced = store.setLaunch({ ctmSessionId: 'eff-high', agent: 'codex', kind: 'native', model: 'gpt-6-luna',
      effort: 'xhigh', ...OWNER });
    assert.equal(replaced.effort, 'xhigh');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_subagent_pick_launch').get().n, 3, 'still one row per session');
  });

  S.it('a row written before v50 stays NULL (unknown), never converted to a default', () => {
    const { db, store, migrationDeps } = pclientReturning.mirrorFixture({ effort: false });
    db.prepare(`INSERT INTO session_subagent_pick_launch
      (ctm_session_id, agent, kind, model, launched_at, process_generation, harness, provider_thread_id)
      VALUES ('legacy-effort', 'codex', 'native', 'gpt-6-luna', '2026-10-01T00:00:00.000Z', 4, 'codex-cli', 'thread-effort')`).run();
    assert.equal(db.prepare('PRAGMA table_info(session_subagent_pick_launch)').all().some((row) => row.name === 'effort'), false);

    S.migrateToV50(migrationDeps);
    const column = db.prepare('PRAGMA table_info(session_subagent_pick_launch)').all().find((row) => row.name === 'effort');
    assert.deepEqual({ type: column.type, notnull: column.notnull, dflt_value: column.dflt_value },
      { type: 'TEXT', notnull: 0, dflt_value: null }, 'the v50 column is nullable TEXT with no default');
    // Replay: a second v50 run is a no-op, not an error and not a re-alter.
    S.migrateToV50(migrationDeps);
    assert.equal(store.getLaunch('legacy-effort').effort, null,
      "the pre-v50 row is UNKNOWN, not coerced to the '' known-no-role-override claim");
    assert.equal(db.prepare('SELECT effort FROM session_subagent_pick_launch WHERE ctm_session_id = ?').get('legacy-effort').effort, null);
  });

  S.it('a non-string, malformed or over-long effort is refused, never stored', () => {
    const { store } = pclientReturning.mirrorFixture();
    const base = { ctmSessionId: 'eff-bad', agent: 'codex', kind: 'native', model: 'gpt-6-luna', ...OWNER };
    for (const effort of ['High', 'high effort', 'high;rm -rf /', 'x'.repeat(13), 'x'.repeat(201), 7, {}, ['high'], true]) {
      assert.throws(() => store.setLaunch({ ...base, effort }), TypeError, `effort ${JSON.stringify(effort)} must be refused`);
    }
    assert.equal(store.getLaunch('eff-bad'), null, 'a refused write stores nothing');
  });

  S.it('a stale generation/thread/harness write cannot change the stored effort', () => {
    const { db, store } = pclientReturning.mirrorFixture();
    store.setLaunch({ ctmSessionId: 'eff-fence', agent: 'codex', kind: 'native', model: 'gpt-6-luna',
      effort: 'high', ...OWNER });
    const stale = [
      { label: 'an older process generation', input: { ...OWNER, agent: 'codex', processGeneration: 3 },
        expected: { code: 'DELEGATE_LAUNCH_STALE_GENERATION' } },
      { label: 'a different provider thread', input: { ...OWNER, agent: 'codex', providerThreadId: 'thread-other' },
        expected: { code: 'DELEGATE_LAUNCH_OWNER_CONFLICT' } },
      { label: 'a different harness for the same generation', input: { ...OWNER, agent: 'claude', harness: 'claude-code' },
        expected: { code: 'DELEGATE_LAUNCH_OWNER_CONFLICT' } },
    ];
    for (const c of stale) {
      assert.throws(() => store.setLaunch({ ctmSessionId: 'eff-fence', kind: 'native',
        model: 'gpt-6-luna', effort: 'low', ...c.input }), c.expected, c.label);
    }
    assert.equal(store.getLaunch('eff-fence').effort, 'high', 'the stored applied effort is untouched');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM session_subagent_pick_launch').get().n, 1);
    // The exact-owner delete still requires all three owner fields and removes the row outright.
    assert.deepEqual(store.deleteOwnedLaunch({ ctmSessionId: 'eff-fence', processGeneration: 4,
      harness: 'codex-cli', providerThreadId: 'thread-other' }), { deleted: 0, mirrorDeleted: 0, reason: 'owner_mismatch' });
    assert.equal(store.getLaunch('eff-fence').effort, 'high');
    assert.equal(store.deleteOwnedLaunch({ ctmSessionId: 'eff-fence', ...OWNER }).deleted, 1);
    assert.equal(store.getLaunch('eff-fence'), null);
  });

  const CODEX_NATIVE = { kind: 'native', agent: 'codex', model: 'gpt-6-luna', source: 'session', origin: 'memda' };

  S.it('only a Codex pick that installs a native-child role file carries one', () => {
    assert.equal(S.appliedNativeEffort({ ...CODEX_NATIVE, effort: 'high' }), 'high');
    assert.equal(S.appliedNativeEffort({ ...CODEX_NATIVE, effort: '' }), '',
      "no effort named = the KNOWN 'no role effort override' state, which is not an unknown value");
    // A ROUTED Codex pick installs the SAME native-child role file (only the model inside it is the
    // reserved worker alias, which the proxy re-targets) -- it is not an independent worker recipe, so
    // its role effort is native launch truth too.
    assert.equal(S.appliedNativeEffort({ kind: 'routed', agent: 'codex', model: 'gpt-6-luna', alias: 'r1', effort: 'high' }), 'high');
    assert.equal(S.appliedNativeEffort({ kind: 'routed', agent: 'codex', model: 'gpt-6-luna', alias: 'r1', effort: '' }), '');
    assert.equal(S.appliedNativeEffort({ kind: 'native', agent: 'claude', model: 'haiku', effort: 'high' }), null,
      'the Claude native path is env-only and installs no role file');
    assert.equal(S.appliedNativeEffort({ kind: 'routed', agent: 'claude', model: 'glm', alias: 'r1', effort: 'high' }), null,
      'a routed Claude pick is env-only too');
    assert.equal(S.appliedNativeEffort({ kind: 'inherit', agent: 'claude', effort: 'high' }), null);
    assert.equal(S.appliedNativeEffort({ kind: 'none', reason: 'launch_apply_failed' }), null);
    assert.equal(S.appliedNativeEffort(null), null);
    // A pick that names no effort at all is the same KNOWN no-override state as ''.
    assert.equal(S.appliedNativeEffort({ ...CODEX_NATIVE }), '');
    // A malformed value is NEVER reported as a known effort: unknown, not an invented claim.
    for (const bad of ['High', 'high effort', 'x'.repeat(13), 7, true, ['high'], { effort: 'high' }]) {
      assert.equal(S.appliedNativeEffort({ ...CODEX_NATIVE, effort: bad }), null, `effort ${JSON.stringify(bad)} is unknown`);
      assert.equal(S.appliedNativeEffort({ kind: 'routed', agent: 'codex', model: 'gpt-6-luna', alias: 'r1', effort: bad }), null);
    }
  });

  S.it('the projections carry the native-role effort and never a saved preference', () => {
    assert.deepEqual(S.projectSubagentPick({ ...CODEX_NATIVE, effort: 'high' }), {
      kind: 'native', model: 'gpt-6-luna', effort: 'high', source: 'session', origin: 'memda',
    });
    assert.equal(S.projectSubagentPick({ ...CODEX_NATIVE, effort: '' }).effort, '',
      "'' is the KNOWN 'no role effort override' state (it does NOT promise the child model default)");
    assert.equal(S.projectSubagentPick({ kind: 'routed', agent: 'codex', model: 'gpt-6-luna', alias: 'a', effort: 'high', source: 'session' }).effort,
      'high', 'a routed Codex pick installs the same native-child role file');
    assert.equal(S.projectSubagentPick({ kind: 'native', agent: 'claude', model: 'haiku', effort: 'high', source: 'session' }).effort, null,
      'a Claude native launch installs no role file and claims no effort');
    assert.equal(S.projectSubagentPick({ kind: 'routed', agent: 'claude', model: 'glm', alias: 'a', effort: 'high', source: 'session' }).effort, null);
    assert.equal(S.projectSubagentPick({ kind: 'unservable', agent: 'codex', reason: 'model_metadata_unavailable', source: 'session' }).effort, null);
    assert.equal(S.projectSubagentPick({ kind: 'none', reason: 'vendor' }), null);

    assert.deepEqual(S.projectLaunchRow({ ctm_session_id: 's', agent: 'codex', kind: 'native', model: 'gpt-6-luna',
      source: 'session', origin: 'memda', effort: 'xhigh' }), {
      kind: 'native', model: 'gpt-6-luna', effort: 'xhigh', source: 'session', origin: 'memda',
      native_subagents: null,
    });
    assert.equal(S.projectLaunchRow({ ctm_session_id: 's', agent: 'codex', kind: 'routed', model: 'gpt-6-luna',
      source: 'session', origin: 'memda', effort: 'high' }).effort, 'high');
    assert.equal(S.projectLaunchRow({ ctm_session_id: 's', agent: 'codex', kind: 'native', model: 'gpt-6-luna',
      source: 'session', origin: 'memda', effort: null }).effort, null,
    'a pre-v50 row stays UNKNOWN -- never coerced to the known no-override claim');
    assert.equal(S.projectLaunchRow({ ctm_session_id: 's', agent: 'claude', kind: 'native', model: 'haiku',
      source: 'default', origin: 'mirror', effort: 'high' }).effort, null,
    'a Claude row never claims a native-role override, whatever the stored column holds');
    assert.equal(S.projectLaunchRow({ ctm_session_id: 's', agent: 'claude', kind: 'routed', model: 'haiku',
      source: 'default', origin: 'mirror', effort: 'high' }).effort, null);
    assert.equal(S.projectLaunchRow({ ctm_session_id: 's', agent: 'codex', kind: 'native', model: 'haiku',
      source: 'default', origin: 'mirror' }).effort, null, 'a missing column projects unknown');
    // A malformed / non-string stored value is unknown too -- the projection must not pass it through
    // as if it were a token CTM had written into the role file.
    for (const bad of ['NOT A TOKEN', 'High', 'x'.repeat(200), 7, { evil: true }, true]) {
      assert.equal(S.projectLaunchRow({ ctm_session_id: 's', agent: 'codex', kind: 'native', model: 'gpt-6-luna',
        source: 'session', origin: 'memda', effort: bad }).effort, null, `stored effort ${JSON.stringify(bad)} reads as unknown`);
      assert.equal(S.projectLaunchRow({ ctm_session_id: 's', agent: 'codex', kind: 'routed', model: 'gpt-6-luna',
        source: 'session', origin: 'memda', effort: bad }).effort, null);
    }
    // The valid counterpart of the same row shape IS a claim (only the value differs).
    assert.equal(S.projectLaunchRow({ ctm_session_id: 's', agent: 'codex', kind: 'native', model: 'gpt-6-luna',
      source: 'session', origin: 'memda', effort: 'high' }).effort, 'high');
  });
});

// The broadcast payload memo is keyed on the WHOLE lightweight projection, so
// the new effort field has to be in that key -- an effort-only change would otherwise be served
// stale for a TTL. (The memo's own suite lives in tests/broadcast-payload-memo.test.js, which is not
// part of this change's owned files; this pins the key contract the projection introduces.)
S.describe('mirror store: native sub-agents launch fact', () => {
  const OWNER = { processGeneration: 4, harness: 'codex-cli', providerThreadId: 'thread-ns' };

  S.it('the column holds null, the known not-denied marker and the deny fact verbatim', () => {
    const { db, store } = pclientReturning.mirrorFixture();
    const cases = [
      { id: 'ns-null', nativeSubagents: null, expected: null },
      { id: 'ns-default', nativeSubagents: undefined, expected: null },
      { id: 'ns-known', nativeSubagents: '', expected: '' },
      { id: 'ns-disabled', nativeSubagents: 'disabled', expected: 'disabled' },
    ];
    for (const c of cases) {
      const row = store.setLaunch({ ctmSessionId: c.id, agent: 'codex', kind: 'unservable', model: '',
        reason: 'codex_lead_not_on_proxy', source: 'session', origin: 'memda', launchedAt: MIRROR_NOW,
        nativeSubagents: c.nativeSubagents, ...OWNER });
      assert.equal(row.native_subagents, c.expected, `${c.id}: setLaunch returns the stored fact verbatim`);
      assert.equal(store.getLaunch(c.id).native_subagents, c.expected, `${c.id}: getLaunch reads it back`);
      assert.equal(db.prepare('SELECT native_subagents FROM session_subagent_pick_launch WHERE ctm_session_id = ?').get(c.id).native_subagents,
        c.expected, `${c.id}: the column holds it`);
    }
    // The add-only rule: a re-launch of the same session that no longer denies CLEARS the fact.
    const relaunched = store.setLaunch({ ctmSessionId: 'ns-disabled', agent: 'codex', kind: 'none',
      reason: 'vendor', nativeSubagents: '', ...OWNER });
    assert.equal(relaunched.native_subagents, '');
    assert.equal(store.getLaunch('ns-disabled').native_subagents, '');
  });

  S.it('any other stored value is refused, never written', () => {
    const { store } = pclientReturning.mirrorFixture();
    const base = { ctmSessionId: 'ns-bad', agent: 'codex', kind: 'unservable', reason: 'codex_lead_not_on_proxy', ...OWNER };
    for (const nativeSubagents of ['DISABLED', 'true', 'off', 1, 0, false, true, {}, ['disabled']]) {
      assert.throws(() => store.setLaunch({ ...base, nativeSubagents }), TypeError,
        `native_subagents ${JSON.stringify(nativeSubagents)} must be refused`);
    }
    assert.equal(store.getLaunch('ns-bad'), null, 'a refused write stores nothing');
  });

  S.it('a pre-v58 row reads null (unknown), never a default', () => {
    const { db, store, migrationDeps } = pclientReturning.mirrorFixture({ nativeSubagents: false });
    db.prepare(`INSERT INTO session_subagent_pick_launch
      (ctm_session_id, agent, kind, model, reason, launched_at, process_generation, harness, provider_thread_id, effort)
      VALUES ('legacy-ns', 'codex', 'unservable', '', 'codex_lead_not_on_proxy', '2026-10-01T00:00:00.000Z', 4, 'codex-cli', 'thread-ns', null)`).run();
    assert.equal(db.prepare('PRAGMA table_info(session_subagent_pick_launch)').all().some((row) => row.name === 'native_subagents'), false);

    S.migrateToV58(migrationDeps);
    const column = db.prepare('PRAGMA table_info(session_subagent_pick_launch)').all().find((row) => row.name === 'native_subagents');
    assert.deepEqual({ type: column.type, notnull: column.notnull, dflt_value: column.dflt_value },
      { type: 'TEXT', notnull: 0, dflt_value: null }, 'the v58 column is nullable TEXT with no default');
    // Replay: a second v58 run is a no-op, not an error and not a re-alter.
    S.migrateToV58(migrationDeps);
    assert.equal(store.getLaunch('legacy-ns').native_subagents, null,
      "the pre-v58 row is UNKNOWN, never the '' known-not-denied claim");
    assert.equal(S.projectLaunchRow(store.getLaunch('legacy-ns')).native_subagents, null);
  });

  S.it('the launch row projection carries the fact and the pick projection reports the deny', () => {
    assert.equal(S.projectLaunchRow({ ctm_session_id: 's', agent: 'codex', kind: 'unservable', model: '',
      source: 'session', origin: 'memda', native_subagents: 'disabled' }).native_subagents, 'disabled');
    assert.equal(S.projectLaunchRow({ ctm_session_id: 's', agent: 'codex', kind: 'native', model: 'gpt-6-luna',
      source: 'session', origin: 'memda', native_subagents: '' }).native_subagents, '', 'known not-denied');
    assert.equal(S.projectLaunchRow({ ctm_session_id: 's', agent: 'codex', kind: 'native', model: 'gpt-6-luna',
      source: 'session', origin: 'memda' }).native_subagents, null, 'a missing column is unknown');
    // A malformed stored value never claims a deny (defence in depth: the write validates, the read does not trust).
    for (const bad of ['DISABLED', 7, {}, true, 'x'.repeat(200)]) {
      assert.equal(S.projectLaunchRow({ ctm_session_id: 's', agent: 'codex', kind: 'unservable', model: '',
        source: 'session', origin: 'memda', native_subagents: bad }).native_subagents, null,
      `stored native_subagents ${JSON.stringify(bad)} reads as unknown`);
    }
    // The live pick projection: the fact the launch recorded, never re-derived from today's rule.
    assert.equal(S.projectSubagentPick({ kind: 'unservable', agent: 'codex', reason: 'codex_lead_not_on_proxy',
      source: 'session', origin: 'memda', nativeSubagents: 'disabled' }).native_subagents, 'disabled');
    assert.equal(S.projectSubagentPick({ kind: 'unservable', agent: 'codex', reason: 'codex_lead_not_on_proxy',
      source: 'session', origin: 'memda' }).native_subagents, undefined,
    'a pick that carries no recorded fact projects none');
    assert.equal(S.projectSubagentPick({ kind: 'none', reason: 'vendor' }), null);
  });
});

// native-role effort, continued
S.describe('broadcast payload memo key', () => {
  const { buildMemoKey } = require('../../../lib/broadcast-payload-memo');
  const mk = (subagentPick) => buildMemoKey({ id: 'a', type: 'pty', subagent_pick: subagentPick });
  const native = (effort) => ({ kind: 'native', model: 'gpt-6-luna', source: 'session', origin: 'memda', effort });

  S.it('an effort-only change invalidates the memo, and unknown is not the known no-override', () => {
    const low = mk(native('low'));
    assert.notEqual(mk(native('high')), low, 'an effort-only change is a different key');
    assert.notEqual(mk(native('')), low, 'the known no-override marker differs from a named effort');
    assert.notEqual(mk(native('')), mk(native(null)), "'known no role override' and 'unknown' are distinct claims");
    assert.equal(mk(native(null)), mk({ kind: 'native', model: 'gpt-6-luna', source: 'session', origin: 'memda' }),
      'a missing effort field and an explicit null are the same unknown state');
    assert.equal(mk(native('low')), low, 'the same projection keys stably (a real memo hit)');
  });
});

// `delegate_pref_mirror` and `session_subagent_pick_launch` each gain 'opencode' as a valid `agent`.
// Both are CHECK constraints, and SQLite cannot ALTER a CHECK -- so v57 REBUILDS each table from its
// OWN stored DDL, inside ONE transaction. These tests drive the real migration over a real v48/v50
// slice (the fixture shape the mirror store's own suite uses), and pin the three things a rebuild can
// get wrong: a lost row, a lost column, and a non-idempotent re-run.
S.MIRROR_SEED_ROWS = [
  ['session:s1', 'claude', 'native', 'haiku', '', '', '', '', '2026-10-14T11:00:00.000Z', MIRROR_NOW],
  ['default:codex', 'codex', 'routed', 'worker-alias', 'r1', 'ident-1', 'display', 'high', null, MIRROR_NOW],
];
S.LAUNCH_SEED_ROWS = [
  ['s1', 'claude', 'native', 'haiku', 'session', 'memda', '', '', '2026-10-14T10:00:00.000Z', 3, 'claude-code', 'thread-1', null],
  ['s2', 'codex', 'routed', 'gpt-6-luna', 'default', 'mirror', '', 'r1', '2026-10-14T10:05:00.000Z', 4, 'codex-cli', null, 'high'],
];

S.tableSql = (db, table) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table).sql;
S.tableRows = (db, table) => db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all();
S.columnNames = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);

S.describe('migration v57: admit opencode in the delegate pref tables', () => {
  S.it('preserves every row and column of BOTH tables and admits opencode', () => {
    const { db, migrationDeps } = pclientReturning.v57Fixture();
    const before = { mirror: S.tableRows(db, 'delegate_pref_mirror'), launch: S.tableRows(db, 'session_subagent_pick_launch') };
    const mirrorColumns = S.columnNames(db, 'delegate_pref_mirror');
    const launchColumns = S.columnNames(db, 'session_subagent_pick_launch');
    assert.match(S.tableSql(db, 'delegate_pref_mirror'), /CHECK \(agent IN \('claude','codex'\)\)/);

    const outcome = S.migrateToV57(migrationDeps);
    assert.deepEqual(outcome, { rebuilt: 2 }, 'both CHECK tables are rebuilt');
    assert.deepEqual(S.tableRows(db, 'delegate_pref_mirror'), before.mirror, 'row count AND every column survive');
    assert.deepEqual(S.tableRows(db, 'session_subagent_pick_launch'), before.launch);
    assert.deepEqual(S.columnNames(db, 'delegate_pref_mirror'), mirrorColumns, 'no column is added, dropped or reordered');
    assert.deepEqual(S.columnNames(db, 'session_subagent_pick_launch'), launchColumns);
    assert.match(S.tableSql(db, 'delegate_pref_mirror'), /CHECK \(agent IN \('claude','codex','opencode'\)\)/);
    assert.match(S.tableSql(db, 'session_subagent_pick_launch'), /CHECK \(agent IN \('claude','codex','opencode'\)\)/);
    // The staging tables are gone: a rename left behind would shadow the rebuilt table's name family.
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE '%__v57'").get().n, 0);
  });

  S.it('insert after the rebuild; a non-agent is still refused', () => {
    const { db, migrationDeps } = pclientReturning.v57Fixture();
    S.migrateToV57(migrationDeps);
    db.prepare(`INSERT INTO delegate_pref_mirror
      (scope_key, agent, lane, model, route_id, identity_id, display, effort, updated_at, mirrored_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run('default:opencode', 'opencode', 'inherit', '', '', '', '', '', null, MIRROR_NOW);
    db.prepare(`INSERT INTO session_subagent_pick_launch
      (ctm_session_id, agent, kind, model, source, origin, reason, route_id, launched_at,
       process_generation, harness, provider_thread_id, effort)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('s3', 'opencode', 'native', 'moonshotai/kimi-k3', 'default', 'memda', '', '', MIRROR_NOW, 5, 'claude-code', null, null);
    assert.deepEqual(S.tableRows(db, 'delegate_pref_mirror').map((row) => row.agent), ['codex', 'opencode', 'claude']);
    // The widened CHECK admits exactly one more literal: a non-agent is still refused by BOTH tables.
    assert.throws(() => db.prepare(`INSERT INTO delegate_pref_mirror
      (scope_key, agent, lane, model, mirrored_at) VALUES ('default:gemini', 'gemini', 'native', '', ?)`)
      .run(MIRROR_NOW), /CHECK constraint failed/);
    assert.throws(() => db.prepare(`INSERT INTO session_subagent_pick_launch
      (ctm_session_id, agent, kind, launched_at) VALUES ('s4', 'gemini', 'none', ?)`)
      .run(MIRROR_NOW), /CHECK constraint failed/);
  });

  S.it('a second run writes nothing and leaves the schema byte-identical', () => {
    const { db, migrationDeps } = pclientReturning.v57Fixture();
    S.migrateToV57(migrationDeps);
    const sql = { mirror: S.tableSql(db, 'delegate_pref_mirror'), launch: S.tableSql(db, 'session_subagent_pick_launch') };
    const rows = { mirror: S.tableRows(db, 'delegate_pref_mirror'), launch: S.tableRows(db, 'session_subagent_pick_launch') };
    assert.deepEqual(S.migrateToV57(migrationDeps), { rebuilt: 0 }, 'a table that already admits opencode is untouched');
    assert.equal(S.tableSql(db, 'delegate_pref_mirror'), sql.mirror);
    assert.equal(S.tableSql(db, 'session_subagent_pick_launch'), sql.launch);
    assert.deepEqual(S.tableRows(db, 'delegate_pref_mirror'), rows.mirror);
    assert.deepEqual(S.tableRows(db, 'session_subagent_pick_launch'), rows.launch);
  });

  S.it('the published v48 ensure still refuses opencode until v57 runs', () => {
    const { db } = pclientReturning.v57Fixture();
    assert.throws(() => db.prepare(`INSERT INTO delegate_pref_mirror
      (scope_key, agent, lane, model, mirrored_at) VALUES ('default:opencode', 'opencode', 'inherit', '', ?)`)
      .run(MIRROR_NOW), /CHECK constraint failed/, 'v48 is untouched: its published DDL is the pre-v57 shape');
  });
});

S.describe('source-text pins', () => {
  S.it('the worker alias literal lives in exactly one lib module', () => {
    const hits = pclientReturning.libFiles()
      .filter((file) => fs.readFileSync(file, 'utf8').includes(S.WORKER_MODEL_ALIAS))
      .map((file) => path.relative(S.LIB_ROOT, file));
    assert.deepEqual(hits, [path.join('model-proxy', 'lead-worker-picks.js')]);
  });

  S.it('CLAUDE_CODE_SUBAGENT_MODEL_FORCE lives in exactly one lib module', () => {
    const hits = pclientReturning.libFiles()
      .filter((file) => fs.readFileSync(file, 'utf8').includes('CLAUDE_CODE_SUBAGENT_MODEL_FORCE'))
      .map((file) => path.relative(S.LIB_ROOT, file));
    assert.deepEqual(hits, [path.join('session-create', 'subagent-pick.js')]);
  });
});
// ── input ownership (split followup) ──────────────────────────────────────────────────────────────
// The split and earlier input gaps leave three filesystem input classes:
//   (a) the builtin role-description fixture — `JSON.parse(fs.readFileSync(S.FIXTURE, 'utf8'))` now sits
//       in init/02.js behind the init/01.js binding, so tools/test-impact-graph.js resolves no read edge;
//   (b) lib/**/*.js — parts/01-client-returning.js walks S.LIB_ROOT recursively and the two source-text
//       source-text pins read every `.js` file it returns as text, so this test genuinely depends on the
//       whole recursive lib JS tree (today's 1521 files and any added later), yet no glob was declared;
//   (c) two existence checks that really move the verdict — init/01.js asserts the 1.x model-carrier URL
//       resolves to a repo file, init/02.js asserts the 2.x plugin directory loads its server.js.
// This contract derives all three from the ACTUAL emitted AST plus the loaded production values (never a
// canned path list), proves the logical entry and its physical readers declare exactly them, and proves
// each one moves the logical entry's input digest on a bounded in-memory world.
S.it('input ownership: the entry and its readers declare the role fixture, lib/**/*.js and both existence inputs', () => {
  const acorn = require('acorn');
  const crypto = require('node:crypto');
  const fsMod = require('node:fs');
  const pathMod = require('node:path');
  const urlMod = require('node:url');
  const graphLib = require('../../../../../tools/test-impact-graph.js');
  const digestLib = require('../../../../../tools/test-input-digest.js');

  const fragment = 'subagent-pick.test';
  const testsDir = S.__dirname;                                        // the LOGICAL entry directory
  const repoRoot = require('@memda/shared/repo-root').resolveRepoRoot(testsDir);
  assert.equal(pathMod.resolve(testsDir), pathMod.resolve(__dirname, '..', '..'),
    'S.__dirname is the logical entry directory the declarations resolve against');
  const entryRel = `packages/ctm/tests/${fragment}.js`;
  const readerRels = [`${fragment}.js`, `${fragment}/parts/01-client-returning.js`, `${fragment}/init/01.js`,
    `${fragment}/init/02.js`, `${fragment}/state.js`];
  const readerRepoRels = readerRels.map((rel) => `packages/ctm/tests/${rel}`);
  const prodRel = 'packages/ctm/lib/session-create/subagent-pick.js';
  const sourceOf = new Map(readerRels.map((rel) => [rel, fsMod.readFileSync(pathMod.join(testsDir, rel), 'utf8')]));
  sourceOf.set(prodRel, fsMod.readFileSync(pathMod.join(repoRoot, prodRel), 'utf8'));
  const execClosure = [...readerRepoRels, prodRel];

  const walk = (node, ancestors, visit) => {
    if (!node || typeof node.type !== 'string') return;
    visit(node, ancestors);
    const next = ancestors.concat(node);
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
      const value = node[key];
      for (const child of Array.isArray(value) ? value : [value]) walk(child, next, visit);
    }
  };
  const parse = (source) => acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true });
  const moduleAlias = (node, spec) => (node.type === 'VariableDeclarator' && node.id.type === 'Identifier'
    && node.init && node.init.type === 'CallExpression' && node.init.callee.type === 'Identifier'
    && node.init.callee.name === 'require' && node.init.arguments[0] && node.init.arguments[0].value === spec
    ? node.id.name : null);
  const memberName = (node, object) => (node && node.type === 'MemberExpression' && !node.computed
    && node.object.type === 'Identifier' && node.object.name === object
    && node.property.type === 'Identifier' ? node.property.name : null);
  const propertyName = (node) => (node && node.type === 'MemberExpression' && !node.computed
    && node.property.type === 'Identifier' ? node.property.name : null);
  const literalString = (node) => (node && node.type === 'Literal' && typeof node.value === 'string' ? node.value : null);
  const calledProperty = (node, aliases, property) => Boolean(node) && node.type === 'CallExpression'
    && node.callee.type === 'MemberExpression' && !node.callee.computed
    && node.callee.object.type === 'Identifier' && aliases.has(node.callee.object.name)
    && node.callee.property.type === 'Identifier' && node.callee.property.name === property;
  const aliasSets = (ast) => {
    const fsAliases = new Set(); const pathAliases = new Set(); const urlAliases = new Set();
    walk(ast, [], (node) => {
      for (const spec of ['node:fs', 'fs']) { const alias = moduleAlias(node, spec); if (alias) fsAliases.add(alias); }
      for (const spec of ['node:path', 'path']) { const alias = moduleAlias(node, spec); if (alias) pathAliases.add(alias); }
      for (const spec of ['node:url', 'url']) { const alias = moduleAlias(node, spec); if (alias) urlAliases.add(alias); }
    });
    return { fsAliases, pathAliases, urlAliases };
  };

  // --- (a) the fixture binding and the ONE read site, both derived from the emitted AST --------------
  const bindings = new Map();
  const fixtureReads = [];
  for (const [rel, source] of sourceOf) {
    const ast = parse(source);
    const { fsAliases, pathAliases } = aliasSets(ast);
    walk(ast, [], (node) => {
      const name = node.type === 'AssignmentExpression' ? memberName(node.left, 'S') : null;
      if (name && (calledProperty(node.right, pathAliases, 'join') || calledProperty(node.right, pathAliases, 'resolve'))) {
        const [anchor, ...rest] = node.right.arguments;
        if (memberName(anchor, 'S') === '__dirname' && rest.length > 0
          && rest.every((argument) => literalString(argument) !== null)) {
          bindings.set(name, { rel, segments: rest.map((argument) => literalString(argument)) });
        }
      }
      if (!calledProperty(node, fsAliases, 'readFileSync')) return;
      const target = memberName(node.arguments[0], 'S');
      if (target && literalString(node.arguments[1]) === 'utf8') fixtureReads.push({ rel, target });
    });
  }
  assert.equal(fixtureReads.length, 1,
    `exactly one fs.readFileSync(S.<name>, 'utf8') fixture read must exist (found ${JSON.stringify(fixtureReads)})`);
  assert.equal(fixtureReads[0].rel, `${fragment}/init/02.js`,
    'the fixture reader is init/02.js, not the binding-only init file');
  const fixtureName = fixtureReads[0].target;
  assert.ok(bindings.has(fixtureName), `${fixtureName} must be bound beside it from S.__dirname`);
  const fixtureAbs = pathMod.resolve(testsDir, ...bindings.get(fixtureName).segments);
  const fixtureRel = pathMod.posix.normalize(pathMod.relative(repoRoot, fixtureAbs));
  assert.equal(pathMod.isAbsolute(fixtureRel), false, 'the reader must not address a path outside the repo');
  assert.ok(fixtureRel.startsWith('packages/ctm/tests/fixtures/'),
    `${fixtureRel} must live under the tests fixtures root`);
  assert.equal(S[fixtureName], fixtureAbs, 'the live state must hold the derived fixture path');

  // --- (b) the recursive walker: its root anchor and its admitted extension, from the AST ------------
  const walkers = [];
  for (const [rel, source] of sourceOf) {
    const ast = parse(source);
    const { fsAliases } = aliasSets(ast);
    walk(ast, [], (node) => {
      if (node.type !== 'FunctionDeclaration' || !node.id) return;
      let readdir = null; let extension = null; let recurses = false;
      walk(node, [], (inner) => {
        if (calledProperty(inner, fsAliases, 'readdirSync')) readdir = inner;
        if (propertyName(inner.callee) === 'endsWith' && literalString(inner.arguments[0]) !== null) {
          extension = literalString(inner.arguments[0]);
        }
        if (inner.type === 'CallExpression' && inner.callee.type === 'Identifier' && inner.callee.name === node.id.name) {
          recurses = true;
        }
      });
      if (!readdir) return;
      const [dir, options] = readdir.arguments;
      const [firstParam] = node.params;
      walkers.push({
        rel,
        name: node.id.name,
        anchor: memberName(dir, 'S'),
        defaultName: firstParam && firstParam.type === 'AssignmentPattern' ? memberName(firstParam.right, 'S') : null,
        extension,
        recurses,
        withFileTypes: Boolean(options) && options.type === 'ObjectExpression'
          && options.properties.some((property) => property.key && property.key.name === 'withFileTypes'
            && property.value && property.value.value === true),
      });
    });
  }
  assert.equal(walkers.length, 1, `exactly one readdirSync walker must exist (found ${JSON.stringify(walkers)})`);
  const [libWalker] = walkers;
  assert.equal(libWalker.rel, `${fragment}/parts/01-client-returning.js`, 'the walker lives in the exec-only part');
  assert.equal(libWalker.withFileTypes, true, 'the walk asks for dirents');
  assert.equal(libWalker.recurses, true, 'the walk is recursive');
  const libRootName = libWalker.anchor || libWalker.defaultName;
  assert.ok(libRootName && bindings.has(libRootName), `the walk root must be a bound S path (derived: ${libRootName})`);
  assert.equal(libWalker.extension.startsWith('.'), true, 'the walker admits one extension');
  const libRootAbs = pathMod.resolve(testsDir, ...bindings.get(libRootName).segments);
  assert.equal(S[libRootName], libRootAbs, 'the live walker root must match its derived path');
  const libRootRel = pathMod.posix.normalize(pathMod.relative(repoRoot, libRootAbs));
  assert.equal(libRootRel.startsWith('..'), false, `${libRootAbs} must resolve inside the repo`);
  const jsGlob = `${libRootRel}/**/*${libWalker.extension}`;
  assert.equal(graphLib.globRe(jsGlob).test(`${libRootRel}/any/where${libWalker.extension}`), true);
  assert.equal(graphLib.globRe(jsGlob).test(`${libRootRel}/top-level${libWalker.extension}`), true,
    'the recursive pattern must also cover root-level files, not only nested ones');

  // the walker's text readers are the source-text pins that make the whole recursive tree an input
  const walkerReaders = [];
  for (const [rel, source] of sourceOf) {
    if (rel === prodRel) continue;
    const ast = parse(source);
    const { fsAliases } = aliasSets(ast);
    const walkerImports = new Set();
    walk(ast, [], (node) => {
      if (node.type !== 'VariableDeclarator' || node.id.type !== 'Identifier') return;
      const call = node.init;
      if (!call || call.type !== 'CallExpression' || call.callee.name !== 'require') return;
      const spec = literalString(call.arguments[0]);
      if (!spec || !spec.startsWith('.')) return;
      const resolved = graphLib.resolveSpecifier(pathMod.join(testsDir, rel), spec, repoRoot, graphLib.DEFAULT_ROOTS);
      if (resolved === pathMod.join(testsDir, libWalker.rel)) walkerImports.add(node.id.name);
    });
    walk(ast, [], (node, ancestors) => {
      if (!calledProperty(node, fsAliases, 'readFileSync')) return;
      const [first] = node.arguments;
      if (!first || first.type !== 'Identifier' || literalString(node.arguments[1]) !== 'utf8') return;
      const filter = ancestors.findLast((ancestor) => propertyName(ancestor.callee) === 'filter');
      if (!filter) return;
      const walkCall = filter.callee.object;
      if (!walkCall || walkCall.type !== 'CallExpression' || propertyName(walkCall.callee) !== libWalker.name) return;
      const receiver = walkCall.callee.object;
      if (!receiver || receiver.type !== 'Identifier' || !walkerImports.has(receiver.name)) return;
      assert.equal(walkCall.arguments.length, 0, 'the source pins use the walker default root');
      const callback = filter.arguments[0];
      assert.ok(callback && ['ArrowFunctionExpression', 'FunctionExpression'].includes(callback.type));
      assert.equal(callback.params[0].name, first.name, 'each text read consumes the actual walked file');
      walkerReaders.push({ rel, name: first.name });
    });
  }
  assert.equal(walkerReaders.length, 2,
    `both source-text pins must read every walked file as text (found ${JSON.stringify(walkerReaders)})`);
  for (const reader of walkerReaders) assert.equal(reader.rel, `${fragment}/init/02.js`);

  // --- (c) the two existence inputs, from the emitted existsSync calls + production literals ---------
  const exists = [];
  for (const [rel, source] of sourceOf) {
    if (rel === prodRel) continue;
    const ast = parse(source);
    const { fsAliases, pathAliases, urlAliases } = aliasSets(ast);
    walk(ast, [], (node) => {
      if (!calledProperty(node, fsAliases, 'existsSync')) return;
      const [argument] = node.arguments;
      if (!argument || argument.type !== 'CallExpression') return;
      const calleeObject = argument.callee.object;
      const inlineUrlRequire = calleeObject && calleeObject.type === 'CallExpression'
        && calleeObject.callee.type === 'Identifier' && calleeObject.callee.name === 'require'
        && calleeObject.arguments[0] && calleeObject.arguments[0].value === 'node:url';
      if (propertyName(argument.callee) === 'fileURLToPath'
        && ((calleeObject.type === 'Identifier' && urlAliases.has(calleeObject.name)) || inlineUrlRequire)) {
        const name = memberName(argument.arguments[0], 'S');
        if (name) exists.push({ rel, name, kind: 'url', segments: [] });
        return;
      }
      if (calledProperty(argument, pathAliases, 'join')) {
        const [root, ...rest] = argument.arguments;
        const name = memberName(root, 'S');
        if (name && rest.length > 0 && rest.every((part) => literalString(part) !== null)) {
          exists.push({ rel, name, kind: 'dir', segments: rest.map((part) => literalString(part)) });
        }
      }
    });
  }
  assert.equal(exists.length, 2, `exactly two existence inputs must be derived (found ${JSON.stringify(exists)})`);
  const v1Exists = exists.find((entry) => entry.kind === 'url');
  const v2Exists = exists.find((entry) => entry.kind === 'dir');
  assert.ok(v1Exists && v2Exists, 'both a file-URL existence check and a directory existence check must exist');
  assert.equal(v1Exists.rel, `${fragment}/init/01.js`, 'the 1.x carrier existence check is the init/01.js one');
  assert.equal(v2Exists.rel, `${fragment}/init/02.js`, 'the 2.x plugin check is owned by init/02.js');

  // the production module itself owns both literals: read them from ITS AST, never a canned list
  const prodBindings = new Map();
  {
    const ast = parse(sourceOf.get(prodRel));
    const { pathAliases, urlAliases } = aliasSets(ast);
    walk(ast, [], (node) => {
      if (node.type !== 'VariableDeclarator' || node.id.type !== 'Identifier' || !node.init) return;
      const value = node.init.type === 'MemberExpression' && propertyName(node.init) === 'href' ? node.init.object : node.init;
      if (value.type === 'CallExpression' && propertyName(value.callee) === 'pathToFileURL'
        && value.callee.object.type === 'Identifier' && urlAliases.has(value.callee.object.name)) {
        const [join] = value.arguments;
        if (calledProperty(join, pathAliases, 'join')) {
          const [anchor, ...rest] = join.arguments;
          if (anchor.type === 'Identifier' && anchor.name === '__dirname'
            && rest.every((part) => literalString(part) !== null)) {
            prodBindings.set(node.id.name, { kind: 'url', segments: rest.map((part) => literalString(part)) });
          }
        }
        return;
      }
      if (calledProperty(value, pathAliases, 'join')) {
        const [anchor, ...rest] = value.arguments;
        if (anchor.type === 'Identifier' && anchor.name === '__dirname'
          && rest.length > 0 && rest.every((part) => literalString(part) !== null)) {
          prodBindings.set(node.id.name, { kind: 'dir', segments: rest.map((part) => literalString(part)) });
        }
      }
    });
  }
  const prodDir = pathMod.dirname(prodRel);
  const prodAbsOf = (entry) => pathMod.join(repoRoot, prodDir, ...prodBindings.get(entry.name).segments);
  const relOf = (abs) => pathMod.posix.normalize(pathMod.relative(repoRoot, abs));
  for (const entry of [v1Exists, v2Exists]) {
    assert.ok(prodBindings.has(entry.name),
      `${entry.name} must be a value the production module derives from its own __dirname`);
    assert.equal(prodBindings.get(entry.name).kind, entry.kind, 'the exists check and the production value must agree');
  }
  // the exists AST contributes its own tail (`path.join(S.OPENCODE_V2_PLUGIN_DIR, 'server.js')`): the
  // real input is the production value PLUS those segments. A file-URL check contributes no tail.
  const existsAbsOf = (entry) => pathMod.join(prodAbsOf(entry), ...entry.segments);
  const v1Rel = relOf(existsAbsOf(v1Exists));
  const v2Rel = relOf(existsAbsOf(v2Exists));
  assert.equal(v1Rel.startsWith('..'), false, 'the 1.x carrier must resolve inside the repo');
  assert.equal(v2Rel.startsWith('..'), false, 'the 2.x plugin file must resolve inside the repo');
  assert.notEqual(v2Rel, relOf(prodAbsOf(v2Exists)), 'the 2.x input is the file the exists check names, not its directory');
  // the loaded production values ARE those paths — so the declaration targets the real input, not a copy
  assert.equal(urlMod.fileURLToPath(S[v1Exists.name]), existsAbsOf(v1Exists));
  assert.equal(pathMod.dirname(existsAbsOf(v2Exists)), S[v2Exists.name],
    'the 2.x existence input is a file inside the production plugin directory');
  assert.equal(graphLib.globRe(jsGlob).test(v2Rel), true, 'the recursive lib JS pattern must cover the 2.x server.js');
  assert.equal(graphLib.globRe(jsGlob).test(v1Rel), false, 'the 1.x carrier is a .mjs file the JS glob cannot cover');

  // --- declarations: the logical entry declares all three; each reader declares exactly its own ------
  const declaredPerReader = new Map(readerRels.map((rel) => [rel,
    digestLib.parseDeclaredInputsFromText(pathMod.join(testsDir, rel), sourceOf.get(rel))
      .map((abs) => pathMod.posix.normalize(pathMod.relative(repoRoot, abs)))]));
  assert.deepEqual([...declaredPerReader.get(`${fragment}.js`)].sort(), [fixtureRel, jsGlob, v1Rel].sort(),
    'the logical entry must declare the role fixture, the recursive lib JS tree and the 1.x carrier literal');
  assert.deepEqual(declaredPerReader.get(`${fragment}/init/01.js`), [v1Rel],
    'init/01.js reads exactly the 1.x carrier existence');
  assert.deepEqual([...declaredPerReader.get(`${fragment}/init/02.js`)].sort(), [fixtureRel, jsGlob].sort(),
    'init/02.js reads the fixture and, through the walker pins, the recursive lib JS tree; the 2.x server.js rides that glob');
  assert.deepEqual(declaredPerReader.get(`${fragment}/parts/01-client-returning.js`), [],
    'the exec-only walker module declares nothing of its own');
  assert.equal([...declaredPerReader.values()].flat().some((glob) => glob.split('/').includes('..')),
    false, 'no declaration may point outside the repo');

  // --- result-cache + selection probe on a bounded in-memory world -----------------------------------
  const controlRel = 'packages/ctm/package.json';
  const futureRoot = `${libRootRel}/zz-future-top-level${libWalker.extension}`;
  const futureNested = `${libRootRel}/zz-future/nested/zz-deep${libWalker.extension}`;
  const nonJsControls = [`${libRootRel}/zz-control.cjs`, `${libRootRel}/zz-control.json`, `${libRootRel}/zz-control.mjs`];
  const world = new Map(readerRels.map((rel) => [`packages/ctm/tests/${rel}`, sourceOf.get(rel)]));
  world.set(prodRel, sourceOf.get(prodRel));
  for (const rel of [fixtureRel, v1Rel, v2Rel, futureRoot, futureNested, ...nonJsControls, controlRel]) {
    world.set(rel, `synthetic-input:${rel}\n`);
  }
  const blobShaOf = (map) => new Map([...map].map(([rel, text]) => [rel, crypto.createHash('sha1').update(text).digest('hex')]));
  const readText = (map) => (rel) => {
    const text = map.get(rel);
    if (text === undefined) throw new Error(`unexpected digest read: ${rel}`);
    return text;
  };
  const digestOf = (map) => digestLib.digestForTest(entryRel, {
    graph: { edges: new Map([[entryRel, new Set(execClosure)]]), readEdges: new Map() },
    rootDir: repoRoot,
    tier: 'unit',
    resourceClass: ['pure'],
    blobShaOf: blobShaOf(map),
    readText: readText(map),
    assetDigestFor: () => '7da7f23d01052744fdf943e304d1ce64ce165e281c7038f71a9b72403e94145e', // held fixed: only declared input shas may move the digest
  }).digest;
  const base = digestOf(world);
  assert.match(base, /^[0-9a-f]{64}$/, 'the bounded probe must produce a valid digest');
  for (const rel of [fixtureRel, v1Rel, v2Rel, futureRoot, futureNested]) {
    const mutated = new Map(world);
    mutated.set(rel, `${world.get(rel)}\n// wp4 input mutation\n`);
    assert.notEqual(digestOf(mutated), base, `${rel} must move the logical entry input digest`);
  }
  for (const rel of [...nonJsControls, controlRel]) {
    const mutated = new Map(world);
    mutated.set(rel, `${world.get(rel)}\n// wp4 non-input mutation\n`);
    assert.equal(digestOf(mutated), base, `${rel} is not an input of this test and must not move the digest`);
  }
  const withoutFuture = new Map(world);
  withoutFuture.delete(futureNested);
  assert.notEqual(digestOf(withoutFuture), base, 'deleting a future nested JS file must move the digest');
  const withoutV2 = new Map(world);
  withoutV2.delete(v2Rel);
  assert.notEqual(digestOf(withoutV2), base, 'deleting the 2.x server.js moves the digest under the remaining glob inputs');
  const withoutNonJs = new Map(world);
  withoutNonJs.delete(nonJsControls[2]);
  assert.equal(digestOf(withoutNonJs), base, 'deleting a non-JS control changes nothing');
  const withoutV1 = new Map(world);
  withoutV1.delete(v1Rel);
  assert.throws(() => digestOf(withoutV1), (error) => error.code === 'DECLARED_INPUT_NOT_FOUND',
    'a deleted 1.x carrier must fail closed as a missing declared input, never silently digest the same');

  const declaredTargets = new Set(digestLib.declaredTestInputShas(repoRoot, new Set(execClosure), {
    blobShaOf: blobShaOf(world), readText: readText(world),
  }).map(([rel]) => rel));
  for (const rel of [fixtureRel, v1Rel, v2Rel, futureRoot, futureNested]) {
    assert.ok(declaredTargets.has(rel), `${rel} must be an expanded declared input`);
  }
  for (const rel of [...nonJsControls, controlRel]) {
    assert.equal(declaredTargets.has(rel), false, `${rel} must stay outside the declared input set`);
  }
  const execGraph = {
    edges: new Map([[entryRel, new Set(execClosure)]]),
    reverse: new Map(execClosure.map((rel) => [rel, new Set([entryRel])])),
    readEdges: new Map([[entryRel, new Set(declaredTargets)]]),
    readReverse: new Map([...declaredTargets].map((rel) => [rel, new Set([entryRel])])),
    execEdges: new Map(),
    execReverse: new Map(),
    dynamicCounts: new Map(),
  };
  for (const rel of [fixtureRel, v1Rel, v2Rel, futureRoot, futureNested]) {
    const hit = graphLib.selectTests(execGraph, [rel], { tests: [entryRel] });
    assert.ok(hit.selected.has(entryRel), `${rel} must select the logical entry`);
    assert.deepEqual(hit.unmapped, [], `${rel} must be a known graph input`);
  }
  for (const rel of [...nonJsControls, controlRel]) {
    assert.equal(graphLib.selectTests(execGraph, [rel], { tests: [entryRel] }).selected.has(entryRel), false,
      `${rel} must not select the logical entry`);
  }
});

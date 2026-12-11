'use strict';
const S = require('../state');
const assert = require('node:assert/strict');



// ---------------------------------------------------------------------------------------------
// Lead tab rows: lib/lead-model-options.js lists ONLY
// what the session's CLI can switch to and counts the rest. Added here, not as a new file: tests/ is
// at its file-count ceiling.
// ---------------------------------------------------------------------------------------------
S.describe('lead-model options: only switchable rows, the rest is a count', () => {
  const { createLeadModelOptions, claudeModelValue } = require('../../../lib/lead-model-options');

  const CATALOG = [
    { model_id: 'claude-sonnet-5-5', display_name: 'Sonnet 5.5', provider_type: 'anthropic', enabled: 1, selectable: true, coding_capable: true },
    { model_id: '@anthropic/claude-opus-5@latest', display_name: 'Opus 5', provider_type: 'anthropic', enabled: 1, selectable: true },
    { model_id: 'claude-sonnet-5-5-20261001', display_name: 'Sonnet 5.5 dated', provider_type: 'anthropic', enabled: 1 }, // dedupes onto claude-sonnet-5-5
    { model_id: 'glm-5.3', display_name: 'GLM 5.3', provider_type: 'zai', enabled: 1 },
    { model_id: 'kimi-k2', display_name: 'Kimi K2', provider_type: 'moonshot', enabled: 1 },
    { model_id: 'gpt-5.6-terra', display_name: 'GPT-5.6 Terra', provider_type: 'openai', enabled: 1 },
    { model_id: 'claude-haiku-5', display_name: 'Haiku 5', provider_type: 'anthropic', enabled: 0 }, // disabled: not counted at all
  ];

  function harness(over = {}) {
    const calls = { catalog: 0, codex: 0 };
    let clock = 1_000;
    const deps = {
      getSessionInfo: (id) => ({ s1: { type: 'pty', agent: 'claude' }, c1: { type: 'pty', agent: 'codex' }, sh: { type: 'pty', agent: null }, w1: { type: 'memda', agent: null }, g1: { type: 'pty', agent: 'gemini' } })[id] || null,
      loadCatalog: async () => { calls.catalog += 1; if (over.catalogError) throw new Error('memda down'); return CATALOG; },
      listCodexModels: async () => { calls.codex += 1; return over.codexResult || { state: 'listed', models: [{ model: 'gpt-5.6-terra', displayName: 'GPT-5.6 Terra', description: 'fast', isDefault: true }, { model: 'gpt-5.6-sol', displayName: 'GPT-5.6 Sol', description: '' }] }; },
      // Tests never read the real home directory: the CLI-default readers are injected.
      readClaudeSettings: () => ('claudeSettings' in over ? over.claudeSettings : null),
      readCodexConfigToml: () => ('codexToml' in over ? over.codexToml : null),
      now: () => clock,
    };
    return { svc: createLeadModelOptions(deps), calls, advance: (ms) => { clock += ms; } };
  }

  S.test('Claude: the four aliases plus only the Anthropic catalog models; GLM/Kimi/GPT are counted, never listed', async () => {
    const h = harness();
    const res = await h.svc.get('s1');
    assert.equal(res.status, 200);
    const values = res.body.rows.map((r) => r.value);
    assert.deepEqual(values.slice(0, 4), ['opus', 'sonnet', 'haiku', 'fable']);
    assert.deepEqual(values.slice(4).sort(), ['claude-opus-5', 'claude-sonnet-5-5']);
    for (const bad of ['glm-5.3', 'kimi-k2', 'gpt-5.6-terra']) assert.equal(values.includes(bad), false, bad);
    // glm + kimi + gpt = 3 enabled catalog rows this CLI cannot take; the disabled Haiku row is not counted.
    assert.equal(res.body.not_switchable_count, 3);
    assert.equal(res.body.source, 'aliases+catalog');
    assert.ok(res.body.rows.every((r) => require('../../../lib/lead-model-switch').isSwitchableModel('claude', r.value)), 'every listed row passes the POST validator');
  });

  S.test('Claude: an unreachable Memda still lists the aliases and says so (no silent "0 hidden")', async () => {
    const h = harness({ catalogError: true });
    const res = await h.svc.get('s1');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.rows.map((r) => r.value), ['opus', 'sonnet', 'haiku', 'fable']);
    assert.equal(res.body.not_switchable_count, null);
    assert.match(res.body.catalog_error, /memda down/);
    await h.svc.get('s1');
    assert.equal(h.calls.catalog, 2, 'a failed catalog read is not cached');
  });

  S.test('Claude efforts: 5.x -> five levels, a 4.6 model -> no xhigh, unlisted -> none, aliases resolve to their family current model', async () => {
    const { claudeEfforts } = require('../../../lib/lead-model-options');
    const five = ['low', 'medium', 'high', 'xhigh', 'max'];
    for (const id of ['claude-sonnet-5-5', 'claude-opus-5', 'claude-haiku-5-5', 'claude-fable-5-1', 'claude-opus-4-8']) assert.deepEqual(claudeEfforts(id).values, five, id);
    assert.deepEqual(claudeEfforts('claude-sonnet-4-6').values, ['low', 'medium', 'high', 'max']);
    assert.deepEqual(claudeEfforts('claude-opus-4-6').values, ['low', 'medium', 'high', 'max']);
    assert.deepEqual(claudeEfforts('claude-haiku-4-5'), { values: [], model_default: null });
    assert.equal(claudeEfforts('claude-sonnet-5-5').model_default, 'medium');
    assert.equal(claudeEfforts('claude-opus-4-7').model_default, 'xhigh');
    assert.equal(claudeEfforts('claude-opus-5').model_default, 'high');
    const res = await harness().svc.get('s1');
    const byValue = Object.fromEntries(res.body.rows.map((r) => [r.value, r.efforts]));
    for (const alias of ['opus', 'sonnet', 'haiku', 'fable']) assert.deepEqual(byValue[alias].values, five, alias);
    assert.equal(byValue.sonnet.model_default, 'medium');
    assert.equal(byValue.fable.model_default, 'high');
    assert.ok(res.body.rows.every((r) => r.efforts && Array.isArray(r.efforts.values)));
  });

  S.test('Codex efforts: rows carry model/list supportedReasoningEfforts and the default; none -> unsupported', async () => {
    const h = harness({ codexResult: { state: 'listed', models: [
      { model: 'gpt-5.6-terra', displayName: 'T', description: '', isDefault: true, supportedReasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium' },
      { model: 'gpt-5.6-sol', displayName: 'S', description: '' },
    ] } });
    const res = await h.svc.get('c1');
    assert.deepEqual(res.body.rows[0].efforts, { values: ['low', 'medium', 'high'], model_default: 'medium' });
    assert.deepEqual(res.body.rows[1].efforts, { values: [], model_default: null });
  });

  S.test('listCodexModels keeps supportedReasoningEfforts as strings and defaultReasoningEffort', async () => {
    const { listCodexModels } = require('../../../lib/codex-default-model');
    const lines = [];
    let cb = null;
    const transport = {
      write: (s) => {
        const m = JSON.parse(s);
        if (m.method === 'initialize') setImmediate(() => cb(JSON.stringify({ id: m.id, result: {} })));
        if (m.method === 'model/list') setImmediate(() => cb(JSON.stringify({ id: m.id, result: { data: [{ model: 'gpt-5.6-terra', supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'x' }, { reasoningEffort: 'high', description: 'y' }], defaultReasoningEffort: 'high' }] } })));
        lines.push(m.method);
      },
      onLine: (fn) => { cb = fn; },
      close: () => {},
    };
    const out = await listCodexModels({ transport });
    assert.deepEqual(out.models[0].supportedReasoningEfforts, ['low', 'high']);
    assert.equal(out.models[0].defaultReasoningEffort, 'high');
  });

  S.test('Codex: rows are the CLI\'s own model/list; the catalog rows it cannot take are the count', async () => {
    const h = harness();
    const res = await h.svc.get('c1');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.rows.map((r) => r.value), ['gpt-5.6-terra', 'gpt-5.6-sol']);
    assert.equal(res.body.rows[0].is_default, true);
    assert.equal(res.body.not_switchable_count, 5, 'six enabled catalog rows, only gpt-5.6-terra is in the Codex list');
    assert.equal(res.body.source, 'codex-app-server');
  });

  S.test('a failed Codex list is reported (list_error) and retried, never cached as an empty list', async () => {
    const h = harness({ codexResult: { state: 'failed', reason: 'binary_absent', error: 'spawn codex ENOENT', models: [] } });
    const res = await h.svc.get('c1');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.rows, []);
    assert.match(res.body.list_error, /binary_absent/);
    await h.svc.get('c1');
    assert.equal(h.calls.codex, 2);
  });

  S.test('answers are cached ~5 minutes per agent with one shared in-flight load', async () => {
    const h = harness();
    await Promise.all([h.svc.get('s1'), h.svc.get('s1'), h.svc.get('s1')]);
    assert.equal(h.calls.catalog, 1);
    h.advance(4 * 60 * 1000);
    await h.svc.get('s1');
    assert.equal(h.calls.catalog, 1);
    h.advance(2 * 60 * 1000);
    await h.svc.get('s1');
    assert.equal(h.calls.catalog, 2);
  });

  S.test('server: every options GET rereads the configured global default while reusing expensive rows', async () => {
    let model = 'opus';
    let configReads = 0;
    let catalogReads = 0;
    const svc = createLeadModelOptions({
      getSessionInfo: () => ({ type: 'pty', agent: 'claude' }),
      loadCatalog: async () => { catalogReads += 1; return CATALOG; },
      listCodexModels: async () => { throw new Error('unused Codex lister'); },
      readClaudeSettings: async () => { configReads += 1; return { path: '/synthetic/private-settings', text: JSON.stringify({ model }) }; },
      readCodexConfigToml: async () => null,
    });
    const first = await svc.get('s1');
    assert.equal(first.body.cli_default.value, 'opus');
    model = 'sonnet';
    const second = await svc.get('s1');
    assert.equal(second.body.cli_default.value, 'sonnet', 'fresh local configuration is not trapped in the catalog TTL');
    assert.equal(configReads, 2);
    assert.equal(catalogReads, 1);
    assert.match(second.body.config_revision, /^[a-f0-9]{64}$/);
    assert.notEqual(first.body.config_revision, second.body.config_revision);
    assert.doesNotMatch(JSON.stringify(second.body), /synthetic\/private-settings/);
  });

  S.test('server review: an equal late config receipt never lowers the accepted invocation watermark', async () => {
    const first = Promise.withResolvers();
    const middle = Promise.withResolvers();
    let reads = 0;
    const svc = createLeadModelOptions({ getSessionInfo: () => ({ type: 'pty', agent: 'claude' }),
      loadCatalog: async () => [], listCodexModels: async () => ({ state: 'listed', models: [] }),
      readClaudeSettings: async () => {
        reads += 1;
        if (reads === 2) return first.promise;
        if (reads === 3) return middle.promise;
        return { text: '{"model":"opus"}' };
      }, readCodexConfigToml: async () => null });
    await svc.get('s1');
    const a = svc.get('s1');
    const b = svc.get('s1');
    a.catch(() => {}); b.catch(() => {});
    try {
      const c = await svc.get('s1');
      assert.equal(c.status, 200);
      first.resolve({ text: '{"model":"opus"}' });
      assert.equal((await a).status, 200, 'an identical older normalized configuration may share currentness');
      assert.equal(svc.isCurrent(c), true);
      middle.resolve({ text: '{"model":"fable"}' });
      const outdated = await b;
      assert.equal(outdated.status, 409, 'the intermediate OLD different result cannot replace the newest accepted record');
      assert.equal(outdated.body.code, 'model_options_superseded');
      assert.equal(svc.isCurrent(c), true);
    } finally { first.resolve({ text: '{"model":"opus"}' }); middle.resolve({ text: '{"model":"fable"}' }); }
  });

  S.test('server review: actual TOML quoted defaults accept comments but refuse bare or duplicate assignments', async () => {
    for (const [text, model] of [
      ['model = "gpt-6.1-sol" # configured global\nmodel_reasoning_effort = "high" # note\n', 'gpt-6.1-sol'],
      ['"model" = "gpt-6.1-sol" # valid quoted key\n', 'gpt-6.1-sol'],
      ['model = gpt-6.1-sol\n', null],
      ['model_reasoning_effort = high\n', null],
      ['model = "gpt-6.1-sol"\nmodel = "gpt-6-astra"\n', null],
      ['model = "gpt-6.1-sol"\n"model" = "gpt-6-astra"\n', null],
    ]) {
      const h = harness({ codexToml: { path: '/synthetic/config.toml', text } });
      const out = await h.svc.get('c1');
      assert.equal(out.status, 200);
      assert.equal(out.body.cli_default?.value ?? null, model, text);
    }
  });

  S.test('server review: malformed config-reader outcomes cannot claim absence and borrow the native-list default', async () => {
    for (const read of [undefined, 7, { text: 7 }, { state: 'unknown-new-state' }]) {
      const svc = createLeadModelOptions({ getSessionInfo: () => ({ type: 'pty', agent: 'codex' }),
        loadCatalog: async () => [], listCodexModels: async () => ({ state: 'listed', models: [{ model: 'gpt-6.1-sol', isDefault: true }] }),
        readClaudeSettings: async () => null, readCodexConfigToml: async () => read });
      const out = await svc.get('c1');
      assert.equal(out.status, 200);
      assert.equal(out.body.cli_default, null, 'unproven configuration is never absent-file fallback');
    }
  });

  S.test('server: an old rejected list cannot delete a newer accepted cache entry', async () => {
    const entered = Promise.withResolvers();
    const oldList = Promise.withResolvers();
    let lists = 0;
    const svc = createLeadModelOptions({
      getSessionInfo: () => ({ type: 'pty', agent: 'codex' }), loadCatalog: async () => [],
      listCodexModels: async () => {
        lists += 1;
        if (lists === 1) { entered.resolve(); return oldList.promise; }
        return { state: 'listed', models: [{ model: 'gpt-6.1-sol', isDefault: true }] };
      },
      readClaudeSettings: async () => null, readCodexConfigToml: async () => null,
    });
    const pending = svc.get('c1').then((value) => value, (error) => ({ rejected: error.message }));
    try {
      await Promise.race([entered.promise, pending.then(() => { throw new Error('old get settled before list hold'); })]);
      svc.invalidate();
      const newer = await svc.get('c1');
      assert.equal(newer.status, 200);
      oldList.reject(new Error('synthetic old list error'));
      const old = await pending;
      assert.equal(old.status, 409, 'old load reports supersession rather than its obsolete failure');
      assert.equal(old.body.code, 'model_options_superseded');
      assert.equal((await svc.get('c1')).body.rows[0].value, 'gpt-6.1-sol');
      assert.equal(lists, 2, 'accepted B survived A settlement without another expensive list');
    } finally { oldList.resolve({ state: 'listed', models: [] }); }
  });

  S.test('shell, Memda and unknown agents are refused like POST lead-model; a missing session is 404', async () => {
    const h = harness();
    for (const [id, reason] of [['sh', 'shell'], ['w1', 'memda'], ['g1', 'agent_unknown']]) {
      const res = await h.svc.get(id);
      assert.equal(res.status, 409, id);
      assert.equal(res.body.code, 'lead_switch_unsupported');
      assert.equal(res.body.reason, reason);
    }
    assert.equal((await h.svc.get('nope')).status, 404);
    assert.equal(h.calls.catalog + h.calls.codex, 0, 'a refused session never reads the catalog or spawns Codex');
  });

  S.test('claudeModelValue accepts only ids the Claude CLI and the POST validator accept', () => {
    assert.equal(claudeModelValue({ model_id: '@anthropic/claude-opus-5@latest' }), 'claude-opus-5');
    assert.equal(claudeModelValue({ model_id: 'claude-sonnet-5-5-20261001' }), 'claude-sonnet-5-5');
    assert.equal(claudeModelValue({ model_id: 'glm-5.3' }), '');
    assert.equal(claudeModelValue({ model_id: '--dangerously-skip-permissions' }), '');
  });

  S.test('cli_default is the CLI\'s own configured default; unreadable/missing means null, never guessed', async () => {
    // Claude: settings.json's top-level `model`.
    let h = harness({ claudeSettings: { path: '/x/settings.json', text: '{"model":"opus"}' } });
    assert.deepEqual((await h.svc.get('s1')).body.cli_default, { value: 'opus', source: 'claude-settings' });
    // A missing settings file (reader returns null) and an invalid one both mean no default.
    assert.equal((await harness().svc.get('s1')).body.cli_default, null);
    h = harness({ claudeSettings: { path: '/x/settings.json', text: 'not json' } });
    assert.equal((await h.svc.get('s1')).body.cli_default, null);
    h = harness({ claudeSettings: { path: '/x/settings.json', text: '{"model":""}' } });
    assert.equal((await h.svc.get('s1')).body.cli_default, null);

    // Codex: the TOP-LEVEL `model = "..."` (before the first table header), not a profile's.
    h = harness({ codexToml: { path: '/x/config.toml', text: 'model = "gpt-6.1-sol"\n[profiles.x]\nmodel = "other"\n' } });
    assert.deepEqual((await h.svc.get('c1')).body.cli_default, { value: 'gpt-6.1-sol', source: 'codex-config' });
    // No top-level model: fall back to the model/list row flagged isDefault.
    h = harness({
      codexToml: { path: '/x/config.toml', text: '[profiles.x]\nmodel = "other"\n' },
      codexResult: { state: 'listed', models: [{ model: 'gpt-5.6-terra', displayName: 'T', description: '', isDefault: true }, { model: 'gpt-5.6-sol', displayName: 'S', description: '' }] },
    });
    assert.deepEqual((await h.svc.get('c1')).body.cli_default, { value: 'gpt-5.6-terra', source: 'codex-model-list' });
    // No config and no isDefault row: null.
    h = harness({ codexResult: { state: 'listed', models: [{ model: 'gpt-5.6-sol', displayName: 'S', description: '' }] } });
    assert.equal((await h.svc.get('c1')).body.cli_default, null);
  });

  // ── the SMALL configured global, its ownership and the private currentness proof ─
  // A focused factory for these cases. The two config readers are the ONLY configuration seam and the
  // expensive readers are COUNTED, so "reused" is observable; no case can reach a real home file.
  const CODEX_ROWS = [
    { model: 'gpt-5.6-terra', displayName: 'T', description: '', isDefault: true },
    { model: 'gpt-5.6-sol', displayName: 'S', description: '' },
  ];

  function optionsHarness(over = {}) {
    const calls = { catalog: 0, codex: 0, claude: 0, codexToml: 0 };
    const clock = { at: 1_000 };
    const svc = createLeadModelOptions({
      getSessionInfo: (id) => ({ s1: { type: 'pty', agent: 'claude' }, c1: { type: 'pty', agent: 'codex' } })[id] || null,
      loadCatalog: async () => { calls.catalog += 1; return over.catalog ? over.catalog() : CATALOG; },
      listCodexModels: async () => {
        calls.codex += 1;
        return over.codex ? over.codex() : { state: 'listed', models: CODEX_ROWS };
      },
      readClaudeSettings: async () => { calls.claude += 1; return over.claude ? over.claude() : null; },
      readCodexConfigToml: async () => { calls.codexToml += 1; return over.codexToml ? over.codexToml() : null; },
      now: () => clock.at,
    });
    return { svc, calls, clock };
  }

  const settle = async (turns = 24) => {
    for (let i = 0; i < turns; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };

  S.test('server: an in-flight load that lost its generation answers the typed 409 and can never touch the newer entry', async () => {
    for (const settling of ['value', 'null']) {
      const held = Promise.withResolvers();
      let entered = false;
      let lists = 0;
      const svc = createLeadModelOptions({
        getSessionInfo: () => ({ type: 'pty', agent: 'codex' }),
        loadCatalog: async () => [],
        listCodexModels: async () => {
          lists += 1;
          if (lists === 1) {
            entered = true;
            await held.promise;
            return settling === 'null' ? null : { state: 'listed', models: [{ model: 'gpt-6.0-old', displayName: 'O' }] };
          }
          return { state: 'listed', models: [{ model: 'gpt-6.1-sol', isDefault: true }] };
        },
        readClaudeSettings: async () => null, readCodexConfigToml: async () => null,
      });
      const oldGet = svc.get('c1');
      let oldSettled = false;
      oldGet.then(() => { oldSettled = true; }, () => { oldSettled = true; });
      await settle();
      assert.equal(entered, true, `${settling}: the old load is held at the expensive reader`);
      assert.equal(oldSettled, false, `${settling}: the old get is still in flight`);
      svc.invalidate();
      // B is accepted while A is STILL held: a cold pending A never blocks the new generation.
      const newer = await svc.get('c1');
      assert.equal(newer.status, 200, `${settling}: ${JSON.stringify(newer)}`);
      assert.equal(newer.body.rows[0].value, 'gpt-6.1-sol');
      assert.equal(lists, 2, `${settling}: exactly one list per generation`);
      held.resolve();
      const old = await oldGet;
      assert.equal(old.status, 409, `${settling}: ${JSON.stringify(old)}`);
      assert.equal(old.body.ok, false, settling);
      assert.equal(old.body.code, 'model_options_superseded', settling);
      // A settlement — success OR null/throw — may never store, delete or clear B.
      const after = await svc.get('c1');
      assert.equal(after.status, 200, settling);
      assert.equal(after.body.rows[0].value, 'gpt-6.1-sol', `${settling}: accepted B survived A's settlement`);
      assert.equal(lists, 2, `${settling}: A's settlement caused no extra expensive list`);
    }
  });

  S.test('server: a load whose loader THROWS after a newer answer exists reports the typed 409, never its own failure', async () => {
    const held = Promise.withResolvers();
    let lists = 0;
    const svc = createLeadModelOptions({
      getSessionInfo: () => ({ type: 'pty', agent: 'codex' }),
      loadCatalog: async () => [],
      listCodexModels: async () => {
        lists += 1;
        if (lists === 1) { await held.promise; throw new Error('old list exploded'); }
        return { state: 'listed', models: [{ model: 'gpt-6.1-sol', isDefault: true }] };
      },
      readClaudeSettings: async () => null, readCodexConfigToml: async () => null,
    });
    const oldGet = svc.get('c1');
    // HANDLE: the OLD get must not reject at all in this scenario; assert that explicitly below.
    let rejected = null;
    oldGet.then(() => {}, (error) => { rejected = error; });
    await settle();
    svc.invalidate();
    assert.equal((await svc.get('c1')).status, 200);
    // The no-prevLastGood case is the one that used to DELETE the newer entry.
    held.resolve();
    const old = await oldGet;
    assert.equal(rejected, null, 'a superseded failure is a typed refusal, never a thrown old failure');
    assert.equal(old.status, 409, JSON.stringify(old));
    assert.equal(old.body.code, 'model_options_superseded');
    assert.equal((await svc.get('c1')).body.rows[0].value, 'gpt-6.1-sol', 'the newer accepted answer is untouched');
  });

  S.test('server: the normalized configured global moves the digest on every get while the expensive rows are reused', async () => {
    let settings = { model: 'opus', effortLevel: 'high' };
    const h = optionsHarness({ claude: () => ({ path: '/private/ctm-secret-path', text: JSON.stringify(settings) }) });
    const a = await h.svc.get('s1');
    assert.deepEqual(a.body.cli_default, { value: 'opus', source: 'claude-settings' });
    settings = { model: 'opus', effortLevel: 'low' };            // effort-only change
    const b = await h.svc.get('s1');
    settings = { model: 'sonnet', effortLevel: 'low' };          // model-only change
    const c = await h.svc.get('s1');
    settings = { model: 'sonnet', effortLevel: 'low', apiKey: 'sk-live-secret-value' }; // unrelated credential
    const d = await h.svc.get('s1');
    assert.equal(h.calls.catalog, 1, 'the expensive rows are read ONCE across all four views');
    assert.equal(h.calls.claude, 4, 'the small config is read on EVERY get');
    for (const out of [a, b, c, d]) assert.match(out.body.config_revision, /^[a-f0-9]{64}$/);
    assert.equal(new Set([a, b, c, d].map((out) => out.body.config_revision)).size, 3,
      'the effort change and the model change each move the digest');
    assert.equal(d.body.config_revision, c.body.config_revision,
      'an unrelated credential does not move the digest');
    assert.equal(d.body.cli_default.value, 'sonnet', 'the newest configured model is visible');
    const serialized = JSON.stringify(d.body);
    assert.doesNotMatch(serialized, /ctm-secret-path/, 'no config path is published');
    assert.doesNotMatch(serialized, /sk-live-secret-value/, 'no credential is published');
  });

  S.test('server: a malformed, over-cap or unknown configured global stays bounded and leaks nothing', async () => {
    const overCap = '{ "model": "' + 'a'.repeat(70 * 1024) + '" }';
    const cases = [
      ['malformed json', '{"model":'],
      ['wrong type', '{"model":12}'],
      ['unknown effort', '{"model":"opus","effortLevel":"turbo"}'],
      ['over cap', overCap],
      ['bare toml date', null],
      ['bare toml boolean', null],
      ['multiline value', null],
    ];
    for (const [label, text] of cases) {
      const codex = label.startsWith('bare toml') || label === 'multiline value';
      const h = optionsHarness(codex
        ? { codexToml: () => ({ path: '/private/ctm-secret-path', text: label === 'bare toml date' ? 'model = 2026-10-16\n'
          : (label === 'bare toml boolean' ? 'model = true\n' : 'model = """a\nb"""\n') }) }
        : { claude: () => ({ path: '/private/ctm-secret-path', text }) });
      const out = await h.svc.get(codex ? 'c1' : 's1');
      assert.equal(out.status, 200, label);
      assert.equal(out.body.cli_default, null, `${label}: an unreadable global is never published`);
      assert.match(out.body.config_revision, /^[a-f0-9]{64}$/, label);
      assert.doesNotMatch(JSON.stringify(out.body), /ctm-secret-path/, label);
      assert.equal(out.body.config_revision === (await h.svc.get(codex ? 'c1' : 's1')).body.config_revision, true,
        `${label}: the same unreadable configuration is stable`);
    }
    // The states are DISTINCT: absent, invalid, unavailable and a wrong-type operand each hash apart.
    const absent = (await optionsHarness().svc.get('s1')).body.config_revision;
    const invalid = (await optionsHarness({ claude: () => ({ text: '{"model":' }) }).svc.get('s1')).body.config_revision;
    const unavailable = (await optionsHarness({ claude: () => ({ state: 'unavailable' }) }).svc.get('s1')).body.config_revision;
    const wrongType = (await optionsHarness({ claude: () => ({ text: '{"model":12}' }) }).svc.get('s1')).body.config_revision;
    assert.equal(new Set([absent, invalid, unavailable, wrongType]).size, 4,
      'absent / invalid / unavailable / wrong-type are four distinct internal states');
  });

  S.test('server: the Codex isDefault fallback is accepted ONLY for a genuinely absent configuration', async () => {
    // config absent + an accepted list carrying isDefault -> the list default is the configured global.
    const noConfig = optionsHarness();
    assert.deepEqual((await noConfig.svc.get('c1')).body.cli_default,
      { value: 'gpt-5.6-terra', source: 'codex-model-list' });
    // config ABSENT but the list FAILED: no rows, so no qualified fallback.
    const failedList = optionsHarness({ codex: () => ({ state: 'failed', reason: 'binary_absent', error: 'spawn ENOENT', models: [] }) });
    assert.equal((await failedList.svc.get('c1')).body.cli_default, null);
    // config INVALID (a valid-looking model line whose value is a bare TOML date): never a fallback.
    const invalidConfig = optionsHarness({ codexToml: () => ({ text: 'model = 2026-10-16\n' }) });
    assert.equal((await invalidConfig.svc.get('c1')).body.cli_default, null);
    // config UNAVAILABLE (a read failure): never a fallback either — that would be a false absence.
    const unavailableConfig = optionsHarness({ codexToml: () => ({ state: 'unavailable' }) });
    assert.equal((await unavailableConfig.svc.get('c1')).body.cli_default, null);
    // config VALID with its own top-level model: the file wins over the list.
    const configured = optionsHarness({ codexToml: () => ({ text: 'model = "gpt-6.1-sol"\n[profiles.x]\nmodel = "other"\n' }) });
    assert.deepEqual((await configured.svc.get('c1')).body.cli_default,
      { value: 'gpt-6.1-sol', source: 'codex-config' });
  });

  S.test('server: stale expensive rows are revalidated under a NEW configured default', async () => {
    let model = 'opus';
    let fail = false;
    const h = optionsHarness({ catalog: () => { if (fail) throw new Error('memda down'); return CATALOG; },
      claude: () => ({ text: JSON.stringify({ model }) }) });
    const first = await h.svc.get('s1');
    assert.equal(first.body.cli_default.value, 'opus');
    assert.equal(first.body.catalog_stale, undefined, 'a fresh answer is not flagged stale');
    model = 'sonnet';
    fail = true;
    h.clock.at += 6 * 60 * 1000;                       // past the expensive TTL
    const stale = await h.svc.get('s1');
    assert.equal(stale.status, 200, JSON.stringify(stale));
    assert.equal(stale.body.cli_default.value, 'sonnet',
      'the stale rows still carry the FRESH configured default, never the cached one');
    assert.equal(stale.body.rows[0].value, 'opus', 'the last GOOD expensive rows are what is served');
    await settle();
    const staleAgain = await h.svc.get('s1');
    assert.equal(staleAgain.status, 200);
    assert.equal(staleAgain.body.catalog_stale, true, 'the recorded revalidation failure is reported');
    assert.match(staleAgain.body.catalog_error, /memda down/);
    assert.equal(staleAgain.body.cli_default.value, 'sonnet');
    assert.equal(h.calls.catalog, 3, 'two invalidations of the cache, one per revalidation attempt');
  });

  S.test('server: an OLDER config read completing after an accepted newer one is refused, and isCurrent proves the answer', async (t) => {
    const gates = [];
    let model = 'alpha-model';
    const h = optionsHarness({ claude: () => {
      // The value is captured at INVOCATION, so a later mutation cannot rewrite what a held read
      // would have observed; the gate is the reader's own result.
      const gate = Promise.withResolvers();
      gate.captured = model;
      gates.push(gate);
      return gate.promise;
    } });
    // HANDLE: no held reader may outlive the test. Resolving an already-settled gate is a no-op, and
    // a gate left pending would hang the file (EXIT-HANG) instead of failing it.
    t.after(() => { for (const gate of gates) gate.resolve({ text: JSON.stringify({ model: gate.captured }) }); });
    // The configured-global read is NOT cached, so each later get() opens its own held read: start it,
    // observe its reader entry, release its captured response, then await it.
    const nextGet = async () => {
      const before = gates.length;
      const out = h.svc.get('s1');
      out.then(() => {}, () => {});
      await settle();
      assert.equal(gates.length, before + 1, 'the get opened its own held config read');
      const gate = gates[before];
      gate.resolve({ text: JSON.stringify({ model: gate.captured }) });
      return out;
    };
    // A: the FIRST config read is held.
    const a = h.svc.get('s1');
    a.then(() => {}, () => {});
    await settle();
    assert.equal(gates.length, 1, 'attempt A is held at the config read');
    // B: a SECOND read, with a different configuration, resolves and is accepted first.
    model = 'beta-model';
    const b = h.svc.get('s1');
    b.then(() => {}, () => {});
    await settle();
    assert.equal(gates.length, 2, 'attempt B holds its own config read');
    gates[1].resolve({ text: JSON.stringify({ model: gates[1].captured }) });
    const acceptedB = await b;
    assert.equal(acceptedB.status, 200, JSON.stringify(acceptedB));
    assert.equal(acceptedB.body.cli_default.value, 'beta-model');
    assert.equal(h.svc.isCurrent(acceptedB), true, 'the delivered answer is current');
    assert.equal(h.calls.catalog, 1, 'the expensive rows are shared across both attempts');
    // A's older read now resolves with the OLD configuration: superseded, and it replaces nothing.
    gates[0].resolve({ text: JSON.stringify({ model: gates[0].captured }) });
    const oldA = await a;
    assert.equal(oldA.status, 409, JSON.stringify(oldA));
    assert.equal(oldA.body.code, 'model_options_superseded');
    assert.equal(h.svc.isCurrent(oldA), false, 'a refused answer is never current');
    assert.equal(h.svc.isCurrent(acceptedB), true, 'the accepted newer answer is still current');
    const later = await nextGet();
    assert.equal(later.status, 200, JSON.stringify(later));
    assert.equal(later.body.cli_default.value, 'beta-model');
    // An equal normalized revision may SHARE currentness instead of being refused.
    const equal = await nextGet();
    assert.equal(equal.status, 200, JSON.stringify(equal));
    assert.equal(equal.body.config_revision, acceptedB.body.config_revision);
    assert.equal(equal.body.cli_default.value, 'beta-model');
  });

  S.test('server: isCurrent is true only for the genuine delivered answer, and the service surface is exactly four members', async () => {
    const h = optionsHarness();
    const out = await h.svc.get('s1');
    assert.equal(h.svc.isCurrent(out), true);
    assert.equal(h.svc.isCurrent({ ...out }), false, 'a spread copy is not the delivered answer');
    assert.equal(h.svc.isCurrent(JSON.parse(JSON.stringify(out))), false, 'a serialized copy is not the delivered answer');
    assert.equal(h.svc.isCurrent(out.body), false);
    assert.equal(h.svc.isCurrent({ status: 200, body: out.body }), false);
    assert.equal(h.svc.isCurrent(null), false);
    assert.equal(h.svc.isCurrent(undefined), false);
    assert.equal(h.svc.isCurrent('200'), false);
    // GetForAgent:
    // the same answer get() builds, for one agent, with no session lookup.
    assert.deepEqual(Object.keys(h.svc).sort(), ['get', 'getForAgent', 'invalidate', 'isCurrent'],
      'the service surface is EXACTLY get/getForAgent/invalidate/isCurrent');
  });

  S.test('server: invalidate() clears the expensive entry AND config ownership; options_generation is a raw counter', async () => {
    const h = optionsHarness({ claude: () => ({ text: '{"model":"opus"}' }) });
    const first = await h.svc.get('s1');
    assert.equal(h.svc.isCurrent(first), true);
    assert.equal(Number.isSafeInteger(first.body.options_generation), true);
    assert.ok(first.body.options_generation >= 0, 'a raw nonnegative integer');
    h.svc.invalidate();
    assert.equal(h.svc.isCurrent(first), false, 'a pre-invalidation answer stops being current');
    const second = await h.svc.get('s1');
    assert.equal(second.status, 200);
    assert.equal(h.svc.isCurrent(second), true);
    assert.equal(second.body.options_generation, first.body.options_generation + 1);
    assert.equal(h.calls.catalog, 2, 'the invalidated catalog is re-read, never relabeled current');
    assert.equal(h.calls.claude, 2, 'the invalidated config ownership is re-read');
    assert.equal(second.body.rows[0].value, 'opus');
  });
});

// ── the durable switch event ──
// The bounded durable switch event: five native causes stay distinguishable, a null stays null,
// only whitelisted bounded fields survive, and no client field can supply the receipt time.
S.describe('model-switch-event: bounded native switch receipts', () => {
  const switchEvent = require('../../../lib/model-switch-event');
  const claudeOwner = { ctmSessionId: 'sw-ctm', agentType: 'claude', providerSessionId: 'sw-provider', processGeneration: 0 };

  function stamped(fields) {
    const payload = switchEvent.captureNativeHookPayload({
      hook_event_name: 'PostModelSwitch', to_model: 'claude-opus-5', ...fields,
    });
    // stampModelSwitchReceipt returns the SAME payload (its documented contract), so
    // the receipt must be read back through the separate identity lookup.
    switchEvent.stampModelSwitchReceipt(payload);
    return { payload, receipt: switchEvent.getModelSwitchReceipt(payload) };
  }

  S.test('command/picker/sdk/auto/resume remain five distinct providerSource values, requested_model:null stays null', () => {
    const sources = ['command', 'picker', 'sdk', 'auto', 'resume'];
    const events = sources.map((source) => {
      const { payload, receipt } = stamped({ source, requested_model: null, from_model: 'claude-sonnet-5' });
      return switchEvent.buildModelSwitchEvent(claudeOwner, payload, receipt);
    });
    assert.deepEqual(events.map((event) => event.providerSource), sources);
    assert.equal(new Set(events.map((event) => event.providerSource)).size, sources.length);
    for (const event of events) {
      assert.equal(event.hook, 'PostModelSwitch');
      assert.equal(event.toModel, 'claude-opus-5');
      assert.equal(event.fromModel, 'claude-sonnet-5');
      assert.strictEqual(event.requestedModel, null);
      assert.strictEqual(event.observationRevision, null);
      assert.deepEqual(Object.keys(event), switchEvent.EVENT_KEYS, 'exactly the whitelist, in order');
      assert.equal(event.owner.processGeneration, 0, 'a legitimate legacy generation 0 is admitted');
    }
    // An unknown cause stays unknown — no invented human attribution.
    const { payload: unknownPayload, receipt: unknownReceipt } = stamped({ source: null });
    assert.strictEqual(switchEvent.buildModelSwitchEvent(claudeOwner, unknownPayload, unknownReceipt).providerSource, null);
    // …and requested_model:null creates no selection observation.
    assert.deepEqual(
      S.modelAdapters.claudeHookModelObservations(claudeOwner, {
        hook_event_name: 'PostModelSwitch', session_id: 'sw-provider', requested_model: null, to_model: 'claude-opus-5',
      }, 5).map((observation) => observation.kind),
      ['resolved'],
    );
  });

  S.test('rejects a malformed/control/oversized field with a typed reason', () => {
    const cases = [
      [{ to_model: '' }, 'toModel:empty'],
      [{ to_model: 'claude-opus-5', requested_model: 'x'.repeat(257) }, 'requestedModel:too_long'],
      [{ to_model: 'claude-opus-5', requested_model: 'opus\u0000' }, 'requestedModel:control_chars'],
      [{ to_model: 'claude-opus-5', from_model: 'claude-sonnet-5<synthetic>' }, 'fromModel:synthetic'],
      [{ to_model: 'claude-opus-5', source: 'x'.repeat(300) }, 'providerSource:too_long'],
      [{ to_model: 'claude-opus-5', source: 7 }, 'providerSource:not_string'],
    ];
    for (const [fields, reason] of cases) {
      const { payload, receipt } = stamped(fields);
      assert.throws(() => switchEvent.buildModelSwitchEvent(claudeOwner, payload, receipt), (error) => {
        assert.equal(error.code, 'model_switch_event_invalid');
        assert.equal(error.reason, reason);
        return true;
      });
    }
  });

  S.test('rejects an unknown key, a non-canonical owner, and a missing receipt', () => {
    const valid = {
      owner: claudeOwner, hook: 'PostModelSwitch', providerSource: 'command', fromModel: null,
      toModel: 'claude-opus-5', requestedModel: null, receivedAtMs: 12, observationRevision: null,
      evidenceId: 'b3c1d2e3-f4a5-4678-9abc-def012345678',
    };
    assert.doesNotThrow(() => switchEvent.validateModelSwitchEvent(valid));
    assert.throws(() => switchEvent.validateModelSwitchEvent({ ...valid, prompt: 'secret' }), /unknown_key:prompt/);
    assert.throws(() => switchEvent.validateModelSwitchEvent({ ...valid, observationRevision: -1 }), /observationRevision/);
    assert.throws(() => switchEvent.validateModelSwitchEvent({ ...valid, owner: { ...claudeOwner, agentType: 'nope' } }), /owner/);
    assert.throws(() => switchEvent.validateModelSwitchEvent({ ...valid, owner: { ctmSessionId: 'sw-ctm', agentType: 'claude' } }), /owner/);
    // A payload with no server receipt cannot produce an event at all — never a fabricated time.
    const bare = switchEvent.captureNativeHookPayload({ hook_event_name: 'PostModelSwitch', to_model: 'claude-opus-5' });
    assert.strictEqual(switchEvent.getModelSwitchReceipt(bare), null);
    assert.throws(() => switchEvent.buildModelSwitchEvent(claudeOwner, bare, null), /receivedAtMs/);
  });

  S.test('no external field can supply receivedAtMs: the whitelist drops it, the receipt owns the time', () => {
    const payload = switchEvent.captureNativeHookPayload({
      hook_event_name: 'PostModelSwitch', to_model: 'claude-opus-5', receivedAtMs: 1, evidenceId: 'attacker',
    });
    assert.ok(Object.isFrozen(payload));
    // The capture whitelist has no receipt field at all, so a client cannot smuggle one in.
    assert.equal(Object.prototype.hasOwnProperty.call(payload, 'receivedAtMs'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(payload, 'evidenceId'), false);
    assert.strictEqual(switchEvent.getModelSwitchReceipt(payload), null, 'an unstamped payload has no receipt');
    const returned = switchEvent.stampModelSwitchReceipt(payload, { now: () => 4242 });
    assert.strictEqual(returned, payload, 'stamping returns the SAME payload');
    const receipt = switchEvent.getModelSwitchReceipt(payload);
    assert.deepEqual(receipt, { evidenceId: receipt.evidenceId, receivedAtMs: 4242 });
    assert.notEqual(receipt.evidenceId, 'attacker', 'a client evidenceId is not authoritative');
    // The payload itself never carries the receipt: it is module-private and identity-keyed.
    assert.equal(switchEvent.buildModelSwitchEvent(claudeOwner, payload, receipt).receivedAtMs, 4242);
    // Identity isolation: a copy never inherits the receipt.
    assert.strictEqual(switchEvent.getModelSwitchReceipt({ ...payload }), null);
  });

  S.test('the now seam is read-only: only a function is accepted, never a numeric timestamp', () => {
    const ignored = switchEvent.captureNativeHookPayload({ hook_event_name: 'PostModelSwitch', to_model: 'claude-opus-5' });
    switchEvent.stampModelSwitchReceipt(ignored, { now: 1 });
    assert.ok(switchEvent.getModelSwitchReceipt(ignored).receivedAtMs > 1_500_000_000_000,
      'a numeric now is ignored in favour of server time');
    const used = switchEvent.captureNativeHookPayload({ hook_event_name: 'PostModelSwitch', to_model: 'claude-opus-5' });
    switchEvent.stampModelSwitchReceipt(used, { now: () => 7 });
    assert.equal(switchEvent.getModelSwitchReceipt(used).receivedAtMs, 7);
  });

  S.test('a bounded bridge model_event_id survives capture -> stamp -> get', () => {
    const supplied = '5e556ca3-5e55-4355-8946-8ee42c525539';
    const payload = switchEvent.captureNativeHookPayload({
      hook_event_name: 'PostModelSwitch', to_model: 'claude-opus-5', model_event_id: supplied,
    });
    // The capture must RETAIN the bridge id, or the server mints over a good one.
    assert.equal(payload.model_event_id, supplied);
    switchEvent.stampModelSwitchReceipt(payload);
    assert.equal(switchEvent.getModelSwitchReceipt(payload).evidenceId, supplied);
    assert.equal(switchEvent.buildModelSwitchEvent(claudeOwner, payload).evidenceId, supplied);
    // A non-string or oversized id is dropped by the capture — and never blocks the switch.
    for (const bad of [{ id: supplied }, ['x'], 'f'.repeat(300)]) {
      const captured = switchEvent.captureNativeHookPayload({
        hook_event_name: 'PostModelSwitch', to_model: 'claude-opus-5', model_event_id: bad,
      });
      assert.notEqual(captured.model_event_id, bad);
      assert.equal(switchEvent.capturedHasIssueInScope(captured, 'switch'), false);
      assert.equal(switchEvent.capturedHasIssueInScope(captured, 'identifier'), false);
      assert.doesNotThrow(() => switchEvent.buildModelSwitchEvent(claudeOwner, switchEvent.stampModelSwitchReceipt(captured)));
    }
    // A bounded-but-not-a-UUID id is kept by the capture and replaced by the server at stamp time.
    const notUuid = switchEvent.captureNativeHookPayload({
      hook_event_name: 'PostModelSwitch', to_model: 'claude-opus-5', model_event_id: 'not-a-uuid',
    });
    assert.equal(notUuid.model_event_id, 'not-a-uuid');
    switchEvent.stampModelSwitchReceipt(notUuid);
    assert.notEqual(switchEvent.getModelSwitchReceipt(notUuid).evidenceId, 'not-a-uuid');
  });

  S.test('a malformed process_generation is an owner rejection, never a legacy "absent" generation', () => {
    for (const bad of [{ generation: 1 }, [1], false, true, 'x'.repeat(64)]) {
      for (const wrap of [(v) => ({ process_generation: v }), (v) => ({ payload: JSON.stringify({ process_generation: v }) })]) {
        const payload = switchEvent.captureNativeHookPayload({
          hook_event_name: 'PostModelSwitch', to_model: 'claude-opus-5', ...wrap(bad),
        });
        assert.equal(Object.prototype.hasOwnProperty.call(payload, 'process_generation'), false,
          `${JSON.stringify(bad)} must not survive the capture`);
        assert.equal(switchEvent.capturedCaptureIssues(payload).some((issue) => issue.field === 'process_generation'), true);
        assert.equal(switchEvent.capturedHasIssueInScope(payload, 'identifier'), true);
        // …and the builder refuses it instead of letting the runtime treat it as "not supplied".
        assert.throws(() => switchEvent.buildModelSwitchEvent(claudeOwner, switchEvent.stampModelSwitchReceipt(payload)),
          (error) => error.code === 'model_switch_event_invalid' && /^process_generation:/.test(error.reason));
      }
    }
    // An explicit null / genuine absence stays legacy-valid.
    for (const wrap of [() => ({}), () => ({ process_generation: null }), () => ({ payload: JSON.stringify({ process_generation: null }) })]) {
      const payload = switchEvent.captureNativeHookPayload({
        hook_event_name: 'PostModelSwitch', to_model: 'claude-opus-5', ...wrap(),
      });
      assert.equal(switchEvent.capturedCaptureIssues(payload).length, 0);
      assert.doesNotThrow(() => switchEvent.buildModelSwitchEvent(claudeOwner, switchEvent.stampModelSwitchReceipt(payload)));
    }
    // A plausible decimal generation in either type still round-trips.
    for (const good of [0, 4, '4']) {
      const payload = switchEvent.captureNativeHookPayload({
        hook_event_name: 'PostModelSwitch', to_model: 'claude-opus-5', process_generation: good,
      });
      assert.equal(payload.process_generation, good);
      assert.equal(switchEvent.capturedCaptureIssues(payload).length, 0);
    }
  });

  S.test('a malformed or oversized identifier/model field is rejected and recorded, never relabelled', () => {
    const captured = switchEvent.captureNativeHookPayload({
      hook_event_name: 'PostModelSwitch', session_id: { nested: 'object' }, to_model: 'claude-opus-5',
      source: 7, requested_model: 'x'.repeat(257),
    });
    assert.equal(Object.prototype.hasOwnProperty.call(captured, 'session_id'), false, 'no "[object Object]" label survives');
    assert.equal(Object.prototype.hasOwnProperty.call(captured, 'source'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(captured, 'requested_model'), false, 'oversized is rejected, not sliced');
    assert.equal(captured.to_model, 'claude-opus-5');
    assert.deepEqual(
      switchEvent.capturedCaptureIssues(captured).map((issue) => `${issue.scope}:${issue.field}:${issue.reason}`).sort(),
      ['identifier:session_id:not_string', 'switch:requested_model:too_long', 'switch:source:not_string'],
    );
    assert.equal(switchEvent.capturedHasIssueInScope(captured, 'identifier'), true);
    assert.equal(switchEvent.capturedHasIssueInScope(captured, 'switch'), true);
    // An object never survives the capture, whatever field it arrived on.
    for (const value of Object.values(captured)) assert.notEqual(typeof value, 'object');
  });

  S.test('control characters are rejected on the RAW model/source value, before trimming', () => {
    for (const raw of ['\nclaude-opus-5', 'claude-opus-5\n', '\tclaude-opus-5', 'claude-opus-5\r', 'claude\u0000opus-5']) {
      const captured = switchEvent.captureNativeHookPayload({ hook_event_name: 'PostModelSwitch', to_model: raw });
      assert.equal(Object.prototype.hasOwnProperty.call(captured, 'to_model'), false,
        `${JSON.stringify(raw)} must not be trimmed into a valid model`);
      assert.equal(switchEvent.capturedCaptureIssues(captured)[0].reason, 'control_chars');
    }
    // …and the canonical-event boundary applies the same rule to every model/source field.
    const base = {
      owner: claudeOwner, hook: 'PostModelSwitch', providerSource: null, fromModel: null,
      toModel: 'claude-opus-5', requestedModel: null, receivedAtMs: 1, observationRevision: null, evidenceId: 'e1',
    };
    assert.throws(() => switchEvent.validateModelSwitchEvent({ ...base, toModel: '\nclaude-opus-5' }),
      (error) => error.code === 'model_switch_event_invalid' && error.reason === 'toModel:control_chars');
    assert.throws(() => switchEvent.validateModelSwitchEvent({ ...base, providerSource: 'command\n' }),
      (error) => error.code === 'model_switch_event_invalid' && error.reason === 'providerSource:control_chars');
  });

  S.test('the semantic identity a replayed id must agree on ignores the per-delivery association', () => {
    const base = {
      owner: claudeOwner, hook: 'PostModelSwitch', providerSource: 'command', fromModel: 'claude-sonnet-5',
      toModel: 'claude-opus-5', requestedModel: null, receivedAtMs: 10, observationRevision: null, evidenceId: 'e1',
    };
    const replayed = { ...base, receivedAtMs: 99, observationRevision: 7, evidenceId: 'e1' };
    assert.equal(switchEvent.modelSwitchSemanticKey(base), switchEvent.modelSwitchSemanticKey(replayed));
    assert.notEqual(
      switchEvent.modelSwitchSemanticKey(base),
      switchEvent.modelSwitchSemanticKey({ ...base, toModel: 'claude-haiku-5' }),
    );
    assert.notEqual(
      switchEvent.modelSwitchSemanticKey(base),
      switchEvent.modelSwitchSemanticKey({ ...base, requestedModel: 'opus' }),
    );
    // The optional owner route keys participate in the identity, and null canonicalizes with omitted.
    assert.equal(
      switchEvent.modelSwitchSemanticKey({ ...base, owner: { ...claudeOwner, routeId: null, profileFingerprint: null, factsRevision: null } }),
      switchEvent.modelSwitchSemanticKey({ ...base, owner: { ...claudeOwner } }),
    );
    assert.notEqual(
      switchEvent.modelSwitchSemanticKey({ ...base, owner: { ...claudeOwner, routeId: 'route-a' } }),
      switchEvent.modelSwitchSemanticKey({ ...base, owner: { ...claudeOwner, routeId: 'route-b' } }),
    );
    assert.notEqual(
      switchEvent.modelSwitchSemanticKey({ ...base, owner: { ...claudeOwner } }),
      switchEvent.modelSwitchSemanticKey({ ...base, owner: { ...claudeOwner, routeId: 'route-a' } }),
    );
  });
});

// The native mTLS carrier adds a TRANSPORT and nothing else. It must never
// carry a model, an effort, or an auth credential — the lead's own model stays byte-identical and
// native auth stays CLI-owned — so this is a model-truth control, not just a settings-file check.
S.describe('native lead settings carry transport only', () => {
  const { mergeNativeLeadSettings, nativeLeadGeneratedEnv, NATIVE_LEAD_GENERATED_ENV_KEYS } =
    require('../../../lib/native-lead-settings');
  const { replaceClaudeSettingsArg } = require('../../../lib/native-lead-settings-argv');

  S.test('the generated record is exactly the four transport keys: no model, no effort, no token', () => {
    const generated = nativeLeadGeneratedEnv({
      attemptDir: '/private/attempt',
      endpoint: 'https://127.0.0.1:3460/native-lead/v1',
    });
    assert.deepEqual(Object.keys(generated), [...NATIVE_LEAD_GENERATED_ENV_KEYS]);
    for (const key of Object.keys(generated)) {
      assert.equal(/MODEL|EFFORT|TOKEN|API_KEY|OAUTH/i.test(key), false, key);
    }
    const merged = mergeNativeLeadSettings({ baseSettings: { env: {} }, generatedEnv: generated });
    assert.deepEqual(Object.keys(merged.env).sort(), [...NATIVE_LEAD_GENERATED_ENV_KEYS].sort(),
      'the settings file gains the transport keys and nothing else');
  });

  S.test('replacing --settings never adds, moves or removes a --model/--effort flag', () => {
    const args = ['--model', 'claude-opus-5', '--effort', 'high'];
    const replaced = replaceClaudeSettingsArg(args, { settingsPath: '/tmp/s.json' });
    assert.deepEqual(replaced.args,
      ['--model', 'claude-opus-5', '--effort', 'high', '--settings', '/tmp/s.json']);
    assert.deepEqual(args, ['--model', 'claude-opus-5', '--effort', 'high'], 'the caller argv is untouched');

    // A model flag that moved AFTER the settings option keeps its own value and position semantics.
    const movedModel = ['--settings', '{}', '--model', 'claude-sonnet-5'];
    assert.deepEqual(replaceClaudeSettingsArg(movedModel, { settingsPath: '/tmp/s.json' }).args,
      ['--settings', '/tmp/s.json', '--model', 'claude-sonnet-5']);

    // An equals-form settings operand survives the same rewrite without touching its neighbours.
    const equalsForm = ['--settings={"a":1}', '--effort', 'low'];
    assert.deepEqual(replaceClaudeSettingsArg(equalsForm, { settingsPath: '/tmp/s.json' }).args,
      ['--settings=/tmp/s.json', '--effort', 'low']);
  });
});
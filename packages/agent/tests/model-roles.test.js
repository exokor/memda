'use strict';

// Role wiring: RED tests proving three defects.

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');

const brainEvents = require('../lib/brain-events');
const { extractKnowledge } = require('../extraction/knowledge-extractor');
const { buildSessionModelCatalog } = require('../llm/model-catalog');

// The real brain module object, captured through the brain-events capabilities seam at load
// time: the shared fixture below requires brain.js, which installs its capabilities. Reaching
// it this way — rather than a literal `require('../brain')` — keeps this file unit-tier (see
// tests/usage.test.js and tools/classify-test-tier.js).
require('./helpers/temp-brain-db');
const realBrain = brainEvents.getBrainCapabilities();

// The resolver no longer invents a provider/tier default — a role must have a stored
// `model_defaults` row. The production callers under test read the real brain module with no
// injection seam, so these tests patch its three model readers to supply one, and restore them
// after. `rowFor` maps a role name to the wire model that role resolves to; every role not
// listed resolves to nothing (source 'unset').
function stubBrainRoleRows(rowFor) {
  const brain = realBrain;
  const orig = {
    getModelDefault: brain.getModelDefault,
    getModelRegistryEntry: brain.getModelRegistryEntry,
    getModelProvider: brain.getModelProvider,
  };
  const registryIdOf = (role) => (rowFor[role] ? `p1:${rowFor[role]}` : null);
  brain.getModelDefault = (t) => (registryIdOf(t) ? { task_type: t, model_registry_id: registryIdOf(t) } : null);
  brain.getModelRegistryEntry = (id) => {
    const role = Object.keys(rowFor).find((r) => registryIdOf(r) === id);
    return role ? { id, provider_id: 'p1', model_id: rowFor[role], enabled: 1 } : null;
  };
  brain.getModelProvider = (id) => (id === 'p1' ? { id: 'p1', type: 'anthropic', enabled: 1 } : null);
  return () => Object.assign(brain, orig);
}

describe('background role: stored default beats MEMDA_MODEL env', () => {
  let prevCaps;
  let hadCaps = false;
  let prevEnv;
  let hadEnv = false;
  let restoreRoleRows;

  before(() => {
    try { prevCaps = brainEvents.getBrainCapabilities(); hadCaps = true; } catch (_) { /* expected: no brain installed in a hermetic unit test */ }
    hadEnv = Object.prototype.hasOwnProperty.call(process.env, 'MEMDA_MODEL');
    prevEnv = process.env.MEMDA_MODEL;
    process.env.MEMDA_MODEL = 'claude-opus-5';
    const kv = { memda_provider: 'anthropic', memda_model: 'claude-haiku-4-5-20251001' };
    brainEvents.setBrainCapabilities({ getKv: (key) => kv[key] });
    // The stored default is now the `background` role ROW, not the kv `memda_model`.
    // The eval judge is the `judge` role row, so it is seeded here too.
    restoreRoleRows = stubBrainRoleRows({ background: 'claude-haiku-4-5-20251001', judge: 'claude-haiku-4-5-20251001' });
  });

  after(() => {
    brainEvents.setBrainCapabilities(hadCaps ? prevCaps : null);
    if (hadEnv) process.env.MEMDA_MODEL = prevEnv; else delete process.env.MEMDA_MODEL;
    restoreRoleRows();
  });

  test('extractKnowledge sends the stored role model, not MEMDA_MODEL', async () => {
    const calls = [];
    const client = {
      type: 'anthropic',
      chat: async (req) => { calls.push(req); return { content: '{"knowledge":[],"classifications":[]}' }; },
    };
    await extractKnowledge([{ id: 'm1', content: 'Alice works at Example Corp.' }], 'Owner', { client });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, 'claude-haiku-4-5-20251001');
  });
});

describe('session catalog groups by maker, not hosting type', () => {
  const providers = [
    { id: 'deepseek-default', name: 'DeepSeek', type: 'deepseek', enabled: 1 },
    { id: 'gw-fireworks', name: 'Fireworks (Portkey)', type: 'fireworks-ai', enabled: 1, base_url: 'https://gateway.example.test/v1' },
    { id: 'gw-bedrock', name: 'Bedrock (Portkey)', type: 'bedrock', enabled: 1, base_url: 'https://gateway.example.test/v1' },
    { id: 'anthropic-default', name: 'Anthropic', type: 'anthropic', enabled: 1 },
  ];
  const row = (provider_id, model_id, identity_id) => ({
    id: `${provider_id}:${model_id}`, provider_id, model_id, identity_id,
    enabled: 1, capabilities: ['chat', 'tools'],
  });
  const models = [
    row('deepseek-default', 'deepseek-v4-pro', 'deepseek/deepseek-v4-pro'),
    row('gw-fireworks', 'accounts/fireworks/models/deepseek-v4-pro', 'deepseek/deepseek-v4-pro'),
    row('gw-bedrock', 'us.anthropic.claude-sonnet-4-6-v1:0', 'anthropic/claude-sonnet-4-6'),
    row('anthropic-default', 'claude-sonnet-4-6', 'anthropic/claude-sonnet-4-6'),
    row('gw-fireworks', 'accounts/fireworks/models/llama-v3p3-70b-instruct', 'meta/llama-3.3-70b-instruct'),
  ];
  const catalog = () => buildSessionModelCatalog({ providers, models });

  test('a maker model lists its gateway route next to the native route', () => {
    const entry = catalog().models.find(m => m.id === 'deepseek|deepseek-v4-pro');
    assert.ok(entry, 'deepseek|deepseek-v4-pro entry exists');
    assert.equal(entry.routes.length, 2);
    assert.ok(entry.routes.some(r => r.provider_id === 'gw-fireworks'), 'gw-fireworks route present');
  });

  test('a Bedrock-hosted Claude row joins the anthropic entry', () => {
    const entry = catalog().models.find(m => m.id === 'anthropic|claude-sonnet-4-6');
    assert.ok(entry, 'anthropic|claude-sonnet-4-6 entry exists');
    assert.ok(entry.routes.some(r => r.provider_id === 'gw-bedrock'), 'gw-bedrock route present');
  });

  test('a maker outside the vendor allow-list (Llama) still appears', () => {
    const entry = catalog().models.find(m => m.routes.some(r => /llama-v3p3-70b-instruct/.test(r.model_id)));
    assert.ok(entry, 'an entry carries the Llama route');
  });
});

// ---------------------------------------------------------------------------
// The role primitive.
// ---------------------------------------------------------------------------
const roles = require('../llm/model-roles');

function fakeBrain({ kv = {}, defaults = {}, registry = {}, providers = {}, usage = [], providerKeyRows = null } = {}) {
  const b = {
    ledger: usage,
    getKv: (k) => kv[k],
    getModelDefault: (t) => (defaults[t] ? { task_type: t, model_registry_id: defaults[t] } : null),
    getModelRegistryEntry: (id) => registry[id] || null,
    getModelProvider: (id) => providers[id] || null,
    recordModelUsage: (row) => { usage.push(row); },
  };
  if (providerKeyRows) b.getModelProviderWithKey = (id) => providerKeyRows[id] || null;
  return b;
}
const R1 = { id: 'p1:m1', provider_id: 'p1', model_id: 'm1', enabled: 1 };
const R2 = { id: 'p1:m2', provider_id: 'p1', model_id: 'm2', enabled: 1 };
const P1 = { id: 'p1', type: 'anthropic', enabled: 1 };
const KV = { memda_provider: 'anthropic', memda_model: 'kv-model' };

describe('resolveRoleModel table', () => {
  let hadEnv; let prevEnv;
  before(() => { hadEnv = 'MEMDA_MODEL' in process.env; prevEnv = process.env.MEMDA_MODEL; process.env.MEMDA_MODEL = 'x'; });
  after(() => { if (hadEnv) process.env.MEMDA_MODEL = prevEnv; else delete process.env.MEMDA_MODEL; });

  const base = { kv: KV, registry: { 'p1:m1': R1, 'p1:m2': R2 }, providers: { p1: P1 } };
  const cases = [
    ['explicit', base, { role: 'chat', model: 'wire-x' }, { source: 'explicit', model: 'wire-x', stale: false }],
    ['explicit colon-form registry id', base, { task: 'session-title', model: 'p1:m1' }, { source: 'explicit', model: 'p1:m1', registryId: 'p1:m1', providerId: 'p1', providerType: 'anthropic' }],
    ['task row', { ...base, defaults: { 'session-title': 'p1:m1' } }, { task: 'session-title' }, { source: 'task', model: 'm1', registryId: 'p1:m1', providerId: 'p1', providerType: 'anthropic' }],
    ['role row (background)', { ...base, defaults: { background: 'p1:m2' } }, { task: 'session-title' }, { source: 'role', model: 'm2', role: 'background' }],
    ['role row (coding)', { ...base, defaults: { coding: 'p1:m2' } }, { role: 'coding' }, { source: 'role', model: 'm2', role: 'coding' }],
    ['chat with no row is unset (no provider/tier default)', base, { role: 'chat' }, { source: 'unset', model: null, providerType: null }],
    ['coding with no row is unset', base, { role: 'coding' }, { source: 'unset', model: null }],
    ['background with no row is unset (no fast-tier default)', base, { role: 'background' }, { source: 'unset', model: null }],
    ['background balanced tier is still unset with no row', base, { role: 'background', tier: 'balanced' }, { source: 'unset', model: null }],
    ['the kv provider type never invents an unset role model', { ...base, kv: { memda_provider: 'openai' } }, { role: 'background' }, { source: 'unset', model: null, providerType: null }],
    ['task row naming a missing registry row falls to the role row, stale', { ...base, defaults: { 'session-title': 'gone:gone', background: 'p1:m2' } }, { task: 'session-title' }, { source: 'role', model: 'm2', stale: true }],
    ['role row naming a disabled provider is unset, stale', { ...base, providers: { p1: { ...P1, enabled: 0 } }, defaults: { background: 'p1:m2' } }, { task: 'session-title' }, { source: 'unset', model: null, stale: true }],
    ['disabled registry row is unset, stale', { ...base, registry: { 'p1:m1': { ...R1, enabled: 0 } }, defaults: { coding: 'p1:m1' } }, { role: 'coding' }, { source: 'unset', model: null, stale: true }],
    ['unknown task resolves as background and is unset', base, { task: 'no-such-task-xyz' }, { role: 'background', source: 'unset', model: null }],
    ['a throwing brain is unset, never an error', { kv: KV, defaults: {} }, { role: 'chat' }, { source: 'unset', model: null }],
  ];
  for (const [name, brainSpec, req, expected] of cases) {
    test(name, () => {
      const warn = console.warn; console.warn = () => {};
      try {
        const got = roles.resolveRoleModel(fakeBrain(brainSpec), req);
        for (const [k, v] of Object.entries(expected)) assert.equal(got[k], v, k);
      } finally { console.warn = warn; }
    });
  }

  test('a throwing brain method is treated as unset, never an error', () => {
    const b = { getKv: () => { throw new Error('boom'); }, getModelDefault: () => { throw new Error('boom'); } };
    const got = roles.resolveRoleModel(b, { role: 'background' });
    assert.equal(got.source, 'unset');
    assert.equal(got.model, null);
  });

  test('resolveRoleModel never reads process.env, and the env var changes nothing', () => {
    assert.doesNotMatch(roles.resolveRoleModel.toString(), /process\.env/);
    // No chat row → unset; MEMDA_MODEL (set in before()) is never consulted.
    assert.equal(roles.resolveRoleModel(fakeBrain(base), { role: 'chat' }).source, 'unset');
    assert.equal(roles.resolveRoleModel(fakeBrain(base), { role: 'chat' }).model, null);
  });

  test('public surface is exactly these names; unknown task warns once', () => {
    assert.deepEqual(Object.keys(roles).sort(), ['MAX_COMPLETION_TOKENS', 'ROLES', 'RoleModelError', 'TASK_ROLE', 'completeForRole', 'recordRoleUsage', 'resolveRoleModel', 'roleForTask']);
    const warns = []; const warn = console.warn; console.warn = (m) => warns.push(m);
    try { roles.roleForTask('warn-once-task'); roles.roleForTask('warn-once-task'); } finally { console.warn = warn; }
    assert.equal(warns.length, 1);
  });

  test('the lead-cost routing tasks are registered (watcher, grader)', () => {
    // Both are pinned explicitly by their caller (the worker's own route:model / the
    // helper_rules.grader_model kv pin), so the role is never consulted -- but an unregistered
    // task logs the unknown-task warning on every tick, which is the defect this guards.
    const warns = []; const warn = console.warn; console.warn = (m) => warns.push(m);
    try {
      assert.equal(roles.TASK_ROLE['lead-wait-watch'], 'background');
      assert.equal(roles.TASK_ROLE['explore-handoff-grade'], 'background');
      assert.equal(roles.roleForTask('lead-wait-watch'), 'background');
      assert.equal(roles.roleForTask('explore-handoff-grade'), 'background');
    } finally { console.warn = warn; }
    assert.deepEqual(warns, [], 'a registered task never warns');
  });
});

describe('completeForRole builds the client from the resolved row', () => {
  const clientModule = require('../llm/client');
  let origCreate; let origDefault; let origBrainWrite;
  const sink = [];
  const created = [];
  before(() => {
    origCreate = clientModule.createClient; origDefault = clientModule.getDefaultClient;
    const bw = require('../loops/brain-write');
    origBrainWrite = bw.brainWrite;
    bw.brainWrite = async (method, row) => { if (method === 'recordModelUsage') sink.push(row); };
  });
  after(() => {
    clientModule.createClient = origCreate; clientModule.getDefaultClient = origDefault;
    require('../loops/brain-write').brainWrite = origBrainWrite;
  });

  const providerRow = { id: 'p1', type: 'anthropic', enabled: 1, base_url: 'http://127.0.0.1:1', api_key_encrypted: 'k' };
  const mk = () => fakeBrain({
    kv: KV, registry: { 'p1:m1': R1 }, providers: { p1: P1 }, defaults: { background: 'p1:m1' }, providerKeyRows: { p1: providerRow },
  });

  test('the role row serves through its own provider row', async () => {
    created.length = 0; sink.length = 0;
    clientModule.createClient = (type, cfg) => { created.push({ type, cfg }); return { chat: async (r) => ({ content: 'row-ok', model: r.model, usage: { input_tokens: 1, output_tokens: 1 } }) }; };
    clientModule.getDefaultClient = () => { throw new Error('default chain must not be used'); };
    const b = mk();
    const out = await roles.completeForRole({ brain: b, task: 'session-title', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(out.content, 'row-ok');
    assert.equal(created.length, 1);
    assert.equal(created[0].type, 'anthropic');
    assert.equal(created[0].cfg.apiKey, 'k');
    assert.equal(out.model, 'm1');
    assert.equal(out.providerId, 'p1');
    assert.equal(sink.length, 1);
    assert.equal(sink[0].feature, 'session-title');
    assert.equal(sink[0].metadata.role, 'background');
    assert.equal(sink[0].metadata.pinSource, 'role');
    assert.equal(sink[0].metadata.fallbackFrom, null);
  });

  test('when the row client throws, the default client serves and the ledger records fallbackFrom', async () => {
    sink.length = 0;
    const seen = [];
    clientModule.createClient = () => ({ chat: async () => { throw new Error('row provider down'); } });
    clientModule.getDefaultClient = () => ({ chat: async (r) => { seen.push(r.model); return { content: 'default-ok', model: r.model, usage: { input_tokens: 1, output_tokens: 1 } }; } });
    const b = mk();
    const out = await roles.completeForRole({ brain: b, task: 'session-title', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(out.content, 'default-ok');
    assert.deepEqual(seen, ['m1']);
    assert.equal(out.fallbackFrom, 'p1');
    assert.equal(sink[0].metadata.fallbackFrom, 'p1');
  });

  // The pinned-row failure carries its OWN error to the caller and the ledger. Before this, the
  // pinned row's error was discarded, so when the fallback ALSO failed the caller saw only the
  // fallback's error (401 …) and the pinned route's real cause ("claude CLI not found") was lost.
  test('a pinned-row failure + a fallback failure surfaces the pinned row\'s real error', async () => {
    sink.length = 0;
    const pinned = Object.assign(new Error('claude CLI not found. Set CLAUDE_BIN to the absolute path.'), { code: 'ENOENT' });
    clientModule.createClient = () => ({ chat: async () => { throw pinned; } });
    const fallback = Object.assign(new Error('anthropic-default 401 Could not resolve authentication'), { status: 401 });
    clientModule.getDefaultClient = () => ({ chat: async () => { throw fallback; } });
    await assert.rejects(
      roles.completeForRole({ brain: mk(), task: 'session-title', messages: [{ role: 'user', content: 'hi' }] }),
      (e) => {
        assert.equal(e, fallback, 'the thrown object is the fallback error itself (not rewrapped)');
        assert.equal(e.message, 'anthropic-default 401 Could not resolve authentication', 'its own message is unchanged');
        assert.equal(e.rowFailedFrom, 'p1');
        assert.equal(e.rowError.code, 'ENOENT');
        assert.match(e.rowError.message, /claude CLI not found/);
        return true;
      },
    );
    // No failure row is written to the model_usage_ledger on this path (only refusal/success rows exist).
    assert.equal(sink.length, 0);
  });

  test('a non-object fallback throw is wrapped in an Error that still carries the pinned row error', async () => {
    sink.length = 0;
    clientModule.createClient = () => ({ chat: async () => { throw new Error('pinned row down'); } });
    clientModule.getDefaultClient = () => ({ chat: async () => { throw 'boom-string'; } });
    await assert.rejects(
      roles.completeForRole({ brain: mk(), task: 'session-title', messages: [{ role: 'user', content: 'hi' }] }),
      (e) => e instanceof Error && /boom-string/.test(e.message) && e.rowFailedFrom === 'p1' && /pinned row down/.test(e.rowError.message),
    );
  });

  test('a pinned-row failure with a successful fallback records rowError + rowFailedFrom in the ledger metadata', async () => {
    sink.length = 0;
    const pinned = Object.assign(new Error('claude CLI not found'), { code: 'ENOENT' });
    clientModule.createClient = () => ({ chat: async () => { throw pinned; } });
    clientModule.getDefaultClient = () => ({ chat: async (r) => ({ content: 'default-ok', model: r.model, usage: { input_tokens: 1, output_tokens: 1 } }) });
    const out = await roles.completeForRole({ brain: mk(), task: 'session-title', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(out.content, 'default-ok');
    assert.equal(out.fallbackFrom, 'p1', 'fallbackFrom is unchanged');
    assert.equal(out.rowError.code, 'ENOENT');
    assert.equal(sink.length, 1);
    assert.equal(sink[0].metadata.fallbackFrom, 'p1');
    assert.equal(sink[0].metadata.rowFailedFrom, 'p1');
    assert.match(sink[0].metadata.rowError.message, /claude CLI not found/);
    assert.equal(sink[0].metadata.rowError.code, 'ENOENT');
  });

  test('a served pinned row carries no rowError/rowFailedFrom anywhere (regression guard)', async () => {
    sink.length = 0;
    clientModule.createClient = () => ({ chat: async (r) => ({ content: 'row-ok', model: r.model, usage: { input_tokens: 1, output_tokens: 1 } }) });
    clientModule.getDefaultClient = () => { throw new Error('default chain must not be used'); };
    const out = await roles.completeForRole({ brain: mk(), task: 'session-title', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(out.rowError, null);
    assert.equal(sink.length, 1);
    assert.equal(sink[0].metadata.rowError, null);
    assert.equal(sink[0].metadata.rowFailedFrom, null);
    assert.equal(sink[0].metadata.fallbackFrom, null);
  });

  test('the ledger row carries the caller\'s sessionId; a caller that passes none stays null', async () => {
    sink.length = 0;
    clientModule.createClient = () => ({ chat: async (r) => ({ content: 'row-ok', model: r.model, usage: { input_tokens: 1, output_tokens: 1 } }) });
    clientModule.getDefaultClient = () => { throw new Error('default chain must not be used'); };

    // Sends the watched worker's ctm_session_id on a `lead-wait-watch` tick; the report reads the
    // cell's watcher spend back out of exactly these rows.
    await roles.completeForRole({ brain: mk(), task: 'lead-wait-watch', sessionId: 'w-1', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(sink.length, 1);
    assert.equal(sink[0].sessionId, 'w-1');
    assert.equal(sink[0].feature, 'lead-wait-watch');

    // Every other caller keeps today's NULL.
    sink.length = 0;
    await roles.completeForRole({ brain: mk(), task: 'session-title', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(sink.length, 1);
    assert.equal(sink[0].sessionId, null);
  });

  test('an unresolvable colon-form pin throws model_not_found; an explicit pin has no chain', async () => {
    const b = mk();
    await assert.rejects(roles.completeForRole({ brain: b, task: 'session-title', model: 'nope:x', messages: [{ role: 'user', content: 'hi' }] }), (e) => e.code === 'model_not_found' && e.model === 'nope:x');
    clientModule.createClient = () => ({ chat: async () => { throw new Error('pinned down'); } });
    clientModule.getDefaultClient = () => { throw new Error('default chain must not be used'); };
    await assert.rejects(roles.completeForRole({ brain: b, task: 'session-title', model: 'p1:m1', messages: [{ role: 'user', content: 'hi' }] }), (e) => e.explicitRegistryPin === true);
  });

  // An opt-in `recordAbort`, so a call that hits the caller's budget leaves a
  // `model_usage_ledger` row instead of being visible only in logs. The test seam is the `client`
  // option (its `chat` rejects), so no provider and no port is touched.
  const abortError = () => Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });

  test('recordAbort: an aborted call writes exactly ONE status=aborted row and rethrows the original error', async () => {
    sink.length = 0;
    const err = abortError();
    const client = { type: 'anthropic', chat: async () => { throw err; } };
    await assert.rejects(
      roles.completeForRole({ brain: mk(), task: 'session-title', messages: [{ role: 'user', content: 'hi' }], client, recordAbort: true }),
      (e) => {
        assert.equal(e, err, 'the original error object is rethrown unchanged');
        return true;
      },
    );
    assert.equal(sink.length, 1, 'exactly one ledger row');
    assert.equal(sink[0].status, 'aborted');
    assert.equal(sink[0].errorType, 'ABORTED');
    assert.equal(sink[0].usage, null);
    assert.equal(Number.isFinite(sink[0].latencyMs) && sink[0].latencyMs >= 0, true);
    assert.equal(sink[0].feature, 'session-title');
    assert.equal(sink[0].providerType, 'anthropic');
    assert.equal(sink[0].providerId, 'p1');
    assert.equal(sink[0].modelId, 'm1');
    assert.equal(sink[0].metadata.role, 'background');
    assert.equal(sink[0].metadata.taskType, 'session-title');
    assert.equal(sink[0].metadata.pinSource, 'role');
  });

  test('recordAbort: a caller-signal abort (ABORT_ERR) is recorded as aborted too', async () => {
    sink.length = 0;
    const control = new AbortController();
    const err = Object.assign(new Error('cancelled'), { code: 'ABORT_ERR' });
    const client = { type: 'anthropic', chat: async () => { control.abort(); throw err; } };
    await assert.rejects(
      roles.completeForRole({ brain: mk(), task: 'session-title', messages: [{ role: 'user', content: 'hi' }], client, signal: control.signal, recordAbort: true }),
      (e) => e === err,
    );
    assert.equal(sink.length, 1);
    assert.equal(sink[0].status, 'aborted');
    assert.equal(sink[0].errorType, 'ABORTED');
  });

  test('without recordAbort an aborted call writes NO row (the default is byte-for-byte unchanged)', async () => {
    sink.length = 0;
    const client = { type: 'anthropic', chat: async () => { throw abortError(); } };
    await assert.rejects(
      roles.completeForRole({ brain: mk(), task: 'session-title', messages: [{ role: 'user', content: 'hi' }], client }),
      (e) => e.name === 'AbortError',
    );
    assert.equal(sink.length, 0, 'no opt-in, no row');
  });

  test('recordAbort: a NON-abort error still writes no row', async () => {
    sink.length = 0;
    const client = { type: 'anthropic', chat: async () => { throw new Error('provider down'); } };
    await assert.rejects(
      roles.completeForRole({ brain: mk(), task: 'session-title', messages: [{ role: 'user', content: 'hi' }], client, recordAbort: true }),
      (e) => e.message === 'provider down',
    );
    assert.equal(sink.length, 0, 'only an abort writes the aborted row');
  });
});

// Every unattended Memda completion goes through completeForRole; the
// request model is the role default, never MEMDA_MODEL or a literal.
describe('converted unattended sites use the role default', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const clientModule = require('../llm/client');
  const HAIKU = 'claude-haiku-4-5-20251001';
  let prevCaps; let hadCaps = false; let hadEnv; let prevEnv; let origDefault; let tmpDir; let restoreRoleRows;

  before(() => {
    try { prevCaps = brainEvents.getBrainCapabilities(); hadCaps = true; } catch (_) { /* expected: no brain installed in a hermetic unit test */ }
    hadEnv = Object.prototype.hasOwnProperty.call(process.env, 'MEMDA_MODEL');
    prevEnv = process.env.MEMDA_MODEL;
    process.env.MEMDA_MODEL = 'claude-opus-5';
    const kv = { memda_provider: 'anthropic', memda_model: HAIKU };
    brainEvents.setBrainCapabilities({ getKv: (key) => kv[key] });
    // The role default now comes from a stored `model_defaults` row, not the kv
    // fallback — both roles these callers use resolve to HAIKU through their own row.
    restoreRoleRows = stubBrainRoleRows({ chat: HAIKU, background: HAIKU, judge: HAIKU });
    origDefault = clientModule.getDefaultClient;
    tmpDir = path.join(os.tmpdir(), `memda-model-roles-${process.pid}-${Date.now()}`);
    fs.mkdirSync(tmpDir, { recursive: true });
  });

  after(() => {
    brainEvents.setBrainCapabilities(hadCaps ? prevCaps : null);
    if (hadEnv) process.env.MEMDA_MODEL = prevEnv; else delete process.env.MEMDA_MODEL;
    clientModule.getDefaultClient = origDefault;
    restoreRoleRows();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const recorder = (reply) => {
    const calls = [];
    return { calls, type: 'anthropic', chat: async (req) => { calls.push(req); return { content: reply }; } };
  };

  test('runBootCheck', async () => {
    const { runBootCheck } = require('../loops/boot');
    const f = path.join(tmpDir, 'BOOT.md');
    fs.writeFileSync(f, '# On every boot\n- Verify the calendar sync ran in the last hour\n');
    const client = recorder('BOOT_OK');
    const out = await runBootCheck({ bootPath: f, client });
    assert.equal(out.status, 'ran');
    assert.equal(client.calls[0].model, HAIKU);
  });

  test('daily summary generator', async () => {
    const { createDailySummaryGenerateFn } = require('../memory/daily-summary-generator');
    const client = recorder('Fixed the parser race.');
    const out = await createDailySummaryGenerateFn({ client })([{
      id: 'j1', memory_type: 'coding_journal', subject: 's', content: '# Journal\nFixed the parser race.',
      metadata: JSON.stringify({ repoKey: '/repo' }), timestamp: '2026-07-16T10:00:00.000Z',
    }]);
    assert.equal(out.generated, true);
    assert.equal(client.calls[0].model, HAIKU);
    assert.equal(out.model, HAIKU);
  });

  test('dictation refine: model and messages reach the client', async () => {
    const client = recorder('Hello, world.');
    clientModule.getDefaultClient = () => client;
    const { refine } = require('../lib/dictation-refine');
    const out = await refine('hello world', 'en-US');
    assert.equal(out.refined, 'Hello, world.');
    assert.equal(client.calls[0].model, HAIKU);
    assert.ok(Array.isArray(client.calls[0].messages));
    assert.equal(client.calls[0].messages[0].role, 'user');
    assert.match(client.calls[0].messages[0].content, /hello world/);
    assert.equal(typeof client.calls[0].system, 'string');
  });

  test('eval judge (llmJudge default path)', async (t) => {
    // packages/agent/eval/** is personal by a routing rule: the one eval case in this core test is
    // skipped when the module is absent rather than taking the whole file down.
    let llmJudge = null;
    try { ({ llmJudge } = require('../eval/evaluator')); } // export: optional (eval is personal)
    catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
    if (!llmJudge) { t.skip('eval module not in this tree'); return; }
    const client = recorder('{"a_score":5,"b_score":6,"reasoning":"ok"}');
    clientModule.getDefaultClient = () => client;
    const out = await llmJudge('p', 'a', 'b', 'general');
    assert.equal(out.shadowScore, 0.6);
    assert.equal(client.calls[0].model, HAIKU);
  });
});

describe('completeForRole puts the resolved role in the usage context', () => {
  const clientModule = require('../llm/client');
  const { getUsageContext } = require('../llm/usage-accounting');
  let origCreate; let origBrainWrite;
  before(() => {
    origCreate = clientModule.createClient;
    const bw = require('../loops/brain-write');
    origBrainWrite = bw.brainWrite;
    bw.brainWrite = async () => {};
  });
  after(() => {
    clientModule.createClient = origCreate;
    require('../loops/brain-write').brainWrite = origBrainWrite;
  });

  test('the client call runs inside a context whose role is the resolved role', async () => {
    let seen;
    clientModule.createClient = () => ({ chat: async (r) => { seen = getUsageContext(); return { content: 'ok', model: r.model, usage: { input_tokens: 1, output_tokens: 1 } }; } });
    const providerRow = { id: 'p1', type: 'anthropic', enabled: 1, base_url: 'http://127.0.0.1:1', api_key_encrypted: 'k' };
    const b = fakeBrain({ kv: KV, registry: { 'p1:m1': R1 }, providers: { p1: P1 }, defaults: { background: 'p1:m1' }, providerKeyRows: { p1: providerRow } });
    await roles.completeForRole({ brain: b, task: 'session-title', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(seen.role, 'background');
    assert.equal(seen.feature, 'session-title');
  });
});

// The regression proof: a raw better-sqlite3 handle is a WRONG `brain` — it must fail with
// ROLE_BRAIN_INVALID, not be read as "no model configured" (the silent `refused|ROLE_UNSET` fault
// that hid the pair-store failure for six days). A `null`/`undefined` brain keeps today's meaning.
describe('a wrong brain argument is refused, never read as unset', () => {
  const Database = require('better-sqlite3');
  const clientModule = require('../llm/client');
  const bw = require('../loops/brain-write');
  let sink; let origBrainWrite; let origCreate;
  before(() => {
    sink = [];
    origBrainWrite = bw.brainWrite;
    bw.brainWrite = async (method, row) => { if (method === 'recordModelUsage') sink.push(row); };
    origCreate = clientModule.createClient;
    clientModule.createClient = () => { throw new Error('no client may be built for a wrong brain'); };
  });
  after(() => {
    bw.brainWrite = origBrainWrite;
    clientModule.createClient = origCreate;
  });

  test('completeForRole({brain: rawHandle}) rejects ROLE_BRAIN_INVALID and writes no ledger row', async () => {
    const raw = new Database(':memory:');
    try {
      sink.length = 0;
      await assert.rejects(
        roles.completeForRole({ brain: raw, task: 'writing-pairs-build', messages: [{ role: 'user', content: 'hi' }] }),
        (e) => e instanceof roles.RoleModelError && e.code === 'ROLE_BRAIN_INVALID',
      );
      assert.equal(sink.length, 0, 'a wrong brain writes no ledger row (the refusal has no code path to _writeLedger)');
    } finally { raw.close(); }
  });

  test('resolveRoleModel(rawHandle, …) throws ROLE_BRAIN_INVALID', () => {
    const raw = new Database(':memory:');
    try {
      assert.throws(
        () => roles.resolveRoleModel(raw, { task: 'writing-pairs-build' }),
        (e) => e instanceof roles.RoleModelError && e.code === 'ROLE_BRAIN_INVALID',
      );
    } finally { raw.close(); }
  });

  test('a present object implementing at least one reader is accepted (a brain module is valid)', () => {
    // The brain MODULE the seams pass implements all four readers; one reader is enough. A minimal
    // double stands in so this test never reaches the live brain's own readers.
    const mod = { getModelDefault: () => null };
    assert.equal(roles.resolveRoleModel(mod, { task: 'writing-pairs-build' }).role, 'background');
  });

  test('null / undefined brain keeps today\'s meaning: unset, not an error', async () => {
    for (const absent of [null, undefined]) {
      const got = roles.resolveRoleModel(absent, { role: 'chat' });
      assert.equal(got.source, 'unset', 'an absent brain is still unset');
      assert.equal(got.model, null);
      sink.length = 0;
      await assert.rejects(
        roles.completeForRole({ brain: absent, task: 'knowledge-extraction', messages: [{ role: 'user', content: 'hi' }] }),
        (e) => e instanceof roles.RoleModelError && e.code === 'ROLE_UNSET',
        'an absent brain still refuses with ROLE_UNSET, never ROLE_BRAIN_INVALID',
      );
      assert.equal(sink.length, 1, 'the unset refusal still records exactly one ledger row');
    }
  });
});

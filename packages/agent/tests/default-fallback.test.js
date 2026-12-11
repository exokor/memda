'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  makeResilientClient,
  buildDefaultProviderChain,
  isCliBinaryAvailable,
  _internals,
} = require('../llm/default-fallback');
const { chatLinkVerdict, LINK_REASONS } = require('../llm/chat-link-eligibility');

// ---- fakes ---------------------------------------------------------------

const NET = () => new Error('fetch failed'); // → classify 'network' (transient + fallthrough)
const AUTH = () => new Error('invalid api key'); // → 'auth_error' (fallthrough, no retry)
const QUOTA = () => { const e = new Error('402 Insufficient Balance'); e.status = 402; return e; }; // → 'quota_exceeded' (fallthrough, no retry)
const MODEL_UNAVAILABLE = () => { const e = new Error('400 invalid_request_error: The gpt-5.3-codex mode is not available for this account'); e.status = 400; return e; };
const REAL = () => new Error('garbled response explosion'); // → 'provider_error' (surface, no fallthrough)
const ABORT = () => { const e = new Error('Aborted'); e.name = 'AbortError'; return e; }; // cancellation

// behavior: { chat: [step...], stream: [step...] } where step = {throw} | {ok} | {throwBefore} | {chunks,throwAfter}
function fakeClient(type, behavior = {}, { tools } = {}) {
  const c = {
    type,
    capabilities: { tools: tools === false ? false : true },
    chatCalls: 0,
    streamCalls: 0,
  };
  c.chat = async () => {
    const n = c.chatCalls++;
    const steps = behavior.chat || [];
    const step = steps[Math.min(n, steps.length - 1)] || { ok: { reply: `${type}-ok` } };
    if (step.throw) throw step.throw();
    return step.ok || { reply: `${type}-ok` };
  };
  c.chatStream = async function* () {
    const n = c.streamCalls++;
    const steps = behavior.stream || [];
    const step = steps[Math.min(n, steps.length - 1)] || { chunks: [{ text: type }] };
    if (step.throwBefore) throw step.throwBefore();
    for (const ch of step.chunks || [{ text: type }]) yield ch;
    if (step.throwAfter) throw step.throwAfter();
  };
  return c;
}

function cand(id, type, client) { return { id, type, label: id, client }; }
const NO_SLEEP = async () => {};

function fakeHealth() {
  const calls = [];
  return { calls, trackCall: (id, ok) => calls.push({ id, ok }) };
}

// ---- (chatLinkVerdict at chain build) helpers ------------------------

// buildDefaultProviderChain now consults chatLinkVerdict for every non-CLI,
// non-primary stored link. These older fixtures never modelled the registry, so
// this wrapper answers each lookup with an explicit 'declared' chat row — the same
// "this link can serve chat" fact the old code assumed — keeping their exact chains.
// And friends build their own brain (stubBrain) with a real registry map.
function declaredChatBrain(brain = {}) {
  return Object.assign(brain, {
    getModelRegistryEntry: () => ({ enabled: 1, capabilities: ['chat', 'tools'], capabilities_source: 'declared' }),
    getDb: () => ({ prepare: () => ({ get: () => undefined }) }),
  });
}

// A stub brain for the chain build: getModelProviderWithKey(id) resolves the stored
// provider rows; getModelRegistryEntry(key) reads a Map keyed `${providerId}:${modelId}`;
// getDb().prepare(...).get(type, model, id) answers from a Set of served links
// ("type|model|providerId"). No real DB, no network.
function stubBrain({ providers = [], registry = {}, served = [], onRegistryLookup } = {}) {
  const providerById = new Map(providers.map((p) => [p.id, p]));
  const registryByKey = registry instanceof Map ? registry : new Map(Object.entries(registry));
  const servedSet = new Set(served);
  return {
    getModelProviderWithKey: (id) => providerById.get(id) || null,
    getModelRegistryEntry: (key) => {
      if (onRegistryLookup) onRegistryLookup(key);
      return registryByKey.get(key) || null;
    },
    getDb: () => ({
      prepare: () => ({ get: (type, model, id) => (servedSet.has(`${type}|${model}|${id}`) ? { ok: 1 } : undefined) }),
    }),
  };
}

// A provider row that passes the row gate (enabled, keyed) so the route reaches the
// predicate: the meta-test's invariant depends on this (see below).
function keyedRow(id, type) {
  return { id, type, enabled: 1, auth_method: 'api_key', api_key_encrypted: 'unit-key' };
}

// Deterministic PRNG (no Math.random).
function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- makeResilientClient -------------------------------------------------

test('single healthy candidate returns its result, no fallback', async () => {
  const a = fakeClient('deepseek', { chat: [{ ok: { reply: 'hi' } }] });
  let fellBack = false;
  const client = makeResilientClient([cand('deepseek-default', 'deepseek', a)], {
    sleep: NO_SLEEP, onFallback: () => { fellBack = true; },
  });
  const res = await client.chat({ message: 'x' });
  assert.equal(res.reply, 'hi');
  assert.equal(a.chatCalls, 1);
  assert.equal(fellBack, false);
});

test('primary network failure retries then falls through to the next provider', async () => {
  const a = fakeClient('deepseek', { chat: [{ throw: NET }] }); // always network-fails
  const b = fakeClient('claude-cli', { chat: [{ ok: { reply: 'from-cli' } }] });
  const health = fakeHealth();
  let fb = null;
  const client = makeResilientClient([cand('deepseek-default', 'deepseek', a), cand('claude-cli', 'claude-cli', b)], {
    sleep: NO_SLEEP, maxRetries: 2, health, onFallback: (e) => { fb = e; },
  });
  const res = await client.chat({ message: 'x' });
  assert.equal(res.reply, 'from-cli');
  assert.equal(a.chatCalls, 3, 'primary tried once + 2 retries');
  assert.equal(b.chatCalls, 1);
  assert.ok(fb && fb.from.id === 'deepseek-default' && fb.to.id === 'claude-cli');
  // health saw 3 failures for primary, 1 success for the fallback
  assert.equal(health.calls.filter((c) => c.id === 'deepseek-default' && !c.ok).length, 3);
  assert.ok(health.calls.some((c) => c.id === 'claude-cli' && c.ok));
});

test('transient failure that recovers on retry does NOT fall back', async () => {
  const a = fakeClient('deepseek', { chat: [{ throw: NET }, { ok: { reply: 'recovered' } }] });
  const b = fakeClient('claude-cli', {});
  let fellBack = false;
  const client = makeResilientClient([cand('deepseek-default', 'deepseek', a), cand('claude-cli', 'claude-cli', b)], {
    sleep: NO_SLEEP, onFallback: () => { fellBack = true; },
  });
  const res = await client.chat({ message: 'x' });
  assert.equal(res.reply, 'recovered');
  assert.equal(a.chatCalls, 2);
  assert.equal(b.chatCalls, 0);
  assert.equal(fellBack, false);
});

test('auth_error falls through WITHOUT retrying the same provider', async () => {
  const a = fakeClient('deepseek', { chat: [{ throw: AUTH }] });
  const b = fakeClient('claude-cli', { chat: [{ ok: { reply: 'cli' } }] });
  const client = makeResilientClient([cand('deepseek-default', 'deepseek', a), cand('claude-cli', 'claude-cli', b)], {
    sleep: NO_SLEEP, maxRetries: 2,
  });
  const res = await client.chat({ message: 'x' });
  assert.equal(res.reply, 'cli');
  assert.equal(a.chatCalls, 1, 'auth error is not retried');
  assert.equal(b.chatCalls, 1);
});

test('quota_exceeded (depleted balance) falls through WITHOUT retrying the same provider', async () => {
  const a = fakeClient('deepseek', { chat: [{ throw: QUOTA }] });
  const b = fakeClient('ollama', { chat: [{ ok: { reply: 'local' } }] });
  const client = makeResilientClient([cand('deepseek-default', 'deepseek', a), cand('ollama-local', 'ollama', b)], {
    sleep: NO_SLEEP, maxRetries: 2,
  });
  const res = await client.chat({ message: 'x' });
  assert.equal(res.reply, 'local');
  assert.equal(a.chatCalls, 1, 'a depleted account is not retried');
  assert.equal(b.chatCalls, 1);
});

test('model_unavailable falls through WITHOUT retrying the same provider', async () => {
  const a = fakeClient('codex-cli', { chat: [{ throw: MODEL_UNAVAILABLE }] });
  const b = fakeClient('deepseek', { chat: [{ ok: { reply: 'secondary' } }] });
  const client = makeResilientClient([cand('codex-cli', 'codex-cli', a), cand('deepseek-default', 'deepseek', b)], {
    sleep: NO_SLEEP,
    maxRetries: 2,
  });
  const res = await client.chat({ message: 'x' });
  assert.equal(res.reply, 'secondary');
  assert.equal(a.chatCalls, 1, 'an unavailable selected model is not retried');
  assert.equal(b.chatCalls, 1);
});

test('a genuine request error is surfaced, not masked by trying another provider', async () => {
  const a = fakeClient('deepseek', { chat: [{ throw: REAL }] });
  const b = fakeClient('claude-cli', { chat: [{ ok: { reply: 'should-not-run' } }] });
  const client = makeResilientClient([cand('deepseek-default', 'deepseek', a), cand('claude-cli', 'claude-cli', b)], {
    sleep: NO_SLEEP,
  });
  await assert.rejects(() => client.chat({ message: 'x' }), /garbled response explosion/);
  assert.equal(b.chatCalls, 0, 'must not fall through on a real request error');
});

test('all candidates fail → onExhausted fires and the error propagates', async () => {
  const a = fakeClient('deepseek', { chat: [{ throw: NET }] });
  const b = fakeClient('claude-cli', { chat: [{ throw: NET }] });
  let exhausted = false;
  const client = makeResilientClient([cand('deepseek-default', 'deepseek', a), cand('claude-cli', 'claude-cli', b)], {
    sleep: NO_SLEEP, maxRetries: 1, onExhausted: () => { exhausted = true; },
  });
  await assert.rejects(() => client.chat({ message: 'x' }), /fetch failed/);
  assert.equal(exhausted, true);
});

test('a cancelled request (AbortError) propagates immediately — no retry/fallthrough/notice', async () => {
  const a = fakeClient('deepseek', { chat: [{ throw: ABORT }] });
  const b = fakeClient('claude-cli', { chat: [{ ok: { reply: 'should-not-run' } }] });
  const health = fakeHealth();
  let exhausted = false;
  const client = makeResilientClient([cand('deepseek-default', 'deepseek', a), cand('claude-cli', 'claude-cli', b)], {
    sleep: NO_SLEEP, maxRetries: 2, health, onExhausted: () => { exhausted = true; },
  });
  await assert.rejects(() => client.chat({ message: 'x' }), /Aborted/);
  assert.equal(a.chatCalls, 1, 'abort is not retried');
  assert.equal(b.chatCalls, 0, 'abort does NOT fall through to other providers');
  assert.equal(exhausted, false, 'abort must NOT report every provider unreachable');
  assert.equal(health.calls.filter((c) => !c.ok).length, 0, 'abort is not a provider health failure');
});

test('an aborted signal propagates even for a network-looking error (caller cancelled)', async () => {
  const a = fakeClient('deepseek', { chat: [{ throw: NET }] }); // looks transient...
  const b = fakeClient('claude-cli', { chat: [{ ok: { reply: 'should-not-run' } }] });
  let exhausted = false;
  const client = makeResilientClient([cand('deepseek-default', 'deepseek', a), cand('claude-cli', 'claude-cli', b)], {
    sleep: NO_SLEEP, maxRetries: 2, onExhausted: () => { exhausted = true; },
  });
  // ...but the caller's signal is aborted → treat as cancellation, do not fall through.
  await assert.rejects(() => client.chat({ message: 'x', signal: { aborted: true } }), /fetch failed/);
  assert.equal(a.chatCalls, 1);
  assert.equal(b.chatCalls, 0);
  assert.equal(exhausted, false);
});

test('chatStream abort before first chunk propagates — no fallthrough', async () => {
  const a = fakeClient('deepseek', { stream: [{ throwBefore: ABORT }] });
  const b = fakeClient('claude-cli', { stream: [{ chunks: [{ text: 'X' }] }] });
  const client = makeResilientClient([cand('deepseek-default', 'deepseek', a), cand('claude-cli', 'claude-cli', b)], {
    sleep: NO_SLEEP, maxRetries: 2,
  });
  await assert.rejects(async () => { for await (const _ of client.chatStream({ message: 'x' })) void _; }, /Aborted/);
  assert.equal(b.streamCalls, 0, 'abort must not fall through to another provider stream');
});

test('isDown skips a provider; first active candidate serving counts as a fallback', async () => {
  const a = fakeClient('deepseek', { chat: [{ ok: { reply: 'should-be-skipped' } }] });
  const b = fakeClient('claude-cli', { chat: [{ ok: { reply: 'cli' } }] });
  let fb = null;
  let seenDownCheck = null;
  const client = makeResilientClient([cand('deepseek-default', 'deepseek', a), cand('claude-cli', 'claude-cli', b)], {
    sleep: NO_SLEEP,
    isDown: (id, candidate, callOpts) => {
      if (id === 'deepseek-default') seenDownCheck = { id, type: candidate.type, model: callOpts.model };
      return id === 'deepseek-default';
    },
    onFallback: (e) => { fb = e; },
  });
  const res = await client.chat({ message: 'x', model: 'deepseek-v4-pro' });
  assert.equal(res.reply, 'cli');
  assert.equal(a.chatCalls, 0, 'down provider not called');
  assert.ok(fb && fb.to.id === 'claude-cli');
  assert.deepEqual(seenDownCheck, { id: 'deepseek-default', type: 'deepseek', model: 'deepseek-v4-pro' });
});

test('all policy-skipped candidates throw locally without calling the last provider', async () => {
  const a = fakeClient('deepseek', { chat: [{ ok: { reply: 'should-not-run' } }] });
  const b = fakeClient('claude-cli', { chat: [{ ok: { reply: 'should-not-run' } }] });
  let exhausted = null;
  const client = makeResilientClient([cand('deepseek-default', 'deepseek', a), cand('claude-cli', 'claude-cli', b)], {
    sleep: NO_SLEEP,
    isDown: () => true,
    onExhausted: (event) => { exhausted = event; },
  });

  await assert.rejects(() => client.chat({ message: 'x' }), (err) => {
    assert.equal(err.code, 'AI_PROVIDER_UNAVAILABLE_LOCAL');
    assert.equal(err.suppressProviderHealthRecord, true);
    return /No configured AI provider\/model route is currently eligible/.test(err.message);
  });
  assert.equal(a.chatCalls, 0);
  assert.equal(b.chatCalls, 0, 'must not silently try the last circuit-open candidate');
  assert.equal(exhausted.noEligible, true);
  assert.equal(exhausted.skippedChain.length, 2);
});

test('candidate failure hook marks retry attempts vs final failed candidate attempt', async () => {
  const a = fakeClient('deepseek', { chat: [{ throw: NET }] });
  const b = fakeClient('claude-cli', { chat: [{ ok: { reply: 'cli' } }] });
  const failures = [];
  const client = makeResilientClient([cand('deepseek-default', 'deepseek', a), cand('claude-cli', 'claude-cli', b)], {
    sleep: NO_SLEEP,
    maxRetries: 1,
    onCandidateFailure: (event) => failures.push(event),
  });

  const res = await client.chat({ message: 'x', model: 'deepseek-v4-pro' });
  assert.equal(res.reply, 'cli');
  assert.equal(failures.length, 2);
  assert.equal(failures[0].willRetry, true);
  assert.equal(failures[0].willFallThrough, false);
  assert.equal(failures[1].willRetry, false);
  assert.equal(failures[1].willFallThrough, true);
  assert.equal(failures[1].model, 'deepseek-v4-pro');
});

test('tool-using calls skip a tools:false candidate (leave it to coding fallback)', async () => {
  const a = fakeClient('deepseek', { chat: [{ throw: NET }] });
  const cli = fakeClient('claude-cli', { chat: [{ ok: { reply: 'cli' } }] }, { tools: false });
  const client = makeResilientClient([cand('deepseek-default', 'deepseek', a), cand('claude-cli', 'claude-cli', cli)], {
    sleep: NO_SLEEP, maxRetries: 0,
  });
  // With tools requested, the claude-cli (tools:false) candidate is filtered out,
  // so the only active candidate is deepseek → it exhausts and throws.
  await assert.rejects(() => client.chat({ message: 'x', tools: [{ name: 'edit_file' }] }), /fetch failed/);
  assert.equal(cli.chatCalls, 0, 'tools:false provider must not serve a tool call');

  // Without tools, the same chain DOES fall through to the CLI.
  const a2 = fakeClient('deepseek', { chat: [{ throw: NET }] });
  const cli2 = fakeClient('claude-cli', { chat: [{ ok: { reply: 'cli' } }] }, { tools: false });
  const client2 = makeResilientClient([cand('deepseek-default', 'deepseek', a2), cand('claude-cli', 'claude-cli', cli2)], {
    sleep: NO_SLEEP, maxRetries: 0,
  });
  const res = await client2.chat({ message: 'x' });
  assert.equal(res.reply, 'cli');
});

test('a fallback provider uses ITS OWN default model, not the primary\'s', async () => {
  let seenModelOnA = null;
  let seenModelOnB = null;
  const a = {
    type: 'deepseek', capabilities: { tools: true }, chatCalls: 0,
    chat: async (opts) => { a.chatCalls++; seenModelOnA = opts.model; throw NET(); },
    chatStream: async function* () {},
  };
  const b = {
    type: 'moonshot', capabilities: { tools: true }, chatCalls: 0,
    chat: async (opts) => { b.chatCalls++; seenModelOnB = opts.model; return { reply: 'ok' }; },
    chatStream: async function* () {},
  };
  const client = makeResilientClient(
    [{ id: 'deepseek-default', type: 'deepseek', client: a }, // primary, no model attached
     { id: 'moonshot-default', type: 'moonshot', client: b, model: 'moonshot-v1' }],
    { sleep: NO_SLEEP, maxRetries: 0 },
  );
  const res = await client.chat({ message: 'x', model: 'deepseek-chat' });
  assert.equal(res.reply, 'ok');
  assert.equal(seenModelOnA, 'deepseek-chat', 'primary keeps the caller-supplied model');
  assert.equal(seenModelOnB, 'moonshot-v1', 'fallback swaps to its own default model');
});

test('onPrimaryOk fires when the primary serves; onFallback only when a fallback serves', async () => {
  const a = fakeClient('deepseek', { chat: [{ ok: { reply: 'primary' } }] });
  const b = fakeClient('claude-cli', { chat: [{ ok: { reply: 'cli' } }] });
  let primaryOk = 0;
  let fellBack = 0;
  const client = makeResilientClient([cand('deepseek-default', 'deepseek', a), cand('claude-cli', 'claude-cli', b)], {
    sleep: NO_SLEEP, onPrimaryOk: () => { primaryOk++; }, onFallback: () => { fellBack++; },
  });
  await client.chat({ message: 'x' });
  assert.equal(primaryOk, 1);
  assert.equal(fellBack, 0);
});

test('chatStream falls through on a pre-first-chunk failure', async () => {
  const a = fakeClient('deepseek', { stream: [{ throwBefore: NET }] });
  const b = fakeClient('claude-cli', { stream: [{ chunks: [{ text: 'A' }, { text: 'B' }] }] });
  let fb = null;
  const client = makeResilientClient([cand('deepseek-default', 'deepseek', a), cand('claude-cli', 'claude-cli', b)], {
    sleep: NO_SLEEP, maxRetries: 0, onFallback: (e) => { fb = e; },
  });
  const chunks = [];
  for await (const ch of client.chatStream({ message: 'x' })) chunks.push(ch.text);
  assert.deepEqual(chunks, ['A', 'B']);
  assert.ok(fb && fb.to.id === 'claude-cli');
});

test('chatStream that fails MID-stream propagates (cannot switch providers)', async () => {
  const a = fakeClient('deepseek', { stream: [{ chunks: [{ text: 'A' }], throwAfter: NET }] });
  const b = fakeClient('claude-cli', { stream: [{ chunks: [{ text: 'B' }] }] });
  const client = makeResilientClient([cand('deepseek-default', 'deepseek', a), cand('claude-cli', 'claude-cli', b)], {
    sleep: NO_SLEEP, maxRetries: 0,
  });
  const got = [];
  await assert.rejects(async () => {
    for await (const ch of client.chatStream({ message: 'x' })) got.push(ch.text);
  }, /fetch failed/);
  assert.deepEqual(got, ['A'], 'already-emitted chunks are kept');
  assert.equal(b.streamCalls, 0, 'must not restart on a different provider mid-stream');
});

// ---- buildDefaultProviderChain ------------------------------------------
//
// buildDefaultProviderChain walks ONLY deps.routes (the stored list,
// from getFallbackRoutes()), in stored order, and nothing else — there is no
// enumeration of brain.listModelProviders() any more. A row not named by a
// route gets zero automatic traffic, even when it is enabled and keyed.

// buildDefaultProviderChain derives each link's model as
// `route.model_id || resolveModelForType(type)`, and a link with no model is
// refused (no_model). Production routes always carry a stored model_id, so
// these fixtures do too — the stub brain (declaredChatBrain) declares FIXTURE_MODEL
// chat-capable, keeping each fixture's chain ids exactly as before. An explicit
// model_id in `extra` still wins.
const FIXTURE_MODEL = 'fixture-model';
function route(providerId, extra = {}) { return { provider_id: providerId, model_id: FIXTURE_MODEL, ...extra }; }
function cliRoute(runtimeType, extra = {}) { return { provider_id: null, runtime_type: runtimeType, model_id: FIXTURE_MODEL, ...extra }; }

// unit-level counterpart: the integration test in
// tests-integration/routing-policy.test.js proves this against the real
// getFallbackRoutes(); this proves buildDefaultProviderChain itself never
// widens a stored list — an enabled, keyed row absent from `routes` never
// enters the chain, even though it would have under the old enumeration.
test('a row absent from the stored routes list never enters the chain, even enabled+keyed', () => {
  const rows = [
    { id: 'deepseek-default', type: 'deepseek', enabled: 1, auth_method: 'api_key' },
    { id: 'moonshot-default', type: 'moonshot', enabled: 1, auth_method: 'api_key' },
  ];
  const keys = { 'deepseek-default': 'dk', 'moonshot-default': 'mk' };
  let moonshotFactoryCalls = 0;
  const brain = declaredChatBrain({
    // listModelProviders is deliberately present (and would have been enumerated
    // by the old step 2) so this test actually exercises the regression, not
    // just the absence of the old enumeration API.
    listModelProviders: () => rows,
    getModelProviderWithKey: (id) => ({ ...rows.find((r) => r.id === id), api_key_encrypted: keys[id] }),
  });
  const createClient = (type) => {
    if (type === 'moonshot') moonshotFactoryCalls++;
    return { type, capabilities: { tools: true } };
  };
  const buildPrimary = () => ({ id: 'deepseek-default', type: 'deepseek', client: createClient('deepseek') });

  const chain = buildDefaultProviderChain({
    brain, createClient, buildPrimary,
    routes: [route('deepseek-default')], // moonshot-default is NOT listed
    isCliAvailable: () => false,
    env: {},
  });
  assert.deepEqual(chain.map((c) => c.id), ['deepseek-default']);
  assert.equal(moonshotFactoryCalls, 0, 'the unlisted provider client factory must never be invoked');
});

test('chain = [primary, listed credentialed providers, listed installed CLI tail]; skips uncredentialed and unlisted', () => {
  const rows = [
    { id: 'deepseek-default', type: 'deepseek', enabled: 1, auth_method: 'api_key' },
    { id: 'moonshot-default', type: 'moonshot', enabled: 1, auth_method: 'api_key' },
    { id: 'openai-default', type: 'openai', enabled: 1, auth_method: 'api_key' }, // listed, no key → skip
    { id: 'google-default', type: 'google', enabled: 0, auth_method: 'api_key' }, // listed, disabled → skip
  ];
  const keys = { 'deepseek-default': 'dk', 'moonshot-default': 'mk', 'openai-default': null, 'google-default': 'gk' };
  const brain = declaredChatBrain({
    getModelProviderWithKey: (id) => ({ ...rows.find((r) => r.id === id), api_key_encrypted: keys[id] }),
  });
  const createClient = (type) => ({ type, capabilities: { tools: true } });
  const buildPrimary = () => ({ id: 'deepseek-default', type: 'deepseek', client: createClient('deepseek') });

  const chain = buildDefaultProviderChain({
    brain, createClient, buildPrimary,
    routes: [
      route('deepseek-default'), route('moonshot-default'), route('openai-default'), route('google-default'),
      cliRoute('claude-cli'),
    ],
    isCliAvailable: (bin) => bin === 'claude', // claude installed, codex not
    env: {},
  });
  assert.deepEqual(chain.map((c) => c.id), ['deepseek-default', 'moonshot-default', 'claude-cli']);
});

test('chain lets provider-aware resolver include keyless local providers, only when listed', () => {
  const rows = [
    { id: 'deepseek-default', type: 'deepseek', enabled: 1, auth_method: 'api_key' },
    { id: 'ollama-local', type: 'ollama', enabled: 1, auth_method: 'api_key' },
  ];
  const keys = { 'deepseek-default': 'dk', 'ollama-local': '' };
  const brain = declaredChatBrain({
    getModelProviderWithKey: (id) => ({ ...rows.find((r) => r.id === id), api_key_encrypted: keys[id] }),
  });
  const createClient = (type) => ({ type, capabilities: { tools: true } });
  const buildPrimary = () => ({ id: 'deepseek-default', type: 'deepseek', client: createClient('deepseek') });
  const chain = buildDefaultProviderChain({
    brain,
    createClient,
    buildPrimary,
    routes: [route('deepseek-default'), route('ollama-local')], // openai-default (not listed here at all) never appears
    buildRowCandidate: (row) => (row.type === 'ollama'
      ? { id: row.id, type: 'ollama', client: createClient('ollama') }
      : null),
    isCliAvailable: () => false,
    env: {},
  });

  assert.deepEqual(chain.map((c) => c.id), ['deepseek-default', 'ollama-local']);
});

test('chain follows the exact order of the stored routes list', () => {
  const rows = [
    { id: 'deepseek-default', type: 'deepseek', enabled: 1, auth_method: 'api_key' },
    { id: 'moonshot-default', type: 'moonshot', enabled: 1, auth_method: 'api_key' },
    { id: 'openai-default', type: 'openai', enabled: 1, auth_method: 'api_key' },
  ];
  const brain = declaredChatBrain({
    getModelProviderWithKey: (id) => ({ ...rows.find((r) => r.id === id), api_key_encrypted: `${id}-key` }),
  });
  const createClient = (type) => ({ type, capabilities: { tools: true } });
  const buildPrimary = () => ({ id: 'deepseek-default', type: 'deepseek', client: createClient('deepseek') });

  const chain = buildDefaultProviderChain({
    brain,
    createClient,
    buildPrimary,
    routes: [
      route('deepseek-default', { order: 1 }),
      route('openai-default', { order: 2 }),
      route('moonshot-default', { order: 3 }),
    ],
    isCliAvailable: () => false,
    env: {},
  });

  assert.deepEqual(chain.map((c) => c.id), ['deepseek-default', 'openai-default', 'moonshot-default']);
});

// The created_at/updated_at tie-break now lives ONLY in the seed-time sort
// (llm/routing-policy.js) — once the list is stored, buildDefaultProviderChain
// has no sort of its own left to apply: order is entirely a property of the
// `routes` array position, so row timestamps (created_at, updated_at) can
// never reorder the chain, tied or not.
test('chain order never reads row created_at/updated_at — only the stored routes array position', () => {
  const rows = [
    { id: 'moonshot-default', type: 'moonshot', enabled: 1, auth_method: 'api_key', created_at: '2026-01-02', updated_at: '2026-09-01' },
    { id: 'deepseek-default', type: 'deepseek', enabled: 1, auth_method: 'api_key', created_at: '2026-01-01', updated_at: '2026-01-01' },
  ];
  const brain = declaredChatBrain({
    getModelProviderWithKey: (id) => ({ ...rows.find((r) => r.id === id), api_key_encrypted: `${id}-key` }),
  });
  const createClient = (type) => ({ type, capabilities: { tools: true } });
  const chain = buildDefaultProviderChain({
    brain, createClient, buildPrimary: () => null, isCliAvailable: () => false, env: {},
    // moonshot-default is listed FIRST even though its created_at/updated_at are both later.
    routes: [route('moonshot-default'), route('deepseek-default')],
  });
  assert.deepEqual(chain.map((c) => c.id), ['moonshot-default', 'deepseek-default']);
});

// Deleting the row.type === primaryType skip — a listed second row of the
// primary's own type is a legitimate same-type fallback (e.g. two anthropic
// gateway rows) and must stay in the chain; dedup is by route identity only.
test('a listed same-type fallback (same provider type as primary) stays in the chain', () => {
  const rows = [
    { id: 'anthropic-good', type: 'anthropic', enabled: 1, auth_method: 'api_key' },
    { id: 'anthropic-backup', type: 'anthropic', enabled: 1, auth_method: 'api_key' },
  ];
  const brain = declaredChatBrain({
    getModelProviderWithKey: (id) => ({ ...rows.find((r) => r.id === id), api_key_encrypted: `${id}-key` }),
  });
  const createClient = (type) => ({ type, capabilities: { tools: true } });
  const buildPrimary = () => ({ id: 'anthropic-good', type: 'anthropic', client: createClient('anthropic') });
  const chain = buildDefaultProviderChain({
    brain, createClient, buildPrimary, isCliAvailable: () => false, env: {},
    routes: [route('anthropic-good'), route('anthropic-backup')],
  });
  assert.deepEqual(chain.map((c) => c.id), ['anthropic-good', 'anthropic-backup']);
});

test('chain dedupes by identity and tolerates a missing primary', () => {
  const rows = [{ id: 'deepseek-default', type: 'deepseek', enabled: 1, auth_method: 'api_key' }];
  const brain = declaredChatBrain({
    getModelProviderWithKey: (id) => ({ ...rows[0], api_key_encrypted: 'dk' }),
  });
  const createClient = (type) => ({ type, capabilities: { tools: true } });
  const chain = buildDefaultProviderChain({
    brain, createClient, buildPrimary: () => null, isCliAvailable: () => false, env: {},
    routes: [route('deepseek-default')],
  });
  assert.deepEqual(chain.map((c) => c.id), ['deepseek-default']);
});

// A CLI candidate is added ONLY when a listed route names its
// runtime_type — never unconditionally just because the binary is installed.
test('CLI binaries available but no CLI route listed → no CLI candidate', () => {
  const rows = [{ id: 'deepseek-default', type: 'deepseek', enabled: 1, auth_method: 'api_key' }];
  const brain = declaredChatBrain({ getModelProviderWithKey: (id) => ({ ...rows[0], api_key_encrypted: 'dk' }) });
  const createClient = (type) => ({ type, capabilities: { tools: true } });
  const buildPrimary = () => ({ id: 'deepseek-default', type: 'deepseek', client: createClient('deepseek') });
  const chain = buildDefaultProviderChain({
    brain, createClient, buildPrimary,
    routes: [route('deepseek-default')], // no CLI route listed
    isCliAvailable: () => true, // both binaries "installed"
    env: {},
  });
  assert.deepEqual(chain.map((c) => c.id), ['deepseek-default']);
});

test('a listed claude-cli route at position 2 puts it at position 2 in the chain', () => {
  const rows = [
    { id: 'deepseek-default', type: 'deepseek', enabled: 1, auth_method: 'api_key' },
    { id: 'moonshot-default', type: 'moonshot', enabled: 1, auth_method: 'api_key' },
  ];
  const brain = declaredChatBrain({
    getModelProviderWithKey: (id) => ({ ...rows.find((r) => r.id === id), api_key_encrypted: `${id}-key` }),
  });
  const createClient = (type) => ({ type, capabilities: { tools: true } });
  const buildPrimary = () => ({ id: 'deepseek-default', type: 'deepseek', client: createClient('deepseek') });
  const chain = buildDefaultProviderChain({
    brain, createClient, buildPrimary,
    routes: [route('deepseek-default'), cliRoute('claude-cli'), route('moonshot-default')],
    isCliAvailable: () => true,
    env: {},
  });
  assert.deepEqual(chain.map((c) => c.id), ['deepseek-default', 'claude-cli', 'moonshot-default']);
});

// Every listed route circuit-open/down → the call rejects with
// AI_PROVIDER_UNAVAILABLE_LOCAL, and the unlisted provider's client factory is
// never invoked — because it is never even a candidate (no spill-over to
// an unlisted provider).
test('every listed route down → AI_PROVIDER_UNAVAILABLE_LOCAL; unlisted provider factory never invoked', async () => {
  const rows = [
    { id: 'deepseek-default', type: 'deepseek', enabled: 1, auth_method: 'api_key' },
    { id: 'openai-default', type: 'openai', enabled: 1, auth_method: 'api_key' },
    { id: 'moonshot-default', type: 'moonshot', enabled: 1, auth_method: 'api_key' }, // NOT listed
  ];
  let moonshotFactoryCalls = 0;
  const brain = declaredChatBrain({
    getModelProviderWithKey: (id) => ({ ...rows.find((r) => r.id === id), api_key_encrypted: `${id}-key` }),
  });
  const createClient = (type) => {
    if (type === 'moonshot') moonshotFactoryCalls++;
    return fakeClient(type, { chat: [{ ok: { reply: `${type}-ok` } }] });
  };
  const buildPrimary = () => ({ id: 'deepseek-default', type: 'deepseek', client: createClient('deepseek') });

  const chain = buildDefaultProviderChain({
    brain, createClient, buildPrimary, isCliAvailable: () => false, env: {},
    routes: [route('deepseek-default'), route('openai-default')],
  });
  assert.deepEqual(chain.map((c) => c.id), ['deepseek-default', 'openai-default']);

  const client = makeResilientClient(chain, {
    isDown: () => true, // every listed candidate is circuit-open/down
    sleep: NO_SLEEP,
  });
  await assert.rejects(
    () => client.chat({ message: 'hi' }),
    (err) => {
      assert.equal(err.code, 'AI_PROVIDER_UNAVAILABLE_LOCAL');
      assert.equal(err.status, 503);
      return true;
    }
  );
  assert.equal(moonshotFactoryCalls, 0, 'the unlisted provider client factory must never be invoked');
});

test('isCliBinaryAvailable reflects the probe exit status (memoized)', () => {
  const cache = new Map();
  let probes = 0;
  const spawn = (probe, args) => { probes++; return { status: args[0] === 'claude' ? 0 : 1 }; };
  assert.equal(isCliBinaryAvailable('claude', { spawn, platform: 'darwin', cache }), true);
  assert.equal(isCliBinaryAvailable('codex', { spawn, platform: 'darwin', cache }), false);
  assert.equal(isCliBinaryAvailable('claude', { spawn, platform: 'darwin', cache }), true);
  assert.equal(probes, 2, 'second claude lookup is cached');
});

// ---- chatLinkVerdict at fallback-chain build ----
//
// A non-CLI stored link is admitted only when chatLinkVerdict says it can serve a
// chat call; a refused link is excluded with a named reason and never given a
// substitute model. The refusal list rides on the chain array as a non-enumerable
// `excluded`, so the existing shape (index/length/iteration) is untouched.

// The 14-link fixture, made-up provider ids, same types and model ids
// as the doc's table.
function fixtureRoutes() {
  return [
    route('prov-anthropic-a', { model_id: 'claude-haiku-4-5-20251001' }), // 1  declared  -> eligible
    cliRoute('claude-cli', { model_id: 'claude-haiku-4-5-20251001' }), //    2  CLI tail  -> unchanged
    cliRoute('codex-cli', { model_id: 'gpt-5.5' }), //                        3  CLI tail  -> unchanged
    route('prov-bedrock', { model_id: 'ai21.j2-mid-v1' }), //                 4  ["chat"] inferred, unserved
    route('prov-fireworks', { model_id: 'WhereIsAI/UAE-Large-V1' }), //       5  ["chat"] inferred, unserved
    route('prov-vertex', { model_id: 'anthropic.claude-3-5-haiku@20241022' }), // 6 ["chat"] inferred, unserved
    route('prov-modal', { model_id: 'claude-haiku-4-5-20251001' }), //        7  no registry row
    route('prov-openrouter', { model_id: 'typesafe/jev-1.13' }), //           8  ["decide"] -> decide_only
    route('prov-portkey-openrouter', { model_id: 'claude-haiku-4-5-20251001' }), // 9 no registry row
    route('prov-ollama', { model_id: 'gemma4:e4b' }), //                     10 declared array -> eligible
    route('prov-openai-codex', { runtime_type: 'codex-cli', model_id: 'gpt-5.5' }), // 11 provider_id set -> not CLI; no row
    route('prov-zai', { model_id: 'glm-5.2' }), //                           12 declared -> eligible
    route('prov-deepseek', { model_id: 'deepseek-v4-pro' }), //              13 [] -> no_chat_capability
    route('prov-google', { model_id: 'gemini-2.5-flash' }), //               14 declared -> eligible
  ];
}

function fixtureBrain(overrides = {}) {
  const providers = [
    'prov-anthropic-a', 'prov-bedrock', 'prov-fireworks', 'prov-vertex', 'prov-modal',
    'prov-openrouter', 'prov-portkey-openrouter', 'prov-ollama', 'prov-openai-codex',
    'prov-zai', 'prov-deepseek', 'prov-google',
  ];
  const typeById = {
    'prov-anthropic-a': 'anthropic',
    'prov-bedrock': 'bedrock',
    'prov-fireworks': 'fireworks-ai',
    'prov-vertex': 'vertex-ai',
    'prov-modal': 'modal',
    'prov-openrouter': 'openrouter',
    'prov-portkey-openrouter': 'portkey-gateway',
    'prov-ollama': 'ollama',
    'prov-openai-codex': 'openai',
    'prov-zai': 'zai',
    'prov-deepseek': 'deepseek',
    'prov-google': 'google',
  };
  const registry = {
    'prov-anthropic-a:claude-haiku-4-5-20251001': { enabled: 1, capabilities: ['chat', 'tools'], capabilities_source: 'declared' },
    'prov-bedrock:ai21.j2-mid-v1': { enabled: 1, capabilities: ['chat'] }, // sync default -> inferred
    'prov-fireworks:WhereIsAI/UAE-Large-V1': { enabled: 1, capabilities: ['chat'] },
    'prov-vertex:anthropic.claude-3-5-haiku@20241022': { enabled: 1, capabilities: ['chat'] },
    'prov-openrouter:typesafe/jev-1.13': { enabled: 1, capabilities: ['decide'] },
    'prov-ollama:gemma4:e4b': { enabled: 1, capabilities: ['chat', 'code', 'tools', 'reasoning'], capabilities_source: 'declared' },
    'prov-zai:glm-5.2': { enabled: 1, capabilities: ['chat', 'code'], capabilities_source: 'declared' },
    'prov-deepseek:deepseek-v4-pro': { enabled: 1, capabilities: [] },
    'prov-google:gemini-2.5-flash': { enabled: 1, capabilities: ['chat', 'tools'], capabilities_source: 'declared' },
  };
  return stubBrain({
    providers: providers.map((id) => keyedRow(id, typeById[id])),
    registry: { ...registry, ...(overrides.registry || {}) },
    served: overrides.served,
    onRegistryLookup: overrides.onRegistryLookup,
  });
}

test('the 14-link fixture admits links {1,10,12,14} + the CLI tail; chain.excluded carries the 8 reasons in order', () => {
  const brain = fixtureBrain();
  const createClient = (type) => ({ type, capabilities: { tools: true } });
  const chain = buildDefaultProviderChain({
    brain,
    createClient,
    buildPrimary: () => null, // link 1 goes through the predicate
    routes: fixtureRoutes(),
    isCliAvailable: (bin) => bin === 'claude' || bin === 'codex',
    env: {},
  });

  assert.deepEqual(
    chain.map((c) => c.id),
    ['prov-anthropic-a', 'claude-cli', 'codex-cli', 'prov-ollama', 'prov-zai', 'prov-google'],
    'stored order: link 1, the CLI tail, then links 10/12/14',
  );
  assert.deepEqual(chain.excluded, [
    { provider_id: 'prov-bedrock', model_id: 'ai21.j2-mid-v1', reason: 'inferred_unserved' },
    { provider_id: 'prov-fireworks', model_id: 'WhereIsAI/UAE-Large-V1', reason: 'inferred_unserved' },
    { provider_id: 'prov-vertex', model_id: 'anthropic.claude-3-5-haiku@20241022', reason: 'inferred_unserved' },
    { provider_id: 'prov-modal', model_id: 'claude-haiku-4-5-20251001', reason: 'no_registry_row' },
    { provider_id: 'prov-openrouter', model_id: 'typesafe/jev-1.13', reason: 'decide_only' },
    { provider_id: 'prov-portkey-openrouter', model_id: 'claude-haiku-4-5-20251001', reason: 'no_registry_row' },
    { provider_id: 'prov-openai-codex', model_id: 'gpt-5.5', reason: 'no_registry_row' },
    { provider_id: 'prov-deepseek', model_id: 'deepseek-v4-pro', reason: 'no_chat_capability' },
  ]);
  assert.ok(!Object.keys(chain).includes('excluded'), 'the refusal list must not be enumerable');
  assert.equal(Object.getOwnPropertyDescriptor(chain, 'excluded').enumerable, false);
  // Never a substitute model: the admitted links keep their stored model verbatim.
  assert.equal(chain.find((c) => c.id === 'prov-ollama').model, 'gemma4:e4b');
  assert.equal(chain.find((c) => c.id === 'prov-anthropic-a').model, 'claude-haiku-4-5-20251001');
});

test('the primary is never passed through the predicate and never appears in excluded', () => {
  const lookups = [];
  const brain = stubBrain({
    providers: [keyedRow('prov-anthropic-a', 'anthropic'), keyedRow('prov-ollama', 'ollama')],
    // The primary's own model has NO registry row: ineligible on its own facts.
    registry: { 'prov-ollama:gemma4:e4b': { enabled: 1, capabilities: ['chat'], capabilities_source: 'declared' } },
    onRegistryLookup: (key) => lookups.push(key),
  });
  const createClient = (type) => ({ type, capabilities: { tools: true } });
  const primary = { id: 'prov-anthropic-a', type: 'anthropic', client: createClient('anthropic'), model: 'claude-haiku-4-5-20251001' };
  const chain = buildDefaultProviderChain({
    brain,
    createClient,
    buildPrimary: () => primary,
    routes: [
      route('prov-anthropic-a', { model_id: 'claude-haiku-4-5-20251001' }), // the primary's own stored route
      route('prov-ollama', { model_id: 'gemma4:e4b' }),
    ],
    isCliAvailable: () => false,
    env: {},
  });

  assert.deepEqual(chain.map((c) => c.id), ['prov-anthropic-a', 'prov-ollama'], 'the primary still heads the chain');
  assert.deepEqual(chain.excluded, []);
  assert.ok(
    !lookups.includes('prov-anthropic-a:claude-haiku-4-5-20251001'),
    `chatLinkVerdict must never be called for the primary, saw ${JSON.stringify(lookups)}`,
  );
  assert.ok(lookups.includes('prov-ollama:gemma4:e4b'), 'a genuine fallback link IS evaluated');
});

test('an all-excluded chain yields the existing 503, naming each excluded link and reason', async () => {
  const brain = stubBrain({
    providers: [
      keyedRow('prov-primary', 'deepseek'),
      keyedRow('prov-modal', 'modal'),
      keyedRow('prov-openrouter', 'openrouter'),
    ],
    registry: {}, // no registry rows -> both fallback links are refused
  });
  const createClient = (type) => fakeClient(type, {});
  const primary = { id: 'prov-primary', type: 'deepseek', client: createClient('deepseek') };
  const chain = buildDefaultProviderChain({
    brain,
    createClient,
    buildPrimary: () => primary,
    routes: [
      route('prov-primary', { model_id: 'deepseek-chat' }), // the primary's own route -> deduped, not evaluated
      route('prov-modal', { model_id: 'claude-haiku-4-5-20251001' }),
      route('prov-openrouter', { model_id: 'typesafe/jev-1.13' }),
    ],
    isCliAvailable: () => false,
    env: {},
  });
  assert.deepEqual(chain.map((c) => c.id), ['prov-primary']);
  assert.equal(chain.excluded.length, 2);

  const client = makeResilientClient(chain, { isDown: () => true, sleep: NO_SLEEP });
  await assert.rejects(() => client.chat({ message: 'hi' }), (err) => {
    assert.equal(err.status, 503);
    assert.equal(err.code, 'AI_PROVIDER_UNAVAILABLE_LOCAL');
    assert.match(err.message, /Excluded links:/);
    assert.match(err.message, /prov-modal\/claude-haiku-4-5-20251001 \(no_registry_row\)/);
    assert.match(err.message, /prov-openrouter\/typesafe\/jev-1\.13 \(decide_only\)/);
    assert.deepEqual(err.excluded, chain.excluded);
    return true;
  });
});

test('(unit): noEligibleProvidersError appends Excluded links, prints (no model), and copies the list', () => {
  const chain = [{ id: 'p', type: 'deepseek', label: 'DeepSeek', client: {} }];
  Object.defineProperty(chain, 'excluded', {
    value: [{ provider_id: 'prov-bedrock', model_id: null, reason: 'inferred_unserved' }],
    enumerable: false,
  });
  const err = _internals.noEligibleProvidersError(chain);

  assert.equal(err.status, 503);
  assert.equal(err.code, 'AI_PROVIDER_UNAVAILABLE_LOCAL');
  assert.equal(err.suppressProviderHealthRecord, true);
  assert.match(err.message, /Skipped routes: DeepSeek\./, 'the existing Skipped-routes text is unchanged');
  assert.match(err.message, /Excluded links: prov-bedrock\/\(no model\) \(inferred_unserved\)\./);
  assert.deepEqual(err.excluded, [{ provider_id: 'prov-bedrock', model_id: null, reason: 'inferred_unserved' }]);
  assert.notEqual(err.excluded, chain.excluded, 'err.excluded is a copy, never the live list');
});

test('served upgrade: an inferred ["chat"] link with a served-ledger hit is admitted', () => {
  const brain = stubBrain({
    providers: [keyedRow('prov-bedrock', 'bedrock')],
    registry: { 'prov-bedrock:ai21.j2-mid-v1': { enabled: 1, capabilities: ['chat'] } }, // inferred
    served: ['bedrock|ai21.j2-mid-v1|prov-bedrock'],
  });
  const createClient = (type) => ({ type, capabilities: { tools: true } });
  const chain = buildDefaultProviderChain({
    brain,
    createClient,
    buildPrimary: () => null,
    routes: [route('prov-bedrock', { model_id: 'ai21.j2-mid-v1' })],
    isCliAvailable: () => false,
    env: {},
  });
  assert.deepEqual(chain.map((c) => c.id), ['prov-bedrock']);
  assert.deepEqual(chain.excluded, []);
});

test('an excluded link does not block a later route for the same provider with an eligible model', () => {
  const brain = stubBrain({
    providers: [keyedRow('prov-x', 'openrouter')],
    registry: { 'prov-x:good-model': { enabled: 1, capabilities: ['chat'], capabilities_source: 'declared' } },
  });
  const createClient = (type) => ({ type, capabilities: { tools: true } });
  const chain = buildDefaultProviderChain({
    brain,
    createClient,
    buildPrimary: () => null,
    routes: [
      route('prov-x', { model_id: 'typesafe/jev-1.13' }), // excluded -> must NOT add prov-x to `seen`
      route('prov-x', { model_id: 'good-model' }),
    ],
    isCliAvailable: () => false,
    env: {},
  });
  assert.deepEqual(chain.map((c) => c.id), ['prov-x']);
  assert.equal(chain[0].model, 'good-model');
  assert.deepEqual(chain.excluded, [
    { provider_id: 'prov-x', model_id: 'typesafe/jev-1.13', reason: 'decide_only' },
  ]);
});

// meta-test. A seeded deterministic PRNG (no Math.random) drives 200 random
// stored links over the whole reason space. Every generated link names a DISTINCT,
// enabled, keyed provider row, so the row gate never silently drops one — a
// link is therefore either admitted to the chain or listed in chain.excluded, never
// both and never neither. That makes the invariant exact:
//   chain.length (all non-CLI, non-primary) + chain.excluded.length === 200 (input).
test('meta: 200 seeded random links — admitted + excluded = input, and every admitted link has an ok verdict', () => {
  const rand = mulberry32(0x5eed1234);
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const TYPES = ['anthropic', 'bedrock', 'openrouter', 'fireworks-ai', 'vertex-ai', 'deepseek', 'zai', 'google'];
  const DECIDE_ID = 'typesafe/jev-1.13';
  const N = 200;

  const providers = [];
  const registry = {};
  const routes = [];
  const served = [];
  const expectedByProvider = new Map(); // providerId -> { ok, reason? }

  for (let i = 0; i < N; i += 1) {
    const id = `prov-r${i}`;
    let model;
    let expected;
    let type = pick(TYPES);
    if (rand() < 0.2) {
      // decide-only is an IDENTITY property (isDecideOnlyModel), and the doc's link 8
      // is an openrouter row — pin the type so the expected reason is unambiguous.
      type = 'openrouter';
      model = DECIDE_ID; // decide_only precedes no_registry_row
      expected = { ok: false, reason: 'decide_only' };
    } else {
      const kind = pick(['no_row', 'declared', 'inferred_served', 'inferred_unserved', 'empty_caps', 'no_model']);
      model = `model-${i}`;
      if (kind === 'no_row') expected = { ok: false, reason: 'no_registry_row' };
      else if (kind === 'declared') {
        registry[`${id}:${model}`] = { enabled: 1, capabilities: ['chat', 'tools'], capabilities_source: 'declared' };
        expected = { ok: true };
      } else if (kind === 'inferred_served') {
        registry[`${id}:${model}`] = { enabled: 1, capabilities: ['chat'] };
        served.push(`${type}|${model}|${id}`);
        expected = { ok: true };
      } else if (kind === 'inferred_unserved') {
        registry[`${id}:${model}`] = { enabled: 1, capabilities: ['chat'] };
        expected = { ok: false, reason: 'inferred_unserved' };
      } else if (kind === 'empty_caps') {
        registry[`${id}:${model}`] = { enabled: 1, capabilities: [] };
        expected = { ok: false, reason: 'no_chat_capability' };
      } else {
        model = ''; // no_model
        expected = { ok: false, reason: 'no_model' };
      }
    }
    providers.push(keyedRow(id, type));
    routes.push({ provider_id: id, model_id: model });
    expectedByProvider.set(id, expected);
  }

  const brain = stubBrain({ providers, registry, served });
  const typeById = new Map(providers.map((p) => [p.id, p.type]));
  const createClient = (type) => ({ type, capabilities: { tools: true } });

  const chain = buildDefaultProviderChain({
    brain,
    createClient,
    buildPrimary: () => null, // no primary -> every link is a non-primary chain member
    routes,
    isCliAvailable: () => false,
    env: {},
  });

  assert.equal(chain.length + chain.excluded.length, N, 'each generated link is admitted or excluded, exactly once');
  assert.ok(chain.length > 0 && chain.excluded.length > 0, 'the fixture must exercise both outcomes');

  const admitted = new Set(chain.map((c) => c.id));
  for (const c of chain) {
    const verdict = chatLinkVerdict(brain, { providerId: c.id, providerType: c.type, modelId: c.model });
    assert.equal(verdict.ok, true, `admitted link ${c.id} (${c.model}) must have an ok verdict`);
    assert.equal(expectedByProvider.get(c.id).ok, true, `${c.id} was expected to be admitted`);
  }
  for (const entry of chain.excluded) {
    assert.ok(LINK_REASONS.includes(entry.reason), `unknown reason ${entry.reason}`);
    assert.ok(!admitted.has(entry.provider_id), `${entry.provider_id} is both admitted and excluded`);
    const expected = expectedByProvider.get(entry.provider_id);
    assert.equal(expected.ok, false, `${entry.provider_id} was expected to be admitted`);
    assert.equal(entry.reason, expected.reason, `reason mismatch for ${entry.provider_id}`);
    const verdict = chatLinkVerdict(brain, {
      providerId: entry.provider_id,
      providerType: typeById.get(entry.provider_id),
      modelId: entry.model_id,
    });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.reason, entry.reason);
  }

  // Every reason in the vocabulary was actually reachable from this seed.
  const reasons = new Set(chain.excluded.map((e) => e.reason));
  for (const reason of ['decide_only', 'no_model', 'no_registry_row', 'inferred_unserved', 'no_chat_capability']) {
    assert.ok(reasons.has(reason), `seed did not produce reason ${reason}`);
  }
});

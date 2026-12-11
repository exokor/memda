'use strict';

// The Defaults panel's
// "Served here" line. The line renders red (the file's existing danger token #f7768e) and
// carries the fallback tooltip when a pinSource that is neither 'role' nor 'explicit' holds >= 1%
// of the role's calls, and is NOT red when every row is pinSource 'role' or 'explicit'.
//
// Loaded the way the sibling tests/models-*.test.js files load a classic app script: the physical
// file into a fresh vm context with the same global collaborators stubbed (escHtml, DOMPurify,
// _modelsApiUrl, state, console). The functions under test are pure over MODELS_DEFAULTS.serving.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadDefaults(extra) {
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const context = {
    escHtml: esc,
    DOMPurify: { sanitize: (h) => h },
    state: { token: 'tok' },
    console,
    _modelsApiUrl: (p) => p,
    ...extra,
  };
  vm.runInNewContext(
    fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app', 'models-defaults.js'), 'utf8'),
    context,
  );
  return context;
}

// The data: background served 3x by the claude-cli fallback (pinSource 'default') and 2x by
// the explicitly chosen modal route.
const SERVING_FIXTURE = {
  days: 7,
  roles: [
    { role: 'background', pinSource: 'default', provider_type: 'claude-cli', model_id: 'claude-haiku-4-5-20251001', calls: 3, last_at: '2026-11-21T16:45:05Z' },
    { role: 'background', pinSource: 'explicit', provider_type: 'modal', model_id: 'deepseek-ai/DeepSeek-V4.1-Flash', calls: 2, last_at: '2026-11-21T16:44:00Z' },
  ],
};

test('the background line is red and tooltipped for the fallback data', () => {
  const ctx = loadDefaults();
  ctx.MODELS_DEFAULTS.serving = SERVING_FIXTURE;
  const html = ctx.modelsDefaultsServingHtml('background');
  assert.match(html, /#f7768e/, 'the danger token colours the fallback line');
  assert.match(html, /data-role-serving-fallback/);
  assert.match(html, /Served here \(7 d\): claude-haiku-4-5-20251001 via default · 3 calls/);
  assert.match(html, /Served here \(7 d\): deepseek-ai\/DeepSeek-V4\.1-Flash via explicit · 2 calls/);
  assert.match(html, /title="This machine is using a fallback model for background, not the one you chose\."/);
  assert.match(html, /aria-label="This machine is using a fallback model for background, not the one you chose\."/);
});

test('the line is not red when every row is pinSource role/explicit', () => {
  const ctx = loadDefaults();
  ctx.MODELS_DEFAULTS.serving = { days: 7, roles: [
    { role: 'background', pinSource: 'role', provider_type: 'modal', model_id: 'deepseek-ai/DeepSeek-V4.1-Flash', calls: 5, last_at: '2026-11-21T16:45:05Z' },
    { role: 'background', pinSource: 'explicit', provider_type: 'modal', model_id: 'deepseek-ai/DeepSeek-V4.1-Flash', calls: 2, last_at: '2026-11-21T16:44:00Z' },
  ] };
  const html = ctx.modelsDefaultsServingHtml('background');
  assert.doesNotMatch(html, /#f7768e/);
  assert.doesNotMatch(html, /data-role-serving-fallback/);
  assert.doesNotMatch(html, /fallback model/);
  assert.match(html, /Served here \(7 d\): deepseek-ai\/DeepSeek-V4\.1-Flash via role · 5 calls/);
});

test('the red rule is a share of the role calls, at a 1% threshold', () => {
  const ctx = loadDefaults();
  // 1 fallback call out of 2001 = 0.05% -> not red.
  ctx.MODELS_DEFAULTS.serving = { days: 7, roles: [
    { role: 'chat', pinSource: 'default', provider_type: 'anthropic', model_id: 'claude-haiku-4-5-20251001', calls: 1, last_at: 'x' },
    { role: 'chat', pinSource: 'role', provider_type: 'modal', model_id: 'm', calls: 2000, last_at: 'x' },
  ] };
  assert.doesNotMatch(ctx.modelsDefaultsServingHtml('chat'), /#f7768e/);
  // 1 fallback call out of 100 = 1% -> red.
  ctx.MODELS_DEFAULTS.serving = { days: 7, roles: [
    { role: 'chat', pinSource: 'default', provider_type: 'anthropic', model_id: 'claude-haiku-4-5-20251001', calls: 1, last_at: 'x' },
    { role: 'chat', pinSource: 'role', provider_type: 'modal', model_id: 'm', calls: 99, last_at: 'x' },
  ] };
  assert.match(ctx.modelsDefaultsServingHtml('chat'), /#f7768e/);
});

test('the line shows at most the top 3 rows by calls and is absent without serving data', () => {
  const ctx = loadDefaults();
  ctx.MODELS_DEFAULTS.serving = { days: 7, roles: [
    { role: 'coding', pinSource: 'role', provider_type: 'p', model_id: 'm1', calls: 1, last_at: 'x' },
    { role: 'coding', pinSource: 'role', provider_type: 'p', model_id: 'm2', calls: 2, last_at: 'x' },
    { role: 'coding', pinSource: 'role', provider_type: 'p', model_id: 'm3', calls: 3, last_at: 'x' },
    { role: 'coding', pinSource: 'role', provider_type: 'p', model_id: 'm4', calls: 4, last_at: 'x' },
  ] };
  const html = ctx.modelsDefaultsServingHtml('coding');
  assert.equal((html.match(/Served here \(7 d\):/g) || []).length, 3);
  assert.match(html, /m4 via role · 4 calls/);
  assert.match(html, /m3 via role · 3 calls/);
  assert.match(html, /m2 via role · 2 calls/);
  assert.doesNotMatch(html, /m1 via role/);
  // No serving data -> no line at all.
  ctx.MODELS_DEFAULTS.serving = null;
  assert.equal(ctx.modelsDefaultsServingHtml('coding'), '');
});

test('the role row renders the serving line under the price/usage row', () => {
  const ctx = loadDefaults();
  ctx.MODELS_DEFAULTS.serving = SERVING_FIXTURE;
  const row = {
    role: 'background', model_id: 'deepseek-ai/DeepSeek-V4.1-Flash', provider_type: 'modal', source: 'default', stale: false,
    price: { input_per_1m: 1, output_per_1m: 5 }, usage_7d: { requests: 5, cost_usd: 0.01, unpriced: 0 }, tasks: [],
  };
  const html = ctx.modelsDefaultsRowHtml(row);
  assert.match(html, /data-role-serving-fallback/);
  assert.match(html, /Served here \(7 d\): claude-haiku-4-5-20251001 via default · 3 calls/);
});

// ---------------------------------------------------------------------------
// Coding's empty row is a stored FOLLOW of chat: the
// label names the model chat resolves to, and choosing it saves {followsTask:'chat'}. Background's
// empty row stops claiming a fallback that does not exist (truthful "Not set"), and its clear uses
// the body the pool's clear already uses. (Moved out of tests/models-portkey-ui.test.js, which is
// at its file-size cap; the loader here mounts the same physical models-defaults.js.)
// ---------------------------------------------------------------------------
const JSON_RES = (status, body) => ({ ok: status < 400, status, json: async () => body });

// chat = coding's leader; background = judge's leader (FOLLOWABLE = {coding:'chat', judge:'background'}).
function followsFixture({ chatModel = 'model-chat', backgroundModel = null } = {}) {
  const base = { registry_id: null, route_mode: 'auto', provider_type: 'deepseek', source: 'default', stale: false, price: null, usage_7d: { requests: 0, cost_usd: 0, unpriced: 0 }, tasks: [] };
  return {
    roles: [
      { ...base, role: 'chat', model_id: chatModel, identity_id: chatModel ? 'id-chat' : null },
      { ...base, role: 'coding', model_id: chatModel, identity_id: chatModel ? 'id-chat' : null, follows_task: 'chat' },
      { ...base, role: 'background', model_id: backgroundModel, identity_id: backgroundModel ? 'id-background' : null, follows_task: null },
      { ...base, role: 'judge', model_id: backgroundModel, identity_id: backgroundModel ? 'id-background' : null, follows_task: 'background' },
    ],
    strict_tasks: [], embeddings: { model: 'nomic' }, window: {},
  };
}

test('a coding row that follows chat reads "Same as Chat · <chat model id>", else "not set", else plain "Same as Chat"', () => {
  const mounted = [];
  const ctx = loadDefaults({ CtmModelPicker: { field: (host, spec) => { mounted.push(spec); return { destroy: () => {} }; } } });
  const mountCoding = () => ctx._modelsDefaultsMountField({}, 'coding', null, ctx.MODELS_DEFAULTS.data.roles.find((r) => r.role === 'coding'), { querySelector: () => null });

  // following: the label names the model chat resolves to (the same text the chat row header prints)
  ctx.MODELS_DEFAULTS.data = followsFixture({ chatModel: 'example-model-flash' });
  mountCoding();
  assert.equal(mounted[0].value, null, 'a follower holds no choice of its own');
  assert.deepEqual({ ...mounted[0].empty }, { label: 'Same as Chat · example-model-flash' });

  // chat is blank: the follow is visible but names nothing yet
  mounted.length = 0;
  ctx.MODELS_DEFAULTS.data = followsFixture({ chatModel: null });
  mountCoding();
  assert.deepEqual({ ...mounted[0].empty }, { label: 'Same as Chat · not set' });

  // coding is its own choice (no marker): the plain relative label
  mounted.length = 0;
  ctx.MODELS_DEFAULTS.data = followsFixture({ chatModel: 'example-model-flash' });
  ctx.MODELS_DEFAULTS.data.roles.find((r) => r.role === 'coding').follows_task = null;
  mountCoding();
  assert.deepEqual({ ...mounted[0].empty }, { label: 'Same as Chat' });
});

test('choosing the coding empty row PUTs {taskType:\'coding\', followsTask:\'chat\'}', async () => {
  const requests = [];
  const ctx = loadDefaults({
    fetch: async (url, opts) => {
      requests.push({ method: (opts && opts.method) || 'GET', body: opts && opts.body ? JSON.parse(opts.body) : null });
      return opts && opts.method === 'PUT' ? JSON_RES(200, { ok: true }) : JSON_RES(200, followsFixture());
    },
  });
  ctx.MODELS_DEFAULTS.data = followsFixture();
  ctx.MODELS_DEFAULTS.host = { querySelector: () => null };
  assert.equal((await ctx.modelsDefaultsApply('coding', null, null, { querySelector: () => null }, {})).ok, true);
  const puts = requests.filter((r) => r.method === 'PUT');
  assert.equal(puts.length, 1);
  assert.deepEqual(puts[0].body, { taskType: 'coding', followsTask: 'chat' });
});

test('the background empty label is "Not set" and choosing it PUTs the clear body (never identity_required)', async () => {
  const mounted = [];
  const requests = [];
  const ctx = loadDefaults({
    CtmModelPicker: { field: (host, spec) => { mounted.push(spec); return { destroy: () => {} }; } },
    fetch: async (url, opts) => {
      requests.push({ method: (opts && opts.method) || 'GET', body: opts && opts.body ? JSON.parse(opts.body) : null });
      return opts && opts.method === 'PUT' ? JSON_RES(200, { ok: true }) : JSON_RES(200, followsFixture());
    },
  });
  ctx.MODELS_DEFAULTS.data = followsFixture();
  ctx.MODELS_DEFAULTS.host = { querySelector: () => null };
  ctx._modelsDefaultsMountField({}, 'background', null, ctx.MODELS_DEFAULTS.data.roles.find((r) => r.role === 'background'), { querySelector: () => null });
  assert.deepEqual({ ...mounted[0].empty }, { label: 'Not set' });
  assert.equal((await ctx.modelsDefaultsApply('background', null, null, { querySelector: () => null }, {})).ok, true);
  const puts = requests.filter((r) => r.method === 'PUT');
  assert.deepEqual(puts[0].body, { taskType: 'background', routeMode: 'pinned', modelRegistryId: null });
  assert.equal(puts[0].body.identityId, undefined, 'the clear body never carries an identity that would 400');
});

test('every role and task save routes through modelsDefaultsPutChoice, exported on window', async () => {
  const ctx = loadDefaults({
    window: {},
    fetch: async (url, opts) => (opts && opts.method === 'PUT' ? JSON_RES(200, { ok: true }) : JSON_RES(200, followsFixture())),
  });
  assert.equal(typeof ctx.modelsDefaultsPutChoice, 'function');
  assert.equal(ctx.window.modelsDefaultsPutChoice, ctx.modelsDefaultsPutChoice, 'the helper is exported on window');
  const calls = [];
  const real = ctx.modelsDefaultsPutChoice;
  ctx.modelsDefaultsPutChoice = function(taskType, choice, opts) { calls.push({ taskType, choice, opts }); return real(taskType, choice, opts); };
  ctx.MODELS_DEFAULTS.data = followsFixture();
  ctx.MODELS_DEFAULTS.host = { querySelector: () => null };
  const row = { querySelector: () => null };
  await ctx.modelsDefaultsApply('coding', null, { identity_id: 'id-coding', route: 'auto' }, row, {});
  await ctx.modelsDefaultsApply('coding', 't-coding', { identity_id: 'id-coding', route: 'auto' }, row, {});
  assert.deepEqual(calls.map((c) => c.taskType), ['coding', 't-coding'], 'the role save and the task save both go through the helper');
});

test('the 409 verdict carries opts.ackMessage(data); acknowledgePaid adds acknowledge_paid:true', async () => {
  const requests = [];
  const ctx = loadDefaults({
    fetch: async (url, opts) => {
      const body = opts && opts.body ? JSON.parse(opts.body) : null;
      requests.push(body);
      if (opts && opts.method === 'PUT') return body.acknowledge_paid ? JSON_RES(200, { ok: true }) : JSON_RES(409, { error: 'paid_route_needs_ack', estimated_calls: 7 });
      return JSON_RES(200, followsFixture());
    },
  });
  const first = await ctx.modelsDefaultsPutChoice('chat', { identity_id: 'id-chat', route: 'auto' }, { ackMessage: (data) => 'Uses a paid route: about ' + data.estimated_calls + ' calls.' });
  assert.equal(first.ok, false);
  assert.equal(first.needsAck, true);
  assert.equal(first.message, 'Uses a paid route: about 7 calls.');
  assert.equal(first.data.estimated_calls, 7);
  const dflt = await ctx.modelsDefaultsPutChoice('chat', { identity_id: 'id-chat', route: 'auto' }, {});
  assert.equal(dflt.message, 'Uses a paid route', 'no ackMessage: the helper supplies the default text');
  await ctx.modelsDefaultsPutChoice('chat', { identity_id: 'id-chat', route: 'auto' }, { acknowledgePaid: true });
  assert.equal(requests[2].acknowledge_paid, true);
});

test('_modelsDefaultsStoredChoice is null while the row follows chat', () => {
  const ctx = loadDefaults();
  assert.equal(ctx._modelsDefaultsStoredChoice({ identity_id: 'id-chat', registry_id: null, route_mode: 'auto', follows_task: 'chat' }), null);
  assert.deepEqual(
    { ...ctx._modelsDefaultsStoredChoice({ identity_id: 'id-coding', registry_id: null, route_mode: 'auto', follows_task: null }) },
    { identity_id: 'id-coding', route: 'auto' },
  );
});

// ---------------------------------------------------------------------------
// A FOURTH role, Judge, on the same shared picker, and the follower label generalized from a
// hard-coded "Same as Chat" to the relation table FOLLOWABLE = { coding: 'chat', judge: 'background' }.
// The Judge card renders; a following judge row reads "Same as Background · <background>";
// choosing its empty row PUTs {taskType:'judge', followsTask:'background'}; an explicit pick shows it.
// ---------------------------------------------------------------------------
test('the Judge card renders with the shared picker', () => {
  const mounted = [];
  const ctx = loadDefaults({ CtmModelPicker: { field: (host, spec) => { mounted.push(spec); return { destroy: () => {} }; } } });
  ctx.MODELS_DEFAULTS.data = followsFixture({ backgroundModel: 'model-background' });
  const row = ctx.MODELS_DEFAULTS.data.roles.find((r) => r.role === 'judge');
  const html = ctx.modelsDefaultsRowHtml(row);
  assert.match(html, /data-role-row="judge"/);
  assert.match(html, />Judge</, 'the card label is Judge');
  assert.match(html, /Grades generated text in evals \(voice eval, memory judge\)/, 'the card hint is the judge copy');
  assert.match(html, /data-role-purpose="role:judge"/, 'the row mounts the shared picker for role:judge');
  // The same mount the page performs for the row.
  ctx._modelsDefaultsMountField({}, 'judge', null, row, { querySelector: () => null });
  assert.equal(mounted.length, 1);
  assert.equal(mounted[0].purpose, 'role:judge');
  assert.equal(mounted[0].label, 'Judge model');
});

test('a judge row that follows background reads "Same as Background · <background display>", else "not set", else plain "Same as Background"', () => {
  const mounted = [];
  const ctx = loadDefaults({ CtmModelPicker: { field: (host, spec) => { mounted.push(spec); return { destroy: () => {} }; } } });
  const mountJudge = () => ctx._modelsDefaultsMountField({}, 'judge', null, ctx.MODELS_DEFAULTS.data.roles.find((r) => r.role === 'judge'), { querySelector: () => null });

  // following: the label names the model background resolves to (the same text the background row header prints)
  ctx.MODELS_DEFAULTS.data = followsFixture({ backgroundModel: 'model-background' });
  mountJudge();
  assert.equal(mounted[0].value, null, 'a follower holds no choice of its own');
  assert.deepEqual({ ...mounted[0].empty }, { label: 'Same as Background · model-background' });

  // background is blank: the follow is visible but names nothing yet
  mounted.length = 0;
  ctx.MODELS_DEFAULTS.data = followsFixture({ backgroundModel: null });
  mountJudge();
  assert.deepEqual({ ...mounted[0].empty }, { label: 'Same as Background · not set' });

  // judge is its own choice (no marker): the plain relative label
  mounted.length = 0;
  ctx.MODELS_DEFAULTS.data = followsFixture({ backgroundModel: 'model-background' });
  ctx.MODELS_DEFAULTS.data.roles.find((r) => r.role === 'judge').follows_task = null;
  mountJudge();
  assert.deepEqual({ ...mounted[0].empty }, { label: 'Same as Background' });
});

test("choosing the judge empty row PUTs {taskType:'judge', followsTask:'background'}", async () => {
  const requests = [];
  const ctx = loadDefaults({
    fetch: async (url, opts) => {
      requests.push({ method: (opts && opts.method) || 'GET', body: opts && opts.body ? JSON.parse(opts.body) : null });
      return opts && opts.method === 'PUT' ? JSON_RES(200, { ok: true }) : JSON_RES(200, followsFixture());
    },
  });
  ctx.MODELS_DEFAULTS.data = followsFixture();
  ctx.MODELS_DEFAULTS.host = { querySelector: () => null };
  assert.equal((await ctx.modelsDefaultsApply('judge', null, null, { querySelector: () => null }, {})).ok, true);
  const puts = requests.filter((r) => r.method === 'PUT');
  assert.equal(puts.length, 1);
  assert.deepEqual(puts[0].body, { taskType: 'judge', followsTask: 'background' });
});

test('a judge row with an explicit pick shows the pick and holds the stored choice', () => {
  const mounted = [];
  const ctx = loadDefaults({ CtmModelPicker: { field: (host, spec) => { mounted.push(spec); return { destroy: () => {} }; } } });
  ctx.MODELS_DEFAULTS.data = followsFixture({ backgroundModel: 'model-background' });
  const explicit = { role: 'judge', model_id: 'judge-model-x', provider_type: 'modal', source: 'role', stale: false, price: null, usage_7d: { requests: 0, cost_usd: 0, unpriced: 0 }, tasks: [], identity_id: 'id-judge', registry_id: 'reg-judge', route_mode: 'pinned', follows_task: null };
  // The row header names the picked model...
  assert.match(ctx.modelsDefaultsRowHtml(explicit), /judge-model-x/);
  // ...and the field opens on the stored choice, with the plain relative empty row.
  ctx._modelsDefaultsMountField({}, 'judge', null, explicit, { querySelector: () => null });
  assert.deepEqual({ ...mounted[0].value }, { identity_id: 'id-judge', route: 'reg-judge' });
  assert.deepEqual({ ...mounted[0].empty }, { label: 'Same as Background' });
});

test('coding still reads "Same as Chat ..." and background still reads "Not set" under the generalized label', () => {
  const mounted = [];
  const ctx = loadDefaults({ CtmModelPicker: { field: (host, spec) => { mounted.push(spec); return { destroy: () => {} }; } } });
  ctx.MODELS_DEFAULTS.data = followsFixture({ chatModel: 'model-chat', backgroundModel: 'model-background' });
  const row = (role) => ctx.MODELS_DEFAULTS.data.roles.find((r) => r.role === role);
  ctx._modelsDefaultsMountField({}, 'coding', null, row('coding'), { querySelector: () => null });
  ctx._modelsDefaultsMountField({}, 'background', null, row('background'), { querySelector: () => null });
  assert.deepEqual({ ...mounted[0].empty }, { label: 'Same as Chat · model-chat' });
  assert.deepEqual({ ...mounted[1].empty }, { label: 'Not set' });
});

test('the follow relation prefers the roles payload\'s own `followable` when the route sends one', () => {
  const mounted = [];
  const ctx = loadDefaults({ CtmModelPicker: { field: (host, spec) => { mounted.push(spec); return { destroy: () => {} }; } } });
  ctx.MODELS_DEFAULTS.data = followsFixture({ backgroundModel: 'model-background' });
  ctx.MODELS_DEFAULTS.data.followable = { judge: 'chat' };
  const judge = ctx.MODELS_DEFAULTS.data.roles.find((r) => r.role === 'judge');
  judge.follows_task = 'chat';
  ctx._modelsDefaultsMountField({}, 'judge', null, judge, { querySelector: () => null });
  assert.deepEqual({ ...mounted[0].empty }, { label: 'Same as Chat · model-chat' });
});

// ---------------------------------------------------------------------------
// The serving line gains mean input-side tokens per call and dollars, and a second, RELATIVE red
// condition when one group of a role is far larger per call than a sibling, or the role has refused
// calls in the last 24 h. Every id/value below is made up.
// ---------------------------------------------------------------------------
function overheadRows(avgs) {
  return avgs.map((a) => ({ role: 'background', pinSource: 'role', provider_type: 'made-up-p', model_id: 'm' + a, calls: 5, last_at: 'x', avg_input_tokens: a, cost_usd: 0 }));
}

test('means 500 and 48000 -> overhead true, the element carries data-role-serving-overhead, the line names tokens and dollars', () => {
  const ctx = loadDefaults();
  ctx.MODELS_DEFAULTS.serving = { days: 7, refused: [], roles: [
    { role: 'background', pinSource: 'role', provider_type: 'made-up-p', model_id: 'm-small', calls: 2, last_at: 'x', avg_input_tokens: 500, cost_usd: 0.02 },
    { role: 'background', pinSource: 'role', provider_type: 'made-up-p', model_id: 'm-big', calls: 2, last_at: 'x', avg_input_tokens: 48000, cost_usd: 1 },
  ] };
  assert.equal(ctx.modelsDefaultsServingIsOverhead(ctx.modelsDefaultsServingRows('background')), true);
  const html = ctx.modelsDefaultsServingHtml('background');
  assert.match(html, /data-role-serving-overhead/);
  assert.match(html, /m-big via role · 2 calls · 48000 tokens\/call · \$1\.00/);
  assert.match(html, /m-small via role · 2 calls · 500 tokens\/call · \$0\.02/);
  // The tooltip states the two numbers (the largest and the smallest mean).
  assert.match(html, /title="One group of background averages 48000 tokens\/call, about 96x the smallest mean \(500 tokens\/call\)\."/);
});

test('the overhead rule is 8000 tokens AND 8x the smallest mean (500 vs 2746, 651 alone, 9000 alone -> not red)', () => {
  const ctx = loadDefaults();
  assert.equal(ctx.modelsDefaultsServingIsOverhead(overheadRows([500, 2746])), false, '2746 is below the 8000 floor');
  assert.equal(ctx.modelsDefaultsServingIsOverhead(overheadRows([651])), false, 'a lone group is its own smallest mean');
  assert.equal(ctx.modelsDefaultsServingIsOverhead(overheadRows([9000])), false, 'a lone group has no sibling to compare');
  assert.equal(ctx.modelsDefaultsServingIsOverhead(overheadRows([500, 7999])), false, '7999 is still below the floor');
  assert.equal(ctx.modelsDefaultsServingIsOverhead(overheadRows([500, 8000])), true, 'exactly 8000 at 16x the 500 sibling is overhead');
  // The rendered line stays in the dim colour for the two non-trips (no fallback: pinSource 'role').
  ctx.MODELS_DEFAULTS.serving = { days: 7, roles: overheadRows([500, 2746]) };
  const html = ctx.modelsDefaultsServingHtml('background');
  assert.doesNotMatch(html, /data-role-serving-overhead/);
  assert.doesNotMatch(html, /#f7768e/);
});

test('three refused rows in the last 24 h -> data-role-serving-refused and "3 refused in 24 h" in the danger colour', () => {
  const ctx = loadDefaults();
  ctx.MODELS_DEFAULTS.serving = { days: 7, refused: [{ role: 'background', refused_24h: 3 }], roles: [
    { role: 'background', pinSource: 'role', provider_type: 'made-up-p', model_id: 'm-bg', calls: 2, last_at: 'x', avg_input_tokens: 500, cost_usd: 0.01 },
    { role: 'chat', pinSource: 'role', provider_type: 'made-up-p', model_id: 'm-chat', calls: 2, last_at: 'x', avg_input_tokens: 500, cost_usd: 0.01 },
  ] };
  const html = ctx.modelsDefaultsServingHtml('background');
  assert.match(html, /data-role-serving-refused/);
  assert.match(html, /3 refused in 24 h/);
  assert.match(html, /color:#f7768e/, 'the refused line is drawn in the danger colour');
  assert.match(html, /title="3 calls for background were refused in the last 24 h\."/);
  // A role with no refused entry carries neither the marker nor the count.
  const chat = ctx.modelsDefaultsServingHtml('chat');
  assert.doesNotMatch(chat, /data-role-serving-refused/);
  assert.doesNotMatch(chat, /refused in 24 h/);
});

test('a group with mean null, and again with mean 0, does not open the overhead rule for a 9000-token sibling', () => {
  const ctx = loadDefaults();
  const served = { role: 'background', pinSource: 'role', provider_type: 'made-up-p', model_id: 'm-big', calls: 5, last_at: 'x', avg_input_tokens: 9000, cost_usd: 0 };
  const nullMean = { role: 'background', pinSource: 'unset', provider_type: 'made-up-p', model_id: 'm-none', calls: 9, last_at: 'x', avg_input_tokens: null, cost_usd: 0 };
  assert.equal(ctx.modelsDefaultsServingIsOverhead([served, nullMean]), false, 'a null mean is not a served mean');
  ctx.MODELS_DEFAULTS.serving = { days: 7, refused: [], roles: [served, nullMean] };
  assert.doesNotMatch(ctx.modelsDefaultsServingHtml('background'), /data-role-serving-overhead/);
  // The same group with a 0 mean (the pre-NULLIF route): the 9000 sibling must stay un-red.
  const zeroMean = Object.assign({}, nullMean, { avg_input_tokens: 0 });
  assert.equal(ctx.modelsDefaultsServingIsOverhead([served, zeroMean]), false, 'a zero mean is not a served mean');
  ctx.MODELS_DEFAULTS.serving = { days: 7, refused: [], roles: [served, zeroMean] };
  assert.doesNotMatch(ctx.modelsDefaultsServingHtml('background'), /data-role-serving-overhead/);
});

test('48000 and 500 stay overhead when a third zero-mean group joins, and the tip states 48000 and 500', () => {
  const ctx = loadDefaults();
  ctx.MODELS_DEFAULTS.serving = { days: 7, refused: [], roles: [
    { role: 'background', pinSource: 'role', provider_type: 'made-up-p', model_id: 'm-big', calls: 2, last_at: 'x', avg_input_tokens: 48000, cost_usd: 1 },
    { role: 'background', pinSource: 'role', provider_type: 'made-up-p', model_id: 'm-small', calls: 2, last_at: 'x', avg_input_tokens: 500, cost_usd: 0.02 },
    { role: 'background', pinSource: 'role', provider_type: 'made-up-p', model_id: 'm-none', calls: 4, last_at: 'x', avg_input_tokens: 0, cost_usd: 0 },
  ] };
  assert.equal(ctx.modelsDefaultsServingIsOverhead(ctx.modelsDefaultsServingRows('background')), true);
  const html = ctx.modelsDefaultsServingHtml('background');
  assert.match(html, /data-role-serving-overhead/);
  assert.match(html, /title="One group of background averages 48000 tokens\/call, about 96x the smallest mean \(500 tokens\/call\)\."/);
});

test('the refused tip is singular for one call and plural above one', () => {
  const ctx = loadDefaults();
  const row = { role: 'background', pinSource: 'role', provider_type: 'made-up-p', model_id: 'm-bg', calls: 2, last_at: 'x', avg_input_tokens: 500, cost_usd: 0.01 };
  ctx.MODELS_DEFAULTS.serving = { days: 7, refused: [{ role: 'background', refused_24h: 1 }], roles: [row] };
  assert.match(ctx.modelsDefaultsServingHtml('background'), /title="1 call for background was refused in the last 24 h\."/);
  ctx.MODELS_DEFAULTS.serving = { days: 7, refused: [{ role: 'background', refused_24h: 2 }], roles: [row] };
  assert.match(ctx.modelsDefaultsServingHtml('background'), /title="2 calls for background were refused in the last 24 h\."/);
});

test('a response without avg_input_tokens/cost_usd renders the line as before and is never red for overhead', () => {
  const ctx = loadDefaults();
  ctx.MODELS_DEFAULTS.serving = { days: 7, roles: [
    { role: 'background', pinSource: 'role', provider_type: 'made-up-p', model_id: 'm', calls: 5, last_at: 'x' },
    { role: 'background', pinSource: 'explicit', provider_type: 'made-up-p', model_id: 'm-null', calls: 1, last_at: 'x', avg_input_tokens: null, cost_usd: null },
  ] };
  assert.equal(ctx.modelsDefaultsServingIsOverhead(ctx.modelsDefaultsServingRows('background')), false);
  const html = ctx.modelsDefaultsServingHtml('background');
  assert.match(html, /Served here \(7 d\): m via role · 5 calls</);
  assert.match(html, /Served here \(7 d\): m-null via explicit · 1 calls</);
  assert.doesNotMatch(html, /tokens\/call/);
  assert.doesNotMatch(html, /\$/);
  assert.doesNotMatch(html, /data-role-serving-overhead/);
  assert.doesNotMatch(html, /#f7768e/);
});

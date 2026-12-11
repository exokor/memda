'use strict';

// Split out of tests/models-usage-tab-load.test.js by responsibility (that file sits at its
// 1500-line cap).
//
// The fleet-wide hub chip, public/js/app/usage-limit-chip.js — one `/api/machines` read per
// cycle, then one `?machine=<id>` episodes read per REACHABLE box, rendered from the same
// pollServiceStatus() cycle as the banners, "Resume all" posting {signal:'owner'} to the owning box.
// The AI Providers limits panel rendered out of public/js/app/models-tab/parts/*.js — account
// label, limit kind, reset time, session counts, the label PUT, and the shortcut into the provider's
// EXISTING login control. Synthetic ids only: a served episode key and identity ref are sha256 hex in
// production, never these.
const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { captureFrontendProgram, runFrontendProgram, readFrontendSource } = require('../bin/frontend-source');

let modelsTabProgram;
test.before(async () => { modelsTabProgram = await captureFrontendProgram('js/app/models-tab.js'); });

// Same shape as the loader in tests/models-usage-tab-load.test.js: run the LOGICAL (pre-split) source
// once, then re-install the unit collaborators so the program's own top-level writes do not win.
function loadModelsTabProgram(context) {
  const fixtures = { ...context };
  context.localStorage = context.localStorage || { getItem: () => null, setItem() {}, removeItem() {} };
  runFrontendProgram(modelsTabProgram, context);
  Object.assign(context, fixtures); // same unit collaborators, installed after one complete Script
  return context;
}

// ---- The fleet-wide usage-limit chip and the AI Providers limits panel ----
// Synthetic ids only: a served episode key is sha256 hex in production, and the account is addressed by
// a small ordinal (`accountKey`), never by an identity hash.
const USAGE_LIMIT_RESET_MS = Date.UTC(2026, 11, 6, 19, 0, 0);
const USAGE_LIMIT_KEY = 'f'.repeat(64);
const escapeRe = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const zoneAbbreviation = (ms) => new Intl.DateTimeFormat(undefined, { timeZoneName: 'shortGeneric' })
  .formatToParts(new Date(ms)).find((part) => part.type === 'timeZoneName').value;

// EXACTLY the shape `service.list()` serves — key, machineId, providerId, providerLabel, accountKey,
// accountLabel, limitKind, resetsAtMs, resetDisplay, confirmedAt, confirmAgeMs, openedAt, disprovedAtMs,
// sessions — and no `identityRef`. The "fixtures match the served shape" test below rebuilds a row from
// the REAL service and asserts the two key sets are equal, so this literal cannot drift away from the
// wire unnoticed. Later additions: `confirmedAt`/`confirmAgeMs`, `machineId`, and `openedAt`
// (the store's first-fact clock, for a refusal's `ageMs`), plus `disprovedAtMs`: null when no later
// successful turn end has disproved the episode for placement.
function servedRowKeys() {
  return ['key', 'machineId', 'providerId', 'providerLabel', 'accountKey', 'accountLabel', 'limitKind', 'resetsAtMs', 'resetDisplay', 'confirmedAt', 'confirmAgeMs', 'openedAt', 'disprovedAtMs', 'sessions'];
}

function usageLimitEpisodeRow(overrides) {
  return Object.assign({
    key: USAGE_LIMIT_KEY, machineId: 'ctm-synthetic-self-3456', providerId: 'claude', providerLabel: 'Claude Code',
    accountKey: '1', accountLabel: 'Account 1', limitKind: 'weekly', resetsAtMs: USAGE_LIMIT_RESET_MS,
    resetDisplay: 'Sun 11:00 AM',
    confirmedAt: USAGE_LIMIT_RESET_MS - 5 * 60 * 1000,
    confirmAgeMs: 5 * 60 * 1000,
    openedAt: USAGE_LIMIT_RESET_MS - 40 * 60 * 1000,
    disprovedAtMs: null,
    sessions: [
      { ctmSessionId: 'ctm-synthetic-self-1', kind: 'coding', ui: 'claude', state: 'paused', skipReason: null },
      { ctmSessionId: 'ctm-synthetic-self-2', kind: 'coding', ui: 'claude', state: 'paused', skipReason: null },
    ],
  }, overrides || {});
}

// The chip is its own classic script (public/js/app/usage-limit-chip.js); its pure helpers and its
// writers are all top-level, so a bare context is enough.
function loadUsageLimitChip(extra) {
  const source = readFrontendSource('js/app/usage-limit-chip.js');
  const context = Object.assign({
    window: {}, state: { token: 'synthetic-token' }, console, setTimeout, clearTimeout,
    document: { getElementById: () => null }, toast: () => {},
  }, extra || {});
  vm.runInNewContext(`${source}\nthis.CTMUsageLimit = window.CTMUsageLimit;`, context, { filename: 'usage-limit-chip.js' });
  return context;
}

test('the chip reads /api/machines once, then one episodes read per REACHABLE box', async () => {
  const calls = [];
  // `reachable` is the ONLY dialled health (lib/fleet-hub.js:95-100). `unknown` is a box this hub
  // has never read, so it is skipped too.
  const machines = { machines: [
    { instanceId: 'peer-one', displayName: 'Peer One', health: 'reachable' },
    { instanceId: 'peer-two', displayName: 'Peer Two', health: 'unreachable' },
    { instanceId: 'peer-three', displayName: 'Peer Three', health: 'unknown' },
    { instanceId: 'peer-four', displayName: 'Peer Four', health: 'unhealthy' },
    { instanceId: 'peer-five', displayName: 'Peer Five', health: 'restarting' },
    { displayName: 'No id', health: 'reachable' },
  ] };
  const peerRow = usageLimitEpisodeRow({ key: 'd'.repeat(64), providerId: 'codex', providerLabel: 'Codex', limitKind: 'hourly',
    sessions: [{ ctmSessionId: 'ctm-synthetic-peer-1', kind: 'coding', ui: 'codex', state: 'paused', skipReason: null }] });
  const context = loadUsageLimitChip({
    fetch: async (url) => {
      calls.push(url);
      if (url.includes('/api/machines')) return { ok: true, status: 200, json: async () => machines };
      if (url.includes('machine=peer-one')) return { ok: true, status: 200, json: async () => ({ episodes: [peerRow] }) };
      if (url.includes('machine=')) throw new Error('a box the hub cannot reach must not be dialled');
      return { ok: true, status: 200, json: async () => ({ episodes: [usageLimitEpisodeRow({})] }) };
    },
  });
  const episodes = await context.CTMUsageLimit.poll();
  assert.equal(calls.filter((url) => url.includes('/api/machines')).length, 1, 'exactly one machines read per poll');
  assert.equal(calls.includes('/api/usage-limit/episodes?token=synthetic-token'), true, 'this box is always read');
  assert.equal(calls.includes('/api/usage-limit/episodes?token=synthetic-token&machine=peer-one'), true, 'a reachable peer is read');
  assert.equal(calls.some((url) => /peer-two|peer-three|peer-four|peer-five/.test(url)), false);
  assert.equal(episodes.map((episode) => episode.machineId).join(','), ',peer-one');
  const text = context.CTMUsageLimit.chipText(episodes);
  assert.match(text, /^3 sessions paused on a usage limit · Claude Code weekly · resets /);
  assert.match(text, /Codex hourly · resets /);
  assert.equal(text.includes('@'), false, 'no email in the chip');
  assert.match(text, new RegExp(escapeRe(zoneAbbreviation(USAGE_LIMIT_RESET_MS))), 'the reset time names the viewer\'s own zone');
});

test('the reachability rule is the hub\'s single literal, and the row carries no identity', async () => {
  const reachable = loadUsageLimitChip().CTMUsageLimit.boxReachable;
  assert.equal(reachable({ instanceId: 'peer-one', health: 'reachable' }), true);
  for (const health of ['unreachable', 'unknown', 'unhealthy', 'restarting', '', undefined]) {
    assert.equal(reachable({ instanceId: 'peer-one', health }), false, `health ${JSON.stringify(health)} is not reachable`);
  }
  assert.equal(reachable({ instanceId: '', health: 'reachable' }), false);
  assert.equal(reachable(null), false);
  // The normalized row keeps `accountKey` and never invents an `identityRef`.
  const row = loadUsageLimitChip().CTMUsageLimit.normalizeEpisode(usageLimitEpisodeRow({}), '', 'this box');
  assert.equal(row.accountKey, '1');
  assert.equal('identityRef' in row, false, 'no identity ref is carried into the client at all');
});

test('the fixtures are the served list() shape exactly, checked against the real service', async () => {
  const { createUsageLimitService } = require('../lib/usage-limit/service');
  const service = createUsageLimitService({
    now: () => 0, machineId: () => 'box-one', timeZone: 'UTC',
    flags: { usageLimitEnabled: () => true, usageLimitAutoResetEnabled: () => true, usageLimitAutoAccountEnabled: () => true },
    dialogQuietMs: 30_000, delay: () => Promise.resolve(),
    adapterFor: (providerId) => ({
      displayName: 'Claude Code',
      factFromHook: () => ({ providerId, limitKind: 'weekly', resetsAtMs: 1, resetText: '9am', source: 'hook' }),
    }),
    getSession: () => ({ id: 'ctm-synthetic-1', providerId: 'claude-code' }),
    readScreen: () => ({ text: '', rows: null }),
    writeKey: () => {}, submitPrompt: () => {},
    providerOf: (session) => session.providerId,
    kindOf: () => 'coding',
  });
  service.onHook('claude-code', 'ctm-synthetic-1', 'stop', {});
  const [served] = service.list();
  assert.equal(served.providerLabel, 'Claude Code', 'providerLabel comes from the ADAPTER displayName');
  assert.deepEqual(Object.keys(served).sort(), servedRowKeys().sort());
  assert.deepEqual(Object.keys(served.sessions[0]).sort(), ['ctmSessionId', 'kind', 'skipReason', 'state', 'ui']);
  assert.deepEqual(Object.keys(usageLimitEpisodeRow()).sort(), servedRowKeys().sort());
  assert.deepEqual(Object.keys(usageLimitEpisodeRow().sessions[0]).sort(), Object.keys(served.sessions[0]).sort());
  assert.equal('identityRef' in served, false, 'the served row never carries a raw identity ref');
});

test('a poll already in flight makes the next cycle a no-op', async () => {
  const calls = [];
  let release = null;
  const context = loadUsageLimitChip({
    fetch: async (url) => {
      calls.push(url);
      if (url.includes('/api/machines')) await new Promise((resolve) => { release = resolve; });
      return { ok: true, status: 200, json: async () => ({ machines: [] }) };
    },
  });
  const first = context.CTMUsageLimit.poll();
  const second = context.CTMUsageLimit.poll();
  release();
  await Promise.all([first, second]);
  assert.equal(calls.filter((url) => url.includes('/api/machines')).length, 1, 'the second call skipped the cycle');
});

test('several episodes collapse to three lines plus the overflow count', () => {
  const context = loadUsageLimitChip();
  const episodes = ['a', 'b', 'c', 'd'].map((letter, index) => context.CTMUsageLimit.normalizeEpisode(usageLimitEpisodeRow({
    key: letter.repeat(64), providerLabel: 'Provider ' + (index + 1),
    sessions: [{ ctmSessionId: 'ctm-synthetic-' + index, kind: 'coding', ui: 'claude', state: 'paused' }],
  }), '', 'this box'));
  const text = context.CTMUsageLimit.chipText(episodes);
  assert.match(text, /^4 sessions paused on a usage limit · /);
  assert.equal((text.match(/resets /g) || []).length, 3, 'three lines at most');
  assert.match(text, /\+1 more$/);
  assert.equal(context.CTMUsageLimit.chipText([]), '');
  assert.equal(context.CTMUsageLimit.episodeLine({ providerLabel: 'Codex', limitKind: 'hourly', resetsAtMs: null, resetText: 'in 3 hours' }), 'Codex hourly · resets in 3 hours');
  assert.equal(context.CTMUsageLimit.localResetText(0), '');
  const single = context.CTMUsageLimit.normalizeEpisode(usageLimitEpisodeRow({ sessions: [{ ctmSessionId: 'ctm-synthetic-one', kind: 'coding', state: 'paused' }] }), '', 'this box');
  assert.match(context.CTMUsageLimit.chipText([single]), /^1 session paused on a usage limit · /);
});

test('the chip hides itself and its Resume-all button when no episode is open', () => {
  const host = { style: {} };
  const msg = { textContent: '', title: '' };
  const resume = { style: {}, disabled: false };
  const nodes = { 'usage-limit-chip': host, 'usage-limit-chip-msg': msg, 'usage-limit-chip-resume': resume };
  const context = loadUsageLimitChip({ document: { getElementById: (id) => nodes[id] || null } });
  assert.equal(context.CTMUsageLimit.render(), null);
  assert.equal(host.style.display, 'none');
  assert.equal(resume.style.display, 'none');
  assert.equal(resume.disabled, true);
  context.CTMUsageLimit.state.episodes = [context.CTMUsageLimit.normalizeEpisode(usageLimitEpisodeRow({}), '', 'this box')];
  const text = context.CTMUsageLimit.render();
  assert.equal(host.style.display, 'flex');
  assert.equal(msg.textContent, text);
  assert.equal(msg.title, text);
  assert.equal(resume.style.display, 'inline-block');
});

test('Resume all posts {signal:"owner"} to the box that owns the episode', async () => {
  const calls = [];
  const context = loadUsageLimitChip({
    fetch: async (url, init) => {
      calls.push({ url, init });
      if (url.includes('/resume')) return { ok: true, status: 200, json: async () => ({ ok: true }) };
      if (url.includes('/api/machines')) return { ok: true, status: 200, json: async () => ({ machines: [] }) };
      return { ok: true, status: 200, json: async () => ({ episodes: [] }) };
    },
  });
  context.CTMUsageLimit.state.episodes = [context.CTMUsageLimit.normalizeEpisode(usageLimitEpisodeRow({ key: 'c'.repeat(64) }), 'peer-nine', 'Peer Nine')];
  await context.CTMUsageLimit.resumeAll();
  const post = calls.find((call) => call.init && call.init.method === 'POST');
  assert.equal(post.url, '/api/usage-limit/episodes/' + 'c'.repeat(64) + '/resume?token=synthetic-token&machine=peer-nine');
  assert.deepEqual(JSON.parse(post.init.body), { signal: 'owner' });
});

// A double-click (the onclick is invoked twice before the first chain settles) must post ONE chain.
test('two Resume-all calls in the same tick post one chain', async () => {
  const posts = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  // The box keeps serving the same two episodes, so the re-read a chain ends with re-seeds the state and
  // a later click has something to resume (the chip never invents one).
  const rows = [usageLimitEpisodeRow({ key: 'c'.repeat(64) }), usageLimitEpisodeRow({ key: 'd'.repeat(64) })];
  const context = loadUsageLimitChip({
    fetch: async (url, init) => {
      if (init && init.method === 'POST') {
        posts.push(url);
        await gate;
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      if (url.includes('/api/machines')) return { ok: true, status: 200, json: async () => ({ machines: [] }) };
      return { ok: true, status: 200, json: async () => ({ episodes: rows }) };
    },
  });
  const btn = { textContent: 'Resume all', disabled: false };
  context.CTMUsageLimit.state.episodes = rows.map((row) => context.CTMUsageLimit.normalizeEpisode(row, '', 'this box'));
  const first = context.CTMUsageLimit.resumeAll(btn);
  assert.equal(btn.disabled, true, 'the button is disabled while the chain runs');
  const second = context.CTMUsageLimit.resumeAll(btn);
  release();
  await Promise.all([first, second]);
  assert.equal(posts.length, 2, 'two episodes, two POSTs — the second click added none');
  assert.equal(context.CTMUsageLimit.state.resuming, false, 'the guard is released when the chain settles');
  assert.equal(btn.disabled, false, 'the button is re-enabled');
  // A later click is a fresh chain.
  await context.CTMUsageLimit.resumeAll(btn);
  assert.equal(posts.length, 4, 'a click after the chain settles runs normally');
});

// The write is bounded. An engine with no `AbortController` still settles on the deadline, and the
// toast names the BOX rather than a generic failure.
test('a resume that never answers settles on the deadline with "No answer from <box>"', async () => {
  const toasts = [];
  const never = () => new Promise(() => {});
  const context = loadUsageLimitChip({
    // A context WITHOUT AbortController: the deadline itself must settle the promise.
    AbortController: undefined,
    clearTimeout: () => {},
    setTimeout: (fn) => { fn(); return 0; },
    toast: (message, options) => toasts.push({ message, options }),
    fetch: async (url) => {
      if (url.includes('/resume')) return never();
      if (url.includes('/api/machines')) return { ok: true, status: 200, json: async () => ({ machines: [] }) };
      return { ok: true, status: 200, json: async () => ({ episodes: [] }) };
    },
  });
  const btn = { textContent: 'Resume all', disabled: false };
  context.CTMUsageLimit.state.episodes = [context.CTMUsageLimit.normalizeEpisode(usageLimitEpisodeRow({ key: 'c'.repeat(64) }), 'peer-nine', 'Peer Nine')];
  const result = await context.CTMUsageLimit.resumeAll(btn);
  assert.equal(result[0].result.timedOut, true, 'the write reported a deadline, not a refusal');
  assert.deepEqual(toasts.map((entry) => entry.message), ['No answer from Peer Nine.']);
  assert.equal(toasts[0].options.type, 'error');
  assert.equal(btn.disabled, false, 'a stuck box cannot leave the button disabled');
  assert.equal(context.CTMUsageLimit.state.resuming, false, 'nor leave the in-flight guard set');
});

test('a read that never answers also releases the in-flight guard', async () => {
  const context = loadUsageLimitChip({
    AbortController: undefined,
    clearTimeout: () => {},
    setTimeout: (fn) => { fn(); return 0; },
    fetch: async () => new Promise(() => {}),
  });
  await context.CTMUsageLimit.poll();
  assert.equal(context.CTMUsageLimit.state.inFlight, false, 'the read deadline always cleared the guard');
});

test('a 404 or 409 refusal is a plain message, never a thrown click', async () => {
  const cases = [
    [404, { error: 'episode_not_found' }, 'That usage limit is no longer open.'],
    [409, { error: 'episode_cleared' }, 'The usage limit already cleared on its own.'],
    [409, { error: 'resume_in_progress' }, 'A resume is already running for that limit.'],
    [503, { error: 'usage_limit_unavailable' }, 'Usage-limit resume is unavailable on that box.'],
  ];
  for (const [status, body, expected] of cases) {
    const toasts = [];
    const context = loadUsageLimitChip({
      toast: (message, options) => toasts.push({ message, options }),
      fetch: async (url) => (url.includes('/resume')
        ? { ok: false, status, json: async () => body }
        : { ok: true, status: 200, json: async () => ({ episodes: [] }) }),
    });
    context.CTMUsageLimit.state.episodes = [context.CTMUsageLimit.normalizeEpisode(usageLimitEpisodeRow({}), '', 'this box')];
    await context.CTMUsageLimit.resumeAll();
    assert.deepEqual(toasts.map((entry) => entry.message), [expected]);
    assert.equal(toasts[0].options.type, 'error');
    assert.equal(toasts[0].options.key, 'usage-limit-resume');
  }
});

// The AI Providers limits panel (public/js/app/models-tab/parts/*.js): `machineId === ''` is THIS box.
function loadUsageLimitPanel(episodes) {
  const calls = [];
  const context = {
    window: { CTMUsageLimit: { state: { episodes: episodes || [] } } },
    document: { getElementById: () => null },
    location: { hash: '' },
    state: { token: 'synthetic-token' },
    toast: () => {},
    escHtml: (value) => String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;'),
    fetch: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200, json: async () => ({ ok: true, label: 'Weekly plan' }) };
    },
    console, setTimeout, clearTimeout,
  };
  loadModelsTabProgram(context);
  context.usageLimitCalls = calls;
  return context;
}

test('the panel lists this box\'s open episodes with label, limit kind, reset time and counts', () => {
  const episode = {
    machineId: '', key: USAGE_LIMIT_KEY, providerId: 'claude', providerLabel: 'Claude Code',
    accountKey: '2', accountLabel: 'Account 2', limitKind: 'weekly',
    resetsAtMs: USAGE_LIMIT_RESET_MS, resetDisplay: 'Sun 11:00 AM',
    sessions: [
      { ctmSessionId: 'ctm-synthetic-1', kind: 'coding', ui: 'claude', state: 'paused', skipReason: null },
      { ctmSessionId: 'ctm-synthetic-2', kind: 'coding', ui: 'claude', state: 'paused', skipReason: null },
      { ctmSessionId: 'ctm-synthetic-3', kind: 'chat', ui: 'claude', state: 'skipped', skipReason: 'no_resume' },
    ],
  };
  const peer = Object.assign({}, episode, { machineId: 'peer-one', key: 'd'.repeat(64) });
  const other = Object.assign({}, episode, { providerId: 'codex', key: 'c'.repeat(64) });
  const context = loadUsageLimitPanel([episode, peer, other]);
  const preset = { id: 'claude-code', name: 'Claude Code' };
  const html = context._modelsUsageLimitPanelHtml(preset, [episode, peer, other]);
  assert.match(html, /data-usage-limit-panel="claude-code"/);
  assert.match(html, /Account 2/);
  assert.match(html, /weekly limit/);
  assert.match(html, /3 sessions/);
  assert.match(html, /by state: paused 2, skipped 1/);
  assert.match(html, /by kind: chat 1, coding 2/);
  const reset = context._modelsUsageLimitResetText(episode);
  assert.match(reset, new RegExp(escapeRe(zoneAbbreviation(USAGE_LIMIT_RESET_MS)) + '$'));
  assert.match(html, new RegExp('Resets ' + escapeRe(reset)));
  assert.match(html, /data-usage-limit-switch="claude-code"/);
  assert.match(html, /Switch account on this box/);
  assert.match(html, /own login to switch accounts/);
  // The rename field addresses the account by its served key and names itself uniquely (an a11y nit).
  assert.match(html, new RegExp('data-usage-limit-label-input="' + USAGE_LIMIT_KEY + '"'));
  assert.match(html, /aria-label="Rename account Account 2"/);
  assert.equal(html.includes('peer-one'), false, 'another box\'s episode never renders here');
  assert.equal(html.includes('ctm-synthetic-1'), false, 'session ids never ride the DOM');
  assert.equal(context._modelsUsageLimitPanelHtml({ id: 'codex', name: 'Codex' }, [peer]), '', 'a provider with no local episode renders nothing');
  assert.equal(context._modelsUsageLimitPanelHtml({ id: 'gemini', name: 'Gemini' }, [episode, peer]), '', 'an unmapped preset renders nothing');
  assert.equal(context._modelsUsageLimitResetText({ resetsAtMs: null, resetText: 'in 3 hours' }), 'in 3 hours');
});

test('"Save label" PUTs the display label to the accountKey-addressed route', async () => {
  const episode = { machineId: '', key: USAGE_LIMIT_KEY, providerId: 'claude', providerLabel: 'Claude Code', accountKey: '2', accountLabel: 'Account 2', limitKind: 'weekly', resetsAtMs: USAGE_LIMIT_RESET_MS, resetDisplay: '', sessions: [] };
  const context = loadUsageLimitPanel([episode]);
  const button = { textContent: 'Save label', disabled: false };
  const result = await context._modelsUsageLimitSaveLabel(episode, '  Weekly   plan ', button);
  assert.equal(context.usageLimitCalls.length, 1);
  const call = context.usageLimitCalls[0];
  assert.equal(call.init.method, 'PUT');
  assert.equal(call.url, '/api/usage-limit/accounts/2/label?token=synthetic-token', 'the address is the served accountKey, not an identity hash');
  assert.deepEqual(JSON.parse(call.init.body), { label: 'Weekly plan' });
  assert.equal(result.ok, true);
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, 'Save label');
  const html = context._modelsUsageLimitEpisodeHtml({ id: 'claude-code', name: 'Claude Code' }, episode);
  assert.match(html, new RegExp('data-usage-limit-label-input="' + USAGE_LIMIT_KEY + '"'));
  assert.match(html, new RegExp('data-usage-limit-label-save="' + USAGE_LIMIT_KEY + '"'));
  assert.match(html, /aria-label="Rename account Account 2"/, 'the field names the account it renames');
  assert.equal(html.includes('placeholder='), false, 'the current value is never echoed as a placeholder');
  assert.equal(html.includes('value="Account 2"'), false, 'the field starts empty');
  const other = Object.assign({}, episode, { accountKey: '3', accountLabel: 'Account 3' });
  const otherHtml = context._modelsUsageLimitEpisodeHtml({ id: 'claude-code', name: 'Claude Code' }, other);
  const namedField = (markup) => markup.match(/aria-label="Rename account [^"]*"/)[0];
  assert.notEqual(namedField(html), namedField(otherHtml), 'each account\'s field has its own accessible name');
  const unaddressable = Object.assign({}, episode, { accountKey: '' });
  assert.equal(context._modelsUsageLimitEpisodeHtml({ id: 'claude-code', name: 'Claude Code' }, unaddressable).includes('data-usage-limit-label-save'), false, 'no rename control without an addressable account');
  assert.equal(await context._modelsUsageLimitSaveLabel(unaddressable, 'x', button), null);
  assert.equal(context.usageLimitCalls.length, 1, 'an unaddressable episode sends nothing');
});

test('the label body is whitespace-collapsed and clamped to the server bound', () => {
  const { LABEL_MAX_CHARS } = require('../lib/usage-limit/service');
  const context = loadUsageLimitPanel([]);
  assert.equal(LABEL_MAX_CHARS, 120);
  assert.equal(context._modelsUsageLimitLabelPutBody('  Weekly   plan  ').label, 'Weekly plan');
  assert.equal(context._modelsUsageLimitLabelPutBody('x'.repeat(400)).label.length, LABEL_MAX_CHARS);
  assert.equal(context._modelsUsageLimitLabelPutBody(null).label, '');
  assert.equal(context._modelsUsageLimitLabelPutUrl('abc'), '/api/usage-limit/accounts/abc/label?token=synthetic-token');
  assert.equal(context._modelsUsageLimitSessionCountText(1), '1 session');
  assert.equal(context._modelsUsageLimitSessionCountText(3), '3 sessions');
  assert.equal(context._modelsUsageLimitSessionBreakdown({ sessions: [] }), '0 sessions');
});

test('an unlabelled account reads as the server\'s own "Account N"', () => {
  const { createAccountLabels } = require('../lib/usage-limit/service');
  const settings = new Map();
  const labels = createAccountLabels({
    getSetting: (key, fallback) => (settings.has(key) ? settings.get(key) : fallback),
    setSetting: (key, value) => settings.set(key, value),
    reportError: () => {},
  });
  const refA = 'a'.repeat(64);
  const refB = 'b'.repeat(64);
  assert.equal(labels.labelFor(refA), 'Account 1');
  assert.equal(labels.labelFor(refB), 'Account 2');
  assert.equal(labels.labelFor('unknown'), 'Unknown account');
  // The ordinal the label is rendered from IS the address a rename round-trips.
  assert.equal(labels.keyFor(refA), '1');
  assert.equal(labels.keyFor(refB), '2');
  assert.equal(labels.keyFor('unknown'), '', 'an unaddressable account mints no key');
  assert.equal(labels.refForKey('2'), refB);
  assert.equal(labels.refForKey('9'), '', 'a key no served row minted names nothing');
  labels.set(refA, '  Weekly   plan ');
  assert.equal(labels.labelFor(refA), 'Weekly plan');
  // A bare 64-hex ref still resolves (compatibility) ...
  assert.deepEqual(labels.set(refB, 'Direct ref'), { ok: true, label: 'Direct ref' });
  assert.equal(labels.labelFor(refB), 'Direct ref');
  // ... a key nothing served does not, and neither does a blank address.
  assert.deepEqual(labels.set('9', 'nope'), { ok: false, status: 404, code: 'account_not_found' });
  assert.deepEqual(labels.set('not-a-key', 'nope'), { ok: false, status: 404, code: 'account_not_found' });
  assert.equal(labels.set('', 'nope').code, 'identity_ref_required');
  const context = loadUsageLimitPanel([]);
  assert.equal(context._modelsUsageLimitAccountLabel({ accountLabel: labels.labelFor(refB) }), 'Direct ref');
  assert.equal(context._modelsUsageLimitAccountLabel({}), 'Unknown account');
});

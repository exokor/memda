'use strict';

// The native Connections view:
// public/js/memda/views/connections.js — the native Connections view that
// replaces the legacy MCP tab. Driven through the real DOM shim and a fake
// ctx.api that records every call. No fetch, no globals: the view must take its
// transport from ctx and its DOM from createElement/textContent.
//
// Three account cards (Slack/Gmail/Calendar) with their own state chips,
//         the mcp_gateway card, and the gateway's server table where `cold`
//         renders as "idle" (an idle fact, never an error).
// Check now POSTs /connections/:kind/probe and swaps the card; Slack
//         Reconnect POSTs /connections/slack/reconnect then re-probes from
//         "Done"; Gmail/Calendar Reconnect is a plain link to /setup and posts
//         nothing; a response landing after ctx.isCurrent() went false writes
//         nothing.
// The add form POSTs exactly {capability, target_pattern, decision, note,
//         expires_at_ms}; Delete DELETEs /policies/:id; a 4xx shows the server's
//         own message inline; the selects come from the server's vocabularies.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const shim = require('./helpers/mr-dom-shim.js');
shim.installDocument();

const MemdaConnectionsView = require('../public/js/memda/views/connections.js');

const DAY_MS = 24 * 60 * 60 * 1000;

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function connectionRow(kind, overrides) {
  return Object.assign({
    kind: kind,
    state: 'ok',
    last_ok_at_ms: Date.now() - 60 * 1000,
    last_error: null,
    last_error_at_ms: null,
    detail: {},
    updated_at_ms: Date.now(),
  }, overrides || {});
}

function policyRow(overrides) {
  return Object.assign({
    id: 'pol_fixture_0001',
    capability: 'slack.post',
    target_pattern: '#fixture',
    decision: 'ask',
    note: 'fixture note',
    created_at_ms: Date.now() - 60 * 1000,
    expires_at_ms: null,
  }, overrides || {});
}

function connectionsPayload() {
  return {
    connections: [
      connectionRow('slack', {
        state: 'ok',
        detail: { team_id: 'T_FIXTURE', user_id: 'U_FIXTURE', expires_at_ms: Date.now() + 60 * 60 * 1000 },
      }),
      connectionRow('gmail', { state: 'degraded', last_error: 'invalid_grant', detail: { accounts: 2 } }),
      connectionRow('calendar', { state: 'reconnect_required', detail: { accounts: 1, source: 'macos' } }),
      connectionRow('mcp_gateway', { state: 'ok', detail: { servers: 2, port: 3458 } }),
    ],
    mcp_gateway: {
      servers: {
        alpha: { state: 'cold', class: 'shared', toolCalls: 0, lastError: null },
        beta: { state: 'degraded', class: 'per-session', toolCalls: 7, lastError: 'spawn failed' },
      },
    },
  };
}

// Fake transport: records every call, answers from `handler` (or {}).
function fakeApi(handler) {
  const calls = [];
  const record = (method, apiPath, body, opts) => {
    calls.push({ method: method, path: apiPath, body: body, opts: opts });
    return Promise.resolve(handler ? handler(method, apiPath, body) : {});
  };
  return {
    calls: calls,
    get(apiPath, opts) { return record('GET', apiPath, undefined, opts); },
    post(apiPath, body, opts) { return record('POST', apiPath, body, opts); },
    patch(apiPath, body, opts) { return record('PATCH', apiPath, body, opts); },
    del(apiPath, opts) { return record('DELETE', apiPath, undefined, opts); },
  };
}

function makeCtx(api, opts) {
  const options = opts || {};
  let current = true;
  return {
    api: api,
    signal: options.signal,
    surface: 'desktop',
    params: {},
    isCurrent() { return current; },
    navigate() {},
    refreshBadges() {},
    _setCurrent(value) { current = value; },
  };
}

function defaultApi(extra) {
  return fakeApi((method, apiPath) => {
    if (method === 'GET' && apiPath === '/connections') return connectionsPayload();
    if (method === 'GET' && apiPath === '/policies') return { policies: [policyRow()] };
    if (extra) return extra(method, apiPath);
    return {};
  });
}

async function mountView(api) {
  const container = document.createElement('div');
  const handle = MemdaConnectionsView.mount(container, makeCtx(api));
  await flush();
  await flush();
  return { container: container, handle: handle };
}

function cards(container) { return container.querySelectorAll('.md-connections-card'); }

function cardFor(container, kind) {
  return container.querySelector('[data-memda-connection-kind="' + kind + '"]');
}

function serverRows(container) { return container.querySelectorAll('.md-connections-server-row'); }

function policyRows(container) { return container.querySelectorAll('.md-connections-policy'); }

// ── The cards and tables ────────────────────────────────────────────────────────

test('mount renders one account card per kind, plus the gateway card, and reads /connections then /policies', async () => {
  const api = defaultApi();
  const { container } = await mountView(api);

  assert.deepEqual(api.calls.map((c) => c.method + ' ' + c.path), ['GET /connections', 'GET /policies']);
  assert.equal(api.calls[0].path, '/connections');
  assert.ok(api.calls[0].opts && 'signal' in api.calls[0].opts, 'the read is abortable through ctx.signal');
  assert.equal(MemdaConnectionsView.id, 'connections');
  assert.equal(MemdaConnectionsView.title, 'Connections');

  assert.deepEqual(cards(container).map((c) => c.dataset.memdaConnectionKind),
    ['slack', 'gmail', 'calendar', 'mcp_gateway']);
  assert.equal(container.querySelector('.md-connections-title').textContent, 'Connections');
});

test('each account card carries its own state chip, "last ok" line and detail facts', async () => {
  const { container } = await mountView(defaultApi());

  const slack = cardFor(container, 'slack');
  assert.equal(slack.dataset.state, 'ok');
  const slackChip = slack.querySelector('.md-connections-chip');
  assert.equal(slackChip.textContent, 'ok');
  assert.equal(slackChip.dataset.memdaConnectionState, 'ok');
  assert.equal(slackChip.className.indexOf('md-connections-chip--ok') !== -1, true, 'the chip class carries the state');
  assert.equal(slack.querySelector('.md-connections-card-name').textContent, 'Slack');
  assert.match(slack.querySelector('.md-connections-last-ok').textContent, /^last ok /);
  const slackFacts = slack.querySelector('.md-connections-card-facts').textContent;
  assert.match(slackFacts, /team T_FIXTURE/);
  assert.match(slackFacts, /user U_FIXTURE/);
  assert.match(slackFacts, /token expires /);

  const gmail = cardFor(container, 'gmail');
  assert.equal(gmail.dataset.state, 'degraded');
  assert.equal(gmail.querySelector('.md-connections-chip').textContent, 'degraded');
  assert.equal(gmail.querySelector('.md-connections-card-last-error').textContent, 'invalid_grant');
  assert.equal(gmail.querySelector('.md-connections-card-facts').textContent, '2 accounts');

  const calendar = cardFor(container, 'calendar');
  assert.equal(calendar.dataset.state, 'reconnect_required');
  assert.equal(calendar.querySelector('.md-connections-chip').textContent, 'reconnect required');
  assert.equal(calendar.querySelector('.md-connections-card-facts').textContent, '1 account · macOS');

  const gateway = cardFor(container, 'mcp_gateway');
  assert.equal(gateway.querySelector('.md-connections-card-name').textContent, 'MCP gateway');
  assert.equal(gateway.querySelector('.md-connections-card-facts').textContent, '2 servers · port 3458');
});

test('a never-probed connection says "last ok never"', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath === '/connections') {
      return { connections: [connectionRow('slack', { last_ok_at_ms: null })], mcp_gateway: null };
    }
    return { policies: [] };
  });
  const { container } = await mountView(api);
  assert.equal(cardFor(container, 'slack').querySelector('.md-connections-last-ok').textContent, 'last ok never');
});

test('the gateway server table shows name/state/class/calls/last error, and `cold` renders as "idle"', async () => {
  const { container } = await mountView(defaultApi());

  const table = container.querySelector('.md-connections-servers');
  assert.equal(table.hidden, false, 'the table is shown when the payload has servers');
  assert.equal(container.querySelector('.md-connections-gateway-unavailable').hidden, true);
  assert.deepEqual(container.querySelectorAll('.md-connections-servers-th').map((th) => th.textContent),
    ['Name', 'State', 'Class', 'Tool calls', 'Last error']);

  const rows = serverRows(container);
  assert.deepEqual(rows.map((r) => r.dataset.serverName), ['alpha', 'beta']);

  const cold = rows[0];
  assert.equal(cold.querySelector('.md-connections-server-name').textContent, 'alpha');
  const coldState = cold.querySelector('.md-connections-server-state');
  assert.equal(coldState.textContent, 'idle', 'cold is an idle fact, never an error');
  assert.equal(coldState.dataset.error, undefined, 'an idle server is not tinted as an error');
  assert.equal(cold.querySelector('.md-connections-server-class').textContent, 'shared');
  assert.equal(cold.querySelector('.md-connections-server-calls').textContent, '0');
  assert.equal(cold.querySelector('.md-connections-server-last-error').textContent, '');

  const degraded = rows[1];
  assert.equal(degraded.querySelector('.md-connections-server-state').textContent, 'degraded');
  assert.equal(degraded.querySelector('.md-connections-server-state').dataset.error, '1');
  assert.equal(degraded.querySelector('.md-connections-server-class').textContent, 'per-session');
  assert.equal(degraded.querySelector('.md-connections-server-calls').textContent, '7');
  assert.equal(degraded.querySelector('.md-connections-server-last-error').textContent, 'spawn failed');
});

test('a null gateway payload says "Gateway status unavailable" and hides the table', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath === '/connections') {
      return { connections: [connectionRow('slack')], mcp_gateway: null };
    }
    return { policies: [] };
  });
  const { container } = await mountView(api);
  const unavailable = container.querySelector('.md-connections-gateway-unavailable');
  assert.equal(unavailable.hidden, false);
  assert.equal(unavailable.textContent, 'Gateway status unavailable');
  assert.equal(container.querySelector('.md-connections-servers').hidden, true);
  assert.equal(serverRows(container).length, 0);
});

test('the policies table marks an expired row and prints "never" for a null expiry', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath === '/connections') return connectionsPayload();
    return {
      policies: [
        policyRow({ id: 'pol_live', target_pattern: '#live', expires_at_ms: Date.now() + DAY_MS }),
        policyRow({ id: 'pol_dead', target_pattern: '#dead', expires_at_ms: Date.now() - DAY_MS }),
        policyRow({ id: 'pol_forever', target_pattern: '#forever', expires_at_ms: null }),
      ],
    };
  });
  const { container } = await mountView(api);

  assert.deepEqual(container.querySelectorAll('.md-connections-policies-th').map((th) => th.textContent),
    ['Capability', 'Target', 'Decision', 'Note', 'Expires', '']);
  const rows = policyRows(container);
  assert.deepEqual(rows.map((r) => r.dataset.policyId), ['pol_live', 'pol_dead', 'pol_forever']);
  assert.deepEqual(rows.map((r) => r.dataset.expired), ['0', '1', '0']);
  assert.equal(rows[1].className.indexOf('md-connections-policy--expired') !== -1, true, 'the expired row is dimmed');
  assert.equal(rows[0].className.indexOf('md-connections-policy--expired'), -1);
  assert.equal(rows[0].querySelector('.md-connections-policy-capability').textContent, 'slack.post');
  assert.equal(rows[0].querySelector('.md-connections-policy-target').textContent, '#live');
  assert.equal(rows[0].querySelector('.md-connections-policy-decision').textContent, 'ask');
  assert.equal(rows[0].querySelector('.md-connections-policy-note').textContent, 'fixture note');
  assert.equal(rows[2].querySelector('.md-connections-policy-expires').textContent, 'never');
  assert.equal(container.querySelector('.md-connections-policies-empty').hidden, true);
});

// ── Check now and Reconnect ────────────────────────────────────────────────────────

test('Check now POSTs /connections/slack/probe and swaps the card with the response', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath === '/connections') return connectionsPayload();
    if (apiPath === '/policies') return { policies: [] };
    if (method === 'POST' && apiPath === '/connections/slack/probe') {
      return connectionRow('slack', { state: 'degraded', last_error: 'token expired', detail: { team_id: 'T_FIXTURE' } });
    }
    return {};
  });
  const { container } = await mountView(api);

  assert.equal(cardFor(container, 'slack').dataset.state, 'ok');
  cardFor(container, 'slack').querySelector('.md-connections-probe').onclick();
  await flush();
  await flush();

  const probe = api.calls.filter((c) => c.method === 'POST');
  assert.equal(probe.length, 1);
  assert.equal(probe[0].path, '/connections/slack/probe');
  assert.deepEqual(probe[0].body, {});
  assert.ok(probe[0].opts && 'signal' in probe[0].opts, 'the probe is abortable through ctx.signal');

  const swapped = cardFor(container, 'slack');
  assert.equal(swapped.dataset.state, 'degraded', 'the card is replaced with the fresh row');
  assert.equal(swapped.querySelector('.md-connections-chip').textContent, 'degraded');
  assert.equal(swapped.querySelector('.md-connections-card-last-error').textContent, 'token expired');
  assert.equal(cards(container).length, 4, 'the old node is removed, not stacked');
});

test('a failed Check now leaves the card in place and shows a per-card error line', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath === '/connections') return connectionsPayload();
    if (apiPath === '/policies') return { policies: [] };
    if (apiPath === '/connections/slack/probe') return Promise.reject(new Error('probe timed out'));
    return {};
  });
  const { container } = await mountView(api);

  const button = cardFor(container, 'slack').querySelector('.md-connections-probe');
  button.onclick();
  await flush();
  await flush();

  const card = cardFor(container, 'slack');
  assert.equal(card.dataset.state, 'ok', 'the card is untouched');
  assert.equal(card.querySelector('.md-connections-card-row-error').hidden, false);
  assert.equal(card.querySelector('.md-connections-card-row-error').textContent, 'probe timed out');
  assert.equal(card.querySelector('.md-connections-probe').disabled, false, 'the button comes back');
});

test('Slack Reconnect POSTs /connections/slack/reconnect, then "Done" re-probes', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath === '/connections') return connectionsPayload();
    if (apiPath === '/policies') return { policies: [] };
    if (apiPath === '/connections/slack/reconnect') return { ok: true };
    if (apiPath === '/connections/slack/probe') return connectionRow('slack', { state: 'ok', detail: { team_id: 'T_FIXTURE' } });
    return {};
  });
  const { container } = await mountView(api);

  cardFor(container, 'slack').querySelector('[data-memda-connections-action="reconnect"]').onclick();
  await flush();
  await flush();

  const reconnect = api.calls.filter((c) => c.path === '/connections/slack/reconnect');
  assert.equal(reconnect.length, 1);
  assert.equal(reconnect[0].method, 'POST');
  assert.deepEqual(reconnect[0].body, {});

  let card = cardFor(container, 'slack');
  const note = card.querySelector('.md-connections-card-note');
  assert.equal(note.hidden, false);
  assert.equal(note.querySelector('.md-connections-card-note-text').textContent, 'Finish signing in in your browser');
  assert.equal(card.querySelector('[data-memda-connections-action="reconnect"]').hidden, true, 'the Reconnect button retires');

  const done = card.querySelector('[data-memda-connections-action="reconnect-done"]');
  assert.ok(done, 'a Done button appears once the sign-in has started');
  assert.equal(done.textContent, 'Done');
  done.onclick();
  await flush();
  await flush();

  const prober = api.calls.filter((c) => c.path === '/connections/slack/probe');
  assert.equal(prober.length, 1, 'Done re-probes the connection');
  assert.equal(prober[0].method, 'POST');
  card = cardFor(container, 'slack');
  assert.equal(card.dataset.state, 'ok');
  assert.equal(cards(container).length, 4);
});

test('Gmail and Calendar Reconnect are links to /setup and post nothing', async () => {
  const api = defaultApi();
  const { container } = await mountView(api);

  for (const kind of ['gmail', 'calendar']) {
    const link = cardFor(container, kind).querySelector('[data-memda-connections-action="reconnect-link"]');
    assert.ok(link, kind + ' has a Reconnect link');
    assert.equal(link.tagName, 'a');
    assert.equal(link.getAttribute('href'), '/setup');
  }
  assert.equal(api.calls.filter((c) => c.method === 'POST').length, 0, 'no POST is made for the link path');
  assert.equal(cardFor(container, 'gmail').querySelector('[data-memda-connections-action="reconnect"]'), null);

  // Nothing on the page opens a second connect path for them.
  assert.equal(api.calls.filter((c) => String(c.path).indexOf('/reconnect') !== -1).length, 0);
});

test('a probe response that lands after ctx.isCurrent() went false writes nothing', async () => {
  const gate = deferred();
  const api = fakeApi((method, apiPath) => {
    if (apiPath === '/connections') return connectionsPayload();
    if (apiPath === '/policies') return { policies: [] };
    if (apiPath === '/connections/slack/probe') return gate.promise;
    return {};
  });
  const container = document.createElement('div');
  const ctx = makeCtx(api);
  MemdaConnectionsView.mount(container, ctx);
  await flush();
  await flush();

  cardFor(container, 'slack').querySelector('.md-connections-probe').onclick();
  ctx._setCurrent(false); // the user switched views while the probe was in flight
  gate.resolve(connectionRow('slack', { state: 'reconnect_required' }));
  await flush();
  await flush();

  const card = cardFor(container, 'slack');
  assert.equal(card.dataset.state, 'ok', 'the stale row never painted');
  assert.equal(card.querySelector('.md-connections-chip').textContent, 'ok');
  assert.equal(cards(container).length, 4, 'no replacement node was inserted');
});

test('unmount() stops later writes', async () => {
  const gate = deferred();
  const api = fakeApi((method, apiPath) => {
    if (apiPath === '/connections') return connectionsPayload();
    if (apiPath === '/policies') return { policies: [] };
    if (apiPath === '/connections/slack/probe') return gate.promise;
    return {};
  });
  const container = document.createElement('div');
  const handle = MemdaConnectionsView.mount(container, makeCtx(api));
  await flush();
  await flush();

  cardFor(container, 'slack').querySelector('.md-connections-probe').onclick();
  handle.unmount();
  gate.resolve(connectionRow('slack', { state: 'reconnect_required' }));
  await flush();
  await flush();

  const card = cardFor(container, 'slack');
  assert.equal(card.dataset.state, 'ok');
  assert.equal(card.querySelector('.md-connections-chip').textContent, 'ok');
});

// ── The policy add form ────────────────────────────────────────────────────────

test('the add form POSTs exactly {capability, target_pattern, decision, note, expires_at_ms}', async () => {
  const api = defaultApi();
  const { container } = await mountView(api);

  const capability = container.querySelector('.md-connections-form-capability');
  const target = container.querySelector('.md-connections-form-target');
  const decision = container.querySelector('.md-connections-form-decision');
  const note = container.querySelector('.md-connections-form-note');
  const expires = container.querySelector('.md-connections-form-expires');

  assert.equal(target.value, '*', 'the target pattern defaults to *');
  assert.equal(expires.value, 'never');
  assert.deepEqual(expires.children.map((o) => o.value), ['never', '1d', '7d', '30d']);

  capability.value = 'mail.send';
  target.value = 'user@example.com';
  decision.value = 'deny';
  note.value = '  looks phishy  ';
  expires.value = '7d';

  const before = Date.now();
  container.querySelector('.md-connections-form-submit').onclick();
  await flush();
  await flush();

  const posted = api.calls.filter((c) => c.method === 'POST');
  assert.equal(posted.length, 1);
  assert.equal(posted[0].path, '/policies');
  assert.deepEqual(Object.keys(posted[0].body).sort(),
    ['capability', 'decision', 'expires_at_ms', 'note', 'target_pattern']);
  assert.equal(posted[0].body.capability, 'mail.send');
  assert.equal(posted[0].body.target_pattern, 'user@example.com');
  assert.equal(posted[0].body.decision, 'deny');
  assert.equal(posted[0].body.note, 'looks phishy', 'the note is trimmed');
  assert.ok(posted[0].body.expires_at_ms >= before + 7 * DAY_MS
    && posted[0].body.expires_at_ms <= Date.now() + 7 * DAY_MS, '7 days from now');
  assert.ok(posted[0].opts && 'signal' in posted[0].opts, 'the write is abortable through ctx.signal');

  // The form resets and the list is re-read.
  assert.equal(target.value, '*');
  assert.equal(note.value, '');
  assert.equal(expires.value, 'never');
  assert.equal(api.calls.filter((c) => c.method === 'GET' && c.path === '/policies').length, 2);
});

test('"never" posts expires_at_ms null and an empty note posts ""', async () => {
  const api = defaultApi();
  const { container } = await mountView(api);

  container.querySelector('.md-connections-form-note').value = '';
  container.querySelector('.md-connections-form-submit').onclick();
  await flush();
  await flush();

  const posted = api.calls.filter((c) => c.method === 'POST')[0];
  assert.equal(posted.body.expires_at_ms, null);
  assert.equal(posted.body.note, '');
  assert.equal(posted.body.target_pattern, '*');
});

test('Delete calls DELETE /policies/:id and drops the row', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath === '/connections') return connectionsPayload();
    if (apiPath === '/policies') return { policies: [policyRow({ id: 'pol_a' }), policyRow({ id: 'pol_b' })] };
    return {};
  });
  const { container } = await mountView(api);
  assert.deepEqual(policyRows(container).map((r) => r.dataset.policyId), ['pol_a', 'pol_b']);

  // Delete the FIRST row. Pre-fix every row's handler was closed over a shared
  // `var policy`/`var row`, so this button sent pol_b (and removed pol_b's node).
  policyRows(container)[0].querySelector('.md-connections-policy-delete').onclick();
  await flush();
  await flush();

  const deletes = api.calls.filter((c) => c.method === 'DELETE');
  assert.equal(deletes.length, 1);
  assert.equal(deletes[0].path, '/policies/pol_a', 'the clicked row decides which policy is deleted');
  assert.ok(deletes[0].opts && 'signal' in deletes[0].opts);
  assert.deepEqual(policyRows(container).map((r) => r.dataset.policyId), ['pol_b'], 'the clicked row is the node removed');
  assert.equal(container.querySelector('.md-connections-policies-empty').hidden, true, 'one row remains, so the empty note stays hidden');
});

test('a 400 on add shows the server message inline; a 400 on delete does too', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath === '/connections') return connectionsPayload();
    if (apiPath === '/policies' && method === 'GET') return { policies: [policyRow({ id: 'pol_a' })] };
    if (method === 'POST') {
      const error = new Error('target_pattern must match at least one character');
      error.status = 400;
      return Promise.reject(error);
    }
    if (method === 'DELETE') {
      const error = new Error('policy not found: pol_a');
      error.status = 404;
      return Promise.reject(error);
    }
    return {};
  });
  const { container } = await mountView(api);

  const formError = container.querySelector('.md-connections-form-error');
  assert.equal(formError.hidden, true, 'nothing is shown before a failure');

  const submit = container.querySelector('.md-connections-form-submit');
  submit.onclick();
  await flush();
  await flush();

  assert.equal(formError.hidden, false, 'the failure is visible, not swallowed');
  assert.equal(formError.textContent, 'target_pattern must match at least one character');
  assert.equal(submit.disabled, false, 'the button comes back');

  policyRows(container)[0].querySelector('.md-connections-policy-delete').onclick();
  await flush();
  await flush();
  assert.equal(formError.textContent, 'policy not found: pol_a');
  assert.equal(policyRows(container).length, 1, 'a failed delete leaves the row in place');
});

test('the selects are filled from the server vocabularies on GET /policies', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath === '/connections') return connectionsPayload();
    return { policies: [], capabilities: ['calendar.create', 'sms.send'], decisions: ['allow', 'deny'] };
  });
  const { container } = await mountView(api);

  const capability = container.querySelector('.md-connections-form-capability');
  const decision = container.querySelector('.md-connections-form-decision');
  assert.deepEqual(capability.children.map((o) => o.value), ['calendar.create', 'sms.send']);
  assert.equal(capability.value, 'calendar.create', 'the first server option is selected');
  assert.deepEqual(decision.children.map((o) => o.value), ['allow', 'deny']);
  assert.equal(decision.value, 'allow');
});

test('an empty policies list says so and still shows the form', async () => {
  const api = fakeApi((method, apiPath) => {
    if (apiPath === '/connections') return { connections: [connectionRow('slack')], mcp_gateway: null };
    return { policies: [] };
  });
  const { container } = await mountView(api);

  const empty = container.querySelector('.md-connections-policies-empty');
  assert.equal(empty.hidden, false);
  assert.equal(empty.textContent, 'No policies yet.');
  assert.ok(container.querySelector('.md-connections-form-submit'), 'the add form is always available');
});

// ── View boundary ─────────────────────────────────────────────────────────

test('connections.js stays inside the view boundary', () => {
  const source = fs.readFileSync(path.join(__dirname, '../public/js/memda/views/connections.js'), 'utf8');
  for (const forbidden of ['fetch(', 'XMLHttpRequest', 'MD.api', 'window.api', 'innerHTML', 'createTextNode']) {
    assert.equal(source.includes(forbidden), false, 'connections.js must not use ' + forbidden + ' (view boundary)');
  }
});

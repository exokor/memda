'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const UI = require('../public/js/memda-external-interaction.js');

function interaction(overrides = {}) {
  return {
    contractVersion: 1, interactionId: 'int-1', goalId: 'goal-1', version: 4,
    kind: 'external_auth', source: 'docs', origin: 'https://docs.example.test',
    message: 'Sign in to continue.', status: 'waiting_user_auth', state: 'waiting_user_auth',
    pendingReason: 'authentication_required', allowedActions: ['take_control', 'retry', 'paste', 'upload', 'cancel'],
    browser: { mode: 'managed', controlOwner: 'none', sensitive: false }, deadlineAtMs: 0, updatedAtMs: 10,
    ...overrides,
  };
}

test('one state model drives truthful card and compact work-bar presentations', () => {
  const cases = [
    ['pending_origin_consent', 'pending_origin_consent', 'Approve browser access', 'Needs your approval'],
    ['waiting_user_auth', 'waiting_user_auth', 'Finish signing in', 'Needs you'],
    ['waiting_user_auth', 'user_operating_sensitive', 'You have browser control', 'Memda paused'],
    ['waiting_user_auth', 'auth_candidate', 'Checking sign-in', 'Continuing'],
    ['resolved', 'auth_candidate', 'Continuing securely', 'Continuing'],
    ['waiting_user_auth', 'agent_operating', 'Continuing securely', 'Continuing'],
    ['waiting_user_auth', 'fallback', 'Use another way to continue', 'Needs you'],
    ['waiting_user_auth', 'blocked', 'Access is blocked', 'Blocked'],
    ['cancelled', 'cancelled', 'Authentication cancelled', 'Cancelled'],
    ['expired', 'expired', 'Authentication request expired', 'Expired'],
  ];
  for (const [status, state, title, compact] of cases) {
    const value = interaction({ status, state });
    const card = UI.presentation(value, { compact: false });
    const bar = UI.presentation(value, { compact: true });
    assert.equal(card.title, title, `${status}/${state}`);
    assert.equal(bar.label, compact, `${status}/${state}`);
    assert.equal(card.sensitive, state === 'user_operating_sensitive');
  }
  assert.equal(UI.presentation(interaction()).detail.includes(UI.PRIVACY_COPY), false);
  assert.equal(UI.presentation(interaction({ state: 'user_operating_sensitive',
    browser: { mode: 'managed', controlOwner: 'user', sensitive: true } })).detail, UI.PRIVACY_COPY);
});

test('action model exposes only state-valid controls with clear labels', () => {
  assert.deepEqual(UI.actionModel(interaction()).map((item) => [item.action, item.label]), [
    ['take_control', 'Take browser control'], ['retry', 'Retry'], ['paste', 'Paste text'],
    ['upload', 'Upload file'], ['cancel', 'Cancel run'],
  ]);
  assert.deepEqual(UI.actionModel(interaction({ state: 'user_operating_sensitive',
    allowedActions: ['take_control', 'hand_back', 'retry', 'paste', 'cancel'],
    browser: { mode: 'managed', controlOwner: 'user', sensitive: true } })).map((item) => item.action),
  ['hand_back', 'paste', 'cancel']);
  assert.deepEqual(UI.actionModel(interaction({ kind: 'pending_origin_consent', status: 'pending_origin_consent',
    state: 'pending_origin_consent', allowedActions: ['approve', 'cancel'] })).map((item) => item.action),
  ['approve', 'cancel']);
  assert.deepEqual(UI.actionModel(interaction({ kind: 'approval', status: 'waiting_approval',
    state: 'waiting_approval', message: 'Approve exact click', allowedActions: ['approve', 'deny', 'cancel'] }))
    .map((item) => [item.action, item.label, item.danger]), [
      ['approve', 'Approve action', false], ['deny', 'Deny action', true], ['cancel', 'Cancel run', true],
    ]);
  assert.equal(UI.presentation(interaction({ kind: 'approval', status: 'waiting_approval',
    state: 'waiting_approval', message: 'Approve exact click', allowedActions: ['approve', 'deny', 'cancel'] })).title,
  'Approve browser action');
  assert.equal(UI.presentation(interaction({ kind: 'approval', status: 'cancelled', state: 'cancelled',
    message: 'Approve exact click', allowedActions: ['approve', 'deny', 'cancel'] })).title,
  'Browser action cancelled');
  assert.equal(UI.presentation(interaction({ kind: 'approval', status: 'resolved', state: 'agent_operating',
    message: 'Approve exact click', allowedActions: ['approve', 'deny', 'cancel'] })).title,
  'Continuing securely');
});

test('normalizer rejects protected and unrecognized fields rather than rendering them', () => {
  assert.equal(UI.normalize({ ...interaction(), providerTurnId: 'turn-secret' }), null);
  assert.equal(UI.normalize({ ...interaction(), browser: { mode: 'managed', controlOwner: 'user', contextId: 'ctx-secret' } }), null);
  assert.equal(UI.normalize({ ...interaction(), allowedActions: ['cancel', 'steal_cookie'] }), null);
  assert.ok(UI.normalize(interaction()));
});

test('client retries a transport failure with the same idempotency key and converges on conflict projection', async () => {
  const requests = [];
  const current = interaction({ version: 5, state: 'user_operating_sensitive',
    browser: { mode: 'managed', controlOwner: 'user', sensitive: true } });
  let calls = 0;
  const client = UI.createClient({ sessionId: 'session-1', token: 'token',
    randomId: () => 'nonce-1', retryDelays: [0, 0], wait: async () => {},
    fetch: async (_url, init) => {
      requests.push(JSON.parse(init.body));
      calls += 1;
      if (calls === 1) throw new Error('connection reset');
      return { ok: false, status: 409, json: async () => ({ code: 'GOAL_INTERACTION_CONFLICT', current: { interaction: current } }) };
    } });
  const result = await client.action(interaction(), 'take_control');
  assert.equal(result.conflict, true);
  assert.deepEqual(result.interaction, current);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].expectedVersion, 4);
  assert.equal(requests[0].idempotencyKey, requests[1].idempotencyKey);
  assert.match(requests[0].idempotencyKey, /^ui:take_control:int-1:v4:nonce-1$/);
  client.close();
});

test('client broadcasts only safe authoritative projections to sibling tabs', () => {
  const sent = [];
  const listeners = [];
  const client = UI.createClient({ sessionId: 'session-1', token: 'token', fetch: async () => {},
    channel: { postMessage: (value) => sent.push(value), addEventListener: (_name, fn) => listeners.push(fn), close() {} } });
  const received = [];
  client.subscribe((value) => received.push(value));
  client.publish(interaction());
  assert.deepEqual(sent, [{ type: 'interaction-projection', sessionId: 'session-1', interaction: interaction() }]);
  listeners[0]({ data: sent[0] });
  assert.deepEqual(received, [interaction()]);
  listeners[0]({ data: { ...sent[0], interaction: { ...interaction(), completion: { secret: true } } } });
  assert.equal(received.length, 1);
  client.close();
});

test('client enforces the decoded UTF-8 protected-content limit with actionable copy', async () => {
  let requests = 0;
  const client = UI.createClient({ sessionId: 'session-1', token: 'token',
    fetch: async () => { requests += 1; return { ok: true, status: 200, json: async () => ({}) }; } });
  const raw = interaction({ allowedActions: ['paste'] });
  await assert.rejects(client.action(raw, 'paste', { text: '😀'.repeat(600 * 1024) }),
    /Protected content must be 2 MiB or smaller\. Choose a smaller file or paste less text\./);
  assert.equal(requests, 0);
  client.close();
});

test('production UI wires the focused module into conversation and compact work-bar surfaces', () => {
  const root = path.join(__dirname, '..');
  const index = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  const session = fs.readFileSync(path.join(root, 'public/js/memda-session.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'public/css/memda-session.css'), 'utf8');
  assert.match(index, /<script src="js\/memda-external-interaction\.js\?v=/);
  assert.match(session, /interactionApi\.render\(interaction, \{[\s\S]*compact: false/);
  assert.match(session, /interactionApi\.render\(interaction, \{[\s\S]*compact: true/);
  assert.match(session, /dispatchExternalInteractionAction/);
  assert.match(session, /aria-busy/);
  assert.match(session, /confirm\.setAttribute\('role', 'group'\)/);
  assert.doesNotMatch(session, /confirm\.setAttribute\('aria-modal'/);
  assert.match(session, /cancelButton\.addEventListener\('click', dismiss\)/);
  assert.match(session, /event\.key === 'Escape'/);
  assert.match(css, /\.memda-external-interaction/);
  assert.match(css, /min-height:\s*44px/);
  assert.match(css, /@media \(max-width: 680px\)/);
});

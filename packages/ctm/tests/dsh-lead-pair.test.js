'use strict';

// The pair a DeepSeek Harness lead delegates on when nothing is stored.
//
// Two layers, both pinned here:
//   A. lib/api/sessions/dsh-lead-pair.js -- the rule itself: `dsh` ONLY, BOTH halves or neither,
//      and never `session._dshRoute.token`.
//   B. the WIRING: the live projection CTM answers its own parent lookup with
//      (`projectNativeSubagentLaunch`, lib/api/sessions/parts/01-functions.js), called here through
//      the real composed module, so the pair is proven to ride every shape Memda reads -- and to
//      stay off every non-dsh lead's shape. (The HTTP round trip through
//      /api/sessions/delegate/parent is pinned by tests-integration/api-sessions-delegate.test.js.)

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { dshLeadPair, boundedLaunchToken, MAX_TOKEN_LENGTH } = require('../lib/api/sessions/dsh-lead-pair');

// The live in-memory route object a dsh session carries (lib/session-create/dsh-session.js): a
// NON-ENUMERABLE frozen {token, alias, model}. The token is a proxy credential and must never
// travel; `alias` is the route-table row id Memda's own route listing is built from.
const TOKEN = 'dsk-proxy-token-should-never-travel';
const ROUTE = { token: TOKEN, alias: 'zai-default', model: 'glm-5.2' };
const dshSession = (extra = {}) => ({ agentType: 'dsh', model_id: 'glm-5.2', _dshRoute: { ...ROUTE }, ...extra });

test('dsh-lead-pair: a dsh session with both halves projects exactly those two keys', () => {
  const pair = dshLeadPair('dsh', dshSession());
  assert.deepEqual(pair, { route_id: 'zai-default', model_id: 'glm-5.2' });
  // The exact key set, so a later field (the token, a base URL, a credential id) cannot slip in
  // unnoticed -- this module has exactly two outputs.
  assert.deepEqual(Object.keys(pair), ['route_id', 'model_id']);
  // The route object's own `model` is the same deployment and is read only when the row has none.
  assert.deepEqual(dshLeadPair('dsh', { agentType: 'dsh', _dshRoute: { ...ROUTE } }), { route_id: 'zai-default', model_id: 'glm-5.2' });
  // Whitespace is trimmed, exactly as _boundedLaunchToken trims every other projected field.
  assert.deepEqual(dshLeadPair('dsh', dshSession({ model_id: '  glm-5.2  ', _dshRoute: { ...ROUTE, alias: ' zai-default ' } })), { route_id: 'zai-default', model_id: 'glm-5.2' });
});

test('dsh-lead-pair: a half-pair is NO pair -- never a blank route or a blank model', () => {
  const cases = [
    ['no _dshRoute at all', dshSession({ _dshRoute: undefined })],
    ['_dshRoute without an alias', dshSession({ _dshRoute: { token: TOKEN, model: 'glm-5.2' } })],
    ['_dshRoute with a blank alias', dshSession({ _dshRoute: { token: TOKEN, alias: '   ', model: 'glm-5.2' } })],
    ['_dshRoute with an overlong alias', dshSession({ _dshRoute: { token: TOKEN, alias: 'r'.repeat(MAX_TOKEN_LENGTH + 1), model: 'glm-5.2' } })],
    ['_dshRoute with a control character in the alias', dshSession({ _dshRoute: { token: TOKEN, alias: 'zai\u0000default', model: 'glm-5.2' } })],
    ['_dshRoute with a non-string alias', dshSession({ _dshRoute: { token: TOKEN, alias: 42, model: 'glm-5.2' } })],
    ['no model_id and no route model', dshSession({ model_id: '', _dshRoute: { token: TOKEN, alias: 'zai-default' } })],
    ['a blank model_id (route model also absent)', dshSession({ model_id: '   ', _dshRoute: { token: TOKEN, alias: 'zai-default' } })],
    ['an overlong model_id', dshSession({ model_id: 'm'.repeat(MAX_TOKEN_LENGTH + 1) })],
    ['a control character in the model_id', dshSession({ model_id: 'glm\u007f-5.2' })],
    ['_dshRoute that is not an object', dshSession({ _dshRoute: 'zai-default' })],
    ['a null session', null],
    ['a non-object session', 'dsh'],
  ];
  for (const [label, session] of cases) {
    assert.deepEqual(dshLeadPair('dsh', session), {}, label);
  }
  // The boundary is inclusive: exactly MAX_TOKEN_LENGTH characters still projects.
  const max = 'r'.repeat(MAX_TOKEN_LENGTH);
  assert.deepEqual(dshLeadPair('dsh', dshSession({ _dshRoute: { token: TOKEN, alias: max, model: 'glm-5.2' } })), { route_id: max, model_id: 'glm-5.2' });
});

test('dsh-lead-pair: every non-dsh harness answers {} even with a perfect pair present', () => {
  for (const agent of ['claude', 'codex', 'opencode', '', undefined, null, 'dsh-acp', 'DSH']) {
    assert.deepEqual(dshLeadPair(agent, dshSession()), {}, `agent=${String(agent)}`);
  }
});

test('dsh-lead-pair: a NON-ENUMERABLE _dshRoute (the real row\'s shape) is still read', () => {
  // lib/session-create/dsh-session.js defines `_dshRoute` with `enumerable: false` on purpose, so no
  // spread / Object.keys / JSON.stringify of a session row can carry the token. The pair is read by
  // NAME, so it must still resolve -- a refactor to `{...session}` would silently lose it.
  const session = { agentType: 'dsh', model_id: 'glm-5.2' };
  Object.defineProperty(session, '_dshRoute', { value: { ...ROUTE }, enumerable: false, writable: true, configurable: true });
  assert.deepEqual(Object.keys(session).includes('_dshRoute'), false, 'the fixture mirrors the real row');
  assert.deepEqual(dshLeadPair('dsh', session), { route_id: 'zai-default', model_id: 'glm-5.2' });
  assert.equal(JSON.stringify(session).includes(TOKEN), false, 'a spread of the row never carried the token');
});

test('dsh-lead-pair: the proxy token can never leave the module', () => {
  // A session whose route object carries ONLY the token has no pair to project.
  assert.deepEqual(dshLeadPair('dsh', dshSession({ model_id: '', _dshRoute: { token: TOKEN } })), {});
  // And on a real pair the token appears nowhere in the projected value -- not as a key, not as a
  // value, not inside a nested object.
  const pair = dshLeadPair('dsh', dshSession());
  assert.equal(JSON.stringify(pair).includes(TOKEN), false);
  assert.equal(JSON.stringify(pair).includes('token'), false);
  assert.equal(Object.values(pair).includes(TOKEN), false);
});

test('dsh-lead-pair: the bounded-token rule matches the projection\'s own (trim/200/no control chars)', () => {
  assert.equal(boundedLaunchToken('  abc  '), 'abc');
  assert.equal(boundedLaunchToken(''), '');
  assert.equal(boundedLaunchToken('   '), '');
  assert.equal(boundedLaunchToken('a'.repeat(MAX_TOKEN_LENGTH)), 'a'.repeat(MAX_TOKEN_LENGTH));
  assert.equal(boundedLaunchToken('a'.repeat(MAX_TOKEN_LENGTH + 1)), '');
  assert.equal(boundedLaunchToken('a\u0000b'), '');
  assert.equal(boundedLaunchToken('a\u007fb'), '');
  for (const value of [null, undefined, 42, {}, [], true]) assert.equal(boundedLaunchToken(value), '');
});

// --- B. the WIRING: the pair rides the live projection Memda's parent lookup reads ------------

// `S` (lib/api/sessions/state.js) is populated by the composed entry's init file, so the entry is
// required first -- the same pattern every other test of this module family uses.
const sessionsEntry = require('../lib/api/sessions');
const { projectNativeSubagentLaunch } = require('../lib/api/sessions/parts/01-functions');

test('projection: a dsh lead carries its own routed pair on the unknown shape', () => {
  assert.ok(sessionsEntry, 'the composed module loads');
  assert.deepEqual(projectNativeSubagentLaunch(dshSession()), {
    state: 'unknown', agent: 'dsh', route_id: 'zai-default', model_id: 'glm-5.2',
  });
  // The refusal path's own reason still rides alongside, unchanged, when this launch refused
  // native sub-agents (v58) -- one extra key, same pair.
  assert.deepEqual(projectNativeSubagentLaunch(dshSession({ subagent_pick: { kind: 'native', model: 'glm-5.2', native_subagents: 'disabled' } })), {
    state: 'known', agent: 'dsh', kind: 'native', model: 'glm-5.2', effort: null, native_subagents: 'disabled',
    route_id: 'zai-default', model_id: 'glm-5.2',
  });
});

test('projection: the pair is read by NAME, so the row\'s NON-ENUMERABLE _dshRoute still projects', () => {
  const session = { agentType: 'dsh', model_id: 'glm-5.2' };
  Object.defineProperty(session, '_dshRoute', { value: { ...ROUTE }, enumerable: false, writable: true, configurable: true });
  assert.deepEqual(projectNativeSubagentLaunch(session), {
    state: 'unknown', agent: 'dsh', route_id: 'zai-default', model_id: 'glm-5.2',
  });
});

test('projection: a dsh lead with no readable pair is byte-identical to today (no blank keys)', () => {
  assert.deepEqual(projectNativeSubagentLaunch({ agentType: 'dsh', model_id: 'glm-5.2' }), { state: 'unknown', agent: 'dsh' });
  assert.deepEqual(projectNativeSubagentLaunch({ agentType: 'dsh' }), { state: 'unknown', agent: 'dsh' });
});

test('projection: no other harness ever carries the pair, even with a stray _dshRoute', () => {
  for (const agentType of ['claude', 'codex', 'opencode']) {
    assert.deepEqual(projectNativeSubagentLaunch({ agentType, model_id: 'glm-5.2', _dshRoute: { ...ROUTE } }), { state: 'unknown', agent: agentType }, agentType);
  }
  // An unknown/absent agent type projects nothing at all (the historical shape).
  assert.deepEqual(projectNativeSubagentLaunch({ model_id: 'glm-5.2', _dshRoute: { ...ROUTE } }), { state: 'unknown' });
});

test('projection: the token never reaches the projected value', () => {
  const projected = projectNativeSubagentLaunch(dshSession());
  assert.equal(JSON.stringify(projected).includes(TOKEN), false);
  assert.equal(JSON.stringify(projected).includes('token'), false);
});

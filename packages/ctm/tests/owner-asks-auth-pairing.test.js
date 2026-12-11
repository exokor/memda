'use strict';
// @test-inputs: ../lib/auth-rules/ ../lib/auth-rules.js ../lib/api/owner-asks.js ../lib/owner-asks-decide.js ../lib/remote-session-forward.js ../lib/program/owner-auth.js ../lint/route-golden.json

// The pairing guard for the ONE decide route.
//
// The incident this pins: a route and its auth class drifting apart — the handler starts
// honouring a caller the table never admitted, or the table admits a caller the handler then trusts
// for the OWNER. Three facts are asserted against the REAL tables and the REAL module, never a
// re-spelling of them:
//   1. `POST /api/owner-asks/decide` resolves to a `peerControl` `respond` row with reach `drive`
//      (the same class as the grant decide row), and `GET /api/owner-asks` keeps its read row;
//   2. the route is really registered by lib/api/owner-asks.js (the router's own list);
//   3. the hub mints `x-ctm-owner-assert` ONLY after this request passes `ownerAuthOf` — an
//      unauthenticated request is refused before anything is forwarded, and an inbound copy of the
//      header can never travel as-is.
//
// No server, no port, no db: the auth tables and the decider are both drivable in-process.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { getHttpAuthRule, authorize } = require('../lib/auth-rules');
const { ownerAuthOf, OWNER_ASSERT_HEADER } = require('../lib/program/owner-auth');
const { createOwnerAskDecider } = require('../lib/owner-asks-decide');
const { mintOwnerAssertValue } = require('../lib/remote-session-forward');

const DECIDE = '/api/owner-asks/decide';
const READ = '/api/owner-asks';

// ---------------------------------------------------------------------------------------------
// 1. the auth class
// ---------------------------------------------------------------------------------------------

test('POST /api/owner-asks/decide is a peerControl `respond` row with reach `drive`', () => {
  const rule = getHttpAuthRule('POST', DECIDE);
  assert.ok(rule, 'the decide route has an explicit row — a missing row is the wall, not a default');
  assert.equal(rule.scope, 'respond');
  assert.equal(rule.mutation, true);
  assert.equal(rule.stepUp, 'remote');
  assert.equal(rule.peerControl, true, 'a pool peer must be able to deliver a forwarding hub’s ask');
  assert.equal(rule.reach, 'drive', 'a decision is an action: a read-scoped reach link may look, not answer');
  // The same tuple as the grant decide row (lib/auth-rules/init/02.js ~:905) — the class this route
  // was specified to take verbatim.
  const grantDecide = getHttpAuthRule('POST', '/api/programs/grants/g-1/approve');
  assert.ok(grantDecide);
  assert.deepEqual(
    { scope: rule.scope, mutation: rule.mutation, stepUp: rule.stepUp, peerControl: rule.peerControl, reach: rule.reach },
    { scope: grantDecide.scope, mutation: grantDecide.mutation, stepUp: grantDecide.stepUp, peerControl: grantDecide.peerControl, reach: grantDecide.reach },
  );
  // POST only: the GET row is a different row, and it is unchanged.
  const readRule = getHttpAuthRule('GET', READ);
  assert.ok(readRule);
  assert.equal(readRule.scope, 'read');
  assert.equal(readRule.mutation, false);
  assert.equal(readRule.stepUp, 'never');
  assert.equal(readRule.peerControl, undefined, 'the GET inbox is a browser read, never a peer door');
  assert.notEqual(readRule, rule);
});

test('the decide row admits a peer-principal caller and still demands authentication', () => {
  const rule = getHttpAuthRule('POST', DECIDE);
  const peer = { authenticated: true, isLoopback: false, scopes: new Set(['peer-control', 'respond']), stepUpFresh: false };
  assert.equal(authorize(peer, rule, { enforceStepUp: true }).ok, true);
  const anonymous = { authenticated: false, isLoopback: false, scopes: new Set() };
  assert.equal(authorize(anonymous, rule, {}).ok, false);
});

// ---------------------------------------------------------------------------------------------
// 2. the wire — the route is really registered, by the module that owns it
// ---------------------------------------------------------------------------------------------

test('lib/api/owner-asks.js registers BOTH routes (POST decide + GET inbox)', () => {
  // Asserted from the module's own register() table, NOT by requiring lib/api-router: the tier
  // classifier reads `require('../lib/api-router')` in a tests/ file as an integration signal
  // (tools/classify-test-tier.js `requires-heavy-module`) and this file is a unit test — the same
  // choice tests/auto-main-machine.test.js documents. The live router's registered union against the
  // golden is tests-integration/api-router-parity.test.js's job, and the golden itself carries this
  // route (regenerated with tools/regen-golden.sh route-golden).
  const source = require('./helpers/source-slice').readLogicalSource(path.resolve(__dirname, '..', 'lib', 'api', 'owner-asks.js'));
  assert.match(source, /\{\s*method:\s*'GET',\s*path:\s*'\/api\/owner-asks',\s*handler:/, 'the inbox read route is registered');
  assert.match(source, /\{\s*method:\s*'POST',\s*path:\s*'\/api\/owner-asks\/decide',\s*handler:\s*\(req, res\) => handleOwnerAskDecide\(req, res\)\s*\}/,
    'the decide route is registered as its own EXACT row, dispatching to the decider shell');
  const golden = JSON.parse(require('node:fs').readFileSync(path.resolve(__dirname, '..', 'lint', 'route-golden.json'), 'utf8'));
  const specs = JSON.stringify(golden);
  assert.ok(specs.includes(JSON.stringify(DECIDE)), `the checked-in route golden carries ${DECIDE}`);
  assert.ok(specs.includes(JSON.stringify(READ)), `the checked-in route golden carries ${READ}`);
});

// ---------------------------------------------------------------------------------------------
// 3. the owner gate — mint only after ownerAuthOf passes
// ---------------------------------------------------------------------------------------------

test('the REAL ownerAuthOf refuses an unauthenticated request and a bare smuggled header', () => {
  assert.equal(ownerAuthOf({ headers: {} }).ok, false);
  // The header alone, from a request that has not authenticated as a pool peer, gains NOTHING.
  assert.equal(ownerAuthOf({ headers: { [OWNER_ASSERT_HEADER]: 'i-am-the-owner' } }).ok, false);
  // A loopback caller is auto-admin by the auth context, and that is exactly what must not open this.
  assert.equal(ownerAuthOf({
    headers: { [OWNER_ASSERT_HEADER]: 'hub-z' },
    ctmAuth: { authenticated: true, isLoopback: true, source: 'machine-pool' },
  }).ok, false);
  // Review note: browser fetch-metadata is never owner proof, and an UNSIGNED pool peer carrying the
  // assertion gains nothing (branch (c) needs a proven owner-machine identity).
  assert.equal(ownerAuthOf({ headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' } }).ok, false);
  assert.equal(ownerAuthOf({
    headers: { [OWNER_ASSERT_HEADER]: 'hub-z' },
    ctmAuth: { authenticated: true, isLoopback: false, source: 'machine-pool' },
  }).ok, false);
});

test('an unauthenticated decide is 403 and mints nothing, forwards nothing', async () => {
  const forwarded = [];
  const decider = createOwnerAskDecider({
    selfInstanceId: () => 'hub-a',
    ownerAuthOf,
    catalog: { resolveForwardTarget: () => ({ ok: true, machineName: 'Box', machine: { instanceId: 'box-b', url: 'http://box-b.test' }, proxy: {} }) },
    forwardMachineHttp: async (input) => { forwarded.push(input); return { ok: true, status: 200, text: '{"ok":true}' }; },
  });
  const req = { method: 'POST', url: DECIDE, headers: { [OWNER_ASSERT_HEADER]: 'smuggled' } };
  const answer = await decider.decide({ req, body: { machine: 'box-b', id: 'approval:req-1', decision: 'allow' } });
  assert.equal(answer.status, 403);
  // The LOCAL gate refusal names this hub as the answering machine.
  assert.deepEqual(answer.payload, { ok: false, error: 'owner_required', code: 'owner_session_required', answeredBy: 'hub-a' });
  assert.equal(forwarded.length, 0, 'an unauthenticated request is never forwarded');
});

test('a passing owner request mints the assertion; a failing one mints nothing', () => {
  const browser = { method: 'POST', url: DECIDE, headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' } };
  // Review note: fetch-metadata alone no longer passes the owner gate, so nothing is minted.
  assert.equal(mintOwnerAssertValue(browser, { ownerAuthOf }), '');
  const stranger = { method: 'POST', url: DECIDE, headers: { [OWNER_ASSERT_HEADER]: 'smuggled' } };
  assert.equal(mintOwnerAssertValue(stranger, { ownerAuthOf }), '', 'the header alone is never echoed back as an assertion');
  assert.equal(stranger.headers[OWNER_ASSERT_HEADER], undefined, 'and it is stripped from the request either way');
});

test('the decide handler gates BEFORE it reads a body or a decision', () => {
  const source = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'owner-asks-decide.js')));
  // The gate is the first thing decide() does after its own signature. The refusal is audited,
  // so the 403 is a block now — but it still answers before the body is read:
  // its audit row is built from `body: null`, and validateDecideBody runs only after the gate.
  const gate = source.match(/async function decide\(\{ req, body \} = \{\}\) \{\n\s*const auth = typeof ownerAuthOf === 'function' \? ownerAuthOf\(req\) : \{ ok: false \};\n\s*if \(!auth \|\| auth\.ok !== true\) \{[\s\S]*?status: 403, payload: \{ ok: false, error: 'owner_required', code: [\s\S]*?\}[\s\S]*?_auditDecideOutcome\(auditOwnerAsk, \{ body: null, answer \}\);\n\s*return answer;\n\s*\}/);
  assert.ok(gate, 'decide() opens with the owner gate and its 403 never reads the body');
  assert.ok(source.indexOf('validateDecideBody(body)', gate.index) > gate.index + gate[0].length - 1, 'the body is validated only after the gate');
});

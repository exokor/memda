'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, before, after } = require('node:test');

const permissionsApi = require('../lib/api/permissions');
const { listRegisteredRoutes, ROUTE_DECLINED } = require('../lib/api-router');
const { startServer } = require('../tests/helpers/server-fixture');
const { hangGuardMsFor } = require('../../../tools/wait-for');
const { testFetch } = require('../../../tools/test-http');

function responseRecorder() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers || null; return this; },
    end(body) { this.body = String(body || ''); return this; },
  };
}

test('permission registration owns all visible routes and the inventory-preserving dynamic seam', () => {
  permissionsApi.configure({});
  permissionsApi.register();
  const rows = listRegisteredRoutes()
    .filter((route) => route.group === 'permissions')
    .map(({ method, kind, spec }) => ({ method, kind, spec }));
  assert.deepEqual(rows, [
    { method: 'GET', kind: 'exact', spec: '/api/permissions/doctor' },
    { method: 'POST', kind: 'exact', spec: '/api/permissions/check' },
    // This route is registered in lib/api/permissions.js#register; the list mirrors register()'s
    // order.
    { method: 'POST', kind: 'exact', spec: '/api/permissions/decline' },
    { method: 'POST', kind: 'exact', spec: '/api/permissions/memda-check' },
    { method: 'POST', kind: 'exact', spec: '/api/permissions/memda-register' },
    { method: 'POST', kind: 'exact', spec: '/api/approval/hook' },
    { method: 'POST', kind: 'exact', spec: '/api/permissions/memda-record' },
    { method: 'GET', kind: 'exact', spec: '/api/approval-ai-refinement/warnings' },
    { method: 'GET', kind: 'exact', spec: '/api/approval-ai-refinement/rules' },
    { method: '*', kind: 'prefix', spec: '/api/' },
  ]);
});

test('dynamic permission seam declines unrelated API routes', async () => {
  permissionsApi.configure({});
  const result = await permissionsApi.handleDynamicResolution(
    { method: 'GET' }, responseRecorder(), new URL('http://localhost/api/projects'),
  );
  assert.equal(result, ROUTE_DECLINED);
});

test('permission refinement lists preserve bounded filters', () => {
  const calls = [];
  permissionsApi.configure({
    dbModule: {
      listApprovalAiRefinementWarnings: (input) => { calls.push(['warnings', input]); return ['w']; },
      listApprovalAiRefinementRules: (input) => { calls.push(['rules', input]); return ['r']; },
    },
    sendJsonResponse: (res, status, payload) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    },
  });
  const warnings = responseRecorder();
  permissionsApi.handleWarnings({}, warnings, new URL('http://localhost/api/approval-ai-refinement/warnings?limit=999&sessionId=s'));
  const rules = responseRecorder();
  permissionsApi.handleRules({}, rules, new URL('http://localhost/api/approval-ai-refinement/rules?limit=0&providerId=p'));
  assert.deepEqual(calls, [
    ['warnings', { limit: 200, status: 'open', sessionId: 's' }],
    ['rules', { limit: 50, status: '', providerId: 'p' }],
  ]);
  assert.deepEqual(JSON.parse(warnings.body), { ok: true, warnings: ['w'] });
  assert.deepEqual(JSON.parse(rules.body), { ok: true, rules: ['r'] });
});

// A PreToolUse hook call whose permission_mode defers the ask to Claude's native flow
// (route 'pass', reasonCode 'deferred_to_native_mode') must still leave exactly ONE
// closed ledger row — decision:'dismissed' — so the Pending tab never shows a ghost row.
test('a deferred (permission_mode auto) hook decision writes one dismissed ledger row', async () => {
  const { resolveClaudeApprovalHookResponse } = require('../lib/claude-approval-hook-route');
  const approvalHook = require('../lib/approval-hook');
  const addApprovalDecisionCalls = [];
  permissionsApi.configure({
    now: Date.now,
    findLiveSessionByAnyId: () => ({ id: 'sess-wp4', title: '' }),
    approvalHook,
    resolveClaudeApprovalHookResponse,
    env: {},
    observeSessionCwd: () => {},
    markServerSessionHookActivity: () => {},
    parkHookApproval: async () => { throw new Error('park() must never be called for a deferred decision'); },
    recordSessionDiagnostic: () => {},
    approvalAgent: {
      decideApproval: async () => ({
        decision: 'ask', decidedBy: 'verifier', riskLevel: 'medium', reason: 'needs review', reasonCode: 'verifier_offgoal_side_effect',
      }),
    },
    dbModule: {
      addApprovalDecision: async (input) => { addApprovalDecisionCalls.push(input); return 1; },
    },
    logError: () => {},
    logWarn: () => {},
    logInfo: () => {},
  });
  const req = { headers: {} };
  const res = responseRecorder();
  const payload = JSON.stringify({
    session_id: 'claude-sess-wp4', cwd: '/tmp', tool_name: 'Bash',
    tool_input: { command: 'ls' }, permission_mode: 'auto',
  });
  await new Promise((resolve) => {
    permissionsApi.handleApprovalHook({
      headers: req.headers,
      on(event, cb) {
        if (event === 'data') cb(payload);
        if (event === 'end') Promise.resolve(cb()).then(resolve);
      },
    }, res);
  });
  // Route pass -> empty hookSpecificOutput body (never permissionDecision:'defer').
  assert.deepEqual(JSON.parse(res.body), {});
  assert.equal(addApprovalDecisionCalls.length, 1, 'exactly one ledger row, no Pending ghost');
  assert.equal(addApprovalDecisionCalls[0].decision, 'dismissed');
  assert.equal(addApprovalDecisionCalls[0].reasonCode, 'deferred_to_native_mode');
  assert.equal(addApprovalDecisionCalls[0].sessionId, 'sess-wp4');
});

// I2 (final review): a NON-parked hook deny/ask must leave a CLOSED ledger row —
// 'escalated' rows are never resolved (no permission_context_id) and ghost in Pending.
test('I2: a non-parked hook ask writes a dismissed row and a deny writes a denied row, never escalated', async () => {
  const { resolveClaudeApprovalHookResponse } = require('../lib/claude-approval-hook-route');
  const approvalHook = require('../lib/approval-hook');
  for (const [verdict, expected] of [[{ decision: 'ask', decidedBy: 'verifier', reasonCode: 'verifier_offgoal_side_effect' }, 'dismissed'], [{ decision: 'deny', decidedBy: 'blocklist', reasonCode: 'policy_deny' }, 'denied']]) {
    const calls = [];
    permissionsApi.configure({
      now: Date.now, findLiveSessionByAnyId: () => null, approvalHook, resolveClaudeApprovalHookResponse, env: {},
      observeSessionCwd: () => {}, markServerSessionHookActivity: () => {},
      parkHookApproval: async () => { throw new Error('no session id => never parked'); },
      recordSessionDiagnostic: () => {},
      approvalAgent: { decideApproval: async () => ({ riskLevel: 'high', reason: 'r', ...verdict }) },
      dbModule: { addApprovalDecision: async (input) => { calls.push(input); return 1; } },
      logError: () => {}, logWarn: () => {}, logInfo: () => {},
    });
    const res = responseRecorder();
    const payload = JSON.stringify({ session_id: 'claude-sess-i2', cwd: '/tmp', tool_name: 'Bash', tool_input: { command: 'ls' }, permission_mode: 'default' });
    await new Promise((resolve) => {
      permissionsApi.handleApprovalHook({ headers: {}, on(event, cb) { if (event === 'data') cb(payload); if (event === 'end') Promise.resolve(cb()).then(resolve); } }, res);
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].decision, expected);
    assert.notEqual(calls[0].decision, 'escalated');
  }
});

// A headless worker has no human to park for. The hook route passes
// no `park` for it, so an `ask` is returned unparked; an interactive session with the same decision parks.
test('a worker session whose decision is ask is never parked; an interactive session still parks', async () => {
  const { resolveClaudeApprovalHookResponse } = require('../lib/claude-approval-hook-route');
  const approvalHook = require('../lib/approval-hook');
  for (const [label, live, expectPark] of [['worker', { id: 'sess-w', agentRole: 'worker' }, false], ['interactive', { id: 'sess-i' }, true]]) {
    const parkCalls = [];
    const ledger = [];
    const parkedResults = [];
    permissionsApi.configure({
      now: Date.now, findLiveSessionByAnyId: () => live, approvalHook,
      resolveClaudeApprovalHookResponse: async (args) => {
        const r = await resolveClaudeApprovalHookResponse(args);
        parkedResults.push(r.parked);
        return r;
      },
      env: {}, observeSessionCwd: () => {}, markServerSessionHookActivity: () => {},
      parkHookApproval: async (...args) => { parkCalls.push(args); return 'allow'; },
      recordSessionDiagnostic: () => {},
      approvalAgent: { decideApproval: async () => ({ decision: 'ask', decidedBy: 'verifier', riskLevel: 'medium', reason: 'r', reasonCode: 'verifier_offgoal_side_effect' }) },
      dbModule: { addApprovalDecision: async (input) => { ledger.push(input); return 1; } },
      logError: () => {}, logWarn: () => {}, logInfo: () => {},
    });
    const res = responseRecorder();
    const payload = JSON.stringify({ session_id: 'claude-sess-5a', cwd: '/tmp', tool_name: 'Bash', tool_input: { command: 'ls' }, permission_mode: 'default' });
    await new Promise((resolve) => {
      permissionsApi.handleApprovalHook({ headers: {}, on(event, cb) { if (event === 'data') cb(payload); if (event === 'end') Promise.resolve(cb()).then(resolve); } }, res);
    });
    assert.deepEqual(parkedResults, [expectPark], `${label}: parked flag`);
    assert.equal(parkCalls.length, expectPark ? 1 : 0, `${label}: parkHookApproval calls`);
    // Unparked ask => one closed 'dismissed' ledger row (no Pending park record); parked => no such row here.
    assert.equal(ledger.length, expectPark ? 0 : 1, `${label}: dismissed ledger row only when unparked`);
    if (!expectPark) assert.equal(ledger[0].decision, 'dismissed');
  }
});

// Claude Code's
// `PermissionDenied` event fires on a refusal that ALREADY happened — the route must never run
// `programGuardVerdict`/`decideApproval` for it, and it must answer 200 `{}` so the hook never blocks.
test('PermissionDenied never runs decideApproval and answers 200 {}', async () => {
  const { resolveClaudeApprovalHookResponse } = require('../lib/claude-approval-hook-route');
  const approvalHook = require('../lib/approval-hook');
  let decideCalls = 0;
  let ledgerCalls = 0;
  const seen = [];
  permissionsApi.configure({
    now: Date.now,
    findLiveSessionByAnyId: () => ({ id: 'sess-permdenied', title: '' }),
    approvalHook,
    resolveClaudeApprovalHookResponse: async (args) => {
      seen.push(args);
      return resolveClaudeApprovalHookResponse(args);
    },
    env: {},
    observeSessionCwd: () => {},
    markServerSessionHookActivity: () => {},
    parkHookApproval: async () => { throw new Error('a refusal that already happened is never parked'); },
    recordSessionDiagnostic: () => {},
    approvalAgent: { decideApproval: async () => { decideCalls += 1; return { decision: 'ask', decidedBy: 'verifier' }; } },
    dbModule: { addApprovalDecision: async () => { ledgerCalls += 1; return 1; } },
    logError: () => {}, logWarn: () => {}, logInfo: () => {},
  });
  const res = responseRecorder();
  const payload = JSON.stringify({
    session_id: 'claude-sess-permdenied', cwd: '/tmp', permission_mode: 'auto',
    hook_event_name: 'PermissionDenied', tool_name: 'Bash', tool_input: { command: 'rm -rf /' },
    tool_use_id: 'toolu_pd', reason: '[Destructive or Unwanted Actions]',
  });
  await new Promise((resolve) => {
    permissionsApi.handleApprovalHook({
      headers: {},
      on(event, cb) {
        if (event === 'data') cb(payload);
        if (event === 'end') Promise.resolve(cb()).then(resolve);
      },
    }, res);
  });
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), {});
  assert.equal(decideCalls, 0, 'the refusal already happened — decideApproval is never run');
  assert.equal(ledgerCalls, 0, 'no PreToolUse ledger row for a PermissionDenied event');
  // ...and the resolver WAS reached, with the PermissionDenied context and no verdict (tier null).
  assert.equal(seen.length, 1);
  assert.equal(seen[0].context.hookEventName, 'PermissionDenied');
  assert.deepEqual(seen[0].decision, {});
});

// The record is best-effort — a resolver that throws must NOT turn a refusal
// that already happened into a 500. The route still answers 200 `{}`.
test('a throwing resolver still answers 200 {} for PermissionDenied', async () => {
  const approvalHook = require('../lib/approval-hook');
  const warns = [];
  permissionsApi.configure({
    now: Date.now,
    findLiveSessionByAnyId: () => ({ id: 'sess-boom', title: '' }),
    approvalHook,
    resolveClaudeApprovalHookResponse: async () => { throw new Error('resolver exploded'); },
    env: {}, observeSessionCwd: () => {}, markServerSessionHookActivity: () => {},
    parkHookApproval: async () => { throw new Error('never parked'); },
    recordSessionDiagnostic: () => {},
    approvalAgent: { decideApproval: async () => { throw new Error('never called'); } },
    dbModule: { addApprovalDecision: async () => 1 },
    logError: () => {}, logWarn: (...args) => { warns.push(args.join(' ')); }, logInfo: () => {},
  });
  const res = responseRecorder();
  const payload = JSON.stringify({
    session_id: 'claude-sess-boom', cwd: '/tmp', permission_mode: 'auto',
    hook_event_name: 'PermissionDenied', tool_name: 'Bash', tool_input: { command: 'rm -rf /' },
    tool_use_id: 'toolu_boom', reason: 'Classifier unavailable',
  });
  await new Promise((resolve) => {
    permissionsApi.handleApprovalHook({
      headers: {},
      on(event, cb) {
        if (event === 'data') cb(payload);
        if (event === 'end') Promise.resolve(cb()).then(resolve);
      },
    }, res);
  });
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), {});
  assert.ok(warns.some((line) => line.includes('PermissionDenied record failed')), warns.join('|'));
});

test('server delegates the full permission family with no legacy route predicates', () => {
  const source = require('../tests/helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = source.indexOf('async function _handleHttpRequest(req, res)');
  const end = source.indexOf('\nconst _listenerConfigs', start);
  const handler = source.slice(start, end);
  assert.doesNotMatch(handler, /url\.pathname === '\/api\/permissions\/doctor'/);
  assert.doesNotMatch(handler, /url\.pathname === '\/api\/approval\/hook'/);
  assert.doesNotMatch(handler, /canonicalPermissionResolveMatch|permissionResolveMatch/);
  assert.match(source, /permissionsApi\.configure\(\{/);
  assert.match(source, /permissionsApi\.register\(\);/);
});

// ---------------------------------------------------------------------------
// Boot wiring:
// the owner card's Dismiss posts `{row}` to this box-local DECLINE door, which writes
// through the `permissionsService` passed to `configure()`. A test that configures the module
// itself cannot catch a production `configure()` that omits it, so this boots the REAL server.js
// over loopback and posts the card body exactly as the client does. The platform may refuse the
// row on Linux (400/502), which is fine; what must never happen is the route reporting its
// dependency as unavailable.
// ---------------------------------------------------------------------------

let bootedServer = null;
let bootRoot = '';

before(async () => {
  bootRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-perm-decline-boot-'));
  const home = path.join(bootRoot, 'home');
  const dataDir = path.join(bootRoot, 'data');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  // Sync lanes off: this is about the decline door, not cross-machine chatter.
  bootedServer = await startServer({
    dataDir,
    readyTimeoutMs: hangGuardMsFor(__filename),
    env: {
      HOME: home,
      CTM_INSTANCE_ID: '',
      CTM_SYNC_SETTINGS_ENABLED: '0',
      CTM_SYNC_SESSIONS_ENABLED: '0',
      CTM_SYNC_POLL_INTERVAL_MS: '600000',
    },
  });
});

after(async () => {
  if (bootedServer) {
    try { await bootedServer.stop(); } catch { /* expected: already stopped */ }
  }
  if (bootRoot) fs.rmSync(bootRoot, { recursive: true, force: true });
  bootedServer = null;
});

test('POST /api/permissions/decline {"row":"fda"} never answers owner_asks_unavailable', async () => {
  const res = await testFetch(`${bootedServer.url}/api/permissions/decline`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ row: 'fda' }),
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* a non-JSON body would itself be a routing failure */ }
  assert.ok(body && typeof body === 'object', `expected a JSON body, got ${res.status}: ${text}`);
  assert.notEqual(
    body.error,
    'owner_asks_unavailable',
    `the decline door must be wired on a real boot (got ${res.status} ${text})`,
  );
});

// ---------------------------------------------------------------------------
// Real-boot wiring:
// the decide lane IS registered on a real boot and its door is the owner gate
// (`lib/program/owner-auth.js`), which runs BEFORE `validateDecideBody` — a bare loopback POST with no
// owner cookie carries no credential, so the honest real-boot observation is the gate's 403, never a
// 404 (lane missing), never 400 `invalid_decision` (the pre-G1 validation refusing `decline`), and
// never 503 `owner_asks_unavailable` (lane half-wired). The body-level acceptance is covered
// where it is reachable — `tests/owner-asks-permission.test.js` (`validateDecideBody` + the real
// decider) and `tests/macos-permissions-service.test.js` (the register read path).
// ---------------------------------------------------------------------------

test('the decide lane is registered and its owner gate answers before validation', async () => {
  const res = await testFetch(`${bootedServer.url}/api/owner-asks/decide`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ machine: 'instance-far-0001', id: 'permission:fda:abcd1234', decision: 'decline', reason: 'not on the primary machine' }),
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* a non-JSON body is itself a routing failure */ }
  assert.ok(body && typeof body === 'object', `expected a JSON body, got ${res.status}: ${text}`);
  assert.notEqual(res.status, 404, `the decide lane must exist on a real boot (got ${res.status} ${text})`);
  assert.notEqual(body.error, 'owner_asks_unavailable', `the lane must be wired (got ${res.status} ${text})`);
  assert.notEqual(body.error, 'invalid_decision', `the pre-G1 refusal must not be what the route answers (got ${res.status} ${text})`);
  assert.equal(res.status, 403, `a credential-less click is refused by the owner gate (got ${res.status} ${text})`);
  assert.equal(body.error, 'owner_required');
});

// The source reader takes `__dirname`-relative segments, never a `packages/ctm/...` literal
// (tools/layout-literal-lint.js; the baseline only shrinks).
const readSource = (...parts) => require('../tests/helpers/source-slice').readLogicalSource(path.join(__dirname, '..', ...parts));

test('G3 wiring: the capabilities part feeds the hub-synced decline register into the permissions service', () => {
  const source = readSource('server', 'parts', '50-api-capabilities.js');
  assert.match(source, /readSyncedDeclines:\s*\(\)\s*=>\s*\{/, 'the read seam is passed to createPermissionsService');
  assert.match(source, /declinedRowsFor\(\s*S\.dbModule\.getSetting\(\s*PERMISSIONS_DECLINED_KEY/, 'and it reads this Mac’s slice through the db module');
  assert.match(source, /DECLINED_SETTING_KEY:\s*PERMISSIONS_DECLINED_KEY/, 'keyed by the shared constant, never a literal');
});

test('the decide lane spreads the hub-side register writer onto the decider', () => {
  const source = readSource('lib', 'api', 'owner-asks.js');
  assert.match(source, /ownerAskDeciderExtraDeps\(S\)/, 'the decider deps come from the leaf module');
  const deps = readSource('lib', 'owner-asks-decide-deps.js');
  assert.match(deps, /recordSyncedDecline:\s*\(args\)\s*=>/, 'the writer seam is exported');
  assert.match(deps, /await db\.setSetting\(DECLINED_SETTING_KEY, withDeclinedRow\(/, 'and it read-modify-writes the register');
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  classifyMemdaPermissionReply,
  permissionDecisionParts,
  resolveMemdaPermissionV2,
  reconcileForwardingMemdaPermissions,
} = require('../lib/memda-permission-reply');

test('permission decisions fail closed for missing and unknown actions', () => {
  for (const decision of [undefined, null, '', 'ALLOW_ONCE', 'not-a-decision']) {
    assert.throws(() => permissionDecisionParts(decision), (error) => {
      assert.equal(error.code, 'permission_action_invalid');
      return true;
    });
  }
});

test('permission decision mapping accepts only canonical actions', () => {
  assert.deepEqual(permissionDecisionParts('allow_once'), { decision: 'allow', mode: 'once', reply: 'once' });
  assert.deepEqual(permissionDecisionParts('allow_always_project'), { decision: 'allow', mode: 'always_project', reply: 'always_project' });
  assert.deepEqual(permissionDecisionParts('allow_always_user'), { decision: 'allow', mode: 'always_user', reply: 'always_user' });
  assert.deepEqual(permissionDecisionParts('deny'), { decision: 'deny', mode: 'once', reply: 'reject' });
});

test('v2 resolver rejects malformed action before touching durable state', async () => {
  let touched = false;
  const result = await resolveMemdaPermissionV2({
    db: { async claimMemdaPermissionResolution() { touched = true; } },
    memdaClient: { async requestJson() { touched = true; } },
    requestId: 'perm-1', expected: {}, resolutionId: 'resolution-1', decision: 'not-real',
  });
  assert.equal(result.status, 400);
  assert.equal(result.code, 'permission_action_invalid');
  assert.equal(touched, false);
});

test('a live turn that accepted the reply -> resolved, no resume', () => {
  const r = classifyMemdaPermissionReply({ status: 200, json: { ok: true, resumed: true } }, 'allow_always');
  assert.deepEqual(r, { ackStatus: 'resolved', resume: false, ruleAdded: false });
});

test('orphaned + allow_always expires without a client-derived continuation', () => {
  const r = classifyMemdaPermissionReply(
    { status: 200, json: { ok: false, resumed: false, orphaned: true, ruleAdded: true } },
    'allow_always',
  );
  assert.equal(r.ackStatus, 'expired');
  assert.equal(r.resume, false);
  assert.equal(r.ruleAdded, false);
});

test('orphaned + allow_once (404, nothing persisted) expires', () => {
  const r = classifyMemdaPermissionReply(
    { status: 404, json: { error: 'Permission request not found', resumed: false, orphaned: true } },
    'allow_once',
  );
  assert.equal(r.ackStatus, 'expired');
  assert.equal(r.resume, false);
  assert.equal(r.ruleAdded, false);
});

test('orphaned + deny -> denied, no resume (never start a turn on a deny)', () => {
  const r = classifyMemdaPermissionReply(
    { status: 404, json: { resumed: false, orphaned: true } },
    'deny',
  );
  assert.deepEqual(r, { ackStatus: 'denied', resume: false, ruleAdded: false });
});

test('missing/garbage reply body expires without persisting or resuming', () => {
  const r = classifyMemdaPermissionReply({ status: 502, json: null }, 'allow_once');
  assert.equal(r.ackStatus, 'expired');
  assert.equal(r.resume, false);
});

test('v2 resolver claims durably before forwarding and commits only Memda success', async () => {
  const calls = [];
  const db = {
    async claimMemdaPermissionResolution(input) { calls.push(['claim', input]); return { ok: true, code: 'permission_claimed' }; },
    async commitMemdaPermissionResolution(input) { calls.push(['commit', input]); return { ok: true, code: 'permission_committed' }; },
  };
  const memdaClient = {
    async requestJson(path, options) { calls.push(['forward', path, options.body]); return { status: 200, json: { ok: true, code: 'permission_resolved' } }; },
  };
  const expected = { intentHash: 'hash', revision: 1 };
  const result = await resolveMemdaPermissionV2({
    db, memdaClient, requestId: 'perm-1', expected, resolutionId: 'resolution-1', decision: 'allow_once',
  });
  assert.equal(result.status, 200);
  assert.deepEqual(calls.map((entry) => entry[0]), ['claim', 'forward', 'commit']);
  assert.equal(calls[1][2].schemaVersion, 2);
  assert.equal(calls[1][2].resolutionId, 'resolution-1');
  assert.equal(calls[1][2].expected, expected);
});

test('v2 resolver leaves a durable forwarding claim on network uncertainty', async () => {
  let committed = false;
  const result = await resolveMemdaPermissionV2({
    db: {
      async claimMemdaPermissionResolution() { return { ok: true, code: 'permission_claimed' }; },
      async commitMemdaPermissionResolution() { committed = true; },
    },
    memdaClient: { async requestJson() { throw new Error('offline'); } },
    requestId: 'perm-1', expected: {}, resolutionId: 'resolution-1', decision: 'deny',
  });
  assert.equal(result.status, 202);
  assert.equal(result.code, 'permission_forwarding');
  assert.equal(committed, false);
});

test('v2 resolver reports database claim outages as retryable service unavailability', async () => {
  const result = await resolveMemdaPermissionV2({
    db: {
      async claimMemdaPermissionResolution() { throw new Error('database unavailable'); },
    },
    memdaClient: { async requestJson() { assert.fail('must not forward without a durable claim'); } },
    requestId: 'perm-1', expected: {}, resolutionId: 'resolution-1', decision: 'allow_once',
  });
  assert.equal(result.status, 503);
  assert.equal(result.code, 'permission_service_unavailable');
  assert.equal(result.retryable, true);
});

test('v2 resolver preserves a forwarding claim across transient Memda failures', async () => {
  let committed = false;
  const result = await resolveMemdaPermissionV2({
    db: {
      async claimMemdaPermissionResolution() { return { ok: true, code: 'permission_claimed' }; },
      async commitMemdaPermissionResolution() { committed = true; },
    },
    memdaClient: { async requestJson() { return { status: 503, json: { code: 'memda_unavailable' } }; } },
    requestId: 'perm-1', expected: {}, resolutionId: 'resolution-1', decision: 'allow_once',
  });
  assert.equal(result.status, 202);
  assert.equal(result.code, 'permission_forwarding');
  assert.equal(result.retryable, true);
  assert.equal(committed, false);
});

test('v2 resolver terminalizes an authoritative Memda expiration', async () => {
  const commits = [];
  const result = await resolveMemdaPermissionV2({
    db: {
      async claimMemdaPermissionResolution() { return { ok: true, code: 'permission_claimed' }; },
      async commitMemdaPermissionResolution(input) {
        commits.push(input);
        return { ok: true, code: 'permission_committed' };
      },
    },
    memdaClient: {
      async requestJson() { return { status: 410, json: { code: 'permission_expired' } }; },
    },
    requestId: 'perm-1', expected: {}, resolutionId: 'resolution-1', decision: 'allow_once',
  });
  assert.equal(result.status, 410);
  assert.equal(result.code, 'permission_expired');
  assert.deepEqual(commits, [{
    requestId: 'perm-1', resolutionId: 'resolution-1', terminalDecision: 'expired',
    outcome: { status: 410, code: 'permission_expired' },
  }]);
});

test('v2 resolver preserves expiration truth on an exact terminal retry', async () => {
  const result = await resolveMemdaPermissionV2({
    db: {
      async claimMemdaPermissionResolution() {
        return {
          ok: true,
          code: 'permission_duplicate',
          row: { decision: 'expired', result_status: 410, result_code: 'permission_expired', result_flags: 2 },
        };
      },
    },
    memdaClient: { async requestJson() { assert.fail('terminal duplicates must not forward'); } },
    requestId: 'perm-1', expected: {}, resolutionId: 'resolution-1', decision: 'allow_once',
  });
  assert.equal(result.status, 410);
  assert.equal(result.code, 'permission_expired');
  assert.equal(result.duplicate, true);
});

test('v2 resolver replays the complete original terminal outcome', async () => {
  const result = await resolveMemdaPermissionV2({
    db: {
      async claimMemdaPermissionResolution() {
        return {
          ok: true,
          code: 'permission_duplicate',
          row: {
            decision: 'approved',
            resolution_decision: 'allow',
            resolution_mode: 'once',
            result_status: 200,
            result_code: 'permission_resolved',
            result_flags: 4,
            result_reason: 'persist_ban',
          },
        };
      },
    },
    memdaClient: { async requestJson() { assert.fail('terminal duplicates must not forward'); } },
    requestId: 'perm-1', expected: {}, resolutionId: 'resolution-1', decision: 'allow_once',
  });
  assert.deepEqual(result, {
    status: 200,
    code: 'permission_resolved',
    duplicate: true,
    persistRefused: true,
    persistReason: 'persist_ban',
    decision: 'allow',
    mode: 'once',
    resumed: false,
    orphaned: false,
  });
});

test('v2 resolver keeps a durable forwarding claim when terminal commit is unavailable', async () => {
  const result = await resolveMemdaPermissionV2({
    db: {
      async claimMemdaPermissionResolution() { return { ok: true, code: 'permission_claimed' }; },
      async commitMemdaPermissionResolution() { throw new Error('database unavailable'); },
    },
    memdaClient: {
      async requestJson() { return { status: 200, json: { ok: true, code: 'permission_resolved' } }; },
    },
    requestId: 'perm-1', expected: {}, resolutionId: 'resolution-1', decision: 'allow_once',
  });
  assert.equal(result.status, 202);
  assert.equal(result.code, 'permission_commit_pending');
  assert.equal(result.retryable, true);
});

test('forwarding reconciler retries the same immutable resolution identity', async () => {
  const forwarded = [];
  const row = {
    memda_request_id: 'perm-1', resolution_id: 'resolution-1', resolution_decision: 'allow', resolution_mode: 'once',
    intent_hash: 'intent', intent_revision: 1, permission_context_id: 'context', session_id: 'ctm',
    memda_session_id: 'memda', turn_id: 'turn', tool_call_id: 'call', action_hash: 'action', plan_hash: 'plan',
  };
  const db = {
    async claimMemdaPermissionResolution(input) { assert.equal(input.resolutionId, 'resolution-1'); return { ok: true, code: 'permission_forwarding' }; },
    async commitMemdaPermissionResolution() { return { ok: true, code: 'permission_committed' }; },
  };
  const results = await reconcileForwardingMemdaPermissions({
    db,
    rows: [row],
    memdaClient: { async requestJson(_path, options) { forwarded.push(options.body); return { status: 200, json: { ok: true } }; } },
  });
  assert.equal(results[0].status, 200);
  assert.equal(forwarded[0].resolutionId, 'resolution-1');
  assert.equal(forwarded[0].expected.intentHash, 'intent');
});

test('default Memda chat renders and resolves unified permission cards', () => {
  // The conversation (and with it the permission cards) moved out of
  // memda.js into the shared module the Chat view mounts.
  const source = fs.readFileSync(path.join(__dirname, '../public/js/memda/chat-conversation.js'), 'utf8');
  assert.match(source, /event\.type === 'permission_request'/);
  assert.match(source, /AgentUIPrimitives/);
  assert.match(source, /createApprovalCard/);
  // The reply route, split the way the transport contract splits it: the module
  // names `/permissions/:id/reply`, and transport.js adds the `/api/memda`
  // prefix — so the request that leaves the browser is still
  // `/api/memda/permissions/:id/reply`.
  assert.match(source, /'\/permissions\/' \+ encodeURIComponent\(event\.permId\) \+ '\/reply'/);
  const transport = fs.readFileSync(path.join(__dirname, '../public/js/memda/transport.js'), 'utf8');
  assert.match(transport, /\/api\/memda/, 'the transport owns the route prefix');
  assert.match(source, /allow_always.*always/);
  assert.match(source, /permission_resolved/);
  assert.match(source, /dataset\.status = 'resolved'/);
});

test('coding permission cards expose distinct project and user durable scopes', () => {
  const source = fs.readFileSync(path.join(__dirname, '../public/js/memda-session.js'), 'utf8');
  assert.match(source, /allow_always_project/);
  assert.match(source, /Always in project/);
  assert.match(source, /allow_always_user/);
  assert.match(source, /Always for me/);
});

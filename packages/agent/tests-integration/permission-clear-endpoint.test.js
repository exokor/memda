'use strict';

// POST /api/memda/permissions/clear wires the previously-dead
// PermissionService.clear() to an HTTP endpoint CTM calls on run close /
// watchdog trip, so a parked coding-turn `ask()` doesn't outlive the browser
// card CTM has already marked expired.

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');

const { clearPendingPermissions } = require('../coding/permission-service');

function callApi(api, method, apiPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const req = Readable.from(payload ? [Buffer.from(payload)] : []);
    req.method = method;
    req.headers = { 'content-type': 'application/json' };
    const chunks = [];
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      writeHead(status, headers) {
        this.statusCode = status;
        Object.assign(this.headers, headers || {});
      },
      write(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      },
      end(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null });
        } catch (err) {
          reject(err);
        }
      },
    };
    try {
      api.handleMemdaApi(req, res, new URL(apiPath, 'http://localhost'));
    } catch (err) {
      reject(err);
    }
  });
}

test('POST /api/memda/permissions/clear resolves a parked ask() with a reject reply and reports cleared:1', async () => {
  clearPendingPermissions();
  const api = require('../api-memda');
  const promise = api._permissionRegistry.ask({
    sessionId: 'clear-ep-1',
    permission: 'bash',
    pattern: 'git push *',
    tool: 'run_shell',
  });
  assert.equal(api._permissionRegistry.list({ sessionId: 'clear-ep-1' }).length, 1);

  const cleared = await callApi(api, 'POST', '/api/memda/permissions/clear', {
    sessionId: 'clear-ep-1', reason: 'run_closed',
  });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.ok, true);
  assert.equal(cleared.body.cleared, 1);

  const result = await promise;
  assert.equal(result.decision, 'deny');
  assert.equal(result.reply, 'reject');
  assert.match(result.message, /cleared/i);
  assert.equal(api._permissionRegistry.list({ sessionId: 'clear-ep-1' }).length, 0);
});

test('POST /api/memda/permissions/clear is idempotent: second call reports cleared:0', async () => {
  clearPendingPermissions();
  const api = require('../api-memda');
  const promise = api._permissionRegistry.ask({
    sessionId: 'clear-ep-2',
    permission: 'bash',
    pattern: 'rm *',
    tool: 'run_shell',
  });

  const first = await callApi(api, 'POST', '/api/memda/permissions/clear', {
    sessionId: 'clear-ep-2', reason: 'watchdog_quiet',
  });
  assert.equal(first.body.cleared, 1);
  await promise;

  const second = await callApi(api, 'POST', '/api/memda/permissions/clear', {
    sessionId: 'clear-ep-2', reason: 'watchdog_quiet',
  });
  assert.equal(second.status, 200);
  assert.equal(second.body.ok, true);
  assert.equal(second.body.cleared, 0);
});

test('POST /api/memda/permissions/clear with no sessionId scoping does nothing when nothing is pending', async () => {
  clearPendingPermissions();
  const api = require('../api-memda');
  const cleared = await callApi(api, 'POST', '/api/memda/permissions/clear', {
    sessionId: 'clear-ep-empty', reason: 'orphan_reconciled',
  });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.ok, true);
  assert.equal(cleared.body.cleared, 0);
});

// Security: the blast radius of this endpoint is controlled by an input, and the
// degenerate value is the destructive one. PermissionService.clear() skips its
// filter when sessionId is falsy (`if (sessionId && entry.sessionId !== sessionId)
// continue`), so an empty/missing sessionId would deny every parked permission in
// EVERY session in the process rather than just the caller's run. The route must
// reject it outright — and must leave other sessions' parks untouched when it does.
test('POST /api/memda/permissions/clear rejects an empty sessionId instead of clearing every session', async () => {
  clearPendingPermissions();
  const api = require('../api-memda');
  const other = api._permissionRegistry.ask({
    sessionId: 'clear-ep-bystander',
    permission: 'bash',
    pattern: 'rm *',
    tool: 'run_shell',
  });
  let settled = false;
  other.then(() => { settled = true; }, () => { settled = true; });

  for (const body of [{}, { sessionId: '' }, { sessionId: '   ' }, { reason: 'run_closed' }]) {
    const res = await callApi(api, 'POST', '/api/memda/permissions/clear', body);
    assert.equal(res.status, 400, `expected 400 for body ${JSON.stringify(body)}`);
    assert.equal(res.body.code, 'session_id_required');
  }

  // The bystander session's park must still be live — no cross-session clear.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, 'an unscoped clear must not resolve another session\'s parked permission');
  assert.equal(api._permissionRegistry.list({ sessionId: 'clear-ep-bystander' }).length, 1);

  // Clean up the bystander park so the process can exit.
  api._permissionRegistry.clear({ sessionId: 'clear-ep-bystander', reason: 'test_cleanup' });
  await other;
});

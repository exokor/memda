'use strict';

// Security: the model-proxy admin channel is authenticated by the per-start `x-ctm-proxy-admin` secret.
// The comparison must be constant-time (fixed-width digest, so a wrong/absent/shorter/longer secret is
// refused without leaking its length through timing), and the endpoint must ALSO carry the shared
// loopback authority check the rest of CTM applies to local-only surfaces — the admin HTTP listener is
// loopback-only by bind, but a DNS-rebinding page or a local proxy can still reach 127.0.0.1, so a
// caller that is not provably on-box is refused before any secret is compared.
//
// Driven through the exported dispatcher (`handleRequest`) with a synthetic request — nothing is bound
// and no state outside this process is touched.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const proxy = require('../oauth-proxy');
const handoff = require('../lib/model-proxy/handoff');
const { isLoopbackRequest } = require('@memda/shared/request-provenance');

const PORT = 34593;
const SECRET = 'admin-secret-'.repeat(4); // 52 chars, fixed width

/** A minimal request the dispatcher can consume. `socket` present === a real network caller. */
function fakeRequest({ method = 'POST', url = '/_admin/routes', headers = {}, socket = { remoteAddress: '127.0.0.1' }, body = null } = {}) {
  const req = {
    method,
    url,
    headers: { host: `127.0.0.1:${PORT}`, ...headers },
    socket,
    [Symbol.asyncIterator]: async function* () {
      if (body !== null) yield Buffer.from(body);
    },
  };
  if (socket === undefined) delete req.socket;
  return req;
}

function fakeResponse() {
  const res = {
    statusCode: null,
    headers: null,
    body: '',
    writeHead(status, headers) { this.statusCode = status; this.headers = headers || null; return this; },
    end(chunk) { if (chunk !== undefined) this.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk); return this; },
    write() { return true; },
  };
  res.json = () => JSON.parse(res.body);
  return res;
}

/** A no-op admin POST that reaches a fixed 204 once past the gate. */
async function callAdmin({ headers = {}, socket, method = 'POST', url = '/_admin/routes', body = JSON.stringify({ routes: [] }), adminSecret = SECRET } = {}) {
  const res = fakeResponse();
  await proxy.handleRequest(fakeRequest({ method, url, headers, socket, body }), res, null, { adminSecret });
  return res;
}

const adminHeaders = (secret) => (secret === undefined ? {} : { 'x-ctm-proxy-admin': secret });

describe('the admin channel compares the proxy secret in constant time', () => {
  it('accepts the exact secret from a loopback caller', async () => {
    const res = await callAdmin({ headers: adminHeaders(SECRET) });
    assert.equal(res.statusCode, 204);
  });

  it('refuses a wrong secret of equal length', async () => {
    const res = await callAdmin({ headers: adminHeaders('x'.repeat(SECRET.length)) });
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().error, 'admin_unauthorized');
  });

  it('refuses a shorter secret', async () => {
    const res = await callAdmin({ headers: adminHeaders(SECRET.slice(0, 10)) });
    assert.equal(res.statusCode, 401);
  });

  it('refuses a longer secret', async () => {
    const res = await callAdmin({ headers: adminHeaders(SECRET + 'extra') });
    assert.equal(res.statusCode, 401);
  });

  it('refuses a missing secret header', async () => {
    const res = await callAdmin({ headers: adminHeaders(undefined) });
    assert.equal(res.statusCode, 401);
  });

  it('refuses an empty-string secret header', async () => {
    const res = await callAdmin({ headers: adminHeaders('') });
    assert.equal(res.statusCode, 401);
  });

  it('refuses every caller when the proxy secret is unset (no missing-token fallback)', async () => {
    const res = await callAdmin({ headers: adminHeaders(SECRET), adminSecret: null });
    assert.equal(res.statusCode, 401);
  });

  it('a refused secret never counts as admin contact', async () => {
    const before = handoff.lastAdminContactAt();
    const res = await callAdmin({ headers: adminHeaders('x'.repeat(SECRET.length)) });
    assert.equal(res.statusCode, 401);
    assert.equal(handoff.lastAdminContactAt(), before, 'a refused caller must not hold the proxy open');
  });

  it('an accepted request records admin contact', async () => {
    const before = handoff.lastAdminContactAt();
    const res = await callAdmin({ headers: adminHeaders(SECRET) });
    assert.equal(res.statusCode, 204);
    assert.notEqual(handoff.lastAdminContactAt(), before);
  });
});

describe('the admin channel carries the shared loopback authority check', () => {
  it('is loopback for a loopback socket peer and loopback Host', () => {
    assert.equal(isLoopbackRequest(fakeRequest({ headers: { host: `127.0.0.1:${PORT}` } })), true);
  });

  it('refuses a non-loopback socket peer even with the correct secret', async () => {
    const res = await callAdmin({ headers: adminHeaders(SECRET), socket: { remoteAddress: '203.0.113.5' } });
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().error, 'admin_not_loopback');
  });

  it('refuses a foreign Host on a loopback peer (DNS rebinding)', async () => {
    const res = await callAdmin({ headers: { host: 'evil.example.com', 'x-ctm-proxy-admin': SECRET } });
    assert.equal(res.statusCode, 403);
    assert.equal(res.json().error, 'admin_not_loopback');
  });

  it('refuses a proxy-forwarded request on a loopback peer', async () => {
    const res = await callAdmin({ headers: { 'x-forwarded-for': '203.0.113.5', 'x-ctm-proxy-admin': SECRET } });
    assert.equal(res.statusCode, 403);
  });

  it('refuses a blind cross-site browser request on a loopback peer', async () => {
    const res = await callAdmin({ headers: { 'sec-fetch-site': 'cross-site', 'x-ctm-proxy-admin': SECRET } });
    assert.equal(res.statusCode, 403);
  });

  it('the refused 403 precedes the secret compare — a non-loopback caller with NO secret also gets 403', async () => {
    const res = await callAdmin({ headers: adminHeaders(undefined), socket: { remoteAddress: '203.0.113.5' } });
    assert.equal(res.statusCode, 403);
  });

  it('the in-process dispatcher seam (no socket) still authenticates by secret alone', async () => {
    // A documented test seam: callers that reach handleRequest in-process (no network transport) present
    // no socket. They are not network callers, so the loopback check is skipped and the secret decides.
    const accepted = await callAdmin({ headers: adminHeaders(SECRET), socket: undefined });
    assert.equal(accepted.statusCode, 204);
    const refused = await callAdmin({ headers: adminHeaders('nope'), socket: undefined });
    assert.equal(refused.statusCode, 401);
  });
});

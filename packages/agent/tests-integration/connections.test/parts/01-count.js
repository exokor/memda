'use strict';
const S = require('../state');
const assert = require('node:assert/strict');



function count(sql, ...params) {
  return S.db.prepare(sql).get(...params).n;
}

function inboxRows() {
  return S.db.prepare("SELECT * FROM inbox_items WHERE kind = 'connection' ORDER BY created_at_ms ASC").all();
}

function codeOf(fn) {
  try { fn(); } catch (error) { return error.code; }
  return null;
}

// ── route harness (same shape tests-integration/approvals.test.js uses) ────────

function fakeReq(method, body) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const req = S.Readable.from(payload ? [Buffer.from(payload)] : []);
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  req.socket = { remoteAddress: '127.0.0.1' };
  return req;
}

function callApi(method, apiPath, body, deps) {
  return new Promise((resolve, reject) => {
    const req = fakeReq(method, body);
    const chunks = [];
    const res = {
      statusCode: 200,
      headers: {},
      setHeader(key, value) { this.headers[key.toLowerCase()] = value; },
      writeHead(status, headers) {
        this.statusCode = status;
        Object.assign(this.headers, headers || {});
      },
      write(chunk) { if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); },
      end(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        const text = Buffer.concat(chunks).toString('utf8');
        try { resolve({ status: this.statusCode, body: text ? JSON.parse(text) : null }); }
        catch (error) { reject(error); }
      },
    };
    try {
      const handled = S.handleConnectionsApi(req, res, new URL(apiPath, 'http://localhost'), deps);
      assert.equal(handled, true, `${apiPath} must be claimed by handleConnectionsApi`);
    } catch (error) {
      reject(error);
    }
  });
}

// Synthetic, credential-SHAPED value (not a credential) assembled at runtime from short pieces: no
// single literal here is token-shaped, and the assembled bytes are what the assertions read.
function credentialShapedFixture() {
  const prefix = ['g', 'h', 'p', '_'].join('');
  const payload = ['FAKE0', 'SECRET0', 'VALUE', '01234567', '89abcdef'].join('');
  return prefix + payload;
}

function githubSnapshot(overrides = {}) {
  return {
    version: 1,
    revision: 3,
    ownerMachineId: 'M0FIXTURE',
    nativeGh: { path: '/opt/native/gh', version: '2.103.3' },
    nativeProfiles: { p1: { configDir: '/private/profiles/p1', source: 'native' } },
    accounts: [],
    bindings: { machine: null, projects: {} },
    ...overrides,
  };
}

function githubAccount(overrides = {}) {
  return {
    accountId: 'A0FIXTURE',
    profileId: 'p1',
    provider: 'github',
    host: 'github.com',
    githubUserId: '1',
    login: 'fixture-user',
    enabled: true,
    verifiedAt: '2026-11-09T10:00:00.000Z',
    lastApiOutcome: 'ok',
    storage: 'file',
    ...overrides,
  };
}
exports.count = count;
exports.inboxRows = inboxRows;
exports.codeOf = codeOf;
exports.fakeReq = fakeReq;
exports.callApi = callApi;
exports.credentialShapedFixture = credentialShapedFixture;
exports.githubSnapshot = githubSnapshot;
exports.githubAccount = githubAccount;

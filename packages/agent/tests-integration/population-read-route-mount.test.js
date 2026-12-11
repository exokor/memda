'use strict';

// Box memory read-through, cause 6: the hub's CTM serves a box read by POSTing
// `/api/memda/mcp/population-read` to its co-located Memda. The handler must be dispatched from
// http/mcp-api.js, which runs inside handleMemdaApi AFTER its `/api/memda` prefix guard — if the
// mount is missing, the server answers `{"error":"Not found"}` (404) and every box read comes back
// `population_read_failed`. The handler's own tests drive it directly and never see the 404.
// This test goes through the REAL startServer() so the mount itself is what is under test.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { pickPortNumber } = require('../tests/helpers/reserved-ports');
const { ROUTE_PATH } = require('../http/population-read-api');

const TOKEN = 'population-read-route-mount-token';
const { INTERNAL_CALLER_PROOF_HEADER, internalCallerProof } = require('@memda/shared/internal-caller-proof');
const AUTH = { Authorization: `Bearer ${TOKEN}`, [INTERNAL_CALLER_PROOF_HEADER]: internalCallerProof(TOKEN) };
const ENV_KEYS = ['MEMDA_PORT', 'MEMDA_HOST', 'MEMDA_DATA_DIR', 'MEMDA_API_TOKEN', 'MEMDA_MCP_AUTO_CONFIG'];

let tmpDir;
let port;
let server;
let brain;
const origEnv = {};

function post(urlPath, body, headers = {}) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let json = null;
        try { json = JSON.parse(text); } catch { /* expected: a non-JSON body is asserted on by the caller */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

describe(`POST ${ROUTE_PATH} is mounted on the real Memda server`, () => {
  before(async () => {
    delete process.env.CTM_PROCESS_ROLE;
    for (const key of ENV_KEYS) origEnv[key] = process.env[key];
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-population-read-mount-'));
    port = await pickPortNumber();
    process.env.MEMDA_PORT = String(port);
    process.env.MEMDA_HOST = '127.0.0.1';
    process.env.MEMDA_DATA_DIR = tmpDir;
    process.env.MEMDA_API_TOKEN = TOKEN;
    process.env.MEMDA_MCP_AUTO_CONFIG = '0';
    brain = require('../brain');
    try { brain.closeDb(); } catch { /* expected: no brain was open yet */ }
    brain.initDb(path.join(tmpDir, 'test-brain.db'));
    require('../api-memda')._setBrain(brain);
    const { startServer } = require('../server');
    server = startServer();
    await server.ready;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    try { brain.closeDb(); } catch { /* expected: already closed */ }
    for (const key of ENV_KEYS) {
      if (origEnv[key] === undefined) delete process.env[key];
      else process.env[key] = origEnv[key];
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('an authorized malformed read reaches the handler (its named refusal), never the 404 fallthrough', async () => {
    const res = await post(ROUTE_PATH, { v: 1 }, AUTH);
    assert.notEqual(res.status, 404, `the route fell through to the server 404: ${res.text}`);
    assert.equal(res.json && res.json.ok, false);
    assert.match(String(res.json && res.json.code), /^population_read_/, `expected the handler's refusal, got ${res.text}`);
  });

  it('a well-formed read is answered by the handler with a population read envelope', async () => {
    const res = await post(ROUTE_PATH, { v: 1, operation: 'memory.search', payload: { query: 'mount probe', limit: 1 } },
      AUTH);
    assert.notEqual(res.status, 404, `the route fell through to the server 404: ${res.text}`);
    assert.ok(res.json && typeof res.json.ok === 'boolean', `expected a JSON envelope, got ${res.text}`);
    if (res.json.ok === false) assert.match(String(res.json.code), /^population_read_|^memda_/, res.text);
  });
});

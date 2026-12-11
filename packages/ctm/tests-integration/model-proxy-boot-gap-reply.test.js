'use strict';

// The real routed request path of a proxy
// that has never been told a route table answers a RETRYABLE 503, and the unchanged terminal 404 once CTM
// has pushed a table (even an empty one). Integration tier: it starts the real proxy on an ephemeral port.
// The unit-level contract (unknownAliasReply / writeUnknownAliasReply) lives in
// tests/model-proxy-route-contract.test.js.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { testFetch } = require('../../../tools/test-http');

const routesMod = require('../lib/model-proxy/routes');

describe('a proxy that never loaded a table answers 503 (retryable), then 404 once setRoutes([]) lands', () => {
  const ALIAS = 'boot-gap-route';
  const TOKEN = `ctml_${'e'.repeat(32)}`;

  async function startProxyWithUnroutedToken(t) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-boot-gap-routes-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const adminSecret = 'boot-gap-admin-secret';
    const server = await require('../oauth-proxy').start({ port: 0, adminSecret, dataDir });
    t.after(() => new Promise((resolve) => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(resolve);
    }));
    const port = server.address().port;
    // The boot-gap shape: CTM's TOKEN table reached this proxy (the handoff carried it / CTM replayed
    // it) and its ROUTE table did not -- the alias authorizes, and is not in the table.
    const reg = await testFetch(`http://127.0.0.1:${port}/_admin/tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ctm-proxy-admin': adminSecret },
      body: JSON.stringify({
        kind: 'lead', token: TOKEN, ctmSessionId: 'boot-gap', aliases: [ALIAS], processGeneration: 1,
        bindings: [{ alias: ALIAS, wireModelId: 'boot-gap-model', harness: 'claude-code', metadataRevision: 'd'.repeat(64) }],
      }),
    });
    assert.equal(reg.status, 200, await reg.text());
    return port;
  }

  const send = (port) => testFetch(`http://127.0.0.1:${port}/r/${ALIAS}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ model: 'boot-gap-model', max_tokens: 16, messages: [{ role: 'user', content: 'boot-gap' }] }),
  });

  it('an alias no push ever mentioned is a 503 with x-should-retry/retry-after-ms, and a 404 after setRoutes([])', async (t) => {
    routesMod.resetRoutes(); // this process has never been told a table
    const port = await startProxyWithUnroutedToken(t);

    const retryable = await send(port);
    const retryableBody = await retryable.json();
    assert.equal(retryable.status, 503, JSON.stringify(retryableBody));
    assert.equal(retryable.headers.get('x-should-retry'), 'true');
    assert.equal(retryable.headers.get('retry-after-ms'), '1000');
    assert.equal(retryable.headers.get('retry-after'), '1');
    assert.deepEqual(retryableBody, {
      type: 'error', error: { type: 'overloaded_error', message: 'model proxy is starting: routes not loaded yet' },
    });

    // CTM speaks -- with an empty table, which is still a table: from here the alias is genuinely unknown.
    routesMod.setRoutes([]);
    const terminal = await send(port);
    const terminalBody = await terminal.json();
    assert.equal(terminal.status, 404, JSON.stringify(terminalBody));
    assert.equal(terminal.headers.get('x-should-retry'), null, 'a terminal 404 is never retryable');
    assert.deepEqual(terminalBody, {
      type: 'error', error: { type: 'not_found_error', message: `unknown route alias: ${ALIAS}` },
    });
  });
});


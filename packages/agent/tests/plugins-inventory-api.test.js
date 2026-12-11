'use strict';

// Memda's read surface
// for its OWN plugin inventory: `GET /api/memda/plugins/inventory` in http/plugins-api.js.
//
//   The route answers the Inventory shape (`{ host, bootedAt, plugins: [...] }`), the record
//          set carries no `path` key, and every other path/method is declined so the family dispatch
//          continues.
//
// The route reads the process-singleton plugin host, so this test patches `pluginInventory` on that
// module's exports for the duration and restores it in `after`. That keeps the file hermetic and
// proves the ROUTE's contract; the inventory implementation has its own test.

const test = require('node:test');
const assert = require('node:assert/strict');

const pluginHost = require('@memda/shared/plugin-host');
const { handlePluginsApi } = require('../http/plugins-api');

const ORIGINAL = pluginHost.pluginInventory;
const SHA_A = 'a'.repeat(40);
const INVENTORY_PATH = '/api/memda/plugins/inventory';

function fakeRes() {
  return {
    statusCode: null,
    headers: null,
    body: '',
    writeHead(code, headers) { this.statusCode = code; this.headers = headers; return this; },
    end(chunk) { this.body += chunk == null ? '' : String(chunk); },
  };
}

function request(pathname, method = 'GET') {
  return { method, url: pathname };
}

function url(pathname) {
  return new URL(pathname, 'http://localhost');
}

test.after(() => {
  if (ORIGINAL === undefined) delete pluginHost.pluginInventory;
  else pluginHost.pluginInventory = ORIGINAL;
});

test('GET /api/memda/plugins/inventory returns the Inventory for host memda, with no path key', () => {
  let seen = null;
  pluginHost.pluginInventory = (opts) => {
    seen = opts;
    return {
      host: opts.host,
      bootedAt: 1700000000000,
      plugins: [
        { id: 'example-alpha', name: 'example-alpha', version: '1.2.3', commit: SHA_A, dirty: false, status: 'active', source: 'git' },
      ],
    };
  };

  const res = fakeRes();
  const handled = handlePluginsApi(request(INVENTORY_PATH), res, url(INVENTORY_PATH));

  assert.equal(handled, true);
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['Content-Type'], /application\/json/);
  assert.deepEqual(seen, { host: 'memda' }, 'the route asks the host to name itself memda');

  const body = JSON.parse(res.body);
  assert.equal(body.host, 'memda');
  assert.equal(Number.isFinite(body.bootedAt), true);
  assert.deepEqual(body.plugins.map((p) => p.id), ['example-alpha']);
  for (const record of body.plugins) {
    assert.equal('path' in record, false, 'a record is identity only, never a filesystem path');
    assert.equal(typeof record.id, 'string');
  }
  assert.equal(res.body.includes('"path"'), false);
});

test('a path this family does not own is declined (false) so the dispatch continues', () => {
  for (const pathname of ['/api/memda/plugins/inventory/extra', '/api/memda/plugins', '/api/memda/health']) {
    const res = fakeRes();
    assert.equal(handlePluginsApi(request(pathname), res, url(pathname)), false, `${pathname} is not this leaf`);
    assert.equal(res.statusCode, null, 'a declined request is never answered');
  }
});

test('the sibling plugin routes keep their own branches (this change is additive)', () => {
  for (const pathname of ['/api/memda/plugins/plan', '/api/memda/plugins/diagnostics']) {
    const res = fakeRes();
    assert.equal(handlePluginsApi(request(pathname), res, url(pathname)), true, `${pathname} keeps its own branch`);
  }
});

test('a non-GET on the inventory path is declined', () => {
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const res = fakeRes();
    assert.equal(handlePluginsApi(request(INVENTORY_PATH, method), res, url(INVENTORY_PATH)), false, `${method} is not this leaf`);
    assert.equal(res.statusCode, null, 'a declined request is never answered');
  }
});

test('a host that throws is a 500 with the error message, never an unhandled throw', () => {
  pluginHost.pluginInventory = () => { throw new Error('host exploded'); };
  const res = fakeRes();
  const handled = handlePluginsApi(request(INVENTORY_PATH), res, url(INVENTORY_PATH));

  assert.equal(handled, true);
  assert.equal(res.statusCode, 500);
  assert.deepEqual(JSON.parse(res.body), { error: 'host exploded' });
});

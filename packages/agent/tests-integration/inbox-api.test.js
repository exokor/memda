'use strict';

// http/inbox-api.js — the inbox surface.
//
// Two harnesses, deliberately:
//   * api.handleMemdaApi(req, res, url) through api._setReadDb/_setBrain — proves the
//     api-memda.js dispatch line is actually registered, and exercises the routes
//     against a REAL brain migrated by the real ladder (so migration 90's DDL is
//     what the routes read and write). Harness shape copied from
//     tests-integration/api-memda.test.js.
//   * handleInboxApi(req, res, url, deps) called directly — its own contract,
//     including the `false` it must return for a path that is not its own.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { Readable } = require('stream');

const brain = require('../brain.js');
const api = require('../api-memda.js');
const { handleInboxApi } = require('../http/inbox-api.js');

let testDir;
let readDb;

function setupTestDb() {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-inbox-api-'));
  const testDbPath = path.join(testDir, 'test-brain.db');
  try { brain.closeDb(); } catch { /* expected: nothing open yet */ }
  brain.initDb(testDbPath);

  const Database = require('better-sqlite3');
  readDb = new Database(testDbPath, { readonly: true });
  api._setReadDb(readDb);
  api._setBrain(brain);
}

function teardownTestDb() {
  if (readDb) { try { readDb.close(); } catch { /* expected: already closed */ } }
  try { brain.closeDb(); } catch { /* expected: already closed */ }
  if (testDir && fs.existsSync(testDir)) fs.rmSync(testDir, { recursive: true, force: true });
}

function fakeReq(method, body) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const req = Readable.from(payload ? [Buffer.from(payload)] : []);
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  req.socket = { remoteAddress: '127.0.0.1' };
  return req;
}

// Mirrors tests-integration/api-memda.test.js's callApi: accumulate chunks, resolve
// once end() fires, so a handler that answers asynchronously is still awaited.
function callApi(method, apiPath, body) {
  return new Promise((resolve, reject) => {
    const req = fakeReq(method, body);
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
        } catch (error) {
          reject(error);
        }
      },
    };
    try {
      api.handleMemdaApi(req, res, new URL(apiPath, 'http://localhost'));
    } catch (error) {
      reject(error);
    }
  });
}

function titles(result) {
  return result.body.items.map((item) => item.title);
}

before(() => {
  setupTestDb();
  const store = require('../brain/inbox-store.js')({ getDb: () => brain.getDb() });
  // Seeded through the store (not raw SQL) so this file also proves brain.js's
  // re-export of the store lands on the same database the routes read.
  store.addInboxItem({ kind: 'slack_message', title: 'A teammate pinged you', body: 'hello there', dedupeKey: 'api:1' }, { now: () => 1000 });
  store.addInboxItem({ kind: 'approval', title: 'Approve deploy', dedupeKey: 'api:2', threadId: 'th-9' }, { now: () => 2000 });
  const done = brain.addInboxItem({ kind: 'job_result', title: 'finished job', dedupeKey: 'api:3' }, { now: () => 3000 });
  brain.setInboxState(done.item.id, 'done', { now: () => 3001 });
});

after(() => { teardownTestDb(); });

describe('handleInboxApi contract', () => {
  it('returns false for a path that is not its own', () => {
    const res = { writeHead() {}, end() {} };
    assert.equal(handleInboxApi(fakeReq('GET'), res, new URL('http://x/api/memda/tasks'), {}), false);
    assert.equal(handleInboxApi(fakeReq('POST'), res, new URL('http://x/api/memda/inbox'), {}), false);
    assert.equal(handleInboxApi(fakeReq('DELETE'), res, new URL('http://x/api/memda/inbox/inb_1'), {}), false);
  });

  it('the direct call and the routed call answer the same summary', async () => {
    const routed = await callApi('GET', '/api/memda/inbox/summary');
    const direct = await new Promise((resolve) => {
      const res = { statusCode: 0, writeHead(s) { this.statusCode = s; }, end(text) { resolve({ status: this.statusCode, body: JSON.parse(String(text)) }); } };
      const handled = handleInboxApi(fakeReq('GET'), res, new URL('http://x/api/memda/inbox/summary'), {
        readBrain: (name, args = []) => brain[name](...args),
      });
      assert.equal(handled, true);
    });
    assert.deepEqual(direct.body, routed.body);
  });
});

describe('GET /api/memda/inbox', () => {
  it('lists the OPEN items, newest first, with no cursor on a short page', async () => {
    const res = await callApi('GET', '/api/memda/inbox');
    assert.equal(res.status, 200);
    assert.deepEqual(titles(res), ['Approve deploy', 'A teammate pinged you']);
    assert.equal(res.body.next_before, null);
    assert.equal(res.body.items[0].kind, 'approval');
    assert.equal(res.body.items[0].thread_id, 'th-9');
    assert.equal(res.body.items.some((item) => item.title === 'finished job'), false, 'done rows are not in the default view');
  });

  it('honours state, kind, limit and the composite before cursor', async () => {
    assert.deepEqual(titles(await callApi('GET', '/api/memda/inbox?state=done,dismissed')), ['finished job']);
    assert.deepEqual(titles(await callApi('GET', '/api/memda/inbox?kind=approval')), ['Approve deploy']);

    const page1 = await callApi('GET', '/api/memda/inbox?limit=1');
    assert.equal(page1.body.items.length, 1);
    assert.equal(page1.body.items[0].title, 'Approve deploy');
    assert.match(page1.body.next_before, /^2000:inb_[0-9a-f]{16}$/, 'the cursor is "<created_at_ms>:<id>"');

    // The client hands next_before straight back; encodeURIComponent turns the
    // colon into %3A and url.searchParams.get decodes it again.
    const page2 = await callApi('GET', '/api/memda/inbox?limit=1&before=' + encodeURIComponent(page1.body.next_before));
    assert.deepEqual(titles(page2), ['A teammate pinged you']);
    assert.equal(page2.body.next_before, null, 'the page exactly exhausted the rows, so there is no cursor');
  });

  it('answers 400 {error: invalid_cursor} for a malformed before, and 400 for the store-level code too', async () => {
    for (const bad of ['2000', 'nonsense', '2000:', ':x']) {
      const res = await callApi('GET', '/api/memda/inbox?before=' + encodeURIComponent(bad));
      assert.equal(res.status, 400, bad);
      assert.deepEqual(res.body, { error: 'invalid_cursor' }, bad);
    }

    // The store rejects a cursor the route's own pattern let through (e.g. a
    // future shape change): its invalid_inbox_cursor must still be a 400, not a 500.
    const direct = await new Promise((resolve) => {
      const res = {
        statusCode: 0,
        writeHead(status) { this.statusCode = status; },
        end(text) { resolve({ status: this.statusCode, body: JSON.parse(String(text)) }); },
      };
      handleInboxApi(fakeReq('GET'), res, new URL('http://x/api/memda/inbox?before=1:2'), {
        readBrain: () => {
          const error = new Error('before must be a "<created_at_ms>:<id>" cursor');
          error.code = 'invalid_inbox_cursor';
          return Promise.reject(error);
        },
      });
    });
    assert.equal(direct.status, 400);
    assert.deepEqual(direct.body, { error: 'invalid_cursor' });
  });

  it('answers 400 for an invalid state or kind', async () => {
    const badState = await callApi('GET', '/api/memda/inbox?state=unread,bogus');
    assert.equal(badState.status, 400);
    assert.match(badState.body.error, /invalid state/);

    const badKind = await callApi('GET', '/api/memda/inbox?kind=nope');
    assert.equal(badKind.status, 400);
    assert.match(badKind.body.error, /invalid kind/);
  });
});

describe('GET /api/memda/inbox/summary', () => {
  it('counts unread items and open approvals', async () => {
    const res = await callApi('GET', '/api/memda/inbox/summary');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { unread: 2, approvals_pending: 1 });
  });
});

describe('PATCH /api/memda/inbox/:id', () => {
  it('sets the state, returns the updated item, and moves the summary with it', async () => {
    const listed = await callApi('GET', '/api/memda/inbox?kind=approval');
    const id = listed.body.items[0].id;

    const read = await callApi('PATCH', '/api/memda/inbox/' + id, { state: 'read' });
    assert.equal(read.status, 200);
    assert.equal(read.body.id, id);
    assert.equal(read.body.state, 'read');

    const afterRead = await callApi('GET', '/api/memda/inbox/summary');
    assert.equal(afterRead.body.unread, 1, 'the approval left the unread set');
    assert.equal(afterRead.body.approvals_pending, 1, 'read is still an OPEN approval');

    const dismissed = await callApi('PATCH', '/api/memda/inbox/' + id, { state: 'dismissed' });
    assert.equal(dismissed.status, 200);
    assert.equal(dismissed.body.state, 'dismissed');

    const afterDismiss = await callApi('GET', '/api/memda/inbox/summary');
    assert.deepEqual(afterDismiss.body, { unread: 1, approvals_pending: 0 });
  });

  it('answers 404 {error: not_found} for an unknown id', async () => {
    const res = await callApi('PATCH', '/api/memda/inbox/inb_0000000000000000', { state: 'read' });
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, { error: 'not_found' });
  });

  it('answers 400 for an invalid or missing state, and changes nothing', async () => {
    const before = await callApi('GET', '/api/memda/inbox/summary');
    for (const body of [{ state: 'bogus' }, {}, { state: 7 }, { state: null }]) {
      const res = await callApi('PATCH', '/api/memda/inbox/inb_0000000000000000', body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.match(res.body.error, /invalid state/);
    }
    const afterBad = await callApi('GET', '/api/memda/inbox/summary');
    assert.deepEqual(afterBad.body, before.body);
  });
});

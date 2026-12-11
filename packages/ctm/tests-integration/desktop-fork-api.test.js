'use strict';

/*
 * desktop-fork-api.test.js — Step 3 (HTTP) of the Claude Desktop snapshot-and-fork.
 *
 * handleConvertDesktopSession is the thin HTTP wrapper for POST /api/claude-desktop/convert.
 * It validates the request, resolves the Desktop conversation from the cache, refuses
 * cache-only stubs with the rescan guidance, and delegates the real work to
 * lib/desktop-fork.convertDesktopConversation. These tests pin the request/response contract
 * and status-code mapping using injected deps (no live Desktop cache, no server boot).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');

const api = require('../api-prompts');

function fakeReq(bodyObj) {
  const r = new EventEmitter();
  r.destroy = () => {};
  process.nextTick(() => {
    r.emit('data', Buffer.from(JSON.stringify(bodyObj)));
    r.emit('end');
  });
  return r;
}

function fakeRes() {
  return {
    status: 0,
    json: null,
    writeHead(s) { this.status = s; return this; },
    end(b) { this.json = b ? JSON.parse(b) : null; },
  };
}

const SESSION = { uuid: 'd-1', model: 'claude-opus-4-8', messages: [{ role: 'user', text: 'hi' }] };

function deps(overrides = {}) {
  return {
    desktop: {
      getSession: () => SESSION,
      getMessages: () => SESSION.messages,
      ...(overrides.desktop || {}),
    },
    fork: {
      convertDesktopConversation: () => ({ forkSessionId: 'fork-1', cwd: '/work', jsonlPath: '/p/fork-1.jsonl', existing: false }),
      ...(overrides.fork || {}),
    },
  };
}

describe('handleConvertDesktopSession', () => {
  it('converts and returns the fork id on the happy path', async () => {
    const res = fakeRes();
    await api.handleConvertDesktopSession(fakeReq({ desktopUuid: 'd-1', cwd: '/work' }), res, deps());
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.forkSessionId, 'fork-1');
  });

  it('rejects a request missing desktopUuid or cwd with 400', async () => {
    const res = fakeRes();
    await api.handleConvertDesktopSession(fakeReq({ desktopUuid: 'd-1' }), res, deps());
    assert.equal(res.status, 400);
  });

  it('returns 404 when the Desktop conversation is not found', async () => {
    const res = fakeRes();
    await api.handleConvertDesktopSession(
      fakeReq({ desktopUuid: 'nope', cwd: '/work' }), res, deps({ desktop: { getSession: () => null } }));
    assert.equal(res.status, 404);
  });

  it('returns 409 with guidance when only the recent-list stub is cached', async () => {
    const res = fakeRes();
    await api.handleConvertDesktopSession(
      fakeReq({ desktopUuid: 'd-1', cwd: '/work' }), res, deps({ desktop: { getSession: () => SESSION, getMessages: () => [] } }));
    assert.equal(res.status, 409);
    assert.match(res.json.message, /Claude Desktop/i);
  });
});

describe('handleListDesktopForks', () => {
  function forkDeps(rows, presentPaths) {
    const present = new Set(presentPaths);
    return {
      db: { listDesktopForks: () => rows },
      pathExists: async (p) => present.has(p),
    };
  }

  it('returns only forks whose transcript still exists, as desktopUuid→fork map entries', async () => {
    const res = fakeRes();
    const rows = [
      { desktopUuid: 'd-A', forkSessionId: 'fork-A', jsonlPath: '/p/fork-A.jsonl', projectPath: '/work/a' },
      { desktopUuid: 'd-B', forkSessionId: 'fork-B', jsonlPath: '/p/fork-B.jsonl', projectPath: '/work/b' }, // deleted
    ];
    await api.handleListDesktopForks(fakeReq({}), res, forkDeps(rows, ['/p/fork-A.jsonl']));

    assert.equal(res.status, 200);
    assert.equal(res.json.forks.length, 1, 'stale fork excluded');
    assert.deepEqual(res.json.forks[0], { desktopUuid: 'd-A', forkSessionId: 'fork-A', cwd: '/work/a' });
  });
});

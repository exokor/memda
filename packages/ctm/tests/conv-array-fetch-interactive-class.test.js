'use strict';

// The Memda
// resume/attach path serves a live-connected viewer, so its `getSessionMessagesArray` read
// should be able to ride the pool's interactive reserve like the row-based canonical page
// path already does -- instead of being permanently pinned to the 'service' class background
// callers of the same op use. Two things to prove:
//  1. Registry: getSessionMessagesArray declares interactiveEligible so a per-call 'interactive'
//     requestClass actually promotes it (resolveReadPoolClass), while an unclassified call
//     (no requestClass, i.e. every background caller) is untouched.
//  2. Plumbing: _fetchSessionMessagesArrayOffThread accepts {requestClass} and forwards it
//     into the _offthreadRead wrapper call unchanged.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const { getReadPoolOp, resolveReadPoolClass } = require('../lib/read-pool-op-registry');

test('getSessionMessagesArray is registered service+interactiveEligible', () => {
  const declaration = getReadPoolOp('getSessionMessagesArray');
  assert.ok(declaration, 'getSessionMessagesArray must be a declared op');
  assert.equal(declaration.class, 'service');
  assert.equal(declaration.interactiveEligible, true);
});

test('resolveReadPoolClass promotes to interactive only when requested, never escalates on its own', () => {
  const declaration = getReadPoolOp('getSessionMessagesArray');
  assert.equal(resolveReadPoolClass(declaration, 'interactive'), 'interactive');
  // No requestClass (every background caller today) keeps the declared class untouched.
  assert.equal(resolveReadPoolClass(declaration, undefined), 'service');
  // A caller that explicitly downgrades further (batch < service in rank) still wins over the
  // declared class only if it out-ranks it; batch never out-ranks service, so declared wins.
  assert.equal(resolveReadPoolClass(declaration, 'batch'), 'batch');
});

function loadFetchArrayFn(overrides = {}) {
  const source = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const start = source.indexOf('async function _fetchSessionMessagesArrayOffThread(');
  const end = source.indexOf('\n\nasync function _fetchSessionConversationMetaOffThread(', start);
  const sandbox = {
    _getReadPoolClient: () => true,
    _offthreadRead: async () => null,
    _sessionMessagesPageBreaker: null,
    _SESSION_MESSAGES_READPOOL_TIMEOUT_MS: 15000,
    dbModule: { getDbPath: () => '/tmp/test.db' },
    ...overrides,
  };
  vm.runInNewContext(`${source.slice(start, end)}\nthis.fn = _fetchSessionMessagesArrayOffThread;`, sandbox);
  return sandbox.fn;
}

test('_fetchSessionMessagesArrayOffThread forwards requestClass into the _offthreadRead call unchanged', async () => {
  let captured;
  const fn = loadFetchArrayFn({
    _offthreadRead: async (options) => { captured = options; return null; },
  });
  await fn('session-a', { reason: 'memda-row-history', requestClass: 'interactive' });
  assert.equal(captured.op, 'getSessionMessagesArray');
  assert.equal(captured.requestClass, 'interactive');
});

test('_fetchSessionMessagesArrayOffThread omits requestClass when the caller does not pass one (background callers unchanged)', async () => {
  let captured;
  const fn = loadFetchArrayFn({
    _offthreadRead: async (options) => { captured = options; return null; },
  });
  await fn('session-a', { reason: 'cursor-local-store' });
  assert.equal(captured.op, 'getSessionMessagesArray');
  assert.equal(captured.requestClass, undefined);
});

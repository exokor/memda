'use strict';
// @test-inputs: ../server.js ../server/
// POST /api/sessions/rename answers only once the rename is durable.
//
// The DB-owner worker cancels every QUEUED op when it closes (docs/db-owner-shutdown-contract-and-
// purge-scope) and renameSession is not resumable, so a 200 sent before the
// write landed could report a rename that the next restart silently dropped (parity r18/r19 on a
// loaded host: migrated sessions came back with the create-time label).
//
// SOURCE-ORDER assertion, the house idiom for server.js handlers (tests/remote-session-title-write-
// forward.test.js, tests/session-title-mirror.test.js): server.js is a boot script, so the test reads
// the handler body and asserts the persistence is AWAITED before any 200 is written, and that a
// failed persistence answers 503 instead of ok:true.
//
// Tier: UNIT, pure -- no DB, no server boot, no port, no PTY.
const { test } = require('node:test');
const assert = require('node:assert/strict');

const path = require('node:path');
const { readLogicalSource } = require('./helpers/source-slice');
const { projectDirs } = require('../../../tools/lib-repo-layout');

// The layout, never a spelling of it (tools/layout-literal-lint.js): the tools checkout's spelling
// here, `packages/ctm` in the OSS export.
const CTM_DIR = projectDirs(path.resolve(__dirname, '..', '..', '..')).ctm;
const serverSource = readLogicalSource(path.join(CTM_DIR, 'server.js'));

function handlerBody(signature) {
  const start = serverSource.indexOf(signature);
  assert.ok(start >= 0, `${signature} is in server.js`);
  const next = serverSource.indexOf('\nfunction ', start + signature.length);
  return serverSource.slice(start, next < 0 ? undefined : next);
}

test('apiRenameSession awaits the rename persistence before it writes the 200', () => {
  const body = handlerBody('function apiRenameSession(req, res) {');
  // The logical source is the pre-split server.js, where cross-part calls carry no namespace prefix.
  const awaited = /await\s+(?:\w+\.)?_persistSessionRenameOnDbOwner\(/.exec(body);
  const persist = awaited ? awaited.index : -1;
  const ok = body.indexOf('res.writeHead(200');
  assert.ok(persist >= 0, 'the persistence call is awaited');
  assert.ok(ok > persist, 'the 200 is written only after the persistence settled');
  assert.equal((body.match(/_persistSessionRenameOnDbOwner\(/g) || []).length, 1, 'one persistence call, the awaited one');
});

test('apiRenameSession answers 503 with ok:false when the rename was not saved', () => {
  const body = handlerBody('function apiRenameSession(req, res) {');
  const failed = body.indexOf('persisted && persisted.error');
  const status = body.indexOf('res.writeHead(503', failed);
  const ok = body.indexOf('res.writeHead(200');
  assert.ok(failed >= 0 && status > failed && status < ok, 'a persistence error answers 503 before the success path');
  assert.match(body.slice(status, ok), /ok: false/);
});

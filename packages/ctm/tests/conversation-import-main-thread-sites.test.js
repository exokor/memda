'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { readServerWithSessionCreate } = require('./helpers/session-create-source');

const root = path.join(__dirname, '..');

test('server has no direct importSessionFile call on the main thread', () => {
  const server = readServerWithSessionCreate(root);
  const callOffsets = [...server.matchAll(/\bimportSessionFile\(/g)].map(match => match.index);
  assert.equal(callOffsets.length, 0, 'provider parsing and row commits stay on the DB-owner worker');

  assert.match(server, /session-exit-fresh-cache/, 'on-exit fresh-cache import is targeted');
  assert.match(server, /jsonl-post-compact-repair/, 'post-compact repair import is targeted');
  assert.doesNotMatch(server, /post-compact re-import failed/, 'post-compact inline import catch path was removed');
});

// The exemption ledger is an optional local file; when it is absent, this case skips. Point
// CTM_MAIN_THREAD_EXEMPTIONS_LEDGER at it to run the check.
const LEDGER = process.env.CTM_MAIN_THREAD_EXEMPTIONS_LEDGER
  || path.join(root, '..', '..', 'main-thread-exemptions.md');
test('main-thread exemption ledger no longer permits stale-tail imports', { skip: !fs.existsSync(LEDGER) && 'exemption ledger not present' }, () => {
  const ledger = fs.readFileSync(LEDGER, 'utf8');
  assert.doesNotMatch(ledger, /server\.js:_refreshStaleCacheFromJsonlTail/);
});

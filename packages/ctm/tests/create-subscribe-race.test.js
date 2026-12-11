'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { createSessionAttachmentAuthority } = require('../lib/session-runtime/attachment-authority');
const { createSessionAttachmentRegistry } = require('../lib/session-runtime/attachment-registry');
const { createSessionRuntimeRegistry } = require('../lib/session-runtime/registry');

const root = path.join(__dirname, '..');

function authorityFixture() {
  const registry = createSessionRuntimeRegistry();
  const attachmentRegistry = createSessionAttachmentRegistry({ registry });
  return createSessionAttachmentAuthority({ attachmentRegistry });
}

test('attachment authority is fail-closed and creator attachment is immediate', () => {
  const authority = authorityFixture();
  const creator = { clientId: 'creator', socketGeneration: 1 };
  assert.equal(authority.isSubscribed(null, 'x'), false);
  assert.equal(authority.isSubscribed(creator, 'x'), false);
  assert.equal(authority.subscribeOnCreate({ id: 'x' }, creator), true);
  assert.equal(authority.isSubscribed(creator, 'x'), true);
  assert.deepEqual(authority.attachedSessionIds(creator), ['x']);
});

test('creator attachment is no-op safe for missing session or client', () => {
  const authority = authorityFixture();
  assert.equal(authority.subscribeOnCreate(null, {}), false);
  assert.equal(authority.subscribeOnCreate({ id: 'x' }, null), false);
});

test('handleCreate attaches the creator before provider spawn ownership', () => {
  const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  const identity = fs.readFileSync(path.join(root, 'lib', 'session-create', 'identity.js'), 'utf8');
  const fnStart = server.indexOf('function handleCreate(ws, msg) {');
  const identityCall = server.indexOf('sessionCreateIdentity.prepareCreate(ws, msg)', fnStart);
  const providerCall = server.indexOf('sessionCreateProvider.prepareProviderSession', identityCall);
  assert.ok(fnStart >= 0 && identityCall > fnStart && providerCall > identityCall);
  assert.match(identity, /subscribeOnCreate\(\{ id \}, ws\)/);
  assert.equal((server.match(/\[DO-NOT-REMOVE\]/g) || []).length, 0);
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  createPairingChallenge,
  evaluateDirectMessageAccess,
  evaluateGroupAccess,
  makePrincipalKey,
  verifyPairingChallenge,
} = require('../channels/policy');
const { ChannelSessionBindings } = require('../channels/session-bindings');
const channelRegistry = require('../channels/registry');

test('direct-message policy allows open DMs when no allowlist is configured', () => {
  const result = evaluateDirectMessageAccess({ channel: 'slack', userId: 'u1', policy: {} });
  assert.equal(result.allow, true);
  assert.equal(result.reason, 'dm-open');
});

test('direct-message policy blocks unknown users when allowlist is configured', () => {
  const result = evaluateDirectMessageAccess({
    channel: 'slack',
    userId: 'u2',
    policy: { allowUsers: ['u1'] },
  });
  assert.equal(result.allow, false);
  assert.equal(result.reason, 'dm-user-not-allowlisted');
});

test('direct-message policy can request pairing', () => {
  const result = evaluateDirectMessageAccess({
    channel: 'telegram',
    userId: 'u2',
    policy: { allowUsers: ['u1'], pairingRequired: true },
  });
  assert.equal(result.status, 'pairing_required');
});

test('group policy supports group and sender allowlists', () => {
  assert.equal(evaluateGroupAccess({
    channel: 'slack',
    userId: 'u1',
    groupId: 'g1',
    policy: { allowGroups: ['g1'] },
  }).allow, true);
  assert.equal(evaluateGroupAccess({
    channel: 'slack',
    userId: 'u2',
    groupId: 'g2',
    policy: { allowUsers: ['u1'], defaultOpen: false },
  }).allow, false);
});

test('pairing challenges verify code and expiry', () => {
  const challenge = createPairingChallenge({ channel: 'slack', userId: 'u1', now: () => 1000, ttlMs: 1000 });
  assert.equal(verifyPairingChallenge(challenge, challenge.code, { now: () => 1500 }).ok, true);
  assert.equal(verifyPairingChallenge(challenge, 'bad', { now: () => 1500 }).reason, 'code-mismatch');
  assert.equal(verifyPairingChallenge(challenge, challenge.code, { now: () => 3000 }).reason, 'challenge-expired');
});

test('channel session bindings bind and resolve by normalized principal key', () => {
  const bindings = new ChannelSessionBindings();
  const principal = { channel: 'slack', userId: 'u1', threadId: 'd1' };
  const bound = bindings.bind(principal, 'session-1', { source: 'dm' });
  assert.equal(bound.key, makePrincipalKey(principal));
  assert.equal(bindings.resolve(principal).sessionId, 'session-1');
  assert.equal(bindings.list({ channel: 'slack' }).length, 1);
  assert.equal(bindings.unbind(principal), true);
  assert.equal(bindings.resolve(principal), null);
});

test('channel registry injects shared channel policy helpers into instances', () => {
  channelRegistry._resetForTest();
  class TestChannel {
    constructor(opts) {
      this.opts = opts;
    }
  }
  channelRegistry.register({
    id: 'test',
    manifest: { id: 'test', kind: 'channel', pluginApi: '0.1.0' },
    ChannelClass: TestChannel,
  });
  const instance = channelRegistry.instantiate('test', {});
  assert.equal(typeof instance.opts.channelPolicy.evaluateDirectMessageAccess, 'function');
  assert.equal(typeof instance.opts.channelPolicy.evaluateGroupAccess, 'function');
});

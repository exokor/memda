'use strict';
// @test-inputs: ../lib/owner-presence-link.js

// unit tests for the ONE recipient filter and the CONTROL-socket predicate the
// propagation module repeats from lib/owner-asks.js.

const test = require('node:test');
const assert = require('node:assert/strict');

const link = require('../lib/owner-presence-link');

const PEER_CONTROL = link.PEER_CONTROL_SCOPE;

function controlSocket(peerInstanceId, overrides = {}) {
  return {
    readyState: 1,
    peerLink: 'control',
    auth: { authenticated: true, scopes: new Set([PEER_CONTROL]), peerInstanceId, ...(overrides.auth || {}) },
    ...overrides,
  };
}

test('_isControlSocket: only an OPEN, authenticated, peer-control socket passes', () => {
  assert.equal(link._isControlSocket(controlSocket('hub-b')), true);
  assert.equal(link._isControlSocket(controlSocket('hub-b', { readyState: 3 })), false, 'a closing socket is not a leg');
  assert.equal(link._isControlSocket(controlSocket('hub-b', { peerLink: null })), false, 'a browser socket is not a leg');
  assert.equal(link._isControlSocket(controlSocket('hub-b', { auth: { authenticated: false } })), false, 'an unauthenticated socket is not a leg');
  assert.equal(link._isControlSocket({ readyState: 1, peerLink: 'control', auth: { authenticated: true, scopes: new Set(['read']) } }), false, 'a non-peer-control scope is not a leg');
  assert.equal(link._isControlSocket({ readyState: 1, peerLink: 'control', auth: { authenticated: true, scopes: ['read', PEER_CONTROL] } }), true, 'an array scope set is accepted too');
  assert.equal(link._isControlSocket(null), false);
});

test('presenceRecipient: trusted-always passes; a relay-only member does not', () => {
  const deps = {
    trustFor: (id) => (id === 'trusted-always' ? 'always' : id === 'ask-only' ? 'ask' : 'never'),
    outboundControlLinks: () => [{ machineInstanceId: 'my-box', kind: 'control' }],
  };
  assert.equal(link.presenceRecipient('trusted-always', deps), true, 'a peer trusted always is a recipient');
  assert.equal(link.presenceRecipient('my-box', deps), true, "a hub's own box is a recipient even when not trusted always");
  assert.equal(link.presenceRecipient('ask-only', deps), false, 'an untrusted relay member is never a recipient');
  assert.equal(link.presenceRecipient('', deps), false, 'no peer id never names a recipient');
});

test('presenceRecipient: an unreadable trust store excludes the peer rather than admitting it', () => {
  const deps = {
    trustFor: () => { throw new Error('trust store unreadable'); },
    outboundControlLinks: () => [],
  };
  assert.equal(link.presenceRecipient('someone', deps), false);
});

test('presenceRecipient: a link-registry fault excludes the peer rather than admitting it', () => {
  const deps = {
    trustFor: () => 'ask',
    outboundControlLinks: () => { throw new Error('registry fault'); },
  };
  assert.equal(link.presenceRecipient('someone', deps), false);
});

test('configure() registers the runtime publish hook and stop() clears it', () => {
  const runtime = require('../lib/owner-presence-runtime');
  runtime._resetForTest();

  // A sentinel the link must OVERWRITE: if configure() never registered, the sentinel would be the
  // hook and `calls` would grow instead of the link's own debounce being armed.
  let calls = 0;
  runtime.setPublishHook(() => { calls += 1; return false; });

  let armed = 0;
  link._resetForTest();
  link.configure({
    presence: () => runtime.getOwnerPresence(),
    isEnabled: () => runtime.enabled(),
    setTimeout: () => { armed += 1; return { unref() {} }; },
    clearTimeout: () => {},
    inboundControlSockets: () => [],
    outboundControlLinks: () => [],
  });

  // Drive a REAL runtime producer (the same loopback owner door the runtime test uses): it must reach
  // THIS link's debounce through the hook configure() just registered.
  const owner = {
    clientId: 'owner-1',
    auth: {
      authenticated: true, isLoopback: true, source: 'loopback',
      scopes: new Set(['read', 'respond', 'create', 'admin', 'sync']), stepUpFresh: true,
    },
  };
  runtime.noteSocketInput(owner);
  assert.equal(calls, 0, 'configure() replaced the sentinel — the sentinel is never the hook');
  assert.equal(armed, 1, "the link's own markDirty armed the debounce through the runtime's hook");

  // stop() clears the hook, so a stopped link is never called back.
  link.stop();
  runtime.noteSocketInput(owner);
  assert.equal(armed, 1, 'stop() cleared the hook — no further arming');

  link._resetForTest();
  runtime._resetForTest();
});

test('the process singleton honours CTM_OWNER_PRESENCE through the runtime (default ON, "0" off)', () => {
  const runtime = require('../lib/owner-presence-runtime');
  const previous = process.env.CTM_OWNER_PRESENCE;

  link._resetForTest();
  link.configure({
    presence: () => runtime.getOwnerPresence(),
    isEnabled: () => runtime.enabled(),
    inboundControlSockets: () => [],
    outboundControlLinks: () => [],
  });

  try {
    delete process.env.CTM_OWNER_PRESENCE;
    assert.equal(runtime.enabled(), true, 'default ON');
    assert.equal(link.tick(), true, 'an enabled lane ticks');
    assert.equal(link.stats().localFrames, 1);

    process.env.CTM_OWNER_PRESENCE = '0';
    assert.equal(runtime.enabled(), false, '"0" turns the lane off');
    assert.equal(link.tick(), false, 'a disabled lane sends nothing');
    assert.equal(link.markDirty(), false, 'a disabled lane arms no debounce');
    assert.equal(link.stats().localFrames, 1, 'no additional frame was published');
  } finally {
    if (previous === undefined) delete process.env.CTM_OWNER_PRESENCE;
    else process.env.CTM_OWNER_PRESENCE = previous;
    link._resetForTest();
  }
});

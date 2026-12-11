'use strict';

// The node-global join-in-flight reader `anyJoinInFlight()` (lib/memory-join.js). The brand window's
// `join_in_flight` precondition needs "is ANY member join running on THIS node right now"; until now
// the module published only the per-recipient `memberJoinProgress(instanceId)`.
//
// Cases: no joins started -> false; while an advance is in flight -> true, and after it settles ->
// false; after _resetMemberJoinStateForTests() -> false even with an advance in flight (and the late
// pre-reset promise must not make it true again); and the ten pre-existing exports are unchanged in
// name and order, with the new name joining the list.
//
// No network, no provider, no real timer: the hub Memda client is a promise this file releases by
// hand, so the advance is genuinely parked mid-call when "in flight" is observed — and the member
// fetch is a local stub that always fails the transport, so the advance settles without dialling.

const test = require('node:test');
const assert = require('node:assert/strict');

const join = require('../lib/memory-join');

const MEMBER = 'member-1';

test.beforeEach(() => { join._resetMemberJoinStateForTests(); });
test.after(() => { join._resetMemberJoinStateForTests(); });

// A hub Memda client whose one call stays pending until `release()` is called. Nothing here is a
// timer, a socket or a real provider: the join parks on this promise at its first await (the
// snapshot POST, lib/memory-join.js:295).
function deferredMemda() {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const calls = [];
  return {
    calls,
    release: (reply) => release(reply),
    client: {
      async requestJson(pathname, options) {
        calls.push({ pathname, options });
        return gate;
      },
    },
  };
}

// The honest snapshot reply the parked advance is released with.
function snapshotReply() {
  return {
    status: 200,
    json: { joinId: 'join-1', path: '/tmp/snapshot-1.bin', bytes: 8, sha256: '', vector: {} },
  };
}

// Every member request fails at the transport (the stub never dials), so the released advance settles
// as `join_transfer` / member_unreachable with no second await beyond this one.
const noNetworkFetch = async () => { throw new Error('no network in this test'); };

function ctxFor(memda) {
  return {
    localInstanceId: 'hub-inst',
    memberUrl: 'http://member.localhost:1',
    memda: memda.client,
    fetchImpl: noNetworkFetch,
  };
}

test('with no joins started, anyJoinInFlight() is false', () => {
  assert.equal(join.anyJoinInFlight(), false);
  // and it stays false — the reader is pure, repeat calls change nothing
  assert.equal(join.anyJoinInFlight(), false);
  assert.equal(join.memberJoinProgress(MEMBER), null);
});

test('true while an advance is in flight, false once it settles (and it did not dial)', async () => {
  const memda = deferredMemda();
  const promise = join.advanceMemberJoin({ instanceId: MEMBER }, ctxFor(memda));

  // The advance is parked inside its snapshot POST: the in-flight promise is registered.
  assert.equal(join.anyJoinInFlight(), true);
  assert.equal(memda.calls.length, 1);
  assert.equal(memda.calls[0].pathname, join.SNAPSHOT_PATH);

  memda.release(snapshotReply());
  const result = await promise;

  assert.equal(result.state, 'join_transfer');
  // the transport stub's own fault, mapped by _memberRequest as status 0 -> join_transfer
  assert.equal(result.detail.error, 'no network in this test');
  assert.equal(join.anyJoinInFlight(), false);
});

test('one in-flight recipient is enough, and settling every advance returns to false', async () => {
  const first = deferredMemda();
  const second = deferredMemda();
  const p1 = join.advanceMemberJoin({ instanceId: 'member-a' }, ctxFor(first));
  const p2 = join.advanceMemberJoin({ instanceId: 'member-b' }, ctxFor(second));
  assert.equal(join.anyJoinInFlight(), true);

  first.release(snapshotReply());
  assert.equal((await p1).state, 'join_transfer');
  // member-b is still parked, so the node is still joining.
  assert.equal(join.anyJoinInFlight(), true);

  second.release(snapshotReply());
  assert.equal((await p2).state, 'join_transfer');
  assert.equal(join.anyJoinInFlight(), false);
});

test('a reset makes it false even mid-advance, and the late promise cannot revive it', async () => {
  const memda = deferredMemda();
  const promise = join.advanceMemberJoin({ instanceId: MEMBER }, ctxFor(memda));
  assert.equal(join.anyJoinInFlight(), true);

  join._resetMemberJoinStateForTests();
  assert.equal(join.anyJoinInFlight(), false);

  // Release the PRE-reset advance: it runs to completion against the old generation and must not
  // re-register anything (and must not throw out of the awaiting caller).
  memda.release(snapshotReply());
  assert.equal((await promise).state, 'join_transfer');
  assert.equal(join.anyJoinInFlight(), false);
  assert.equal(join.memberJoinProgress(MEMBER), null);
});

test('the reader is safe at any time: never throws, never mutates the maps it reads', () => {
  assert.equal(join.anyJoinInFlight(), false);
  // an id that was never seen by any advance
  assert.equal(join.memberJoinProgress('never-seen'), null);
  // calling it repeatedly is inert
  for (let i = 0; i < 5; i += 1) assert.equal(join.anyJoinInFlight(), false);
});

test('the ten pre-existing exports keep their names and order; anyJoinInFlight joins the list', () => {
  assert.deepEqual(Object.keys(join), [
    'advanceMemberJoin',
    'memberJoinProgress',
    'anyJoinInFlight',
    '_resetMemberJoinStateForTests',
    'CHUNK_BYTES',
    'MEMBER_JOIN_PATHS',
    'SNAPSHOT_PATH',
    'FAILED_RETRY_MS',
    'JOIN_ID_RE',
    'JOIN_BULK_DOMAIN',
    'MAX_PROVIDER_BRAIN_ID_LENGTH',
  ]);
  assert.equal(typeof join.anyJoinInFlight, 'function');
  assert.equal(typeof join.advanceMemberJoin, 'function');
  assert.equal(typeof join.memberJoinProgress, 'function');
  assert.equal(typeof join._resetMemberJoinStateForTests, 'function');
});

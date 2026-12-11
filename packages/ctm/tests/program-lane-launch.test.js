'use strict';

// The ROUTED lane launch's post-create route write.
//
// WHY (the bug this pins): the CREATE transaction writes `session_lead_route` with the full binding
// (profile_fingerprint / facts_revision / process_generation). ~16 ms later this post-create write
// re-wrote the SAME row knowing only route+model — the upsert clobbered the three binding fields to
// NULL, and a CTM restart's adopt then refused the lead (`401 token missing` on its next request).
//
// The fix: the launcher's write carries `preserveBinding: true`, so the store returns an existing row
// for the SAME route/model untouched. This file is the launcher's own unit contract for that option —
// what the launcher SENDS — and is deliberately separate from tests/lead-route-launch.test.js, which
// drives the real store pair end to end (send + store + adopt).
//
// @test-inputs: ../lib/program/lane-launch.js

const test = require('node:test');
const assert = require('node:assert/strict');

const { launchLaneSession } = require('../lib/program/lane-launch');

const BRIEF = 'Lane brief: lane-alpha.\n\n## Scope\nLand the alpha piece.';

const INPUT = Object.freeze({
  ticketId: 'lane_abc123',
  title: 'oss/lane-alpha',
  cwd: '/repo',
  harness: 'claude-code',
  model: 'claude-opus-5-5',
  briefText: BRIEF,
});

// The launch deps of one lane launch; `writeLeadRoute` records what the ROUTED path sends.
function launchDeps(over = {}) {
  const calls = { created: [], leadRoutes: [] };
  const deps = {
    createSession: async (msg) => { calls.created.push(msg); return { id: msg.id }; },
    recordBriefSubmission: async (args) => ({ message_id: args.messageId }),
    watchBriefDelivery: async () => ({}),
    newSessionId: () => 'sess-lane-1',
    resolveGitCommonDir: async () => '',
    writeLeadRoute: async (row) => { calls.leadRoutes.push(row); return row; },
    ...over,
  };
  return { deps, calls };
}

test('a ROUTED lane launch sends `preserveBinding: true` with route+model safe to the create binding', async () => {
  const { deps, calls } = launchDeps();
  const result = await launchLaneSession({ ...INPUT, route: 'example-route-openai' }, deps);

  assert.equal(result.ok, true, 'the routed launch succeeds');
  assert.equal(calls.leadRoutes.length, 1, 'the routed path writes exactly one route row');
  assert.deepEqual(calls.leadRoutes[0], {
    ctmSessionId: 'sess-lane-1',
    agent: 'claude',
    routeId: 'example-route-openai',
    model: 'claude-opus-5-5',
    display: 'claude-opus-5-5',
    // The whole point — the create transaction owns the binding, so this write must not upsert it.
    preserveBinding: true,
  });
});

test('a NON-routed lane launch never calls writeLeadRoute (nothing to preserve)', async () => {
  const { deps, calls } = launchDeps();
  const result = await launchLaneSession(INPUT, deps);
  assert.equal(result.ok, true);
  assert.equal(calls.leadRoutes.length, 0, 'an unrouted lane has no route row to write');
});

test('a routed lane without a writeLeadRoute dep is refused before any session is created', async () => {
  const { deps, calls } = launchDeps({ writeLeadRoute: undefined });
  const result = await launchLaneSession({ ...INPUT, route: 'example-route-openai' }, deps);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'lead_route_writer_missing');
  assert.equal(calls.created.length, 0, 'the refusal happens before the spawn');
});

'use strict';

// The `memda_program_grant_request` MCP tool passes CTM's `say` through UNCHANGED. CTM decides the phrase
// (lib/program/grants.js reads it from the target's description); the agent only relays the answer, so
// this file pins — with a FAKE CTM client (no brain, no port, no timer) — that
//   * a `target_not_named` answer carrying `say` reaches the tool's caller with `say` intact;
//   * the agent adds nothing and strips nothing (an answer without `say` stays without it);
//   * the request body the tool sends CTM is unchanged (the phrase is CTM's to compute, not the tool's).
//
// Agent half: "the MCP tool output shows it".

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');

const { executeProgramGrantRequest } = require('../lib/program-grant-tools');

const CALLER = 'sess-em-say';

function fakeClient(overrides = {}) {
  const calls = { request: [] };
  const client = {
    calls,
    programGrantRequest: async (opts) => {
      calls.request.push(opts);
      return {
        id: 'g_say1',
        state: 'pending',
        reason: 'target_not_named',
        say: 'write ~/.memda/config.json',
      };
    },
    ...overrides,
  };
  return client;
}

describe('memda_program_grant_request relays CTM\'s `say` verbatim', () => {
  test('a target_not_named answer carrying `say` reaches the caller unchanged', async () => {
    const client = fakeClient();
    const out = await executeProgramGrantRequest(client, {
      program_id: 'prg_1', grantee_session_id: 'sess-tl', action: 'other',
      target: { description: 'Write ~/.memda/Config.json' }, quote: 'yes please',
    }, { parentAgentSessionId: CALLER });
    assert.equal(out.state, 'pending');
    assert.equal(out.reason, 'target_not_named');
    assert.equal(out.say, 'write ~/.memda/config.json', 'CTM\'s phrase is relayed, not recomputed');
    assert.equal(client.calls.request.length, 1);
    assert.equal(client.calls.request[0].callerSessionId, CALLER, 'the caller id is the proxy\'s, never an argument');
  });

  test('an answer WITHOUT `say` is not given one by the agent (no synthesis)', async () => {
    const client = fakeClient({
      programGrantRequest: async () => ({ id: 'g_say2', state: 'pending', reason: 'target_not_named' }),
    });
    const out = await executeProgramGrantRequest(client, {
      program_id: 'prg_1', grantee_session_id: 'sess-tl', action: 'git_push',
      target: { remote_url: 'git@github.com:example-owner/alpha.git', ref: 'refs/heads/main', sha: 'a'.repeat(40) },
      quote: 'push it',
    }, { parentAgentSessionId: CALLER });
    assert.equal(out.say, undefined, 'the agent neither invents nor strips the field');
  });

  test('the request body sent to CTM is unchanged — the phrase is CTM\'s to compute', async () => {
    const client = fakeClient();
    await executeProgramGrantRequest(client, {
      program_id: 'prg_1', grantee_session_id: 'sess-tl', action: 'other',
      target: { description: 'Write ~/.memda/Config.json' }, quote: 'yes please',
    }, { parentAgentSessionId: CALLER });
    assert.deepEqual(client.calls.request[0].target, { description: 'Write ~/.memda/Config.json' });
    assert.equal(client.calls.request[0].quote, 'yes please');
  });
});

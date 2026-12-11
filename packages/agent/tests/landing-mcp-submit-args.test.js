'use strict';

// A landing write call could name a worktree that the tool silently DROPPED, so CTM queued a
// different branch than the caller expressed. This file pins the two halves of the fix at the tool
// layer:
//   * `worktree` is a first-class argument, and `cwd` is accepted as its alias, so the intent the
//     caller actually expressed reaches CTM (which is the one validator, via POST /api/landing/submit);
//   * an argument the write tool does not accept is REFUSED by name (`unknown_argument`) before any
//     CTM call, so nothing is ever silently dropped again.
//
// The proxy-injected `parent_agent_session_id` (llm/worker-mcp-routing.js CALLER_IDENTITY_TOOLS) is
// on the accepted list, so a normal caller — whose identity the proxy writes there — is never
// refused for it.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { executeLandingSubmit, executeLandingOwnerMerge, TOOLS } = require('../lib/landing-mcp-tools');

function fakeClient() {
  const calls = { submit: [], ownerMerge: [] };
  return {
    calls,
    landingSubmit: async (args) => { calls.submit.push(args); return { ok: true, jobId: 'j1' }; },
    landingOwnerMerge: async (args) => { calls.ownerMerge.push(args); return { ok: true, id: 'om-1' }; },
  };
}

test('`cwd` is accepted as an alias for `worktree` and posts `worktree`', async () => {
  const client = fakeClient();
  const answer = await executeLandingSubmit(client, { session: 's1', cwd: '/x' });
  assert.deepEqual(answer, { ok: true, jobId: 'j1' });
  assert.equal(client.calls.submit.length, 1, 'exactly one CTM call');
  assert.equal(client.calls.submit[0].worktree, '/x', 'the alias is normalized to worktree');
  assert.equal(client.calls.submit[0].session, 's1');
});

test('an explicit `worktree` is forwarded verbatim and wins over the `cwd` alias', async () => {
  const client = fakeClient();
  await executeLandingSubmit(client, { session: 's1', worktree: '/wt-2', cwd: '/wt-1' });
  assert.equal(client.calls.submit[0].worktree, '/wt-2');
});

test('`worktree`/`cwd` are trimmed; a blank or non-string value is not forwarded', async () => {
  const client = fakeClient();
  await executeLandingSubmit(client, { session: 's1', worktree: '  /wt-2  ' });
  assert.equal(client.calls.submit[0].worktree, '/wt-2');

  await executeLandingSubmit(client, { session: 's1' });
  assert.equal(client.calls.submit[1].worktree, undefined, 'absent means "the caller session\'s own worktree"');

  await executeLandingSubmit(client, { session: 's1', worktree: '   ' });
  assert.equal(client.calls.submit[2].worktree, undefined, 'a blank path is not a path');

  await executeLandingSubmit(client, { session: 's1', cwd: 7 });
  assert.equal(client.calls.submit[3].worktree, undefined, 'a non-string alias is never forwarded');
});

test('an unknown argument is refused by name and CTM is never called', async () => {
  const client = fakeClient();
  const answer = await executeLandingSubmit(client, { session: 's1', bogus: 1 });
  assert.equal(answer.ok, false);
  assert.equal(answer.error, 'unknown_argument');
  assert.deepEqual(answer.names, ['bogus'], 'the refusal names exactly the offending argument');
  assert.ok(answer.accepted.includes('worktree'), 'the accepted list teaches the real argument');
  assert.ok(answer.accepted.includes('cwd'), 'the alias is on the accepted list too');
  assert.equal(answer.accepted.includes('bogus'), false);
  assert.deepEqual(client.calls.submit, [], 'a refusal makes no CTM call');

  // Every offending name is reported, sorted, not just the first.
  const many = await executeLandingSubmit(client, { session: 's1', bogus: 1, another: 2 });
  assert.deepEqual(many.names, ['another', 'bogus']);
});

test('the proxy-injected identity is an accepted argument, not an unknown one', async () => {
  const client = fakeClient();
  const answer = await executeLandingSubmit(client, { parent_agent_session_id: 'sess-1', worktree: '/wt-2' });
  assert.deepEqual(answer, { ok: true, jobId: 'j1' });
  assert.equal(client.calls.submit[0].session, 'sess-1');
  assert.equal(client.calls.submit[0].worktree, '/wt-2');
});

test('the owner-merge write tool refuses unknown arguments the same way (no worktree support)', async () => {
  const client = fakeClient();
  const answer = await executeLandingOwnerMerge(client, { quote: 'merge it', bogus: 1 });
  assert.equal(answer.ok, false);
  assert.equal(answer.error, 'unknown_argument');
  assert.deepEqual(answer.names, ['bogus']);
  assert.deepEqual(client.calls.ownerMerge, [], 'a refusal makes no CTM call');

  // A `worktree` on owner-merge is refused too: the merge resolves its own checkout from the quote
  // and the session, so a caller-supplied directory would be a silent authority change.
  const withWorktree = await executeLandingOwnerMerge(client, { quote: 'merge it', worktree: '/wt-2' });
  assert.deepEqual(withWorktree.names, ['worktree']);
  assert.deepEqual(client.calls.ownerMerge, []);
});

test('both write tools declare a closed input schema; read tools keep theirs', () => {
  const byName = (name) => TOOLS.find((tool) => tool.name === name);
  const ownerMerge = byName('memda_landing_owner_merge');
  assert.equal(ownerMerge.inputSchema.additionalProperties, false, 'owner-merge is closed to its declared keys');
  // The submit tool lives in mcp-contract; its schema is asserted in the contract test (init/02.js).
});

// The owner-merge tool's `land_env`.
//
// A merge can need an extra landing flag handed to its child process, and there was no sanctioned
// way to pass one through — a flag exported in the caller's shell never reached the CTM-spawned
// child. `land_env` is that way. CTM is its ONE validator (400 `land_env_invalid`, naming the key),
// so the tool forwards it verbatim — a second, silently divergent filter here would be worse than none.
test('`land_env` is an accepted argument and is forwarded to CTM as `landEnv`', async () => {
  const client = fakeClient();
  const answer = await executeLandingOwnerMerge(client, {
    session: 's1',
    quote: 'merge it',
    land_env: { LAND_MERGE_PIN_CHECK: '0' },
  });
  assert.deepEqual(answer, { ok: true, id: 'om-1' });
  assert.equal(client.calls.ownerMerge.length, 1);
  assert.deepEqual(client.calls.ownerMerge[0].landEnv, { LAND_MERGE_PIN_CHECK: '0' });
  assert.equal(client.calls.ownerMerge[0].quote, 'merge it');
  assert.equal(client.calls.ownerMerge[0].session, 's1');

  // Absent, and a value that is not an object, are simply "no extra environment" — CTM never sees a
  // malformed one, and a caller is never refused here for a shape CTM is the authority on.
  await executeLandingOwnerMerge(client, { session: 's1', quote: 'merge it' });
  assert.equal(client.calls.ownerMerge[1].landEnv, undefined);
  await executeLandingOwnerMerge(client, { session: 's1', quote: 'merge it', land_env: ['LAND_A=1'] });
  assert.equal(client.calls.ownerMerge[2].landEnv, undefined);
});

test('the schema declares land_env, and still refuses an argument it does not accept', async () => {
  const tool = TOOLS.find((entry) => entry.name === 'memda_landing_owner_merge');
  assert.ok(tool.inputSchema.properties.land_env, 'land_env is declared');
  assert.equal(tool.inputSchema.properties.land_env.type, 'object');
  assert.match(tool.inputSchema.properties.land_env.description, /\^LAND_\[A-Z0-9_\]\{1,64\}\$/, 'the allowlist is described for the caller');
  assert.equal(tool.inputSchema.additionalProperties, false, 'the tool is still closed to undeclared keys');

  const client = fakeClient();
  const answer = await executeLandingOwnerMerge(client, { quote: 'merge it', landEnv: { LAND_A: '1' } });
  assert.equal(answer.ok, false, 'the snake_case name is the declared one');
  assert.deepEqual(answer.names, ['landEnv']);
  assert.ok(answer.accepted.includes('land_env'));
  assert.deepEqual(client.calls.ownerMerge, []);
});

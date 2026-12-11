'use strict';

// The explicit-model launch gate. Every launchLaneSession call reaching the create carries an explicit model — asserted on
// the prepared argv for Claude and Codex — and the "CLI default" being a DIFFERENT model changes
// nothing, because nothing in this module reads it.

const assert = require('node:assert/strict');
const test = require('node:test');

const { buildLaneArgv, launchLaneSession, laneBriefClientMessageId } = require('../lib/program/lane-launch');

// The CLI's OWN saved default, deliberately different from every staffing model used here. A launch
// that leaked the default would show this id in argv.
const CLI_DEFAULT_MODEL = 'fable';

function fakeDeps(over = {}) {
  const calls = { created: [], submitted: [], leadRoutes: [], records: [] };
  const deps = {
    createSession: async (msg) => { calls.created.push(msg); return { id: msg.id }; },
    submitPrompt: async (args) => { calls.submitted.push(args); return { ok: true }; },
    recordBriefSubmission: async (args) => { calls.records.push(args); return { message_id: args.messageId }; },
    writeLeadRoute: async (args) => { calls.leadRoutes.push(args); return args; },
    newSessionId: () => 'sess-0001',
    // The git-common-dir read is stubbed OUT here so this file stays about the model gate
    // (no process spawn, no dependence on whether the fixture cwd is a repository). The resolver is
    // async (it never blocks the server main thread), so the stub resolves too. The resolver's own
    // behaviour is covered by tests-integration/lane-approval-em-e2e.test.js (its codex-lane-argv block).
    resolveGitCommonDir: async () => '',
    ...over,
  };
  return { deps, calls };
}

const BASE = { ticketId: 'lane_abc', title: 'oss/lane-a', cwd: '/repo', briefText: 'do the thing' };

test('claude: argv carries --model <m> exactly once', async () => {
  const { deps, calls } = fakeDeps();
  const result = await launchLaneSession({ ...BASE, harness: 'claude-code', model: 'claude-opus-5-5', effort: 'high' }, deps);
  assert.equal(result.ok, true);
  assert.equal(result.ctm_session_id, 'sess-0001');
  assert.equal(result.argv_model, 'claude-opus-5-5');
  const msg = calls.created[0];
  assert.equal(msg.cmd, 'claude');
  assert.equal(msg.args.filter((a) => a === '--model').length, 1, 'exactly one --model flag');
  assert.equal(msg.args[msg.args.indexOf('--model') + 1], 'claude-opus-5-5');
  assert.equal(msg.args.filter((a) => a === '--effort').length, 1);
  assert.equal(msg.args[msg.args.indexOf('--effort') + 1], 'high');
});

test('codex: -m <m> is placed per the shared global-flag rules', async () => {
  const { deps, calls } = fakeDeps();
  await launchLaneSession({ ...BASE, harness: 'codex-cli', model: 'gpt-6.1-sol', effort: 'high' }, deps);
  const msg = calls.created[0];
  assert.equal(msg.cmd, 'codex');
  assert.equal(msg.args.filter((a) => a === '-m').length, 1, 'exactly one -m flag');
  assert.equal(msg.args[msg.args.indexOf('-m') + 1], 'gpt-6.1-sol');
  // A Codex lane carries the lane posture too — the feature pin, the sandbox
  // flags the shared injector prepends, and -m at the end of that global option block, before the
  // effort -c the effort helper appends.
  assert.deepEqual(msg.args, [
    '--sandbox', 'workspace-write', '--ask-for-approval', 'on-request',
    '-c', 'features.default_mode_request_user_input=false',
    '-m', 'gpt-6.1-sol', '-c', 'model_reasoning_effort=high',
    // Every codex lane's compaction cap, arm-independent.
    '-c', 'model_auto_compact_token_limit=250000',
    // The brief itself, as the LAST positional — after every flag above.
    BASE.briefText,
  ]);
  assert.ok(msg.args.includes('model_reasoning_effort=high'), 'codex effort rides -c model_reasoning_effort=');
});

test('the CLI default being a different model changes nothing', async () => {
  // The fixture "CLI default" is fable; the staffing model is opus. The argv must never name fable.
  const { deps, calls } = fakeDeps();
  await launchLaneSession({ ...BASE, harness: 'claude-code', model: 'claude-opus-5-5', effort: 'high', cliDefault: CLI_DEFAULT_MODEL }, deps);
  const msg = calls.created[0];
  assert.ok(!msg.args.includes(CLI_DEFAULT_MODEL), 'the CLI default never reaches argv');
  assert.equal(msg.args[msg.args.indexOf('--model') + 1], 'claude-opus-5-5');
  assert.equal(msg.model_id, 'claude-opus-5-5');
});

test('routed: create first, then the lead-route row with the same session id, and the create message carries the route', async () => {
  const order = [];
  const { deps, calls } = fakeDeps({
    writeLeadRoute: async (args) => { order.push('route'); calls.leadRoutes.push(args); },
    createSession: async (msg) => { order.push('create'); calls.created.push(msg); return { id: msg.id }; },
  });
  const result = await launchLaneSession({
    ...BASE, harness: 'codex-cli', model: 'deepseek-v4p1-flash', route: 'portkey-int-example-dev-modal', effort: 'high',
  }, deps);
  assert.equal(result.ok, true);
  // The FK forces this order: `session_lead_route.ctm_session_id REFERENCES ctm_sessions(id)`
  // (lib/migrations/v45-session-lead-route.js), and the create path inserts its `ctm_sessions` row
  // inside its own transaction — AFTER the spawn. A pre-create write could only ever fail
  // SQLITE_CONSTRAINT_FOREIGNKEY (tests-integration/program-lane-routed-launch.test.js).
  assert.deepEqual(order, ['create', 'route'], 'the create must land before the route row its FK references');
  // The spawn path needs no row at all: the route rides the create MESSAGE, the ONE one-shot target
  // 01-read-codex.js reads before it consults the stored row.
  assert.deepEqual(calls.created[0]._launchLeadRoute, {
    routeId: 'portkey-int-example-dev-modal', model: 'deepseek-v4p1-flash', display: 'deepseek-v4p1-flash',
  });
  assert.deepEqual(calls.leadRoutes[0], {
    ctmSessionId: 'sess-0001', agent: 'codex', routeId: 'portkey-int-example-dev-modal',
    model: 'deepseek-v4p1-flash', display: 'deepseek-v4p1-flash', preserveBinding: true,
  });
  assert.equal(calls.created[0].id, calls.leadRoutes[0].ctmSessionId);
  assert.equal(calls.created[0].args[calls.created[0].args.indexOf('-m') + 1], 'deepseek-v4p1-flash');
});

test('a routed launch without a writer is refused rather than launched unrouted', async () => {
  const { deps, calls } = fakeDeps({ writeLeadRoute: undefined });
  const result = await launchLaneSession({ ...BASE, harness: 'claude-code', model: 'claude-opus-5-5', route: 'r1' }, deps);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'lead_route_writer_missing');
  assert.equal(calls.created.length, 0);
});

test('the create carries an explicit (tier-1) title and NO internal launch controls', async () => {
  const { deps, calls } = fakeDeps();
  await launchLaneSession({ ...BASE, harness: 'claude-code', model: 'claude-opus-5-5' }, deps);
  const msg = calls.created[0];
  assert.equal(msg.title, 'oss/lane-a');
  assert.notEqual(msg.titleIntent, 'default', 'an explicit title must not be demoted to tier 3');
  assert.equal(msg.agentRole, undefined, 'a lane is a lead, never a worker');
  assert.ok(!Object.keys(msg).some((k) => k.startsWith('_launch')), 'no _launch* control key may ride the create');
  assert.equal(msg._isRestore, false);
  assert.equal(msg.cwd, '/repo');
});

test('the brief rides the create argv as the last positional, is never typed, and its row keeps the idempotent id', async () => {
  const { deps, calls } = fakeDeps();
  const result = await launchLaneSession({ ...BASE, harness: 'claude-code', model: 'claude-opus-5-5' }, deps);
  assert.equal(result.ok, true);
  assert.equal(calls.submitted.length, 0, 'nothing is typed into the PTY any more');
  assert.equal(calls.created[0].args[calls.created[0].args.length - 1], BASE.briefText);
  assert.equal(calls.records.length, 1, 'the lane-brief row is still recorded');
  assert.deepEqual(calls.records[0], {
    sessionId: 'sess-0001', ticketId: 'lane_abc', text: 'do the thing', mode: 'argv',
    messageId: 'lane-brief-lane_abc',
  });
  assert.deepEqual(result.brief_delivery, { mode: 'argv', message_id: 'lane-brief-lane_abc' });
  assert.equal(laneBriefClientMessageId('lane_abc'), 'lane-brief-lane_abc');
});

test('invalid input is refused before any create', async () => {
  const { deps, calls } = fakeDeps();
  assert.equal((await launchLaneSession({ ...BASE, harness: 'cursor', model: 'x' }, deps)).code, 'invalid_harness');
  assert.equal((await launchLaneSession({ ...BASE, harness: 'claude-code', model: '' }, deps)).code, 'invalid_model');
  assert.equal((await launchLaneSession({ ...BASE, harness: 'claude-code', model: 'm', cwd: '' }, deps)).code, 'invalid_cwd');
  assert.equal((await launchLaneSession({ ...BASE, harness: 'claude-code', model: 'm', title: '' }, deps)).code, 'invalid_title');
  assert.equal(calls.created.length, 0);
});

test('a create failure is reported, never a half-launched session', async () => {
  const { deps } = fakeDeps({ createSession: async () => { throw new Error('boom'); } });
  const result = await launchLaneSession({ ...BASE, harness: 'claude-code', model: 'claude-opus-5-5' }, deps);
  assert.deepEqual(result, { ok: false, code: 'session_create_failed', message: 'boom' });
});

test('the module reads no session state — only its arguments and the staffing setting', async () => {
  const { deps, calls } = fakeDeps();
  const forbidding = {
    ...deps,
    getSession: () => { throw new Error('lane-launch must never read session state'); },
    listSessions: () => { throw new Error('lane-launch must never read session state'); },
    getSessionModel: () => { throw new Error('lane-launch must never read session state'); },
    getSessionLeadModel: () => { throw new Error('lane-launch must never read session state'); },
    resolveStaffing: () => { throw new Error('lane-launch must be HANDED its model, never resolve one'); },
    readCliDefaultModel: () => { throw new Error('lane-launch must never read the CLI default'); },
    getCliDefaultModel: () => { throw new Error('lane-launch must never read the CLI default'); },
  };
  const result = await launchLaneSession({ ...BASE, harness: 'claude-code', model: 'claude-opus-5-5' }, forbidding);
  assert.equal(result.ok, true);
  // The model in argv is exactly the argument, so the calling session's model cannot have leaked in.
  assert.equal(calls.created[0].args[calls.created[0].args.indexOf('--model') + 1], 'claude-opus-5-5');
  assert.equal(calls.created[0].model_id, 'claude-opus-5-5');
});

test('buildLaneArgv is pure and places the model for both harnesses', () => {
  const claude = buildLaneArgv({ harness: 'claude-code', model: 'm1' });
  assert.deepEqual(claude, { args: ['--model', 'm1'], applied: true, reason: '' });
  // The Codex branch gains the lane posture; the Claude branch is byte-identical to the plain
  // model placement (sans `gitCommonDir`, which only a Codex lane ever consumes).
  const codex = buildLaneArgv({ harness: 'codex-cli', model: 'm1' });
  assert.deepEqual(codex, {
    args: ['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request',
      '-c', 'features.default_mode_request_user_input=false', '-m', 'm1'],
    applied: true, reason: '',
  });
  assert.equal(buildLaneArgv({ harness: 'claude-code', model: 'm1', effort: 'low' }).args.join(' '), '--model m1 --effort low');
  assert.equal(buildLaneArgv({ harness: 'opencode', model: 'm1' }).applied, false);
  // The .git-style guard: a model id the CLI would parse as an option is refused by the shared rule.
  assert.equal(buildLaneArgv({ harness: 'claude-code', model: '-rm' }).applied, false);
  assert.equal(buildLaneArgv({ harness: 'codex-cli', model: '-rm' }).applied, false);
});

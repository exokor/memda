'use strict';

// Lead-session policy for SPAWNED lanes (spawn side),
// as amended by:
//   - the codex-cli lane's compaction limit (`-c model_auto_compact_token_limit=<n>`) reaches
//     buildLaneArgv/launchLaneSession, and a Claude lane's argv does not change;
//   - the deterministic sha256(ticket_id)-parity A/B arm and its two windows;
//   - the arm window reaching a spawned lane's env through the lane marker;
//   - With the B flag unset — the default — every ticket, arm-B parity included, is
//     arm A at 400000.
//
// The marker is module-global, so every session id used here is unique to this file. The flags are
// cleared in before and restored in after (never set process.env at module top level).
// The A/B split is retired by default, so before() ARMS it again (`CTM_PROGRAM_LANE_COMPACT_WINDOW_B = 250000`) and
// `SPLIT_ENV` is the same arming for the assertions that pass their own env: everything about an ARM
// below is the experiment running, and the retired default is those same calls with the flag unset. No port, no
// process, no DB.
//
// Tier: unit. Pure module + two source-level integrations (buildLaneArgv, launchLaneSession).

// @test-inputs: ../lib/lead-session-policy.js ../lib/program/lane-launch.js

const test = require('node:test');
const { before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
  laneArm, codexCompactArgs, codexLaneCompactArgs, hasCodexCompactArg, laneCompactWindow,
  markProgramLaneSpawn, isProgramLaneSpawn, programLaneTicket, applyLeadPolicyEnv,
  LANE_COMPACT_WINDOW_DEFAULT, LANE_COMPACT_WINDOW_B_DEFAULT, LEAD_COMPACT_WINDOW_DEFAULT,
  CODEX_COMPACT_LIMIT_DEFAULT,
} = require('../lib/lead-session-policy');
const { buildLaneArgv, launchLaneSession } = require('../lib/program/lane-launch');

const LANE_FLAG = 'CTM_PROGRAM_LANE_COMPACT_WINDOW';
const LANE_B_FLAG = 'CTM_PROGRAM_LANE_COMPACT_WINDOW_B';
const LEAD_FLAG = 'CTM_LEAD_COMPACT_WINDOW';
const MCP_FLAG = 'CTM_LEAD_MCP_AUTO_BACKGROUND_MS';
const CODEX_LIMIT_FLAG = 'CTM_CODEX_COMPACT_LIMIT';
const MANAGED_FLAGS = [LANE_FLAG, LANE_B_FLAG, LEAD_FLAG, MCP_FLAG, CODEX_LIMIT_FLAG];

// The A/B split is retired by default
// and re-armed by the B flag alone, so every arm assertion in this file uses an env that arms it —
// either `SPLIT_ENV` (the explicit form) or the process env `before()` arms for the launch-path tests.
const SPLIT_ENV = { [LANE_B_FLAG]: String(LANE_COMPACT_WINDOW_B_DEFAULT) };

const COMPACT_TOKEN = 'model_auto_compact_token_limit=';

// The rule, written out here in full. This is the
// test's independent copy: the four fixtures below are pinned literals and their arms are computed with
// THIS rule, so laneArm deviating from the rule fails the file.
function armRule(ticketId) {
  const h = crypto.createHash('sha256').update(String(ticketId)).digest('hex');
  return (parseInt(h.slice(-1), 16) % 2 === 0) ? 'A' : 'B';
}

// Four fixed ticket ids. Two land in arm A and two in arm B under the rule above (asserted below, so a
// fixture that stopped covering both arms is a failure rather than a silently weaker test).
const ARM_A_TICKETS = ['lane-0001', 't-gamma'];
const ARM_B_TICKETS = ['t-beta', 'm3-lane-b'];
const PINNED_TICKETS = [...ARM_A_TICKETS, ...ARM_B_TICKETS];

let savedFlags;
before(() => {
  savedFlags = MANAGED_FLAGS.map((name) => [name, process.env[name]]);
  for (const name of MANAGED_FLAGS) delete process.env[name];
  // The split is retired by default, so the one flag that re-arms it is SET for this file (the
  // launch-path tests below resolve their window through the process env) and restored in after().
  // The retired-split case is the same calls with the flag unset, passed explicitly.
  process.env[LANE_B_FLAG] = String(LANE_COMPACT_WINDOW_B_DEFAULT);
});
after(() => {
  for (const [name, value] of savedFlags) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function capture(stream) {
  const original = console[stream];
  const calls = [];
  console[stream] = (...args) => { calls.push(args.map(String).join(' ')); };
  return { calls, restore: () => { console[stream] = original; } };
}

/** The launch seam every lane test uses: no DB, no port, no child process. */
function fakeDeps(over = {}) {
  const calls = { created: [], submitted: [], records: [] };
  return {
    calls,
    deps: {
      createSession: async (msg) => { calls.created.push(msg); return { id: msg.id }; },
      submitPrompt: async (args) => { calls.submitted.push(args); return { ok: true }; },
      recordBriefSubmission: async (args) => { calls.records.push(args); return { message_id: args.messageId }; },
      newSessionId: () => 'm3-sess-0001',
      resolveGitCommonDir: async () => '',
      ...over,
    },
  };
}

const CODEX_BASE = {
  ticketId: ARM_B_TICKETS[0], title: 'oss/lane-b', cwd: '/repo',
  harness: 'codex-cli', model: 'gpt-6.1-sol', briefText: 'do the thing',
};
const CLAUDE_BASE = { ...CODEX_BASE, harness: 'claude-code', model: 'claude-opus-5-5' };

// ------------------------------------------------------------------------------------------------
// The codex-cli lane's compaction limit — the CODEX cap, not the arm window.
// ------------------------------------------------------------------------------------------------
test('a codex lane argv carries -c model_auto_compact_token_limit=250000 on BOTH arms', () => {
  const bTicket = ARM_B_TICKETS[0];
  const { args, applied } = buildLaneArgv({ harness: 'codex-cli', model: 'gpt-6.1-sol', ticketId: bTicket, env: {} });
  assert.equal(applied, true);
  const at = args.indexOf(`${COMPACT_TOKEN}${CODEX_COMPACT_LIMIT_DEFAULT}`);
  assert.ok(at > 0, `the Codex cap rides the argv: ${args.join(' ')}`);
  assert.equal(args[at - 1], '-c', 'the limit is spelled as a codex -c config override');
  assert.equal(args.filter((a) => String(a).startsWith(COMPACT_TOKEN)).length, 1, 'exactly one limit token');
  assert.equal(args.indexOf('-m') < at, true, 'the model flag is placed by the shared helper, ahead of it');

  // The owner ruling: the ARM no longer decides a codex lane's limit, so every pinned ticket,
  // arm A and arm B alike, resolves to the same 250000.
  for (const ticketId of PINNED_TICKETS) {
    const lane = buildLaneArgv({ harness: 'codex-cli', model: 'm1', ticketId, env: {} }).args;
    assert.equal(lane.filter((a) => String(a).startsWith(COMPACT_TOKEN)).length, 1, `${ticketId}: exactly one limit`);
    assert.ok(lane.includes(`${COMPACT_TOKEN}${CODEX_COMPACT_LIMIT_DEFAULT}`), `${ticketId} rides the cap`);
    assert.equal(lane.includes(`${COMPACT_TOKEN}${LANE_COMPACT_WINDOW_DEFAULT}`), false,
      `${ticketId} no longer rides arm A's 400000 lane window`);
  }
  // An arm-window flag value reaches the CLAUDE path only; the codex cap ignores both arms' flags.
  assert.ok(buildLaneArgv({ harness: 'codex-cli', model: 'm1', ticketId: ARM_A_TICKETS[0], env: { [LANE_FLAG]: '300000' } })
    .args.includes(`${COMPACT_TOKEN}${CODEX_COMPACT_LIMIT_DEFAULT}`), 'arm A keeps the cap');
  assert.ok(buildLaneArgv({ harness: 'codex-cli', model: 'm1', ticketId: bTicket, env: { [LANE_B_FLAG]: '300000' } })
    .args.includes(`${COMPACT_TOKEN}${CODEX_COMPACT_LIMIT_DEFAULT}`), 'the B flag does not move a codex lane');
  // `--add-dir` still goes last, with the limit pair before it.
  const withDir = buildLaneArgv({
    harness: 'codex-cli', model: 'm1', ticketId: bTicket, gitCommonDir: '/repo/.git', env: {},
  }).args;
  assert.deepEqual(withDir.slice(-2), ['--add-dir', '/repo/.git'], '--add-dir stays last');
  assert.ok(withDir.includes(`${COMPACT_TOKEN}${CODEX_COMPACT_LIMIT_DEFAULT}`));
});

test("the codex cap has its OWN switch: the lane window flag '0' no longer silences it", () => {
  const off = { [LANE_FLAG]: '0' };
  // The Claude lane window really is off (this is the flag the Claude path reads) ...
  assert.equal(laneCompactWindow(off), null, 'the lane window flag really is off');
  // ... and a codex lane keeps its cap, because the cap is no longer the lane's arm window.
  const { args } = buildLaneArgv({ harness: 'codex-cli', model: 'm1', ticketId: ARM_B_TICKETS[0], env: off });
  assert.deepEqual(codexLaneCompactArgs({ ticketId: ARM_B_TICKETS[0] }, off),
    ['-c', `${COMPACT_TOKEN}${CODEX_COMPACT_LIMIT_DEFAULT}`]);
  assert.equal(args.filter((a) => String(a).startsWith(COMPACT_TOKEN)).length, 1);
  // CTM_CODEX_COMPACT_LIMIT='0' is the codex cap's own off switch: no pair at all, for a lane or a lead.
  const capOff = { [CODEX_LIMIT_FLAG]: '0' };
  assert.deepEqual(codexLaneCompactArgs({ ticketId: ARM_B_TICKETS[0] }, capOff), []);
  assert.deepEqual(codexCompactArgs({}, capOff), []);
  assert.equal(buildLaneArgv({ harness: 'codex-cli', model: 'm1', ticketId: ARM_B_TICKETS[0], env: capOff })
    .args.some((a) => String(a).startsWith(COMPACT_TOKEN)), false, 'no limit token when the cap is off');
  // A worker is never capped here: lib/worker-context-policy.js owns its 244,800.
  assert.deepEqual(codexCompactArgs({ agentRole: 'worker' }, {}), []);
  assert.deepEqual(codexCompactArgs({ agentRole: 'tl' }, {}), ['-c', `${COMPACT_TOKEN}${CODEX_COMPACT_LIMIT_DEFAULT}`]);
  assert.equal(hasCodexCompactArg(['-c', `${COMPACT_TOKEN}250000`]), true);
  assert.equal(hasCodexCompactArg(['-m', 'm1']), false);
  assert.equal(hasCodexCompactArg(undefined), false);
});

test('a Claude lane argv is byte-identical to before, and a ticketless codex argv too', () => {
  assert.deepEqual(buildLaneArgv({ harness: 'claude-code', model: 'm1' }),
    { args: ['--model', 'm1'], applied: true, reason: '' });
  assert.deepEqual(buildLaneArgv({ harness: 'claude-code', model: 'm1', effort: 'low' }),
    { args: ['--model', 'm1', '--effort', 'low'], applied: true, reason: '' });
  // A Claude lane never grows a codex flag, even when handed a ticket id and a git common dir.
  const claude = buildLaneArgv({
    harness: 'claude-code', model: 'm1', ticketId: ARM_B_TICKETS[0], gitCommonDir: '/repo/.git', env: {},
  });
  assert.deepEqual(claude, { args: ['--model', 'm1'], applied: true, reason: '' });
  // The limit is gated on the LANE ticket id, and not on the harness alone: a bare argv-builder call (no
  // lane ticket) is byte-identical to the pre-limit argv. tests/program-launch-explicit-model.test.js
  // and tests-integration/lane-approval-em-e2e.test.js pin exactly this argv, and launchLaneSession
  // (below) always supplies the ticket, so no real lane loses the limit.
  assert.deepEqual(buildLaneArgv({ harness: 'codex-cli', model: 'm1' }), {
    args: ['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request',
      '-c', 'features.default_mode_request_user_input=false', '-m', 'm1'],
    applied: true, reason: '',
  });
  assert.equal(buildLaneArgv({ harness: 'opencode', model: 'm1' }).applied, false);
});

test('launchLaneSession gives a codex lane the pair and a Claude lane nothing new', async () => {
  const codex = fakeDeps();
  const launched = await launchLaneSession(CODEX_BASE, codex.deps);
  assert.equal(launched.ok, true);
  assert.ok(codex.calls.created[0].args.includes(`${COMPACT_TOKEN}${CODEX_COMPACT_LIMIT_DEFAULT}`),
    `the created session carries the limit: ${codex.calls.created[0].args.join(' ')}`);

  const claude = fakeDeps({ newSessionId: () => 'm3-sess-0002' });
  const claudeLaunched = await launchLaneSession(CLAUDE_BASE, claude.deps);
  assert.equal(claudeLaunched.ok, true);
  assert.deepEqual(claude.calls.created[0].args, ['--model', 'claude-opus-5-5', CLAUDE_BASE.briefText],
    'a Claude lane argv gains only the brief positional — the flags themselves are unchanged');
  assert.equal(programLaneTicket('m3-sess-0002'), ARM_B_TICKETS[0], 'the ticket rides the lane marker');
});

test('one visibility line per lane spawn, and it names no flag value but the window', async () => {
  const deps = fakeDeps({ newSessionId: () => 'm3-sess-0003' });
  const captureLog = capture('log');
  try {
    await launchLaneSession(CODEX_BASE, deps.deps);
  } finally {
    captureLog.restore();
  }
  const lines = captureLog.calls.filter((line) => line.startsWith('[lead-policy] '));
  assert.equal(lines.length, 1, `exactly one policy line per lane spawn, got ${JSON.stringify(captureLog.calls)}`);
  assert.equal(lines[0],
    `[lead-policy] lane ${ARM_B_TICKETS[0]} arm B window ${LANE_COMPACT_WINDOW_B_DEFAULT}`);
});

// ------------------------------------------------------------------------------------------------
// The deterministic arm rule and the three flag states — all with the split ARMED (the change
// retired it by default; below is the same calls with the B flag unset).
// ------------------------------------------------------------------------------------------------
test('laneArm is deterministic and follows the sha256(ticket_id) parity rule', () => {
  const arms = PINNED_TICKETS.map((ticketId) => laneArm(ticketId, SPLIT_ENV).arm);
  assert.deepEqual(arms, PINNED_TICKETS.map(armRule), 'every pinned id resolves through the pinned rule');
  assert.deepEqual([...arms].sort(), ['A', 'A', 'B', 'B'], 'the fixture covers both arms');
  for (const ticketId of PINNED_TICKETS) {
    assert.equal(laneArm(ticketId, SPLIT_ENV).arm, laneArm(ticketId, SPLIT_ENV).arm, `${ticketId} is deterministic`);
    assert.equal(laneArm(ticketId, SPLIT_ENV).arm, laneArm(ticketId, { [LANE_B_FLAG]: '300000' }).arm,
      'the arm never depends on a window value');
  }
  assert.deepEqual(laneArm(ARM_B_TICKETS[0], SPLIT_ENV), { arm: 'B', window: LANE_COMPACT_WINDOW_B_DEFAULT, invalid: [] });
  assert.deepEqual(laneArm(ARM_A_TICKETS[0], SPLIT_ENV), { arm: 'A', window: LANE_COMPACT_WINDOW_DEFAULT, invalid: [] });
});

test('the split off / a set arm-B window / an invalid value / no ticket / the A flag off', () => {
  const bTicket = ARM_B_TICKETS[0];
  const aTicket = ARM_A_TICKETS[0];
  // B = '0' (and every non-positive-integer value): the split stays retired, but the lane is
  // arm A now rather than arm-null — "not measuring" and "measuring arm A" are the same window.
  assert.deepEqual(laneArm(bTicket, { [LANE_B_FLAG]: '0' }),
    { arm: 'A', window: LANE_COMPACT_WINDOW_DEFAULT, invalid: [] });
  assert.deepEqual(laneArm(aTicket, { [LANE_B_FLAG]: '0' }),
    { arm: 'A', window: LANE_COMPACT_WINDOW_DEFAULT, invalid: [] });
  // B = '300000': armed, so arm B gets 300000 and arm A keeps 400000.
  assert.equal(laneArm(bTicket, { [LANE_B_FLAG]: '300000' }).window, 300000);
  assert.equal(laneArm(aTicket, { [LANE_B_FLAG]: '300000' }).window, LANE_COMPACT_WINDOW_DEFAULT);
  // No ticket id: nothing to hash, so arm null and arm A's window.
  assert.deepEqual(laneArm(undefined, SPLIT_ENV), { arm: null, window: LANE_COMPACT_WINDOW_DEFAULT, invalid: [] });
  assert.deepEqual(laneArm('', SPLIT_ENV), { arm: null, window: LANE_COMPACT_WINDOW_DEFAULT, invalid: [] });
  // A = '0': no window at all (today's behaviour) — and with no window in force there is no arm
  // either, so the payload is identical for a ticket that would hash into either arm.
  assert.deepEqual(laneArm(bTicket, { [LANE_FLAG]: '0' }), { arm: null, window: null, invalid: [] });
  assert.deepEqual(laneArm(aTicket, { [LANE_FLAG]: '0' }), { arm: null, window: null, invalid: [] });
  // A = 'abc': the default, with the flag named on the result.
  const invalidA = laneArm(aTicket, { [LANE_FLAG]: 'abc' });
  assert.equal(invalidA.window, LANE_COMPACT_WINDOW_DEFAULT);
  assert.deepEqual(invalidA.invalid, [LANE_FLAG]);
  // B = 'abc': not a positive integer, so it does not arm the split — the flag is still named on the
  // result and the shared parse still warns exactly once (the parse's own 250000 default is untouched;
  // it is the ARMING it can no longer do).
  const warn = capture('warn');
  let invalidB;
  try {
    invalidB = laneArm(bTicket, { [LANE_B_FLAG]: 'abc' });
  } finally {
    warn.restore();
  }
  assert.deepEqual(invalidB, { arm: 'A', window: LANE_COMPACT_WINDOW_DEFAULT, invalid: [LANE_B_FLAG] });
  assert.equal(warn.calls.length, 1, `one warn per flag per process, got ${JSON.stringify(warn.calls)}`);
  assert.match(warn.calls[0], /^\[lead-session-policy\] invalid CTM_PROGRAM_LANE_COMPACT_WINDOW_B=abc; using default 250000$/);
  // Both flags invalid -> both named, in flag order.
  assert.deepEqual(laneArm(aTicket, { [LANE_FLAG]: 'abc', [LANE_B_FLAG]: 'abc' }).invalid, [LANE_FLAG, LANE_B_FLAG]);
});

// ------------------------------------------------------------------------------------------------
// The A/B split is retired BY DEFAULT. With the B flag unset (the shipped
// state), every ticket resolves to arm A and the 400000 window — including one whose hash parity
// used to hand it arm B's 250000 — and the flag itself is the only way back.
// ------------------------------------------------------------------------------------------------
test('with the B flag unset an arm-B-parity ticket is arm A at 400000', () => {
  const bTicket = ARM_B_TICKETS[0];
  const aTicket = ARM_A_TICKETS[0];
  assert.equal(armRule(bTicket), 'B', 'the fixture really is an arm-B ticket under the hash rule');
  for (const env of [{}, { [LANE_B_FLAG]: '' }, { [LANE_B_FLAG]: '0' }]) {
    assert.deepEqual(laneArm(bTicket, env),
      { arm: 'A', window: LANE_COMPACT_WINDOW_DEFAULT, invalid: [] }, `env ${JSON.stringify(env)}`);
    assert.deepEqual(laneArm(aTicket, env),
      { arm: 'A', window: LANE_COMPACT_WINDOW_DEFAULT, invalid: [] }, `env ${JSON.stringify(env)}`);
  }
  // The spawn env of a marked lane the same way: the marker still knows the ticket, and the ticket no
  // longer decides the window. (process.env arms the split for this file, so this case passes its own
  // unset env — the exact shipped configuration.)
  markProgramLaneSpawn('m3-retired', { ticketId: bTicket });
  assert.equal(programLaneTicket('m3-retired'), bTicket, 'the marker still carries the ticket');
  assert.deepEqual(applyLeadPolicyEnv({}, { sessionId: 'm3-retired' }, {}), {
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(LANE_COMPACT_WINDOW_DEFAULT),
    CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '600000',
  }, 'a retired-split lane gets 400000');
  assert.equal(applyLeadPolicyEnv({}, { sessionId: 'm3-retired' }, SPLIT_ENV).CLAUDE_CODE_AUTO_COMPACT_WINDOW,
    String(LANE_COMPACT_WINDOW_B_DEFAULT), 'and the B flag still restarts the experiment');
});

// ------------------------------------------------------------------------------------------------
// Env: the arm window reaches a marked Claude lane's spawn env through the marker. The split is
// armed explicitly (`SPLIT_ENV`) — the default is above.
// ------------------------------------------------------------------------------------------------
test('a marked lane gets its arm window; a non-lane lead keeps 400000', () => {
  const bTicket = ARM_B_TICKETS[0];
  const aTicket = ARM_A_TICKETS[0];
  markProgramLaneSpawn('m3-env-b', { ticketId: bTicket });
  markProgramLaneSpawn('m3-env-a', { ticketId: aTicket });
  assert.equal(isProgramLaneSpawn('m3-env-b'), true);
  assert.equal(programLaneTicket('m3-env-b'), bTicket);

  assert.deepEqual(applyLeadPolicyEnv({}, { sessionId: 'm3-env-b' }, SPLIT_ENV), {
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(LANE_COMPACT_WINDOW_B_DEFAULT),
    CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '600000',
  }, 'the arm-B lane compacts at 250000 while the experiment is armed');
  assert.equal(applyLeadPolicyEnv({}, { sessionId: 'm3-env-a' }, SPLIT_ENV).CLAUDE_CODE_AUTO_COMPACT_WINDOW,
    String(LANE_COMPACT_WINDOW_DEFAULT), 'the arm-A lane keeps 400000');
  assert.equal(applyLeadPolicyEnv({}, { sessionId: 'm3-not-a-lane' }, SPLIT_ENV).CLAUDE_CODE_AUTO_COMPACT_WINDOW,
    String(LEAD_COMPACT_WINDOW_DEFAULT), 'a lead that is not a lane is unchanged');

  // The env is still injectable end-to-end, and an owner-set key still wins.
  const off = { [LANE_FLAG]: '0' };
  assert.deepEqual(applyLeadPolicyEnv({}, { sessionId: 'm3-env-b' }, off),
    { CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '600000' }, "the lane window flag '0' adds no window key");
  const owner = applyLeadPolicyEnv({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: '123000' }, { sessionId: 'm3-env-b' }, SPLIT_ENV);
  assert.equal(owner.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '123000', "the owner's own value is never overwritten");
  const lifted = applyLeadPolicyEnv({}, { sessionId: 'm3-env-b' }, { [LANE_B_FLAG]: '300000' });
  assert.equal(lifted.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '300000', 'the B flag reaches the spawn env too');
});

test('the ticket rides the bounded lane marker and is dropped with its oldest entry', () => {
  markProgramLaneSpawn('m3-bound-new', { ticketId: 't-new' });
  assert.equal(programLaneTicket('m3-bound-new'), 't-new');
  // A mark with no ticket keeps the lane (arm A's window), and the store's bound is unchanged: after
  // 3000 newer marks the oldest id is gone and the newest one still carries its ticket.
  markProgramLaneSpawn('m3-bound-old');
  for (let index = 0; index < 3000; index += 1) markProgramLaneSpawn(`m3-bulk-${index}`, { ticketId: `t-${index}` });
  assert.equal(isProgramLaneSpawn('m3-bound-old'), false, 'the oldest mark was evicted');
  assert.equal(isProgramLaneSpawn('m3-bound-new'), false, 'so was the one before the bulk');
  assert.equal(isProgramLaneSpawn('m3-bulk-2999'), true);
  assert.equal(programLaneTicket('m3-bulk-2999'), 't-2999');
  assert.equal(programLaneTicket('m3-bulk-952'), 't-952');
  assert.equal(programLaneTicket('m3-bulk-951'), '', 'the first evicted id has no ticket');
});

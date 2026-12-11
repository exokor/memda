'use strict';

// The parse table of the three CTM flags, the spawn env `lib/lead-session-policy.js` hands a Claude LEAD,
// and the two wiring points that carry it (the provider spawn and the program-lane launch).
//
// Searched `tests/` for an existing test that drives this create-provider spawn path and inspects
// the spawn env: `tests/native-agent-model-args.test/` (init/05.js `runSubagentPickLaunch` +
// `spawnEnvOf`) and `tests/worker-launch-env.test/` (the WORKER env gate). Neither file is owned by this
// milestone, so nothing was added there; this file owns the wiring pin instead.
//
// Tier: unit. Pure module + two source reads -- no port, no process, no DB.

// @test-inputs: ../lib/session-create/provider-process/parts/02-create-provider.js ../lib/program/lane-launch.js

const test = require('node:test');
const { before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  laneCompactWindow, leadCompactWindow, leadMcpAutoBackgroundMs,
  markProgramLaneSpawn, isProgramLaneSpawn, leadPolicyEnv, applyLeadPolicyEnv,
  LANE_COMPACT_WINDOW_DEFAULT, LEAD_COMPACT_WINDOW_DEFAULT, MCP_AUTO_BACKGROUND_DEFAULT,
} = require('../lib/lead-session-policy');

const LANE_FLAG = 'CTM_PROGRAM_LANE_COMPACT_WINDOW';
const LEAD_FLAG = 'CTM_LEAD_COMPACT_WINDOW';
const MCP_FLAG = 'CTM_LEAD_MCP_AUTO_BACKGROUND_MS';
const MANAGED_FLAGS = [LANE_FLAG, LEAD_FLAG, MCP_FLAG];

// The process env is never touched at module top level -- the three flags are cleared in before
// and restored in after(), so the default-env assertions below run against unset flags.
let savedFlags;
before(() => {
  savedFlags = MANAGED_FLAGS.map((name) => [name, process.env[name]]);
  for (const name of MANAGED_FLAGS) delete process.env[name];
});
after(() => {
  for (const [name, value] of savedFlags) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

// Capture console.warn for one call. The module warns at most ONCE per flag per process (a Set ledger),
// so the first invalid value in this file is the one that must carry the warn.
function withCapturedWarnings(fn) {
  const original = console.warn;
  const calls = [];
  console.warn = (...args) => { calls.push(args.map(String).join(' ')); };
  try {
    return { result: fn(), calls };
  } finally {
    console.warn = original;
  }
}

test('constants are the pinned values', () => {
  assert.equal(LANE_COMPACT_WINDOW_DEFAULT, 400000);
  assert.equal(LEAD_COMPACT_WINDOW_DEFAULT, 400000);
  assert.equal(MCP_AUTO_BACKGROUND_DEFAULT, 600000);
});

// ------------------------------------------------------------------------------------------
// The parse table, per flag -- unset -> default; '' -> default; '0' -> null; an in-range
// value -> that value; below the minimum, above the maximum and 'abc' -> default with exactly one warn.
// ------------------------------------------------------------------------------------------
test('CTM_PROGRAM_LANE_COMPACT_WINDOW parse table', () => {
  const { calls } = withCapturedWarnings(() => {
    assert.equal(laneCompactWindow({}), LANE_COMPACT_WINDOW_DEFAULT, 'unset -> 400000');
    assert.equal(laneCompactWindow({ [LANE_FLAG]: '' }), LANE_COMPACT_WINDOW_DEFAULT, "'' -> 400000");
    assert.equal(laneCompactWindow({ [LANE_FLAG]: '0' }), null, "'0' -> key not set");
    assert.equal(laneCompactWindow({ [LANE_FLAG]: '250000' }), 250000, 'in range -> that value');
    assert.equal(laneCompactWindow({ [LANE_FLAG]: '100000' }), 100000, 'the minimum is in range');
    assert.equal(laneCompactWindow({ [LANE_FLAG]: '1000000' }), 1000000, 'the maximum is in range');
    assert.equal(laneCompactWindow({ [LANE_FLAG]: '99999' }), LANE_COMPACT_WINDOW_DEFAULT, 'below min -> default');
    assert.equal(laneCompactWindow({ [LANE_FLAG]: '1000001' }), LANE_COMPACT_WINDOW_DEFAULT, 'above max -> default');
    assert.equal(laneCompactWindow({ [LANE_FLAG]: 'abc' }), LANE_COMPACT_WINDOW_DEFAULT, 'non-numeric -> default');
  });
  assert.equal(calls.length, 1, 'exactly one warn for the flag, however many invalid values it saw');
  assert.match(calls[0], /^\[lead-session-policy\] invalid CTM_PROGRAM_LANE_COMPACT_WINDOW=/);
  assert.match(calls[0], /using default 400000$/);
});

test('CTM_LEAD_COMPACT_WINDOW parse table', () => {
  const { calls } = withCapturedWarnings(() => {
    assert.equal(leadCompactWindow({}), LEAD_COMPACT_WINDOW_DEFAULT, 'unset -> 400000');
    assert.equal(leadCompactWindow({ [LEAD_FLAG]: '' }), LEAD_COMPACT_WINDOW_DEFAULT, "'' -> 400000");
    assert.equal(leadCompactWindow({ [LEAD_FLAG]: '0' }), null, "'0' -> key not set");
    assert.equal(leadCompactWindow({ [LEAD_FLAG]: '750000' }), 750000, 'in range -> that value');
    assert.equal(leadCompactWindow({ [LEAD_FLAG]: '99999' }), LEAD_COMPACT_WINDOW_DEFAULT, 'below min -> default');
    assert.equal(leadCompactWindow({ [LEAD_FLAG]: '1000001' }), LEAD_COMPACT_WINDOW_DEFAULT, 'above max -> default');
    assert.equal(leadCompactWindow({ [LEAD_FLAG]: 'abc' }), LEAD_COMPACT_WINDOW_DEFAULT, 'non-numeric -> default');
  });
  assert.equal(calls.length, 1, 'exactly one warn for the flag');
  assert.match(calls[0], /^\[lead-session-policy\] invalid CTM_LEAD_COMPACT_WINDOW=/);
  assert.match(calls[0], /using default 400000$/);
});

test('CTM_LEAD_MCP_AUTO_BACKGROUND_MS parse table', () => {
  const { calls } = withCapturedWarnings(() => {
    assert.equal(leadMcpAutoBackgroundMs({}), MCP_AUTO_BACKGROUND_DEFAULT, 'unset -> 600000');
    assert.equal(leadMcpAutoBackgroundMs({ [MCP_FLAG]: '' }), MCP_AUTO_BACKGROUND_DEFAULT, "'' -> 600000");
    assert.equal(leadMcpAutoBackgroundMs({ [MCP_FLAG]: '0' }), null, "'0' -> key not set");
    assert.equal(leadMcpAutoBackgroundMs({ [MCP_FLAG]: '300000' }), 300000, 'in range -> that value');
    assert.equal(leadMcpAutoBackgroundMs({ [MCP_FLAG]: '119999' }), MCP_AUTO_BACKGROUND_DEFAULT, 'below min -> default');
    assert.equal(leadMcpAutoBackgroundMs({ [MCP_FLAG]: '3600001' }), MCP_AUTO_BACKGROUND_DEFAULT, 'above max -> default');
    assert.equal(leadMcpAutoBackgroundMs({ [MCP_FLAG]: 'abc' }), MCP_AUTO_BACKGROUND_DEFAULT, 'non-numeric -> default');
  });
  assert.equal(calls.length, 1, 'exactly one warn for the flag');
  assert.match(calls[0], /^\[lead-session-policy\] invalid CTM_LEAD_MCP_AUTO_BACKGROUND_MS=/);
  assert.match(calls[0], /using default 600000$/);
});

// ------------------------------------------------------------------------------------------
// An unmarked lead gets 400000/600000; a marked program lane keeps the same 400000 window
// ------------------------------------------------------------------------------------------
test('an owner-tab lead gets 400000/600000 and a marked program lane gets 400000/600000', () => {
  assert.deepEqual(leadPolicyEnv({ isProgramLane: false }, {}), {
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000',
    CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '600000',
  });
  assert.deepEqual(leadPolicyEnv({ isProgramLane: true }, {}), {
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000',
    CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '600000',
  });
  // The same two values through applyLeadPolicyEnv, with the lane marker deciding the window.
  assert.deepEqual(applyLeadPolicyEnv({}, { sessionId: 'x' }, {}), {
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000',
    CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '600000',
  });
  assert.equal(isProgramLaneSpawn('L'), false, 'unmarked before the launch mark');
  markProgramLaneSpawn('L');
  assert.equal(isProgramLaneSpawn('L'), true);
  assert.deepEqual(applyLeadPolicyEnv({}, { sessionId: 'L' }, {}), {
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: '400000',
    CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '600000',
  });
});

// ------------------------------------------------------------------------------------------
// A key the spawn env already carries is kept, and the input object is never mutated.
// ------------------------------------------------------------------------------------------
test('an owner-set key wins and the input env is never mutated', () => {
  markProgramLaneSpawn('L2');
  const spawnEnv = { PATH: '/usr/bin', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '250000' };
  const out = applyLeadPolicyEnv(spawnEnv, { sessionId: 'L2' }, {});
  assert.equal(out.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '250000', "the owner's value is never overwritten");
  assert.equal(out.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS, '600000', 'the absent key is still added');
  assert.equal(out.PATH, '/usr/bin', 'every other key is carried over');
  assert.deepEqual(spawnEnv, { PATH: '/usr/bin', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '250000' }, 'input untouched');
  assert.notEqual(out, spawnEnv, 'a new object is returned');
  // A present-but-empty value is still "already present" and is kept verbatim.
  const empty = applyLeadPolicyEnv({ CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '' }, { sessionId: 'x' }, {});
  assert.equal(empty.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS, '', 'an explicit empty value is kept, not replaced');
});

// ------------------------------------------------------------------------------------------
// Every flag '0' -> no key is added and the result deep-equals the input.
// ------------------------------------------------------------------------------------------
test("every flag '0' adds no key at all", () => {
  const allOff = { [LANE_FLAG]: '0', [LEAD_FLAG]: '0', [MCP_FLAG]: '0' };
  assert.deepEqual(leadPolicyEnv({ isProgramLane: false }, allOff), {});
  assert.deepEqual(leadPolicyEnv({ isProgramLane: true }, allOff), {});
  markProgramLaneSpawn('L3');
  const spawnEnv = { PATH: '/usr/bin' };
  const out = applyLeadPolicyEnv(spawnEnv, { sessionId: 'L3' }, allOff);
  assert.deepEqual(out, spawnEnv, 'no key is added, so the result deep-equals the input');
  assert.notEqual(out, spawnEnv, 'still a fresh object');
});

// ------------------------------------------------------------------------------------------
// The lane marker is bounded at 2048, newest kept.
// ------------------------------------------------------------------------------------------
test('the lane marker keeps at most 2048 ids and the newest survives', () => {
  for (let index = 0; index < 3000; index += 1) markProgramLaneSpawn(`bulk-${index}`);
  assert.equal(isProgramLaneSpawn('bulk-2999'), true, 'the newest id is present');
  assert.equal(isProgramLaneSpawn('bulk-952'), true, 'the 2048th-newest id is present');
  assert.equal(isProgramLaneSpawn('bulk-951'), false, 'the first evicted id is gone');
  assert.equal(isProgramLaneSpawn('bulk-0'), false, 'the oldest id is gone');
  let present = 0;
  for (let index = 0; index < 3000; index += 1) if (isProgramLaneSpawn(`bulk-${index}`)) present += 1;
  assert.equal(present, 2048, 'exactly the newest 2048 of the 3000 marks are retained');
});

// ------------------------------------------------------------------------------------------
// The wiring pin -- both call sites exist, in the required order/condition.
// ------------------------------------------------------------------------------------------
test('the provider spawn applies the lead policy inside the bundle call (no new line in the frozen function)', () => {
  const provider = fs.readFileSync(
    path.join(__dirname, '..', 'lib', 'session-create', 'provider-process', 'parts', '02-create-provider.js'), 'utf8');
  const bundleIndex = provider.indexOf('S.applyAgentBundleToSpawn(');
  assert.ok(bundleIndex > 0, 'the bundle application is still there');
  const callLine = provider.slice(bundleIndex).split('\n')[0];
  assert.match(callLine, /spawnEnv:\s*require\('\.\.\/\.\.\/\.\.\/lead-session-policy'\)\.leadSpawnEnv\(spawnEnv,/,
    'the bundle receives the lead-policy env');
  assert.ok(callLine.includes('agentRole: msg.agentRole') && callLine.includes('agentType: createAgentType')
    && callLine.includes('sessionId: id'), 'role, agent type and session id are passed');
});

test('leadSpawnEnv excludes workers and non-Claude agents', () => {
  const { leadSpawnEnv } = require('../lib/lead-session-policy');
  const env = { A: '1' };
  assert.equal(leadSpawnEnv(env, { agentRole: 'worker', agentType: 'claude', sessionId: 'w' }, {}), env);
  assert.equal(leadSpawnEnv(env, { agentType: 'codex', sessionId: 'c' }, {}), env);
  const lead = leadSpawnEnv(env, { agentType: 'claude', sessionId: 'x' }, {});
  assert.equal(lead.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '400000');
  assert.equal(lead.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS, '600000');
  assert.equal(lead.A, '1');
});

test('the program lane marks its session id right after newSessionId()', () => {
  const laneLaunch = fs.readFileSync(path.join(__dirname, '..', 'lib', 'program', 'lane-launch.js'), 'utf8');
  const newIdIndex = laneLaunch.indexOf('newSessionId()');
  const markIndex = laneLaunch.indexOf('markProgramLaneSpawn(id');
  assert.ok(newIdIndex > 0, 'the lane still allocates its id with newSessionId()');
  assert.ok(markIndex > newIdIndex, 'markProgramLaneSpawn(id) follows newSessionId()');
  assert.match(laneLaunch.slice(newIdIndex, markIndex), /require\('\.\.\/lead-session-policy'\)/,
    'the marker comes from this module');
});

'use strict';

// The Claude spawn/adoption work:
// "Spawn site" / "Adoption site" / the module API.
//
// The census (bin/claude-burn-census.js, table P and table L's `contaminated`) reads telemetry rows
// `event = 'lead-policy-applied'`; nothing wrote them before this work. Covered here:
//
//   recordLeadPolicyApplied writes exactly one row whose window / mcp_background_ms are the
//           values in the env the spawn actually got, with the lane identity and the source behind it
//           ('mark' / 'owner-env' / 'lead'), keeps the bounded in-memory index the drift pass reads, and
//           never throws out of a spawn (a throwing diagnostic is REPORTed once).
//   parseLeadPolicyEnvText reads ONLY the two policy keys out of a whole environment block —
//           the secret in the fixture must appear nowhere in the result — for both the NUL (/proc)
//           and the whitespace (ps eww) form; a missing or non-numeric key is null.
//   _readAppliedLeadPolicyFromProcess is 'unknown' for pid 0 and for a pid that does not exist
//           (one error-sink report), and its Linux I/O half really reads a /proc/<pid>/environ block —
//           this process's own — without spawning anything (a unit file may not use child_process).
//
// expectedLeadPolicy is pinned against leadPolicyEnv for the same input (lane via mark, lane via the
// membership resolver, non-lane, and the lane-window flag '0'), so the "what should this session get"
// answer the drift pass compares with can never drift from what the spawn side writes.
//
// The marker/resolver and the flags are process-global; every session id here is unique to this file,
// the flags are cleared in before() and restored in after() (never set process.env at module top
// level), and the resolver is cleared in after(). The server part is required directly: this file
// boots no server, binds no port and touches no DB.
//
// Tier: unit.

// @test-inputs: ../lib/lead-session-policy.js ../server/parts/27-state-sync.js ../lib/session-create/provider-process/parts/02-create-provider.js ../server/parts/53-restore-task.js

const test = require('node:test');
const { before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const S = require('../server/state');
const stateSync = require('../server/parts/27-state-sync');
const {
  leadSpawnEnv, leadPolicyEnv, markProgramLaneSpawn, setProgramLaneResolver,
  appliedLeadPolicy, parseLeadPolicyEnvText, expectedLeadPolicy, rememberAppliedPolicy,
  appliedPolicyFor, recordLeadPolicyApplied,
} = require('../lib/lead-session-policy');

const LANE_FLAG = 'CTM_PROGRAM_LANE_COMPACT_WINDOW';
const LANE_B_FLAG = 'CTM_PROGRAM_LANE_COMPACT_WINDOW_B';
const LEAD_FLAG = 'CTM_LEAD_COMPACT_WINDOW';
const MCP_FLAG = 'CTM_LEAD_MCP_AUTO_BACKGROUND_MS';
const MANAGED_FLAGS = [LANE_FLAG, LANE_B_FLAG, LEAD_FLAG, MCP_FLAG];

const WINDOW_KEY = 'CLAUDE_CODE_AUTO_COMPACT_WINDOW';
const BACKGROUND_KEY = 'CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS';
const SECRET = 'sk-test-xxx';

// The arm rule, written out here as the rule itself (sha256(ticket id)'s LAST hex digit parity,
// even = A — `laneArm`'s and bin/claude-burn-census.js's). The arm-A fixture is picked BY this rule,
// so a fixture that stopped covering arm A fails rather than silently weakening the file.
const ARM_A_TICKET = 'arm-a-0';

function armRule(ticketId) {
  const hash = crypto.createHash('sha256').update(String(ticketId)).digest('hex');
  return (parseInt(hash.slice(-1), 16) % 2 === 0) ? 'A' : 'B';
}

/** A final spawn env carrying the two policy keys as STRINGS (an env value is always a string). */
function finalEnv(window, background) {
  return { [WINDOW_KEY]: String(window), [BACKGROUND_KEY]: String(background), KEEP: 'me' };
}

let savedFlags;
let savedExecFileCb;
before(() => {
  savedFlags = MANAGED_FLAGS.map((name) => [name, process.env[name]]);
  for (const name of MANAGED_FLAGS) delete process.env[name];
  // This file requires `server/parts/27-state-sync` directly and never boots the server, so the
  // `S.execFileCb` seam `server/init/02.js` normally wires before this part ever runs is unset here.
  // The real-pid-not-found case reaches it (darwin's `ps eww` branch of
  // `_readAppliedLeadPolicyFromProcess`), so this file wires it itself, the same way init does.
  savedExecFileCb = S.execFileCb;
  S.execFileCb = require('../lib/process-launch').execFile;
});
after(() => {
  setProgramLaneResolver(null);
  for (const [name, value] of savedFlags) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  if (savedExecFileCb === undefined) delete S.execFileCb; else S.execFileCb = savedExecFileCb;
});

test('fixtures: this file\'s own copy of the arm rule calls the fixture ticket arm A', () => {
  assert.equal(armRule(ARM_A_TICKET), 'A', `${ARM_A_TICKET} must be an arm-A ticket`);
});

// ---------------------------------------------------------------------------------------------
// One row, the values the spawn ran with, and the lane identity behind them.
// ---------------------------------------------------------------------------------------------
test('a marked arm-A lane records one row and the applied-policy index', () => {
  const id = 'applied-marked';
  markProgramLaneSpawn(id, { ticketId: ARM_A_TICKET });
  const rows = [];
  const diag = (sessionId, event, details) => rows.push([sessionId, event, details]);
  recordLeadPolicyApplied({
    sessionId: id, spawnEnv: finalEnv(400000, 600000), isRestore: false, ownerEnv: {}, recordSessionDiagnostic: diag,
  });
  assert.equal(rows.length, 1, 'exactly one diagnostic for one spawn');
  assert.deepEqual(rows[0], [id, 'lead-policy-applied', {
    window: 400000, mcp_background_ms: 600000, arm: 'A', ticket_id: ARM_A_TICKET, source: 'mark', spawn: 'create',
  }]);
  const applied = appliedPolicyFor(id);
  assert.deepEqual({ ...applied, at: undefined },
    { window: 400000, mcpBackgroundMs: 600000, source: 'mark', at: undefined });
  assert.equal(typeof applied.at, 'number', 'the index carries the moment the policy was applied');
});

test('an adoption/restore spawn is recorded as spawn:restore', () => {
  const id = 'applied-restore';
  markProgramLaneSpawn(id, { ticketId: ARM_A_TICKET });
  const rows = [];
  recordLeadPolicyApplied({
    sessionId: id, spawnEnv: finalEnv(400000, 600000), isRestore: true, ownerEnv: {}, recordSessionDiagnostic: (...args) => rows.push(args),
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0][2].spawn, 'restore');
  assert.equal(rows[0][2].source, 'mark');
});

test('an owner-set window in ownerEnv is recorded with source owner-env', () => {
  const id = 'applied-owner';
  const rows = [];
  recordLeadPolicyApplied({
    sessionId: id,
    spawnEnv: finalEnv(300000, 600000),
    isRestore: false,
    ownerEnv: { [WINDOW_KEY]: '300000' },
    recordSessionDiagnostic: (...args) => rows.push(args),
  });
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0][2], {
    window: 300000, mcp_background_ms: 600000, arm: null, ticket_id: null, source: 'owner-env', spawn: 'create',
  });
  assert.equal(appliedPolicyFor(id).source, 'owner-env');
});

test('a non-lane Claude lead records the lead window, no arm and no ticket', () => {
  const id = 'applied-lead';
  const spawnEnv = leadSpawnEnv({}, { agentRole: 'lead', agentType: 'claude', sessionId: id });
  assert.deepEqual(spawnEnv, { [WINDOW_KEY]: '400000', [BACKGROUND_KEY]: '600000' },
    'the fixture is the env the spawn side really hands over');
  const rows = [];
  recordLeadPolicyApplied({
    sessionId: id, spawnEnv, isRestore: false, ownerEnv: {}, recordSessionDiagnostic: (...args) => rows.push(args),
  });
  assert.deepEqual(rows[0][2], {
    window: 400000, mcp_background_ms: 600000, arm: null, ticket_id: null, source: 'lead', spawn: 'create',
  });
  assert.deepEqual({ ...appliedPolicyFor(id), at: undefined },
    { window: 400000, mcpBackgroundMs: 600000, source: 'lead', at: undefined });
});

test('no diagnostic function is fine, and a non-function is ignored', () => {
  const id = 'applied-nodiag';
  recordLeadPolicyApplied({ sessionId: id, spawnEnv: finalEnv(400000, 600000), ownerEnv: {} });
  recordLeadPolicyApplied({ sessionId: id, spawnEnv: finalEnv(400000, 600000), ownerEnv: {}, recordSessionDiagnostic: 'not-a-function' });
  assert.equal(appliedPolicyFor(id).window, 400000);
});

test('a throwing diagnostic never escapes and is REPORTed exactly once', () => {
  const id = 'applied-boom';
  const original = console.error;
  const calls = [];
  console.error = (...args) => { calls.push(args.map(String).join(' ')); };
  try {
    recordLeadPolicyApplied({
      sessionId: id, spawnEnv: finalEnv(400000, 600000), ownerEnv: {},
      recordSessionDiagnostic: () => { throw new Error('telemetry blew up'); },
    });
  } catch (err) {
    console.error = original;
    assert.fail(`recordLeadPolicyApplied must never throw: ${err && err.message}`);
  } finally {
    console.error = original;
  }
  assert.equal(calls.length, 1, 'exactly one report');
  assert.match(calls[0], /^\[lead-policy\] record failed /);
  assert.match(calls[0], /telemetry blew up/);
  assert.equal(appliedPolicyFor(id).window, 400000, 'the index is written before the diagnostic runs');
});

test('the applied-policy index keeps at most 2048 ids and the newest survives', () => {
  for (let index = 0; index < 3000; index += 1) {
    rememberAppliedPolicy(`bulk-${index}`, { window: 400000, mcpBackgroundMs: 600000, source: 'lead', at: index });
  }
  assert.equal(appliedPolicyFor('bulk-2999').at, 2999, 'the newest id is present');
  assert.ok(appliedPolicyFor('bulk-952'), 'the 2048th-newest id is present');
  assert.equal(appliedPolicyFor('bulk-951'), undefined, 'the first evicted id is gone');
  assert.equal(appliedPolicyFor('bulk-0'), undefined, 'the oldest id is gone');
});

test('the index stores the honest unknown an adoption read reports', () => {
  rememberAppliedPolicy('applied-unknown', 'unknown');
  assert.equal(appliedPolicyFor('applied-unknown'), 'unknown');
  assert.equal(appliedPolicyFor(''), undefined, 'an empty id is never an entry');
});

// ---------------------------------------------------------------------------------------------
// The parse keeps ONLY the two policy keys.
// ---------------------------------------------------------------------------------------------
test('a NUL-separated environment block yields only the two policy values', () => {
  const text = [
    `ANTHROPIC_API_KEY=${SECRET}`,
    'HOME=/x',
    `${WINDOW_KEY}=400000`,
    `${BACKGROUND_KEY}=600000`,
    'PATH=/usr/bin:/bin',
    '',
  ].join('\0');
  const parsed = parseLeadPolicyEnvText(text, '\0');
  assert.deepEqual(parsed, { window: 400000, mcpBackgroundMs: 600000 });
  assert.equal(JSON.stringify(parsed).includes(SECRET), false, 'no other key\'s value may survive the parse');
  assert.equal(JSON.stringify(parsed).includes('/usr/bin'), false, 'and no path either');
});

test('the whitespace (ps eww) form parses the same two keys', () => {
  const text = `ANTHROPIC_API_KEY=${SECRET} HOME=/x ${WINDOW_KEY}=400000 ${BACKGROUND_KEY}=600000 PATH=/usr/bin`;
  const parsed = parseLeadPolicyEnvText(text, /\s+/);
  assert.deepEqual(parsed, { window: 400000, mcpBackgroundMs: 600000 });
  assert.equal(JSON.stringify(parsed).includes(SECRET), false);
});

test('a missing or non-numeric key is null, never a fabricated 0 and never unknown', () => {
  assert.deepEqual(parseLeadPolicyEnvText(`HOME=/x\0${WINDOW_KEY}=400000`, '\0'),
    { window: 400000, mcpBackgroundMs: null });
  assert.deepEqual(parseLeadPolicyEnvText(`${WINDOW_KEY}=nope\0${BACKGROUND_KEY}=`, '\0'),
    { window: null, mcpBackgroundMs: null });
  assert.deepEqual(parseLeadPolicyEnvText('', '\0'), { window: null, mcpBackgroundMs: null });
  assert.deepEqual(parseLeadPolicyEnvText(null, '\0'), { window: null, mcpBackgroundMs: null });
});

test('appliedLeadPolicy reads a spawn env, and null for anything unusable', () => {
  assert.deepEqual(appliedLeadPolicy(finalEnv(400000, 600000)), { window: 400000, mcpBackgroundMs: 600000 });
  assert.deepEqual(appliedLeadPolicy({}), { window: null, mcpBackgroundMs: null });
  assert.deepEqual(appliedLeadPolicy(null), { window: null, mcpBackgroundMs: null });
  assert.deepEqual(appliedLeadPolicy({ [WINDOW_KEY]: 'abc', [BACKGROUND_KEY]: '' }),
    { window: null, mcpBackgroundMs: null });
});

// ---------------------------------------------------------------------------------------------
// expectedLeadPolicy: the same decision the spawn side makes, never logging.
// ---------------------------------------------------------------------------------------------
test('expectedLeadPolicy matches leadPolicyEnv for a lane via the mark', () => {
  const id = 'expected-mark';
  markProgramLaneSpawn(id, { ticketId: ARM_A_TICKET });
  const expected = expectedLeadPolicy(id, {});
  assert.deepEqual(expected, { window: 400000, mcpBackgroundMs: 600000, arm: 'A', ticketId: ARM_A_TICKET, source: 'mark' });
  const env = leadPolicyEnv({ isProgramLane: true, ticketId: ARM_A_TICKET }, {});
  assert.equal(expected.window, Number(env[WINDOW_KEY]));
  assert.equal(expected.mcpBackgroundMs, Number(env[BACKGROUND_KEY]));
});

test('expectedLeadPolicy matches leadPolicyEnv for a lane via the membership resolver, without logging', () => {
  const id = 'expected-membership';
  const original = console.log;
  const logged = [];
  console.log = (...args) => { logged.push(args.map(String).join(' ')); };
  let expected;
  try {
    setProgramLaneResolver((session) => (session === id ? { ticketId: ARM_A_TICKET } : null));
    expected = expectedLeadPolicy(id, {});
  } finally {
    console.log = original;
    setProgramLaneResolver(null);
  }
  assert.deepEqual(expected, { window: 400000, mcpBackgroundMs: 600000, arm: 'A', ticketId: ARM_A_TICKET, source: 'membership' });
  assert.deepEqual(logged, [], 'the expected-policy read is silent: it runs per session per sweep');
  const env = leadPolicyEnv({ isProgramLane: true, ticketId: ARM_A_TICKET }, {});
  assert.equal(expected.window, Number(env[WINDOW_KEY]));
  assert.equal(expected.mcpBackgroundMs, Number(env[BACKGROUND_KEY]));
});

test('expectedLeadPolicy matches leadPolicyEnv for a non-lane', () => {
  const expected = expectedLeadPolicy('expected-lead', {});
  assert.deepEqual(expected, { window: 400000, mcpBackgroundMs: 600000, arm: null, ticketId: null, source: 'lead' });
  const env = leadPolicyEnv({}, {});
  assert.equal(expected.window, Number(env[WINDOW_KEY]));
  assert.equal(expected.mcpBackgroundMs, Number(env[BACKGROUND_KEY]));
});

test('expectedLeadPolicy matches leadPolicyEnv with the lane-window flag off (\'0\')', () => {
  const id = 'expected-off';
  markProgramLaneSpawn(id, { ticketId: ARM_A_TICKET });
  process.env[LANE_FLAG] = '0';
  try {
    const expected = expectedLeadPolicy(id, process.env);
    assert.deepEqual(expected, { window: null, mcpBackgroundMs: 600000, arm: null, ticketId: ARM_A_TICKET, source: 'mark' });
    const env = leadPolicyEnv({ isProgramLane: true, ticketId: ARM_A_TICKET }, process.env);
    assert.equal(env[WINDOW_KEY], undefined, 'the flag contributes no key at all');
    assert.equal(expected.window, null);
    assert.equal(expected.mcpBackgroundMs, Number(env[BACKGROUND_KEY]));
  } finally {
    delete process.env[LANE_FLAG];
  }
});

// ---------------------------------------------------------------------------------------------
// The adoption reader — 'unknown' is the honest answer, and never a fabricated one.
// ---------------------------------------------------------------------------------------------
test('the adoption reader is unknown for pid 0 and for a pid that does not exist', async () => {
  const reports = [];
  const previous = S.errorSink;
  S.errorSink = { report: (...args) => reports.push(args) };
  try {
    assert.equal(await stateSync._readAppliedLeadPolicyFromProcess(0), 'unknown', 'pid 0 is never read');
    assert.equal(await stateSync._readAppliedLeadPolicyFromProcess('nope'), 'unknown', 'a non-numeric pid is never read');
    assert.equal(reports.length, 0, 'an unusable pid is not an error, so nothing is reported');
    assert.equal(await stateSync._readAppliedLeadPolicyFromProcess(2147483646), 'unknown',
      'a pid with no process is unknown, not null');
    assert.equal(reports.length, 1, 'and it is REPORTed, never silent');
    assert.equal(reports[0][0], 'lead-policy-applied-read');
    assert.equal(reports[0][2].pid, 2147483646);
    assert.ok(reports[0][1] instanceof Error, 'the sink gets the real error');
  } finally {
    if (previous === undefined) delete S.errorSink; else S.errorSink = previous;
  }
});

test('the adoption reader reads a REAL Linux environment block through /proc', { skip: process.platform !== 'linux' }, async () => {
  const reports = [];
  const previous = S.errorSink;
  S.errorSink = { report: (...args) => reports.push(args) };
  let parsed;
  try {
    // This test process's own /proc/<pid>/environ: the I/O half of the reader (the read, the '\0'
    // split, the key filter) runs for real, against an environment the test can also see, so a wrong
    // path/separator reads as the wrong answer instead of passing. This file never touches a
    // CLAUDE_CODE_* variable, so the exec-time block and process.env agree.
    parsed = await stateSync._readAppliedLeadPolicyFromProcess(process.pid);
  } finally {
    if (previous === undefined) delete S.errorSink; else S.errorSink = previous;
  }
  const expectNumber = (raw) => {
    if (raw === undefined || raw === null || raw === '') return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  };
  assert.deepEqual(parsed, {
    window: expectNumber(process.env[WINDOW_KEY]),
    mcpBackgroundMs: expectNumber(process.env[BACKGROUND_KEY]),
  }, 'the reader returns exactly the policy this process was exec\'d with');
  assert.equal(reports.length, 0);
});

// A source pin: the spawn site and the adoption site both reach the same recorder, and the file
// names stay the ones the census and this work expect (27-state-sync.js | 53-restore-task.js).
test('sites: the spawn site and the adoption site both record, one call each', () => {
  const spawnSource = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-create', 'provider-process', 'parts', '02-create-provider.js'), 'utf8');
  assert.equal(spawnSource.split('recordLeadPolicyApplied').length - 1, 1);
  assert.match(spawnSource, /createAgentType === 'claude' && msg\.agentRole !== 'worker'/);
  const adoptSource = fs.readFileSync(path.join(__dirname, '..', 'server', 'parts', '53-restore-task.js'), 'utf8');
  assert.equal(adoptSource.split('_readAppliedLeadPolicyFromProcess').length - 1, 1);
  assert.match(adoptSource, /rememberAppliedPolicy\(/, 'the adoption result reaches the same bounded index');
  assert.equal(adoptSource.split("'lead-policy-applied'").length - 1, 1);
  const stateSource = fs.readFileSync(path.join(__dirname, '..', 'server', 'parts', '27-state-sync.js'), 'utf8');
  assert.match(stateSource, /exports\._readAppliedLeadPolicyFromProcess = _readAppliedLeadPolicyFromProcess;/);
});

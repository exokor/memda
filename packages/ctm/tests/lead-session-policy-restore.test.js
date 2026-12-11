'use strict';

// A relaunched program LANE keeps its lane compaction window.
//
// The bug: lane-ness came ONLY from the in-process mark Map (`markProgramLaneSpawn`), which a CTM
// restart, a restore, a revival or a resume empties — so a relaunched program LANE got the lead window
// instead of its own arm window. The fallback reads the program membership the tree already caches,
// injected as `setProgramLaneResolver`.
//
// Covered here: the fallback's window per arm, a throwing resolver, the mark Map
// winning over the resolver, the single spawn-path require and the resolver-wiring
// helper 03-register.js installs.
//
// The A/B split is retired by
// default, so the flag that arms it (`CTM_PROGRAM_LANE_COMPACT_WINDOW_B`) is SET in before() and
// restored in after() — the assertions about an arm below are the experiment running, and the case
// at the bottom is the same membership read with the split retired.
//
// The marker and the resolver are module-global and shared with every other test file in the process, so
// every session id here is unique to this file, the resolver is installed per test and cleared in after()
// (The process env is never touched at module top level either — the flags are cleared in before()
// and restored in after()).
//
// Tier: unit. Pure module + three source reads — no port, no process, no DB.

// @test-inputs: ../lib/lead-session-policy.js ../lib/api/programs/parts/03-register.js

const test = require('node:test');
const { before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const {
  leadSpawnEnv, markProgramLaneSpawn, laneTicketFor, setProgramLaneResolver,
  laneResolverFromProgramField, LANE_COMPACT_WINDOW_B_DEFAULT,
} = require('../lib/lead-session-policy');

const LANE_FLAG = 'CTM_PROGRAM_LANE_COMPACT_WINDOW';
const LANE_B_FLAG = 'CTM_PROGRAM_LANE_COMPACT_WINDOW_B';
const LEAD_FLAG = 'CTM_LEAD_COMPACT_WINDOW';
const MCP_FLAG = 'CTM_LEAD_MCP_AUTO_BACKGROUND_MS';
const MANAGED_FLAGS = [LANE_FLAG, LANE_B_FLAG, LEAD_FLAG, MCP_FLAG];

const REGISTER_SOURCE = path.join(__dirname, '..', 'lib', 'api', 'programs', 'parts', '03-register.js');
const SPAWN_SOURCE = path.join(__dirname, '..', 'lib', 'session-create', 'provider-process', 'parts', '02-create-provider.js');

// The arm rule, written out here as the rule itself — sha256(ticket id)'s LAST hex digit
// parity, even = A (`laneArm`'s own rule and bin/claude-burn-census.js's). The two tickets below are
// picked BY this rule in the assertions, so a fixture that stopped covering both arms fails rather than
// silently weakening the file.
const ARM_A_TICKET = 'arm-a-0';
const ARM_B_TICKET = 't-beta';

function armRule(ticketId) {
  const hash = crypto.createHash('sha256').update(String(ticketId)).digest('hex');
  return (parseInt(hash.slice(-1), 16) % 2 === 0) ? 'A' : 'B';
}

let savedFlags;
before(() => {
  savedFlags = MANAGED_FLAGS.map((name) => [name, process.env[name]]);
  for (const name of MANAGED_FLAGS) delete process.env[name];
  // The default retires the split, so this file arms it again — restored in after() (never module top level).
  process.env[LANE_B_FLAG] = String(LANE_COMPACT_WINDOW_B_DEFAULT);
});
after(() => {
  setProgramLaneResolver(null);
  for (const [name, value] of savedFlags) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

/**
 * The spawn call under test: a Claude LEAD with no env of its own. It resolves against process.env —
 * which before() arms with the experiment flag — unless the caller passes its own env, which is
 * how the case below gets the shipped (unset) configuration.
 */
function laneEnv(sessionId, env) {
  return leadSpawnEnv({}, { agentRole: 'lead', agentType: 'claude', sessionId }, env);
}

test('fixtures: both arms are covered by this file\'s own copy of the rule', () => {
  assert.equal(armRule(ARM_A_TICKET), 'A', `${ARM_A_TICKET} must be an arm-A ticket`);
  assert.equal(armRule(ARM_B_TICKET), 'B', `${ARM_B_TICKET} must be an arm-B ticket`);
});

// The marker is empty (the restart/restore case) and the membership resolver answers. The lane
// must get its own arm window, not the 400000 lead window.
test('an unmarked lane takes its arm window from the membership resolver', () => {
  try {
    setProgramLaneResolver((id) => {
      if (id === 'restore-b') return { ticketId: ARM_B_TICKET };
      if (id === 'restore-a') return { ticketId: ARM_A_TICKET };
      return null;
    });
    assert.equal(laneEnv('restore-b').CLAUDE_CODE_AUTO_COMPACT_WINDOW, '250000', 'arm B -> 250000');
    assert.equal(laneEnv('restore-a').CLAUDE_CODE_AUTO_COMPACT_WINDOW, '400000', 'arm A -> 400000');
    assert.equal(laneEnv('restore-none').CLAUDE_CODE_AUTO_COMPACT_WINDOW, '400000',
      'a non-member stays on the lead window');
    assert.deepEqual(laneTicketFor('restore-b'), { ticketId: ARM_B_TICKET, source: 'membership' });
    assert.equal(laneTicketFor('restore-none'), null);
  } finally {
    setProgramLaneResolver(null);
  }
});

// The fallback must not disturb the MCP auto-background key the same policy carries.
test('the membership fallback still carries the auto-background key', () => {
  try {
    setProgramLaneResolver(() => ({ ticketId: ARM_B_TICKET }));
    const env = laneEnv('restore-mcp');
    assert.equal(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '250000');
    assert.equal(env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS, '600000');
  } finally {
    setProgramLaneResolver(null);
  }
});

// A broken resolver is REPORTED once and degrades to the lead window — a spawn never throws.
test('a throwing resolver degrades to 400000, reports once, and never throws', () => {
  const original = console.error;
  const calls = [];
  console.error = (...args) => { calls.push(args.map(String).join(' ')); };
  let env;
  try {
    setProgramLaneResolver(() => { throw new Error('membership read blew up'); });
    env = laneEnv('restore-boom');
  } finally {
    console.error = original;
    setProgramLaneResolver(null);
  }
  assert.equal(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '400000', 'a broken resolver falls back to the lead window');
  assert.equal(env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS, '600000');
  assert.equal(calls.length, 1, 'exactly one report for the one spawn resolved');
  assert.match(calls[0], /^\[lead-policy\] lane resolver failed /);
  assert.match(calls[0], /membership read blew up/);
});

test('laneTicketFor reports null for a throwing resolver too', () => {
  const original = console.error;
  console.error = () => {};
  try {
    setProgramLaneResolver(() => { throw new Error('still broken'); });
    assert.equal(laneTicketFor('restore-boom-2'), null);
  } finally {
    console.error = original;
    setProgramLaneResolver(null);
  }
});

// A lane launched in THIS process wins on the mark Map, and the resolver is not consulted at all.
test('the mark Map wins over the resolver and is never bypassed', () => {
  let resolverCalls = 0;
  try {
    setProgramLaneResolver(() => { resolverCalls += 1; return { ticketId: ARM_B_TICKET }; });
    markProgramLaneSpawn('restore-marked', { ticketId: ARM_A_TICKET });
    assert.deepEqual(laneTicketFor('restore-marked'), { ticketId: ARM_A_TICKET, source: 'mark' });
    assert.equal(laneEnv('restore-marked').CLAUDE_CODE_AUTO_COMPACT_WINDOW, '400000');
    assert.equal(resolverCalls, 0, 'a marked session never reaches the resolver');
  } finally {
    setProgramLaneResolver(null);
  }
});

// The spawn site reaches the policy twice — `leadSpawnEnv` once (the env)
// and `recordLeadPolicyApplied` once (the `lead-policy-applied` row); nothing else in the file.
test('the create-provider spawn site names the policy exactly twice, one call each', () => {
  const source = fs.readFileSync(SPAWN_SOURCE, 'utf8');
  const hits = source.split('lead-session-policy').length - 1;
  assert.equal(hits, 2, 'the spawn site must reach the policy only through leadSpawnEnv + recordLeadPolicyApplied');
  assert.equal(source.split('leadSpawnEnv').length - 1, 1, 'exactly one leadSpawnEnv call');
  assert.equal(source.split('recordLeadPolicyApplied').length - 1, 1, 'exactly one recordLeadPolicyApplied call');
  assert.match(source, /require\(['"][^'"]*lead-session-policy['"]\)\.leadSpawnEnv\(/);
});

// The wiring logic, with a fake programFieldFor — only a TL lane with a ticket is a lane.
test('laneResolverFromProgramField maps the field to a lane ticket', () => {
  const seen = [];
  const resolver = laneResolverFromProgramField((sessionId, deps) => {
    seen.push([sessionId, deps]);
    if (sessionId === 'tl') return { id: 'p1', label: 'P', role: 'tl', ticketId: 'tk-num', lane: 'lane-one' };
    if (sessionId === 'em') return { id: 'p1', label: 'P', role: 'em', ticketId: 'tk-num', lane: null };
    if (sessionId === 'tl-bare') return { id: 'p1', label: 'P', role: 'tl', ticketId: '', lane: null };
    return null;
  }, { dbModule: 'DB' });
  assert.deepEqual(resolver('tl'), { ticketId: 'tk-num' });
  assert.equal(resolver('em'), null, 'a program EM is not a lane');
  assert.equal(resolver('nobody'), null, 'a non-member is not a lane');
  assert.equal(resolver('tl-bare'), null, 'a TL row with no ticket id is not a lane');
  assert.deepEqual(seen[0], ['tl', { dbModule: 'DB' }], 'the read cache gets the caller\'s deps');
});

test('a non-function programFieldFor answers null instead of throwing', () => {
  const resolver = laneResolverFromProgramField(null, null);
  assert.equal(resolver('anything'), null);
});

// The installed resolver is the pure helper above, built from the shared read
// cache, and only a real dbModule installs one.
test('03-register.js installs the resolver from payload-program#programFieldFor', () => {
  const source = fs.readFileSync(REGISTER_SOURCE, 'utf8');
  assert.equal(source.split('setProgramLaneResolver(').length - 1, 1, 'exactly one install site');
  assert.match(source, /require\(['"][^'"]*lead-session-policy['"]\)/);
  assert.match(source, /\.laneResolverFromProgramField\(/);
  assert.match(source, /require\(['"][^'"]*program\/payload-program['"]\)\.programFieldFor/);
  assert.match(source, /if \(dbModule\) \{/);
});

// (end-to-end wiring): a REAL in-memory program store, the REAL programs configure(), and a
// session the marker has never seen — the exact live failure. The lane must come back on its arm
// window instead of the 400000 lead window.
test('configure() wires the membership fallback all the way to the spawn env', () => {
  const Database = require('better-sqlite3');
  const programsApi = require('../lib/api/programs');
  const db = new Database(':memory:');
  // program_lanes carries `ended_json`: the read reaches the lane's end
  // through the membership row's own ticket_id join, so the local membership SELECT reads
  // `l.ended_json`. Without the column the whole read throws, payload-program.js degrades to "nobody is
  // a member", and the resolver this test exists for answers null. NULL here = an OPEN lane, which is
  // what "this session is a program lane" means in this fixture.
  //
  // program_reports carries the lane's latest report state:
  // the read reaches it with a subselect on the membership row's own ticket_id
  // (`(SELECT r.state FROM program_reports r WHERE r.ticket_id = m.ticket_id ORDER BY r.id DESC LIMIT 1)`),
  // so the local membership SELECT names that table too. Missing it makes the whole read throw and
  // degrades to "nobody is a member", the identical failure mode `ended_json` above describes. No rows
  // here = the lane has no report, which is a lane that still counts as a member.
  db.exec(`
    CREATE TABLE programs (id TEXT PRIMARY KEY, title TEXT, em_ctm_session_id TEXT);
    CREATE TABLE program_members (ctm_session_id TEXT, program_id TEXT, role TEXT, ticket_id TEXT);
    CREATE TABLE program_lanes (ticket_id TEXT, slug TEXT, ended_json TEXT);
    CREATE TABLE program_reports (id INTEGER PRIMARY KEY, ticket_id TEXT, state TEXT);
    CREATE TABLE ctm_sessions (id TEXT, title TEXT);
    CREATE TABLE program_member_claims (ctm_session_id TEXT, program_id TEXT, ticket_id TEXT,
      lane_slug TEXT, label TEXT, state TEXT, home_instance_id TEXT);
    CREATE TABLE program_questions (ticket_id TEXT, state TEXT, blocking INTEGER);
  `);
  db.prepare('INSERT INTO programs (id, title, em_ctm_session_id) VALUES (?, ?, NULL)').run('p1', 'Prog');
  db.prepare('INSERT INTO program_members (ctm_session_id, program_id, role, ticket_id) VALUES (?, ?, ?, ?)')
    .run('e2e-restored-lane', 'p1', 'tl', ARM_B_TICKET);
  const dbModule = { dbFor: () => db, getSetting: (key, def) => def, setSetting: () => {} };
  try {
    programsApi.configure({ dbModule, listModelOptions: () => [] });
    assert.deepEqual(laneTicketFor('e2e-restored-lane'), { ticketId: ARM_B_TICKET, source: 'membership' });
    assert.equal(laneEnv('e2e-restored-lane').CLAUDE_CODE_AUTO_COMPACT_WINDOW, '250000',
      'a restored arm-B lane keeps its lane window');
    assert.equal(laneEnv('e2e-not-a-member').CLAUDE_CODE_AUTO_COMPACT_WINDOW, '400000',
      'a non-member is still an owner tab');
  } finally {
    setProgramLaneResolver(null);
    db.close();
  }
});

// With the split retired — the shipped default — a restored lane the membership
// resolver still identifies as an arm-B ticket gets arm A's 400000. The ticket id is still recovered
// (the lane is still a lane, on the lane window); it just no longer decides WHICH window.
test('a retired split gives a restored arm-B lane 400000, while the membership read is unchanged', () => {
  try {
    setProgramLaneResolver((id) => (id === 'restore-retired' ? { ticketId: ARM_B_TICKET } : null));
    assert.deepEqual(laneTicketFor('restore-retired'), { ticketId: ARM_B_TICKET, source: 'membership' });
    assert.equal(laneEnv('restore-retired', {}).CLAUDE_CODE_AUTO_COMPACT_WINDOW, '400000',
      'arm-B parity no longer buys 250000 once the flag is unset');
    assert.equal(laneEnv('restore-retired', {}).CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS, '600000');
    assert.equal(laneEnv('restore-retired', { [LANE_B_FLAG]: '250000' }).CLAUDE_CODE_AUTO_COMPACT_WINDOW, '250000',
      'setting the flag is the whole experiment switch');
  } finally {
    setProgramLaneResolver(null);
  }
});

// A reminder pin: the module still exports the historical marker API unchanged (other files call it).
test('the marker API is unchanged by the fallback', () => {
  const policy = require('../lib/lead-session-policy');
  for (const name of ['markProgramLaneSpawn', 'isProgramLaneSpawn', 'programLaneTicket', 'leadSpawnEnv',
    'setProgramLaneResolver', 'laneTicketFor', 'laneResolverFromProgramField']) {
    assert.equal(typeof policy[name], 'function', `${name} must be exported`);
  }
});

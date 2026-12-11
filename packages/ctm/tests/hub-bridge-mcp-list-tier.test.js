'use strict';

// `mcp.list` is a `read` op, so listing a door server raises NO owner ask.
//
//   machine trust `always`, no grant, 32 sessions × 3 `mcp.list {server:'chrome-devtools'}`
//          decisions through the REAL `access.decide()` + the op's own tier -> allowed via trust,
//          `listPending()` stays empty, and every answer (a stub executor whose `listTools` runs the
//          real `policy.listFor`) contains `list_pages` alone.
//   after ONE session-scoped browser grant, that session's list widens to the observe tier
//          every other session still sees `list_pages` alone.
//   `mcp.call` without a grant is untouched: still `hub_grant_required`, tier `browser` (and
//          its pending row is exactly what the toolbar shows).
//
// Everything is driven directly — a temp data dir, an injected clock, a stub executor — so there is
// no port, no server and no Chrome. The tier under test is read off the REAL op the lane registers
// (`createMcpListOp(...).tier`), never spelled in the test, so a re-pin of the op is what fails here.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const access = require('../lib/hub-bridge-access');
const hubBridge = require('../lib/hub-bridge');
const hubBridgeOps = require('../lib/hub-bridge-ops');
const policy = require('../lib/chrome-door/policy');

const MACHINE = 'box-instance-list';
const MACHINE_NAME = 'Box A';
const SERVER = 'chrome-devtools';

// 32 polling sessions, each polled three times.
const SESSION_COUNT = 32;
const POLLS = 3;

// The door server's raw tool table — built from the policy's OWN frozen tiers (one name per tier
// beyond the observe set), so the real `policy.listFor` filter is exercised over a table that really
// does contain an observe, an act and a developer tool to widen to.
function tool(name) {
  return { name, description: name, inputSchema: { type: 'object', properties: {} } };
}
const ACT_TOOL = policy.TOOL_TIERS.act[0];
const DEVELOPER_TOOL = policy.TOOL_TIERS.developer[0];
const RAW_TOOLS = Object.freeze([...policy.TOOL_TIERS.observe, ACT_TOOL, DEVELOPER_TOOL].map(tool));

// The observe tier is "everything a no-grant list lacks but an observe grant adds" — derived from the
// policy's own frozen table, never hand-copied, so a table edit cannot silently make this vacuous.
const OBSERVE_EXTRA = policy.TOOL_TIERS.observe.filter((name) => name !== 'list_pages');

let tmpRoot = '';
let clock = 1_000_000;
let uuidSeq = 0;
const broadcasts = [];

/** The executor seam the op takes (`deps.chromeExecutor`), whose list is the REAL `policy.listFor`. */
function stubExecutor() {
  return {
    listTools: async ({ machineId, callerSessionId }) => ({
      ok: true,
      tools: policy.listFor(RAW_TOOLS, access.browserGrantFor(machineId, callerSessionId)),
    }),
  };
}

function makeDeps(overrides = {}) {
  return {
    dataDir: tmpRoot,
    now: () => clock,
    randomUUID: () => `pending-${++uuidSeq}`,
    broadcast: (frame) => broadcasts.push(frame),
    ...overrides,
  };
}

/** Machine trust `always` — a READ/EXEC trust that no longer covers `browser`. */
function writeTrustAlways() {
  fs.writeFileSync(access.trustPath(), JSON.stringify({ v: 1, default: 'ask', machines: { [MACHINE]: 'always' } }));
}

const sessionId = (n) => `caller-session-${n}`;

/** One `mcp.list` decision + run, exactly as the lane composes them: `decide()` on the op's tier, then run. */
async function listOnce(op, session) {
  const decision = access.decide({
    machineId: MACHINE,
    machineName: MACHINE_NAME,
    callerSessionId: session,
    tier: op.tier,
    op: 'mcp.list',
    args: { server: SERVER },
  });
  if (decision.allow !== true) return { decision };
  const result = await op.run({ server: SERVER }, { machineInstanceId: MACHINE, callerSessionId: session });
  return { decision, result };
}

test.before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-mcp-list-tier-'));
});

test.after(() => {
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test.beforeEach(() => {
  fs.rmSync(path.join(tmpRoot, access.TRUST_FILE), { force: true });
  fs.rmSync(path.join(tmpRoot, access.AUDIT_FILE), { force: true });
  broadcasts.length = 0;
  uuidSeq = 0;
  clock = 1_000_000;
  access._resetForTests();
  access.configure(makeDeps());
  writeTrustAlways();
});

test('32 sessions × 3 mcp.list polls under trust `always` raise no ask and see only list_pages', async () => {
  const op = hubBridgeOps.createMcpListOp({ chromeExecutor: stubExecutor() });
  // The whole point: the op the lane registers is `read`, so trust `always` answers it.
  assert.equal(op.tier, 'read', 'mcp.list is a read op');

  for (let session = 1; session <= SESSION_COUNT; session += 1) {
    for (let poll = 0; poll < POLLS; poll += 1) {
      const { decision, result } = await listOnce(op, sessionId(session));
      assert.deepEqual(decision, { allow: true, via: 'trust' }, `session ${session} poll ${poll} must be allowed by trust`);
      assert.equal(result.server, SERVER);
      assert.deepEqual(
        result.tools.map((tool) => tool.name),
        ['list_pages'],
        `session ${session} poll ${poll}: no grant means list_pages alone`,
      );
    }
  }

  assert.deepEqual(access.listPending(), [], 'polling a tool list must raise ZERO owner asks');
  assert.deepEqual(broadcasts, [], 'and therefore broadcast nothing');
});

test('a session-scoped browser grant widens only that session\'s list to the observe tier', async () => {
  const op = hubBridgeOps.createMcpListOp({ chromeExecutor: stubExecutor() });
  const granted = sessionId(1);
  const other = sessionId(2);

  // Narrow: before the grant, both sessions see list_pages alone.
  assert.deepEqual((await listOnce(op, granted)).result.tools.map((t) => t.name), ['list_pages']);

  await access.grantGrants({
    machineId: MACHINE,
    callerSessionId: granted,
    tier: 'browser',
    ttlSec: 600,
    mode: 'observe',
    origins: ['https://example.com'],
  });

  const widened = (await listOnce(op, granted)).result.tools.map((t) => t.name);
  assert.deepEqual(widened, ['list_pages', ...OBSERVE_EXTRA], 'the granted session sees the observe tier');
  assert.ok(widened.length > 1, 'the observe tier is wider than the no-grant list');
  assert.ok(!widened.includes(ACT_TOOL), 'an observe grant never lists an act tool');
  assert.ok(!widened.includes(DEVELOPER_TOOL), 'nor a developer tool');

  assert.deepEqual(
    (await listOnce(op, other)).result.tools.map((t) => t.name),
    ['list_pages'],
    'a grant is per-session — nobody else\'s list moves',
  );
  assert.deepEqual(access.listPending(), [], 'the grant answered no ask and left none behind');
});

test('mcp.call without a grant is unchanged — hub_grant_required, tier browser', async () => {
  const callOp = hubBridgeOps.createMcpCallOp({});
  assert.equal(callOp.tier, 'browser', 'invocation stays browser-tier');

  const decision = access.decide({
    machineId: MACHINE,
    machineName: MACHINE_NAME,
    callerSessionId: sessionId(7),
    tier: callOp.tier,
    op: 'mcp.call',
    args: { server: SERVER, tool: 'take_snapshot' },
  });
  assert.equal(decision.allow, false, 'trust `always` does not cover browser');
  assert.equal(decision.code, 'hub_grant_required');
  assert.equal(decision.tier, 'browser');
  const pending = access.listPending();
  assert.equal(pending.length, 1, 'the ask the owner approves is exactly one row');
  assert.equal(pending[0].tier, 'browser');
  assert.equal(String(pending[0].callerSessionId), sessionId(7));
});

// =============================================================================================
// The flood Meta: the SAME claim, but driven through the REAL DISPATCHER
// (lib/hub-bridge.js#handleRequest) — the identityOnly exemption lives there, not in the op, so
// nothing above this line proves the ask is gone. Trust is `ask` (no trust file at all), which is
// the configuration this suite exercises.
// =============================================================================================

/** The trust file is ABSENT, so `trustFor(MACHINE)` reads the sanitized default `'ask'`. */
function useTrustAsk() {
  fs.rmSync(path.join(tmpRoot, access.TRUST_FILE), { force: true });
}

/** The dispatcher's deps: the REAL access store, and a resolver binding caller-session-N to MACHINE. */
function bridgeDeps(overrides = {}) {
  return {
    selfIdentity: () => ({ instanceId: 'hub-instance-1', displayName: 'Hub Laptop' }),
    getMirrorSessionMachine: (id) => (String(id).startsWith('caller-session-') ? { machineInstanceId: MACHINE, machineName: MACHINE_NAME } : null),
    now: () => clock,
    randomUUID: () => `pending-${++uuidSeq}`,
    decide: (request) => access.decide(request),
    audit: (entry) => access.audit(entry),
    ...overrides,
  };
}

const CONTROL_LINK = () => ({ machineInstanceId: MACHINE, machineName: MACHINE_NAME, kind: 'control' });

function requestFrame(overrides = {}) {
  return {
    type: 'hub-bridge-request',
    v: 1,
    rid: `rid-${++uuidSeq}`,
    callerSessionId: sessionId(1),
    op: 'mcp.list',
    args: { server: SERVER },
    deadlineMs: 30000,
    ...overrides,
  };
}

/** Drive one request through the dispatcher; return its single reply frame. */
async function dispatch(frame, link = CONTROL_LINK()) {
  const frames = [];
  await hubBridge.handleRequest(link, frame, (reply) => frames.push(reply));
  assert.equal(frames.length, 1, 'exactly one response per rid');
  return frames[0];
}

test.beforeEach(() => {
  hubBridge._resetForTests();
  // The op the lane registers, with the stub executor whose list is the REAL `policy.listFor`.
  hubBridge.registerOp('mcp.list', hubBridgeOps.createMcpListOp({ chromeExecutor: stubExecutor(), now: () => clock }));
});

test.after(() => {
  hubBridge._resetForTests();
});

test('a chrome mcp.list from an `ask`-trusted member is answered, and raises NO ask', async () => {
  useTrustAsk();
  hubBridge.configure(bridgeDeps());

  const reply = await dispatch(requestFrame());
  assert.equal(reply.ok, true, 'the identity-only gate answers the call');
  assert.equal(reply.result.server, SERVER);
  assert.deepEqual(access.listPending(), [], 'the whole row class is gone — zero pending rows');
  assert.deepEqual(broadcasts, [], 'and nothing was broadcast to the toolbar');
});

test('the same call from a session the link\'s machine does not own is still refused', async () => {
  useTrustAsk();
  hubBridge.configure(bridgeDeps());

  const reply = await dispatch(requestFrame({ callerSessionId: 'somebody-elses-session' }));
  assert.equal(reply.ok, false);
  assert.equal(reply.error.code, 'caller_session_not_on_machine', 'the identity check still runs');
  assert.deepEqual(access.listPending(), [], 'and a refused identity parks no ask either');
});

test('mcp.list for ANOTHER server still asks; the chrome list stays grant-filtered', async () => {
  useTrustAsk();
  hubBridge.configure(bridgeDeps());

  const other = await dispatch(requestFrame({ args: { server: 'filesystem' } }));
  assert.equal(other.ok, false, 'any other MCP server keeps the gate');
  assert.equal(other.error.code, 'hub_grant_required');
  assert.equal(other.error.tier, 'read', 'the tier the ask names is the op\'s own');
  assert.ok(other.error.pendingId, 'the refusal names the ask the owner can answer');
  const rows = access.listPending();
  assert.equal(rows.length, 1, 'exactly one ask — for the non-chrome server');
  assert.equal(rows[0].op, 'mcp.list');
  assert.equal(rows[0].tier, 'read');

  // the ungranted chrome list the door answered is `list_pages` alone (executor filter intact).
  const chrome = await dispatch(requestFrame({ rid: 'rid-chrome', args: { server: SERVER } }));
  assert.equal(chrome.ok, true);
  assert.deepEqual(chrome.result.tools.map((tool) => tool.name), ['list_pages'], 'no grant means list_pages alone');
});

test('Meta: 30 sessions × chrome mcp.list every 30 s for 10 simulated minutes → 0 pending rows', async (t) => {
  useTrustAsk();
  hubBridge.configure(bridgeDeps());
  // The store reads its clock through the injected `now`; the mock timers pin the process clock to
  // the same simulated timeline, so any real timer the lane armed would also be simulated here.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: clock });
  const TICKS = 20;              // 20 × 30 s = 10 minutes
  const TICK_MS = 30_000;
  for (let tick = 0; tick < TICKS; tick += 1) {
    t.mock.timers.tick(TICK_MS);
    clock = Date.now();
    for (let session = 1; session <= 30; session += 1) {
      const reply = await dispatch(requestFrame({ callerSessionId: sessionId(session), rid: `rid-${tick}-${session}` }));
      assert.equal(reply.ok, true, `tick ${tick} session ${session} must be answered`);
    }
    assert.deepEqual(access.listPending(), [], `tick ${tick}: the poll raises zero owner asks`);
    assert.deepEqual(broadcasts, [], `tick ${tick}: and broadcasts nothing`);
  }
  assert.equal(clock, 1_000_000 + TICKS * TICK_MS, 'the whole run really covered the 10 simulated minutes');
});

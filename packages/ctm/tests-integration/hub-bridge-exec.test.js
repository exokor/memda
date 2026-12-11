'use strict';

// The EXEC op —
// the one hub-bridge op that spawns a real process, so it lives in the integration tier
// (tools/tier-placement-lint.js: a `tests/` file that spawns is mis-tiered).
//
//  after a grant, `exec` runs ON THIS HOST: `hostname` returns `os.hostname()`, and the audit
//  line carries the sha256 argsDigest — never the raw command.
//  a command that outlives its deadline (`sleep 200` with `timeout_ms: 1000`) comes back
//          `timed_out: true`, and its whole PROCESS GROUP is gone afterwards (`process.kill(-pid, 0)`
//  -> ESRCH), not just the shell wrapper.
//
// Nothing here is stubbed except the clock and the data dir: the real op, the real dispatcher, the
// real access decider and a real child process.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { hangGuardMsFor, waitFor } = require('../../../tools/wait-for');
const EventEmitter = require('node:events');
const access = require('../lib/hub-bridge-access');
const hubBridge = require('../lib/hub-bridge');
const hubBridgeOps = require('../lib/hub-bridge-ops');
const hubBridgeApi = require('../lib/api/hub-bridge');
const box = require('../lib/hub-bridge-box');
const { authorize, getHttpAuthRule } = require('../lib/auth-rules');

const MACHINE = 'box-instance-exec';
// A test-side wait deadline is a HANG GUARD, never a verdict — it sits just under the file's
// own tier budget so a genuinely hung wait fails with a named label before the runner kills the file.
const HANG_GUARD_MS = hangGuardMsFor(__filename);
const MACHINE_NAME = 'Box A';
const CALLER = 'caller-session-exec';

let tmpRoot = '';

function linkFor() {
  return { machineInstanceId: MACHINE, machineName: MACHINE_NAME, kind: 'control' };
}

/** Drive one request through the real dispatcher and return the single response frame it wrote. */
async function sendRequest(args, overrides = {}) {
  const frames = [];
  await hubBridge.handleRequest(linkFor(), {
    type: 'hub-bridge-request',
    v: 1,
    rid: `rid-${Math.random().toString(16).slice(2)}`,
    callerSessionId: CALLER,
    op: 'exec',
    args,
    ...overrides,
  }, (frame) => frames.push(frame));
  assert.equal(frames.length, 1, 'exactly one response per rid');
  return frames[0];
}

/** The audit file's parsed lines, oldest first. */
async function auditLines() {
  await access.flushAudit();
  const file = path.join(tmpRoot, access.AUDIT_FILE);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

/** True once the process GROUP `pid` no longer exists (the leader alone being reaped is not enough). */
function groupIsGone(pid) {
  try {
    process.kill(-pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hub-bridge-exec-'));
});

after(async () => {
  // The box lane's link-events appends are fire-and-forget and `status()` awaits that chain —
  // flush it while the temp dir still exists, or the last queued append logs an ENOENT afterwards.
  await box.status();
  box._resetForTests();
  access._resetForTests();
  hubBridge._resetForTests();
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(path.join(tmpRoot, access.TRUST_FILE), { force: true });
  fs.rmSync(path.join(tmpRoot, access.AUDIT_FILE), { force: true });
  access._resetForTests();
  access.configure({ dataDir: tmpRoot, now: () => Date.now() });
  hubBridge._resetForTests();
  hubBridge.configure({
    selfIdentity: () => ({ instanceId: 'hub-instance-exec', displayName: 'Hub One' }),
    getMirrorSessionMachine: (id) => (id === CALLER ? { machineInstanceId: MACHINE, machineName: MACHINE_NAME } : null),
    now: () => Date.now(),
    decide: (request) => access.decide(request),
    audit: (entry) => access.audit(entry),
  });
  hubBridgeOps.registerHostOps(hubBridge, {});
});

test('a REFUSED exec never spawns, and names the tier the user must approve', async () => {
  const sent = await sendRequest({ command: 'hostname' });
  assert.equal(sent.ok, false);
  assert.equal(sent.error.code, 'hub_grant_required');
  assert.equal(sent.error.tier, 'exec');
  assert.ok(sent.error.pendingId, 'the refusal names the pending row the toolbar shows');
  // A refusal is not an EXECUTION — no
  // op ran — but it IS now audited, once, as a `kind:'refusal'` row. The execution rules
  // are unchanged: only an executed op carries a digest/via/ok row.
  const rows = await auditLines();
  assert.equal(rows.length, 1, 'the refusal is audited exactly once');
  assert.equal(rows[0].kind, 'refusal');
  assert.equal(rows[0].code, 'hub_grant_required');
  assert.equal(rows[0].tier, 'exec');
  assert.equal(rows[0].machineId, MACHINE);
  assert.equal(rows[0].callerSessionId, CALLER);
});

test('after a grant, exec runs on THIS host and the audit carries a digest, never the raw command', async () => {
  await access.grantGrants({ machineId: MACHINE, callerSessionId: CALLER, tier: 'exec', ttlSec: 3600 });

  const sent = await sendRequest({ command: 'hostname' });
  assert.equal(sent.ok, true, `exec failed: ${JSON.stringify(sent)}`);
  assert.equal(sent.result.stdout.trim(), os.hostname(), 'the command really ran on the hub host');
  assert.equal(sent.result.exit_code, 0);
  assert.equal(sent.result.timed_out, false);
  assert.equal(sent.result.truncated, false);

  const rows = await auditLines();
  assert.equal(rows.length, 1, 'exactly one execution, one audit line');
  const row = rows[0];
  assert.equal(row.machineId, MACHINE);
  assert.equal(row.callerSessionId, CALLER);
  assert.equal(row.op, 'exec');
  assert.equal(row.tier, 'exec');
  assert.equal(row.via, 'grant');
  assert.equal(row.ok, true);
  assert.equal(
    row.argsDigest,
    crypto.createHash('sha256').update(JSON.stringify({ command: 'hostname' }), 'utf8').digest('hex'),
  );
  const raw = fs.readFileSync(path.join(tmpRoot, access.AUDIT_FILE), 'utf8');
  assert.equal(raw.includes('"command"'), false, 'the raw args never reach the audit file');
});

test('a command that outlives its deadline is timed out and its whole process group is gone', async () => {
  // A spawn wrapper is the only way to learn the child's pid — the op deliberately does not return it.
  const pids = [];
  const spawning = { spawn: (...args) => { const child = childProcess.spawn(...args); pids.push(child.pid); return child; } };
  const op = hubBridgeOps.createExecOp(spawning);

  const result = await op.run({ command: 'sleep 200', timeout_ms: 1000 });
  assert.equal(result.timed_out, true, 'the deadline fired');
  assert.equal(result.signal, 'SIGTERM', 'the group got SIGTERM at the deadline');
  assert.equal(result.exit_code, null, 'a signalled child has no exit code');
  assert.ok(pids.length === 1 && pids[0] > 0, 'one real child was spawned');

  // The SHELL is not the only thing killed — `sleep` lives in the same group and dies with it.
  // The SIGKILL fallback lands 1 s after the SIGTERM, so poll rather than sample once.
  await waitFor(() => groupIsGone(pids[0]), { timeoutMs: HANG_GUARD_MS, intervalMs: 50, label: 'the exec process group is gone' });
  assert.equal(groupIsGone(pids[0]), true, `process group ${pids[0]} (the whole pipeline) is gone`);
});

test('the same deadline behaviour holds through the real lane, and the run is audited', async () => {
  await access.grantGrants({ machineId: MACHINE, callerSessionId: CALLER, tier: 'exec', ttlSec: 3600 });

  const sent = await sendRequest({ command: 'sleep 200', timeout_ms: 1000 });
  assert.equal(sent.ok, true, `exec failed: ${JSON.stringify(sent)}`);
  assert.equal(sent.result.timed_out, true);
  assert.equal(sent.result.signal, 'SIGTERM');

  const rows = await auditLines();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].op, 'exec');
  assert.equal(rows[0].ok, true, 'a timed-out run is still an executed run (it is audited)');
});

test('exec returns the exit code and both output streams', async () => {
  await access.grantGrants({ machineId: MACHINE, callerSessionId: CALLER, tier: 'exec', ttlSec: 3600 });

  const sent = await sendRequest({ command: 'printf hello; printf oops 1>&2; exit 3' });
  assert.equal(sent.ok, true, `exec failed: ${JSON.stringify(sent)}`);
  assert.equal(sent.result.exit_code, 3);
  assert.equal(sent.result.stdout, 'hello');
  assert.equal(sent.result.stderr, 'oops');
  assert.equal(sent.result.timed_out, false);
});

test('an executed exec row carries the redacted label and never the raw command', async () => {
  access.grantGrants({ machineId: MACHINE, callerSessionId: CALLER, tier: 'exec', ttlSec: 3600 });

  const sent = await sendRequest({ command: 'SENTINEL_TOKEN=1 /usr/bin/hostname -f' });
  assert.equal(sent.ok, true, `exec failed: ${JSON.stringify(sent)}`);
  await access.flushAudit();

  const raw = fs.readFileSync(path.join(tmpRoot, access.AUDIT_FILE), 'utf8');
  assert.equal(raw.includes('"label":"hostname"'), true, 'the first program token is the label');
  assert.equal(raw.includes('SENTINEL_TOKEN'), false, 'the raw command never reaches the audit file');
});

// ---------------------------------------------------------------------------------------------
// The clear route
// ---------------------------------------------------------------------------------------------
//
// The handler is driven directly (it is a pure `(req, res, url)` fn over the injected access
// singleton) rather than through a booted server: this file is the hub-bridge lane's real-exec test,
// and the HTTP gate itself is proved end to end in tests-integration/hub-bridge-two-instance.test.js
// (which asserts the same `admin` + step-up 'remote' + NO peerControl tuple for the sibling
// /grants and /trust rows through real authorised requests).

/** A minimal writeHead/end sink — exactly what lib/api/hub-bridge.js's `_send` fallback uses. */
function fakeRes() {
  return {
    statusCode: 0,
    writeHead(code) { this.statusCode = code; },
    end(text) { this.body = String(text || ''); },
  };
}

async function clearAuditRequest(query) {
  const res = fakeRes();
  await hubBridgeApi.handleClearAudit({}, res, new URL(`http://localhost/api/hub-bridge/audit${query ? `?${query}` : ''}`));
  return { status: res.statusCode, body: JSON.parse(res.body) };
}

test('DELETE /api/hub-bridge/audit clears one machine (200) and rejects a bad parameter set (400)', async () => {
  access.grantGrants({ machineId: MACHINE, callerSessionId: CALLER, tier: 'exec', ttlSec: 3600 });
  const sent = await sendRequest({ command: 'hostname' });
  assert.equal(sent.ok, true, `exec failed: ${JSON.stringify(sent)}`);
  await access.flushAudit();
  assert.equal((await auditLines()).length, 1, 'one audited execution to clear');

  const cleared = await clearAuditRequest(`machineId=${encodeURIComponent(MACHINE)}`);
  assert.equal(cleared.status, 200, JSON.stringify(cleared.body));
  assert.equal(cleared.body.ok, true);
  assert.equal(cleared.body.removed, 1);
  // Only the marker is left, and the read now reports that machine's clearedAt.
  const after = await auditLines();
  assert.equal(after.length, 1);
  assert.equal(after[0].op, 'audit.cleared');
  assert.equal((await access.auditSummary({ machineId: MACHINE })).clearedAt, after[0].at);

  for (const query of ['', `machineId=${encodeURIComponent(MACHINE)}&all=1`, 'all=0']) {
    const bad = await clearAuditRequest(query);
    assert.equal(bad.status, 400, `?${query} must be a 400: ${JSON.stringify(bad.body)}`);
    assert.equal(bad.body.ok, false);
    assert.equal(bad.body.error.code, 'machineId_or_all_required');
  }

  // ...and the 400s really are inert: the marker count did not move.
  assert.equal((await auditLines()).filter((row) => row.op === 'audit.cleared').length, 1);

  // `all=1` is the other accepted form.
  const all = await clearAuditRequest('all=1');
  assert.equal(all.status, 200, JSON.stringify(all.body));
  assert.equal(all.body.removed, 1, 'the marker itself is removed by an all-clear');
});

test('a peer-control principal is refused (403) on DELETE /api/hub-bridge/audit', () => {
  // The row is the same tuple as its GET sibling — and, critically, NO peerControl: the box's peer
  // bearer has no passkey ceremony to perform, so it can never erase the record of its own calls.
  const rule = getHttpAuthRule('DELETE', '/api/hub-bridge/audit');
  assert.ok(rule, 'the DELETE row must exist');
  assert.equal(rule.scope, 'admin');
  assert.equal(rule.stepUp, 'remote');
  assert.ok(!rule.peerControl, 'the peer bearer must not clear the audit');

  const peer = { authenticated: true, isLoopback: false, scopes: new Set(['sync', 'peer-control']) };
  const refused = authorize(peer, rule);
  assert.equal(refused.ok, false);
  assert.equal(refused.status, 403);
  assert.equal(refused.code, 'insufficient_scope');

  const loopback = { authenticated: true, isLoopback: true, scopes: new Set(['read', 'respond', 'create', 'admin', 'sync']), stepUpFresh: false };
  assert.equal(authorize(loopback, rule, { enforceStepUp: true }).ok, true, 'loopback is the user');
});

test('an I/O failure is a 500 audit_clear_failed, never a silent success', async () => {
  // The store's own rename-failure test lives in tests/hub-bridge-audit-store.test.js; here we prove
  // the ROUTE maps a rejection onto the documented 500 instead of a 200.
  hubBridgeApi.configure({
    access: {
      clearAudit: async () => { throw Object.assign(new Error('injected io failure'), { code: 'EIO' }); },
    },
  });
  try {
    const failed = await clearAuditRequest(`machineId=${encodeURIComponent(MACHINE)}`);
    assert.equal(failed.status, 500, JSON.stringify(failed.body));
    assert.equal(failed.body.ok, false);
    assert.equal(failed.body.error.code, 'audit_clear_failed');
    assert.match(failed.body.error.message, /injected io failure/);
  } finally {
    // Restore the module's own lazy `require('../hub-bridge-access')` default.
    hubBridgeApi.configure({ access: require('../lib/hub-bridge-access') });
  }
});

// ---------------------------------------------------------------------------------------------
// The RELAYED session read (box -> hub -> named sibling)
// ---------------------------------------------------------------------------------------------
//
// Moved here from tests-integration/hub-bridge-box.test.js (the file-size ratchet: that file had four
// lines of headroom). Same lane, same fake hub socket; only the fixture helpers these two cases need
// travelled with them.

/** The box lane's fake hub socket: records the frames the box sends and can emit 'close'. */
class FakeHubSocket extends EventEmitter {
  constructor() {
    super();
    this.sent = [];
    this.readyState = 1;
  }
  send(raw) { this.sent.push(JSON.parse(raw)); }
  close() { this.readyState = 3; this.emit('close'); }
}

const SELF = { instanceId: 'hub-self', displayName: 'This Hub' };
const BOX_A = { instanceId: 'box-1', displayName: 'Box A' };

/** The box lane's injected deps: a uuid sequence, this file's temp dir, and no real timers. */
function makeDeps(overrides = {}) {
  let uuidSeq = 0;
  return {
    setTimeoutFn: () => 0,
    clearTimeoutFn: () => {},
    randomUUID: () => `rid-${++uuidSeq}`,
    dataDir: tmpRoot,
    now: () => Date.now(),
    ...overrides,
  };
}

/** Let the async creator-hub lookup settle (a microtask, not a timer). */
function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

test('session.read on a named sibling is relayed through the hub as relay.session.read', async () => {
  box._resetForTests();
  const calls = [];
  box.configure(makeDeps({
    selfIdentity: () => SELF,
    // The MEASURED shape: the box's own registry lists the sibling as an enabled row...
    localMembers: () => [BOX_A],
    // ...and this machine holds a session, so the LOCAL-ORIGIN lane's proof would pass if it ran.
    localSession: (id) => (id === 's1' ? { id: 's1' } : null),
    runLocalOp: async (...args) => { calls.push(args); return { ok: true, result: { local: true } }; },
  }));
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub' });

  const args = { ref: 'abc' };
  const pending = box.call({ callerSessionId: 's1', op: 'session.read', args, machine: BOX_A.instanceId });
  await tick();
  assert.equal(ws.sent.length, 1, 'the frame went on the hub link');
  assert.equal(ws.sent[0].op, 'relay.session.read', 'carried as the relay op');
  assert.deepEqual(ws.sent[0].args, { target: BOX_A.instanceId, args }, 'with the target and the inner args');
  assert.equal(ws.sent[0].callerSessionId, 's1', 'the caller session rides the frame');
  assert.deepEqual(calls, [], 'the relay lane wins while a hub is connected — nothing ran locally');

  box.noteResponse({ rid: ws.sent[0].rid, ok: true, result: { session: { id: 'abc' }, messages: [] } });
  const answer = await pending;
  assert.equal(answer.ok, true);
  assert.equal(answer.result.session.id, 'abc');
  assert.equal(box.pendingCount(), 0, 'nothing is left pending');
  assert.ok(hubBridge.RELAYABLE_OPS.includes('session.read'), 'the append is what makes this frame a relay at all');
  // Flush the queued link-events append before the next case resets the chain (a dropped chain
  // would leave the write racing the temp dir's removal).
  await box.status();
});

test('the target\'s own named refusal rides back intact (session_not_found, never hub_unreachable)', async () => {
  box._resetForTests();
  box.configure(makeDeps({ selfIdentity: () => SELF, localMembers: () => [BOX_A], localSession: (id) => (id === 's1' ? { id: 's1' } : null) }));
  const ws = new FakeHubSocket();
  box.noteHello(ws, { hubInstanceId: 'hub-1', hubDisplayName: 'Hub' });

  const pending = box.call({ callerSessionId: 's1', op: 'session.read', args: { ref: 'nope' }, machine: BOX_A.instanceId });
  await tick();
  assert.equal(ws.sent[0].op, 'relay.session.read');
  box.noteResponse({ rid: ws.sent[0].rid, ok: false, error: { code: 'session_not_found', message: "no session nope on 'Box A'" } });
  const answer = await pending;
  assert.equal(answer.ok, false);
  assert.equal(answer.error.code, 'session_not_found', 'the target\'s code, not the lane\'s');
});

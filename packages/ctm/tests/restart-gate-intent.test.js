'use strict';
// The read-only restart gate gains
// an additive `intent` field -- the pending restart-when-idle intent, information for the banner and
// NEVER a blocker. These cases drive `createRestartGate` directly with fake seams (no server, no
// timers), then pin the writer call in server/parts/52-restart-guard.js as a source contract.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { describe } = test;
const { createRestartGate } = require('../lib/restart-gate');

/** A gate over fixed seams; only the ones a test needs. */
function makeGate(seams = {}) {
  return createRestartGate({
    guardSnapshot: () => ({ blockingCount: 0, blockers: [] }),
    backupInfo: () => null,
    memdaSkew: () => false,
    ...seams,
  });
}

const INTENT_ID = 'rint_0123456789abcdef';

/** A well-formed raw intent record, as lib/restart-intent.js#readIntent returns it. */
function rawIntent(overrides = {}) {
  return {
    v: 1,
    id: INTENT_ID,
    scope: 'all',
    state: 'waiting',
    created_at: '2026-12-05T12:00:00.000Z',
    deadline_at: '2026-12-05T14:00:00.000Z',
    updated_at: '2026-12-05T12:00:01.000Z',
    helper: { pid: 12345, start_token: 'tok' },
    verdict: null,
    requester: { source: 'ui', label: 'owner@example.com', clientId: 'c1', owner: true, owner_via: 'socket' },
    last_blockers: [{ id: 's1', label: 'security', why: 'approval_wait', why_text: 'waiting for your approval', since: '2026-12-05T11:00:00.000Z' }],
    ...overrides,
  };
}

describe('the gate serves the pending intent beside the blocks', () => {
  test('with no intent seam wired, the read carries intent:null', async () => {
    const value = await makeGate().read();
    assert.equal(value.intent, null, 'an unwired gate reports no intent');
  });

  test('an intent record passes through with ONLY the listed fields', async () => {
    const gate = makeGate({ intent: () => rawIntent() });
    const value = await gate.read();
    assert.ok(value.intent, 'the intent rides the read');
    assert.deepEqual(
      Object.keys(value.intent).sort(),
      ['created_at', 'deadline_at', 'id', 'last_blockers', 'requester', 'scope', 'state'],
      'exactly the banner fields -- v/updated_at/helper/verdict are dropped',
    );
    assert.equal(value.intent.id, INTENT_ID);
    assert.equal(value.intent.scope, 'all');
    assert.equal(value.intent.state, 'waiting');
    assert.equal(value.intent.created_at, '2026-12-05T12:00:00.000Z');
    assert.equal(value.intent.deadline_at, '2026-12-05T14:00:00.000Z');
    assert.deepEqual(value.intent.requester, { label: 'owner@example.com', owner: true }, 'the requester is reduced to label+owner');
  });

  test('last_blockers is capped at 10 entries', async () => {
    const blockers = Array.from({ length: 25 }, (_, i) => ({ id: `s${i}`, label: `l${i}` }));
    const gate = makeGate({ intent: () => rawIntent({ last_blockers: blockers }) });
    const value = await gate.read();
    assert.equal(value.intent.last_blockers.length, 10, 'the cap is exactly 10');
    assert.deepEqual(value.intent.last_blockers.map((b) => b.id), blockers.slice(0, 10).map((b) => b.id), 'the FIRST ten survive');
  });

  test('a THROWING intent seam reads as null, and the read still resolves', async () => {
    const gate = makeGate({ intent: () => { throw new Error('intent read blew up'); } });
    const value = await gate.read();
    assert.equal(value.intent, null, 'a throwing seam degrades to no intent');
    assert.equal(typeof value.checked_at, 'string', 'the read still resolves with its other facts');
    assert.ok(value.ctm && value.memda, 'the blocks are untouched by the failure');
  });

  test('a waiting intent adds NO blocker and never flips ctm.allowed', async () => {
    const gate = makeGate({ intent: () => rawIntent() });
    const value = await gate.read();
    assert.ok(value.intent, 'the intent rides the read');
    assert.deepEqual(value.ctm.blockers, [], 'the intent is not a blocker');
    assert.equal(value.ctm.allowed, true, 'a clear gate stays clear with a pending intent');
  });

  test('a waiting intent does not change a BLOCKED verdict either', async () => {
    const gate = makeGate({
      guardSnapshot: () => ({ blockingCount: 2, blockers: [{ id: 's1', label: 'a' }, { id: 's2', label: 'b' }] }),
      intent: () => rawIntent({ scope: 'ctm' }),
    });
    const value = await gate.read();
    assert.equal(value.ctm.allowed, 'confirm', 'only the session blocker decides the verdict');
    assert.equal(value.ctm.blockers.length, 1, 'the intent is not appended to the block list');
    assert.equal(value.ctm.blockers[0].code, 'active_sessions');
  });

  // Unlisted shapes the reviewer should see handled:
  test('an intent seam returning null is intent:null (not a crashed read)', async () => {
    const value = await makeGate({ intent: () => null }).read();
    assert.equal(value.intent, null);
  });

  test('a non-object intent seam value reads as null too', async () => {
    const value = await makeGate({ intent: () => 'not an intent' }).read();
    assert.equal(value.intent, null, 'only an object is an intent');
  });

  test('an intent with no requester reduces to {label:"", owner:false}', async () => {
    const value = await makeGate({ intent: () => ({ id: INTENT_ID, scope: 'ctm', state: 'waiting' }) }).read();
    assert.deepEqual(value.intent.requester, { label: '', owner: false });
    assert.deepEqual(value.intent.last_blockers, []);
  });

  test('read({ restartId }) keeps the intent (it rides the same evaluation)', async () => {
    const gate = makeGate({ intent: () => rawIntent({ scope: 'ctm' }) });
    const value = await gate.read({ restartId: 'restart-abc' });
    assert.ok(value.intent, 'the named-press read still carries the intent');
    assert.equal(value.intent.id, INTENT_ID);
  });
});

// The marker WRITE, pinned in source, mirroring the boot-clear contract in
// tests-integration/approval-hook-client-planned.test.js (which pins 60-run-boot.js the same way).
describe('the planned-restart marker is written once, on the accepted path only', () => {
  const SECTION = path.join(__dirname, '..', 'server', 'parts', '52-restart-guard.js');
  const src = fs.readFileSync(SECTION, 'utf8');

  test('writePlannedMarker appears exactly once, inside restartCtmInProcess', () => {
    assert.equal(src.split('writePlannedMarker(').length - 1, 1, 'exactly one writePlannedMarker call');
    const fnIdx = src.indexOf('function restartCtmInProcess(');
    assert.notEqual(fnIdx, -1, 'restartCtmInProcess is defined in this section');
    assert.ok(src.indexOf('writePlannedMarker(') > fnIdx, 'the write lives inside restartCtmInProcess');
  });

  test('the write follows every refusal return and precedes the first server-restarting notice', () => {
    const writeIdx = src.indexOf('writePlannedMarker(');
    const refusals = [
      ['backup', 'if (backupBlocks) {'],
      ['inhibitor', "if (inhibitorAdmission.behavior === 'refuse') {"],
      ['sessions', 'if (guard.blockingCount > 0 && !force) {'],
    ];
    for (const [name, token] of refusals) {
      const idx = src.indexOf(token);
      assert.notEqual(idx, -1, `the ${name} refusal is present`);
      assert.ok(writeIdx > idx, `the marker write must follow the ${name} refusal return`);
    }
    const fnIdx = src.indexOf('function restartCtmInProcess(');
    const notifyIdx = src.indexOf("'server-restarting'", fnIdx);
    assert.notEqual(notifyIdx, -1, 'the accepted path tells clients server-restarting');
    assert.ok(writeIdx < notifyIdx, 'the marker is written BEFORE clients get server-restarting');
  });

  test('the write names the port and the receipt restart id', () => {
    assert.match(
      src,
      /writePlannedMarker\(\{\s*port:\s*S\.PORT,\s*restartId:\s*restartReceipt\.restartId\s*\}\)/,
      'the marker carries the CTM port and this attempt\'s restart id',
    );
  });
});

// `intent` is a top-level field of the gate value, and BOTH read endpoints serialize the whole
// value, so it reaches their JSON without a second wiring site.
describe('the intent reaches the JSON both gate-serving endpoints write', () => {
  test('compute() folds intent into the one gate value', () => {
    const gateSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'restart-gate.js'), 'utf8');
    assert.match(gateSrc, /\n\s*intent: intentFact\(\),/, 'the read result carries the intent fact');
  });

  test('apiInstanceUpdateGate serializes the whole gate value', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'parts', '52-restart-guard.js'), 'utf8');
    assert.match(src, /restart_gate: restartGateValue,/, 'the update-gate body nests the whole value');
  });

  test('the services-status reader serializes the whole gate value', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'parts', '49-mcp-gateway.js'), 'utf8');
    assert.match(src, /restart_gate: await readRestartGate\(/, 'the status body nests the whole value');
  });
});

'use strict';
// Restart truth tests: (1) the gate's boot fact and read({restartId}),
// (2) the desktop banner's resolution cases, moved from tests/restart-banner-outcomes.test.js.
// (1) The read-only restart gate publishes THIS process's boot identity
// (`boot: { boot_id, pid, build, booted_at }`) and can be asked for ONE press's receipt by
// `restart_id`. Both are the facts the banner resolves a pending restart against; measured on the
// live lib, with no server and no timers.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { describe } = test;
const { createRestartGate, reduceReceipt } = require('../lib/restart-gate');

/** A gate over fixed seams; only the ones a test needs. */
function makeGate(seams = {}) {
  return createRestartGate({
    guardSnapshot: () => ({ blockingCount: 0, blockers: [] }),
    backupInfo: () => null,
    memdaSkew: () => false,
    ...seams,
  });
}

describe('the gate publishes this process\'s boot identity', () => {
  test('boot is present and stable across reads', async () => {
    const gate = makeGate({ bootBuild: () => 'ce341bc37' });
    const first = await gate.read();
    const second = await gate.read();
    assert.ok(first.boot && typeof first.boot === 'object', 'the gate carries a boot fact');
    assert.equal(typeof first.boot.boot_id, 'string');
    assert.ok(first.boot.boot_id.length > 0, 'boot_id is a non-empty id');
    assert.equal(first.boot.pid, process.pid, 'pid is this process');
    assert.equal(first.boot.build, 'ce341bc37', 'build comes from the bootBuild seam');
    assert.ok(Number.isFinite(Date.parse(first.boot.booted_at)), 'booted_at is an ISO instant');
    // A cached read and a second process-level fact agree: the identity is minted once per process.
    assert.equal(second.boot.boot_id, first.boot.boot_id, 'boot_id never changes within a process');
    assert.equal(second.boot.booted_at, first.boot.booted_at);
    assert.equal(second.boot.pid, first.boot.pid);
  });

  test('two gates in ONE process share the same boot_id (minted once, at module load)', async () => {
    const a = await makeGate().read();
    const b = await makeGate().read();
    assert.equal(a.boot.boot_id, b.boot.boot_id);
  });

  test('a throwing or missing bootBuild yields build null, never a wrong build', async () => {
    const throwing = await makeGate({ bootBuild: () => { throw new Error('no sha'); } }).read();
    assert.equal(throwing.boot.build, null);
    const missing = await makeGate().read();
    assert.equal(missing.boot.build, null, 'no bootBuild seam -> null, not a fabricated build');
  });
});

describe('read({ restartId }) answers ONE press\'s receipt', () => {
  const NEWEST = { restartId: 'r-old', verdict: 'inhibited', stages: [], request: { build: '6eb446136' } };
  const PRESS = { restartId: 'r-new', verdict: 'restarted', stages: [], newProcess: { build: 'ce341bc37' } };

  function gateWith(byId) {
    const calls = [];
    const gate = makeGate({
      lastReceipt: async () => NEWEST,
      receiptById: async (id) => { calls.push(id); return byId(id); },
    });
    return { gate, calls };
  }

  test('no restartId keeps the newest (cached) receipt', async () => {
    const { gate } = gateWith(() => null);
    const value = await gate.read();
    assert.equal(value.last_restart.restart_id, 'r-old');
    assert.equal(value.last_restart.verdict, 'inhibited');
  });

  test('a named restart_id returns THAT press\'s receipt, reduced', async () => {
    const { gate, calls } = gateWith((id) => (id === 'r-new' ? PRESS : null));
    const value = await gate.read({ restartId: 'r-new' });
    assert.equal(value.last_restart.restart_id, 'r-new');
    assert.equal(value.last_restart.verdict, 'restarted');
    assert.equal(value.last_restart.boot_sha, 'ce341bc37', 'boot_sha is the reduced newProcess.build');
    assert.deepEqual(calls, ['r-new'], 'the seam was consulted for exactly this press');
    // The other facts still ride the read.
    assert.ok(value.boot && value.boot.boot_id);
    assert.ok(Array.isArray(value.ctm.blockers));
  });

  test('an unknown restart_id yields last_restart null (no receipt yet), never the newest', async () => {
    const { gate } = gateWith(() => null);
    const value = await gate.read({ restartId: 'r-never' });
    assert.equal(value.last_restart, null, 'null, not another press\'s verdict');
  });

  test('an unreadable receiptById degrades to null and never rejects', async () => {
    const gate = makeGate({
      lastReceipt: async () => NEWEST,
      receiptById: async () => { throw new Error('ledger tail unreadable'); },
    });
    const value = await gate.read({ restartId: 'r-x' });
    assert.equal(value.last_restart, null);
  });

  test('reduceReceipt names the seven policy fields (and never prose)', () => {
    const reduced = reduceReceipt({
      restartId: 'r-1',
      verdict: 'restarted',
      stages: [{ stage: 'requested', at: '2026-12-05T00:00:00Z' }, { stage: 'ready', at: '2026-12-05T00:01:00Z' }],
      request: { build: 'aaaaaaa00' },
      newProcess: { build: 'bbbbbbb11' },
      oldProcess: { exitCause: 'teardown-deadline' },
      error: { code: 'ready_timeout', message: 'prose' },
    });
    assert.deepEqual(reduced, {
      restart_id: 'r-1',
      verdict: 'restarted',
      requested_at: '2026-12-05T00:00:00Z',
      finished_at: '2026-12-05T00:01:00Z',
      exit_cause: 'teardown-deadline',
      error_code: 'ready_timeout',
      boot_sha: 'bbbbbbb11',
    });
  });
});

// The shared desktop harness (live functions out of public/js/app/restart-banner.js): tests/helpers/restart-banner-harness.js.
const { desktopHarness } = require('./helpers/restart-banner-harness');
// ---------------------------------------------------------------------------
// The restart banner tells the truth. Resolution is judged on facts from the process that is NOW
// serving: a receipt counts only for THIS press (restart_id), the live build comes from the gate's
// `boot.build`, and "did not happen" needs a proven-unchanged boot.
// ---------------------------------------------------------------------------
describe('the restart banner tells the truth', () => {
  const POLICY = require('../public/js/restart-banner-policy');
  const fmt = () => '21:30';
  const BUILD_A = 'a'.repeat(9);
  const BUILD_B = 'b'.repeat(9);
  const bootFact = (id, build) => ({ boot_id: id, build, pid: 4242, booted_at: '2026-12-05T00:00:00.000Z' });
  const press = (over = {}) => ({ restartId: 'r-press', bootIdAtPress: 'boot-A', buildAtPress: BUILD_A, at: 1, awaitingFresh: false, ...over });
  const receiptFor = (verdict, over = {}) => ({ restart_id: 'r-press', verdict, boot_sha: BUILD_B, ...over });

  // The row id for every verdict x {matched, unmatched} x {boot changed, unchanged}. A receipt
  // counts only when its restart_id is THIS press's; a new boot proves the restart happened even with
  // no receipt for the press; "did not happen" is reserved for a proven-unchanged boot.
  // The verdicts lib/restart-ledger.js#buildRestartReceipts can actually stamp on a receipt
  // (in_progress default, then inhibited/restarted/rolled_back/failed — read, not guessed), plus `none`
  // as the unknown-verdict shape the brief names: a receipt whose verdict the policy does not recognise
  // must still land on a non-empty row, never throw and never read as a success it cannot prove.
  const VERDICTS = ['restarted', 'failed', 'rolled_back', 'inhibited', 'in_progress', 'none'];
  for (const verdict of VERDICTS) {
    for (const matched of [true, false]) {
      for (const changed of [true, false]) {
        test(`outcome row: verdict ${verdict}, ${matched ? 'matched' : 'unmatched'}, boot ${changed ? 'changed' : 'unchanged'}`, () => {
          const input = {
            service: 'ctm',
            phase: 'after_reconnect',
            boot: bootFact(changed ? 'boot-B' : 'boot-A', BUILD_B),
            press: press(),
            receipt: matched ? receiptFor(verdict) : { restart_id: 'other-press', verdict, boot_sha: BUILD_B },
          };
          const o = POLICY.describeRestartOutcome(input, fmt);
          if (matched && verdict === 'restarted') {
            assert.equal(o.case, 'ctm:restarted');
          } else if (matched && verdict === 'failed') {
            assert.equal(o.case, 'ctm:failed_after_restart');
          } else if (matched && verdict === 'rolled_back') {
            assert.equal(o.case, 'ctm:rolled_back');
          } else if (changed) {
            assert.equal(o.case, 'ctm:restarted_untracked', 'a changed boot proves the restart happened');
          } else {
            assert.equal(o.case, 'ctm:did_not_happen');
            assert.match(o.body, new RegExp(BUILD_B), 'the LIVE build is named, never a receipt request.build');
          }
          assert.ok(o.body && o.body.length > 0, 'never silent');
        });
      }
    }
  }

  test('a matched restart onto the same build is a success, not "did not happen"', () => {
    const o = POLICY.describeRestartOutcome({
      service: 'ctm', phase: 'after_reconnect',
      receipt: { restart_id: 'r-press', verdict: 'restarted', boot_sha: BUILD_A },
      boot: bootFact('boot-B', BUILD_A), press: press(),
    }, fmt);
    assert.equal(o.case, 'ctm:restarted_same_build');
    assert.equal(o.tone, 'success');
    assert.equal(o.title, 'Restarted');
    assert.equal(o.body, `CTM restarted on the same build ${BUILD_A} (no new code).`);
  });

  test('no receipt for the press but a new boot is "restarted_untracked", naming the gate build', () => {
    const o = POLICY.describeRestartOutcome({
      service: 'ctm', phase: 'after_reconnect', receipt: null,
      boot: bootFact('boot-B', BUILD_B), press: press(),
    }, fmt);
    assert.equal(o.case, 'ctm:restarted_untracked');
    assert.equal(o.tone, 'success');
    assert.equal(o.body, `CTM restarted; it is now running ${BUILD_B}.`);
  });

  test('an unknown live build still reads as a restart (never a page build)', () => {
    const o = POLICY.describeRestartOutcome({
      service: 'ctm', phase: 'after_reconnect', receipt: null,
      boot: { boot_id: 'boot-B', build: null }, press: press(),
    }, fmt);
    assert.equal(o.case, 'ctm:restarted_untracked');
    assert.equal(o.body, 'CTM restarted; it is now running an unknown build.');
  });

  test('the page build never appears — the live build is the gate\'s boot.build', () => {
    const o = POLICY.describeRestartOutcome({
      service: 'ctm', phase: 'after_reconnect', receipt: null,
      boot: bootFact('boot-A', BUILD_A), press: press(),
    }, fmt);
    assert.equal(o.case, 'ctm:did_not_happen');
    assert.match(o.body, new RegExp(BUILD_A));
    const page = POLICY.describeRestartOutcome({ service: 'ctm', phase: 'after_reconnect', receipt: null, bootSha: 'deadbeef0' }, fmt);
    assert.equal(/deadbeef/.test(page.body), false, 'a caller-supplied page build is ignored');
  });

  test('no_reconnect with a changed boot resolves normally (never "did not happen")', () => {
    const o = POLICY.describeRestartOutcome({ service: 'ctm', phase: 'no_reconnect', boot: bootFact('boot-B', BUILD_B), press: press() }, fmt);
    assert.equal(o.case, 'ctm:restarted_untracked');
  });

  test('no_reconnect with the same boot is "did not happen", naming the LIVE build', () => {
    const o = POLICY.describeRestartOutcome({ service: 'ctm', phase: 'no_reconnect', boot: bootFact('boot-A', BUILD_A), press: press() }, fmt);
    assert.equal(o.case, 'ctm:did_not_happen');
    assert.match(o.body, new RegExp(BUILD_A));
  });

  test('a 409 carrying a restart_id under service "all" is a refusal -> all:partial', () => {
    const o = POLICY.describeRestartOutcome({ service: 'all', memda: { ok: true }, status: 409, body: { code: 'ctm_restart_required', restart_id: 'r-9', next: 'Restart CTM first.' } }, fmt);
    assert.equal(o.case, 'all:partial');
    assert.match(o.body, /Memda restarted\. CTM was not restarted/);
  });

  test('the status poll carries the pending restart_id (index.html wiring)', () => {
    const index = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    assert.match(index, /\/api\/services\/status\?token=\$\{state\.token\}\$\{_pendingRestartStatusQuery\(\)\}/);
    const store = { 'ctm.pendingRestart': JSON.stringify({ restartId: 'r-7', at: Date.now(), awaitingFresh: false }) };
    const { context } = desktopHarness({ appRuntime: { latest: null }, restartBanner: { ctm: {} } }, { store });
    assert.equal(context._pendingRestartStatusQuery(), '&restart_id=r-7');
    delete store['ctm.pendingRestart'];
    assert.equal(context._pendingRestartStatusQuery(), '', 'no query while nothing is pending');
  });

  test('box-b replay: the held gate never resolves; the fresh gate names the new build', () => {
    const store = {};
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {} } };
    const { context, els, calls } = desktopHarness(state, { store });
    const heldGate = {
      ctm: { allowed: true }, boot: bootFact('A', '6eb446136'),
      last_restart: { restart_id: 'restart-8cd24e57', verdict: 'inhibited', boot_sha: '6eb446136' },
    };
    context.setRestartGateFacts(heldGate);
    context.noteRestartAccepted({ restart_id: 'restart-20d5edd6' });
    // The OLD process's gate carries another press's inhibited receipt and the SAME boot: it must not
    // resolve the pending restart (the box-b false banner).
    context.setRestartGateFacts(heldGate);
    assert.equal(els['restart-banner'].classes.has('active'), false, 'no outcome while the gate is the old process');
    assert.equal(calls.toasts.length, 0, 'never a success from a stale gate');
    assert.ok(store['ctm.pendingRestart'], 'the press is still pending');
    // Reconnect: ask for a fresh gate; never resolve against the held one.
    assert.equal(context.resolveRestartAfterReconnect(), null);
    // The NEW process's gate arrives, carrying THIS press's receipt.
    context.setRestartGateFacts({
      ctm: { allowed: true }, boot: bootFact('B', 'ce341bc37'),
      last_restart: { restart_id: 'restart-20d5edd6', verdict: 'restarted', boot_sha: 'ce341bc37' },
    });
    assert.equal(calls.toasts.length, 1);
    assert.match(calls.toasts[0].message, /CTM restarted on ce341bc37\./);
    assert.equal(/did not happen/i.test(calls.toasts[0].message), false, 'the box-b false banner is gone');
    assert.equal('ctm.pendingRestart' in store, false, 'the record is consumed');
  });

  // A press made while the gate was UNKNOWN (bootIdAtPress null) can never be resolved by a gate's
  // boot_id alone. If it could, the OLD process's very next poll would read as a "new" boot and
  // announce a restart that never happened. Freshness for such a press comes ONLY from the reconnect
  // path (`awaitingFresh`), which the socket's own reconnect sets.
  test('a press with no press-time boot resolves ONLY through the reconnect path', () => {
    const store = {};
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {}, gate: null } };
    const { context, els, calls } = desktopHarness(state, { store });
    context.noteRestartAccepted({ restart_id: 'r-unknown-boot' });
    assert.equal(JSON.parse(store['ctm.pendingRestart']).bootIdAtPress, null, 'no gate at press time -> no press-time boot');
    const gate = { ctm: { allowed: true }, boot: bootFact('B', BUILD_B), last_restart: { restart_id: 'r-unknown-boot', verdict: 'restarted', boot_sha: BUILD_B } };
    // A gate with ANY boot_id cannot prove the process changed: it must not resolve the record.
    context.setRestartGateFacts(gate);
    assert.equal(els['restart-banner'].classes.has('active'), false, 'a bare boot_id is not proof of freshness');
    assert.equal(calls.toasts.length, 0, 'never a success from a boot_id alone');
    assert.ok(store['ctm.pendingRestart'], 'still pending');
    // The reconnect path is the ONE proof: it marks the record awaiting a fresh gate...
    context.resolveRestartAfterReconnect();
    assert.equal(JSON.parse(store['ctm.pendingRestart']).awaitingFresh, true);
    // ...and only THEN does the next gate resolve it.
    context.setRestartGateFacts(gate);
    assert.equal(calls.toasts.length, 1);
    assert.match(calls.toasts[0].message, /CTM restarted on bbbbbbbbb\./);
    assert.equal('ctm.pendingRestart' in store, false, 'the record is consumed');
  });

  test('same-build: a reload fixture resolves to "restarted on the same build"', () => {
    const store = { 'ctm.pendingRestart': JSON.stringify({ restartId: 'r-same', bootIdAtPress: 'A', buildAtPress: 'cafebabe0', at: Date.now(), awaitingFresh: false }) };
    const { context, calls } = desktopHarness({ appRuntime: { latest: null }, restartBanner: { ctm: {} } }, { store });
    context.setRestartGateFacts({ ctm: { allowed: true }, boot: bootFact('B', 'cafebabe0'), last_restart: { restart_id: 'r-same', verdict: 'restarted', boot_sha: 'cafebabe0' } });
    assert.equal(calls.toasts.length, 1);
    assert.match(calls.toasts[0].message, /^Restarted: CTM restarted on the same build cafebabe0 \(no new code\)\.$/);
  });

  // The 90 s deadline reports "did not happen" ONLY for a proven-unchanged boot.
  test('the 90 s deadline with the same boot says "did not happen"', () => {
    const store = {};
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {}, gate: null } };
    const { context, calls } = desktopHarness(state, { store });
    context.setRestartGateFacts({ ctm: { allowed: true }, boot: bootFact('A', BUILD_A) });
    context.noteRestartAccepted({ restart_id: 'r-p' });
    context._restartInFlight = true;
    const deadline = [...calls.timers.values()].pop();
    deadline();
    assert.equal(calls.toasts.length, 0, 'a deadline is never a success');
    assert.equal(state.restartBanner.outcome.case, 'ctm:did_not_happen');
    assert.match(state.restartBanner.outcome.body, new RegExp(BUILD_A), 'names the LIVE build');
    assert.equal('ctm.pendingRestart' in store, false, 'the deadline consumes the record');
  });

  test('the 90 s deadline with a CHANGED boot reports the restart, never "did not happen"', () => {
    const store = {};
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {}, gate: null } };
    const { context, calls } = desktopHarness(state, { store });
    context.setRestartGateFacts({ ctm: { allowed: true }, boot: bootFact('A', BUILD_A) });
    context.noteRestartAccepted({ restart_id: 'r-p' });
    // The new process's gate arrived between the press and the deadline.
    state.restartBanner.gate = { ctm: { allowed: true }, boot: bootFact('B', BUILD_B) };
    context._restartInFlight = true;
    const deadline = [...calls.timers.values()].pop();
    deadline();
    assert.equal(state.restartBanner.outcome, null, 'a success is a notification, not a banner');
    assert.equal(calls.toasts.length, 1, 'the deadline announces the restart it can prove');
    assert.match(calls.toasts[0].message, new RegExp(BUILD_B), 'the LIVE build, never the press-time one');
  });
});

// ---------------------------------------------------------------------------
// "Restart when idle" schedules ONE durable intent — it never restarts anything here. Measured on
// the LIVE handlers out of public/js/app/restart-banner.js, with the harness's captured fetch standing in for the network.
// ---------------------------------------------------------------------------
describe('"Restart when idle" schedules a durable intent', () => {
  // The sessions warning as the renderer holds it: a different `service` per door is what scopes the intent.
  const sessionsWarning = (service) => ({
    case: 'ctm:sessions', kind: 'refused', title: 'Restart not run', service,
    body: '2 sessions would be interrupted.', actions: [
      { id: 'force', label: 'Force restart…' },
      { id: 'when-idle', label: 'Restart when idle' },
    ],
  });

  test('the Restart All warning offers when-idle scoped "all"; pressing it POSTs ONE intent, no restart', async () => {
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {}, outcome: sessionsWarning('all') } };
    const { context, els, calls } = desktopHarness(state, { store: {} });
    // The server's answer: the created intent. The pending line must REPLACE the warning it came from.
    const created = { id: 'i1', scope: 'all', state: 'waiting', last_blockers: [{ id: 'b1', label: 'fix-lane' }] };
    context.fetch = (url, options) => {
      calls.fetch.push({ url: String(url), options: options || {} });
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, intent: created, replaced: false }) });
    };
    context.renderRestartBanner();
    assert.equal(els['restart-banner-when-idle'].hidden, false, 'the choice is offered beside Force');
    assert.equal(els['restart-banner-when-idle'].dataset.scope, 'all', 'Restart All continues as an all-scope intent');
    // index.html wires the button to restartWhenIdle() with no scope — it reads the rendered dataset.
    await context.restartWhenIdle();
    assert.equal(calls.fetch.length, 1, 'exactly one request');
    assert.match(calls.fetch[0].url, /^\/api\/restart\/intent\?token=/);
    assert.match(calls.fetch[0].url, /clientId=cid/);
    assert.equal(calls.fetch[0].options.method, 'POST');
    assert.deepEqual(JSON.parse(calls.fetch[0].options.body), { scope: 'all', deadline_ms: 7200000 });
    assert.equal(/\/api\/restart\/(ctm|memda)/.test(calls.fetch[0].url), false, 'never the single-service door');
    assert.equal(calls.restartAll.length, 0, 'nothing restarts on the schedule path');
    assert.equal(calls.svcAction.length, 0);
    // The schedule REPLACES the held sessions warning — the pending line is now what the banner shows.
    assert.equal(state.restartBanner.outcome, null, 'the held warning is cleared on a successful schedule');
    assert.equal(els['restart-banner'].classes.has('active'), true, 'the banner stays up for the pending line');
    assert.match(els['restart-banner-msg'].textContent, /^Restart waiting/, 'the pending line replaces the warning');
    assert.equal(els['restart-banner-intent-cancel'].hidden, false, 'Cancel is visible');
    assert.equal(els['restart-banner-intent-restart-now'].hidden, false, 'Restart now is visible');
    assert.equal(els['restart-banner-when-idle'].hidden, true, 'the one-shot choice is gone while the intent waits');
  });

  test('a CTM-only warning schedules scope "ctm"', async () => {
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {}, outcome: sessionsWarning('ctm') } };
    const { context, els, calls } = desktopHarness(state, { store: {} });
    context.renderRestartBanner();
    assert.equal(els['restart-banner-when-idle'].dataset.scope, 'ctm');
    await context.restartWhenIdle();
    assert.equal(JSON.parse(calls.fetch[0].options.body).scope, 'ctm');
    assert.equal(calls.restartAll.length + calls.svcAction.length, 0);
  });

  test('an explicit scope wins, and a button with no dataset falls back to "all"', async () => {
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {} } };
    const { context, calls } = desktopHarness(state, { store: {} });
    await context.restartWhenIdle('ctm');
    assert.equal(JSON.parse(calls.fetch[0].options.body).scope, 'ctm', 'the menu item passes its own scope');
    await context.restartWhenIdle();
    assert.equal(JSON.parse(calls.fetch[1].options.body).scope, 'all', 'no rendered warning -> the safe default');
  });

  test('Cancel sends one DELETE — never a POST and never a restart', async () => {
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {}, gate: { intent: { id: 'i1', scope: 'all', state: 'waiting' } } } };
    const { context, calls } = desktopHarness(state, { store: {} });
    await context.cancelRestartIntent();
    assert.equal(calls.fetch.length, 1);
    assert.equal(calls.fetch[0].options.method, 'DELETE');
    assert.match(calls.fetch[0].url, /^\/api\/restart\/intent\?token=/);
    assert.equal(calls.restartAll.length + calls.svcAction.length, 0, 'cancel is not a restart');
  });

  test('"Restart now" cancels the intent then runs the EXISTING restart path for its scope', async () => {
    const all = { appRuntime: { latest: null }, restartBanner: { ctm: {}, gate: { intent: { id: 'i1', scope: 'all', state: 'waiting' } } } };
    const h1 = desktopHarness(all, { store: {} });
    await h1.context.restartIntentNow();
    assert.equal(h1.calls.fetch.length, 1);
    assert.equal(h1.calls.fetch[0].options.method, 'DELETE', 'the stale intent is cancelled first');
    assert.equal(h1.calls.restartAll.length, 1, 'all-scope uses the existing Restart All path');
    assert.equal(h1.calls.svcAction.length, 0);

    const ctm = { appRuntime: { latest: null }, restartBanner: { ctm: {}, gate: { intent: { id: 'i2', scope: 'ctm', state: 'waiting' } } } };
    const h2 = desktopHarness(ctm, { store: {} });
    await h2.context.restartIntentNow();
    assert.deepEqual(h2.calls.svcAction, [['ctm', 'restart']], 'ctm-scope uses the existing svcAction path');
    assert.equal(h2.calls.restartAll.length, 0);
  });

  test('a fetch that rejects reports null and never silently restarts', async () => {
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {}, gate: null } };
    const { context, calls } = desktopHarness(state, { store: {} });
    context.fetch = () => Promise.reject(new Error('offline'));
    assert.equal(await context.restartWhenIdle('all'), null, 'the schedule reports null; the warning stays up');
    assert.equal(await context.cancelRestartIntent(), null, 'the cancel reports null; the line stays up');
    assert.equal(calls.restartAll.length, 0, 'a failed schedule/cancel never restarts');
    assert.equal(calls.svcAction.length, 0);
  });

  test('"Restart now" still runs the restart when the cancel fails', async () => {
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {}, gate: { intent: { id: 'i1', scope: 'all', state: 'waiting' } } } };
    const { context, calls } = desktopHarness(state, { store: {} });
    context.fetch = () => Promise.reject(new Error('offline'));
    await context.restartIntentNow();
    assert.equal(calls.restartAll.length, 1, 'the owner asked to restart now; a failed cancel does not veto it');
  });

  test('a refused POST (ok:false) writes no gate intent and leaves the warning held', async () => {
    const held = sessionsWarning('all');
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {}, outcome: held, gate: {} } };
    const { context, backing } = desktopHarness(state, { store: {} });
    context.fetch = () => Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: false, error: 'restart_intent_scope_rejected' }) });
    await context.restartWhenIdle('all');
    assert.equal(state.restartBanner.gate.intent, undefined, 'no phantom pending line from a refused schedule');
    assert.deepEqual(state.restartBanner.outcome, held, 'the sessions warning is NOT cleared by a refused schedule');
    assert.equal('ctm.restartOutcomeDismissed' in backing, false, 'and no outcome dismiss key is written');
  });

  test('a created intent is shown at once from the answer (the gate fact rides the line)', async () => {
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {}, gate: {} } };
    const { context } = desktopHarness(state, { store: {} });
    const created = { id: 'i7', scope: 'all', state: 'waiting', last_blockers: [{ id: 'b1', label: 'fix-lane' }] };
    context.fetch = () => Promise.resolve({ ok: true, status: 200, json: async () => ({ ok: true, intent: created, replaced: false }) });
    await context.restartWhenIdle('all');
    assert.deepEqual(state.restartBanner.gate.intent, created);
  });

  test('Dismiss remembers the intent id under the policy key, so a new id re-shows', () => {
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {}, gate: { intent: { id: 'i5', scope: 'ctm', state: 'expired' } } } };
    const { context, backing } = desktopHarness(state, { store: {} });
    context.dismissRestartIntent();
    assert.equal(backing['ctm.restartIntentDismissed'], 'i5');
  });
});

// ---------------------------------------------------------------------------
// The OWNER CLIENTS — one press, no confirm, a warning line instead of a gate. The desktop row, Restart
// All and the phone each send ONE plain request and let the SERVER decide who is the owner; only a
// 409 (a non-owner page) runs the confirm/override flow, and THAT retry keeps the caller's waivers.
// Measured on the live index.html / js/app/restart-banner.js / m/more.js sources.
// ---------------------------------------------------------------------------
describe('owner clients — one press, no confirm, a warning line instead of a gate', () => {
  const { functionSource, desktopHarness: desktop } = require('./helpers/restart-banner-harness');
  const POLICY = require('../public/js/restart-banner-policy');
  const INDEX = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const MORE = fs.readFileSync(path.join(__dirname, '..', 'public', 'm', 'more.js'), 'utf8');
  const fmt = () => '21:30';
  // The phone shell reads the policy off globalThis (more.js#restartGateInfo); the desktop banner too.
  test.before(() => { globalThis.RestartBannerPolicy = POLICY; });
  test.after(() => { delete globalThis.RestartBannerPolicy; });

  // The desktop press: the REAL _restartCtm out of public/index.html, on the shared banner harness (so
  // its accept/hold paths run production code). `confirm` AND `window.confirm` are both stubbed and
  // both counted — a test asserts neither was invoked (no confirm for an owner).
  function loadDesktopPress({ responses = [], confirmAnswer = true } = {}) {
    const state = { token: 'tok', appRuntime: { latest: null }, restartBanner: { ctm: {} } };
    const { context, els, calls, backing } = desktop(state);
    const fetches = [];
    const confirmArgs = [];
    const windowConfirmArgs = [];
    const queue = responses.slice();
    Object.assign(context, {
      _restartQuery: () => '&clientId=cid',
      _restartProgress: () => {},
      fetch: async (url) => {
        fetches.push(url);
        const next = queue.shift() || { status: 200, ok: true };
        return { status: next.status, ok: next.ok, json: next.json || (async () => ({})) };
      },
      confirm: (msg) => { confirmArgs.push(msg); return confirmAnswer; },
    });
    context.window.confirm = (msg) => { windowConfirmArgs.push(msg); return confirmAnswer; };
    context._restartCtm = new Function('context', 'with (context) { return (async ' + functionSource(INDEX, '_restartCtm') + '); }')(context);
    return { context, state, els, calls, backing, fetches, confirmArgs, windowConfirmArgs };
  }

  // The Restart All press: the REAL restartAll + svcAction out of public/index.html over the same harness.
  function loadRestartAll({ responses = [] } = {}) {
    const state = { token: 'tok', appRuntime: { latest: null }, restartBanner: { ctm: {}, outcome: null } };
    const { context, calls } = desktop(state);
    const fetches = [];
    const confirmArgs = [];
    const queue = responses.slice();
    Object.assign(context, {
      _restartQuery: () => '&clientId=cid',
      _restartProgress: () => {},
      hideAppMenu: () => {},
      pollServiceStatus: () => {},
      fetch: async (url) => {
        fetches.push(url);
        const next = queue.shift() || { status: 200, ok: true };
        return { status: next.status, ok: next.ok, json: next.json || (async () => ({})) };
      },
      confirm: (msg) => { confirmArgs.push(msg); return true; },
    });
    for (const name of ['_restartAlreadyInFlight', 'svcAction', 'restartAll']) {
      const asyncKeyword = name === 'restartAll' || name === 'svcAction' ? 'async ' : '';
      context[name] = new Function('context', 'with (context) { return (' + asyncKeyword + functionSource(INDEX, name) + '); }')(context);
    }
    context._restartCtm = new Function('context', 'with (context) { return (async ' + functionSource(INDEX, '_restartCtm') + '); }')(context);
    return { context, state, calls, fetches, confirmArgs };
  }

  // The phone press: the REAL requestCtmRestart/restartCtm/renderRestartNotice out of public/m/more.js.
  function loadPhone({ respond, confirmAnswer = true } = {}) {
    const paths = [];
    const confirms = [];
    const state = { restart: null, auth: { scopes: ['admin'] }, restartGate: null };
    const context = {
      state,
      api: async (requestPath) => { paths.push(requestPath); return respond ? respond() : { ok: true, message: 'CTM server restarting.' }; },
      toast: () => {},
      setConnection: () => {},
      renderMore: () => {},
      esc: (v) => String(v == null ? '' : v),
      window: { confirm: (msg) => { confirms.push(msg); return confirmAnswer; } },
      setTimeout: () => 0,
      clearTimeout: () => {},
      _phoneRestartWaitTimer: null,
      _phoneRestartGateFetchId: null,
    };
    const src = [
      functionSource(MORE, 'ctxValue'),
      functionSource(MORE, 'restartGateInfo'),
      functionSource(MORE, 'restartButtonLabel'),
      functionSource(MORE, 'renderRestartNotice'),
      functionSource(MORE, 'describePhoneOutcome'),
      functionSource(MORE, 'holdPhoneRestartWait'),
      functionSource(MORE, 'requestCtmRestart'),
      'async ' + functionSource(MORE, 'restartCtm'),
    ].join('\n');
    const api = new Function('context', `with (context) { ${src}\n return { renderRestartNotice, restartButtonLabel, restartGateInfo, requestCtmRestart }; }`)(context);
    return { api, context, state, paths, confirms };
  }

  // A gate that refuses for a real reason: a declared-work hold (its rows carry the `reason` the line
  // names) plus the session guard (whose gate row carries only a COUNT — lib/restart-gate.js#sessionsBlocker).
  const MIXED_GATE = {
    ctm: {
      allowed: false,
      blockers: [
        { code: 'restart_inhibited', inhibitors: [{ id: 'inh_a', reason: 'memda stage loop', holder: { pid: 12345 }, expires_at: '2026-11-29T21:30:00Z' }] },
        { code: 'active_sessions', active_sessions: 2, waiver: 'force=true' },
      ],
    },
  };

  test('an owner press with blockers sends exactly ONE POST and never confirms', async () => {
    const accepted = { ok: true, owner: true, restart_id: 'r-owner', interrupts: { sessions: [], inhibitors: [], backup: null } };
    const { context, state, backing, fetches, confirmArgs, windowConfirmArgs, calls } = loadDesktopPress({
      responses: [{ status: 200, ok: true, json: async () => accepted }],
    });
    // The page's own gate view reports blockers — the press does not consult it: one request, server decides.
    context.setRestartGateFacts(MIXED_GATE);
    await context._restartCtm();
    assert.equal(fetches.length, 1, 'exactly ONE POST for one press');
    assert.ok(fetches[0].startsWith('/api/restart/ctm?token=tok'), fetches[0]);
    assert.ok(fetches[0].includes('clientId=cid'), 'the press is still attributed');
    assert.equal(fetches[0].includes('force=true'), false, 'an owner press never forces');
    assert.equal(confirmArgs.length, 0, 'no confirm before the first request');
    assert.equal(windowConfirmArgs.length, 0, 'the stubbed window.confirm is NEVER invoked');
    // Accepted: the pending record is written and the bounded reconnect wait is armed.
    assert.equal(JSON.parse(backing['ctm.pendingRestart']).restartId, 'r-owner');
    assert.ok(calls.timers.size >= 1, 'a 200 starts the bounded reconnect wait');
  });

  test('an accepted restart that interrupted work says so once, and never blocks on it', async () => {
    const accepted = {
      ok: true, owner: true, restart_id: 'r-seen',
      interrupts: {
        sessions: [{ id: 's1', label: 'fix-lane', why: 'open_turn', why_text: 'turn in progress' }],
        inhibitors: [{ id: 'inh_a', reason: 'memda stage loop' }],
        backup: { label: 'the daily backup', started_at: '2026-11-29T20:00:00Z' },
      },
    };
    const { context, fetches, calls } = loadDesktopPress({ responses: [{ status: 200, ok: true, json: async () => accepted }] });
    await context._restartCtm();
    assert.equal(fetches.length, 1, 'still one press, one request');
    const interrupted = calls.toasts.filter((t) => /interrupted:/.test(t.message));
    assert.equal(interrupted.length, 1, 'the interrupted work is recorded ONCE (a toast, never a gate)');
    assert.match(interrupted[0].message, /^Restarting CTM — interrupted: turn in progress, memda stage loop, the daily backup$/);
  });

  test("a 409 then confirm-OK keeps the press's waivers on the retry", async () => {
    const blocked = { error: 'Blocked: 1 session', active_sessions: 1, blocking_sessions: [{ id: 's1', label: 'fix-lane', why_text: 'open turn' }] };
    const { context, fetches, confirmArgs } = loadDesktopPress({
      confirmAnswer: true,
      responses: [{ status: 409, ok: false, json: async () => blocked }, { status: 200, ok: true }],
    });
    await context._restartCtm(false, true, 'ctm', 'override_inhibitors=inh_a');
    assert.equal(fetches.length, 2, 'the first attempt, then the confirmed retry');
    assert.equal(confirmArgs.length, 1, 'the 409 is the one case that asks');
    assert.equal(fetches[0].includes('abandon_backup=true'), true, 'the press carried the abandon_backup waiver');
    assert.equal(fetches[0].includes('override_inhibitors=inh_a'), true, 'and the inhibitor waiver');
    assert.equal(fetches[1].includes('force=true'), true, 'the explicit yes still forces');
    assert.equal(fetches[1].includes('abandon_backup=true'), true, 'the retry KEEPS abandon_backup (it used to drop it)');
    assert.equal(fetches[1].includes('override_inhibitors=inh_a'), true, 'and the inhibitor waiver');
  });

  test('Restart All sends the Memda and the CTM step, both attributed, with no confirm', async () => {
    const { context, state, fetches, confirmArgs } = loadRestartAll({ responses: [{ status: 200, ok: true }, { status: 200, ok: true }] });
    state.restartBanner.gate = MIXED_GATE; // a session blocker on the page's gate view
    await context.restartAll();
    assert.equal(fetches.length, 2, 'exactly two requests: Memda then CTM');
    assert.ok(fetches[0].startsWith('/api/restart/memda?token=tok'), fetches[0]);
    assert.ok(fetches[0].includes('clientId=cid'), 'the Memda step carries the SAME clientId query');
    assert.ok(fetches[1].startsWith('/api/restart/ctm?token=tok'), fetches[1]);
    assert.ok(fetches[1].includes('clientId=cid'), 'and so does the CTM step');
    assert.equal(fetches[1].includes('force=true'), false, 'the CTM step never forces');
    assert.equal(confirmArgs.length, 0, 'Restart All sends no confirm for the owner');
  });

  test('an owner phone press is ONE request, and "Force restart" appears only after a 409', async () => {
    const accepted = { ok: true, message: 'CTM server restarting.', restart_id: 'r-phone' };
    const okPress = loadPhone({ respond: () => accepted });
    await okPress.api.requestCtmRestart(okPress.context, false);
    assert.equal(okPress.paths.length, 1, 'one tap = one request');
    assert.ok(okPress.paths[0].includes('force=true') === false, 'no force on the first tap');
    assert.equal(okPress.state.restart.status, 'restarting');
    const okHtml = okPress.api.renderRestartNotice(okPress.context, okPress.state.restart, true, null);
    assert.equal(okHtml.includes('restart-force-btn'), false, 'no Force step on a 200');
    // The phone never asks window.confirm for a plain press.
    assert.equal(okPress.confirms.length, 0, 'no confirm on the phone press');
    // A 409 (non-owner fallback) is what reveals the Force control — and its retry keeps the waivers.
    const blocked = { error: 'Blocked: 1 session', active_sessions: 1, blocking_sessions: [{ id: 's1', label: 'fix-lane', why_text: 'open turn' }] };
    const refused = loadPhone({ respond: () => { const err = new Error('blocked'); err.status = 409; err.payload = blocked; throw err; } });
    await refused.api.requestCtmRestart(refused.context, false, true);
    assert.equal(refused.state.restart.status, 'blocked');
    assert.equal(refused.state.restart.abandonBackup, true, "the press's waiver is remembered for the retry");
    const blockedHtml = refused.api.renderRestartNotice(refused.context, refused.state.restart, true, null);
    assert.match(blockedHtml, /id="restart-force-btn"/, 'only a 409 offers the Force control');
    await refused.api.requestCtmRestart(refused.context, true, refused.state.restart.abandonBackup, refused.state.restart.overrideInhibitors);
    const retry = refused.paths[refused.paths.length - 1];
    assert.ok(retry.includes('force=true'), 'the Force press forces');
    assert.ok(retry.includes('abandon_backup=true'), 'and keeps the abandon_backup waiver');
  });

  test('the gate line names the blockers before the press, and the label is plain "Restart"', () => {
    const state = { appRuntime: { latest: null }, restartBanner: { ctm: {} } };
    const { context, els } = desktop(state);
    context.setRestartGateFacts(MIXED_GATE);
    assert.equal(els['svc-ctm-restart'].textContent, 'Restart', 'an owner page keeps the plain label');
    assert.equal(els['svc-ctm-restart-note'].hidden, false, 'the warning line sits beside the control');
    const line = els['svc-ctm-restart-note'].textContent;
    assert.equal(line, 'Restart will interrupt: memda stage loop, 2 sessions.', 'ONE non-blocking line naming the blockers');
    assert.ok(line.includes('memda stage loop'), "a declared hold names its reason (its why_text)");
    // The session guard's GATE row carries only a count (lib/restart-gate.js#sessionsBlocker), so the
    // pre-press line can only say "<n> sessions"; the per-session why_text arrives on the 409 body
    // (tests/restart-banner.test.js).
    assert.ok(line.includes('2 sessions'), 'the session blocker is named by its count');
    // The phone shell shows the very same sentence, and the same plain label.
    const phone = loadPhone({});
    assert.equal(phone.api.restartGateInfo({ state: { restartGate: MIXED_GATE } }).line, line, 'one policy, two shells');
    assert.equal(phone.api.restartButtonLabel({ status: 'blocked' }), 'Restart', 'a refusing gate never renames the phone control');
    assert.equal(POLICY.describeRestartGate(MIXED_GATE, fmt).line, line);
  });
});

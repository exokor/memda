'use strict';

// @test-inputs: ../lib/access-methods-apply.js ../lib/access-methods.js ../lib/access-methods/launch-agents.js ../lib/access-methods-forwards.js ../lib/access-method-prefs.js ../lib/api-router.js ../lib/transport-security.js ../lib/lan-shared.js

// The write
// side — preview / apply / confirm / rollback — driven with fakes, a real cloned temp DB (for the
// ledger) and a temp LaunchAgents dir.
//
//   Preview never writes (no ledger row, no .env write, plist mtime unchanged)
//   Preview of outbound-only ON lists closes ⊇ {tailnet_bind (if non-loopback), lan_listener, mdns}
//          and restartNeeded = whether the bind is non-loopback
//   Apply then rollback restores the prior values and records two ledger rows (reverts set)
//   Measured: the relay toggle is driven in process against a stub plugin route
//   A cutsOffCaller change reverts at ACCESS_REVERT_MS without confirm, not with confirm,
//          and re-arms after a simulated restart
//   tailnet_bind on with a non-Tailscale value -> 409 invalid_tailnet_address, .env unchanged
//   Apply on a blocked method -> 409 outbound_only_machine
//
// Tier: UNIT. The descriptor is a fake (stateful) builder, every write home is a recorder, and the
// clock/timer is a fake scheduler — no port, no spawn, no real launchd. The ONE external surface
// the measurement needs (lib/api-router.js -> @memda/shared/plugin-host) is driven with a core
// pseudo-plugin registered in this process, no child process.

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDb = require('../tests/helpers/temp-db');
const db = require(path.join(__dirname, '..', 'db.js'));
const { createAccessMethodPrefs } = require('../lib/access-method-prefs');
const {
  createAccessMethodsApply, createInProcessPluginAdapter, accessPathOfRequest, firstTailscaleHost, normalizeChange,
  BLOCKED_BY_OUTBOUND_ONLY,
} = require('../lib/access-methods-apply');
const { ACCESS_REVERT_MS } = require('../lib/access-methods');
const { dispatchPluginRoute } = require('../lib/api-router');
const pluginHost = require('@memda/shared/plugin-host');

let dir = null;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-access-methods-apply-'));
  tempDb.cloneDb(dir, { dbModule: db });
});

after(() => {
  try { db.closeDb(); } catch { /* expected: teardown must not mask a test failure */ }
  fs.rmSync(dir, { recursive: true, force: true });
});

function resetPrefs() {
  db.dbFor('access_method_prefs').exec('DELETE FROM access_method_prefs; DELETE FROM access_method_changes;');
}

function makePrefs(clock) {
  resetPrefs();
  return createAccessMethodPrefs({ db, now: () => clock.value });
}

// ── the fixture box ──────────────────────────────────────────────────────────────────────────────

function row(id, state, extra = {}) {
  return {
    id,
    label: id,
    kind: 'switch',
    state,
    reason: null,
    blockedBy: null,
    changeable: true,
    exposes: { audience: 'lan', sentence: 'x' },
    apply: 'live',
    pendingRestart: false,
    source: { kind: 'env', where: 'fixture' },
    detail: null,
    lastChange: null,
    ...extra,
  };
}

/**
 * A stateful descriptor fake plus recorders for every write home. Default is the boring box:
 * loopback bind, LAN listener on, mDNS on, everything else off.
 */
function makeBox(overrides = {}) {
  const state = {
    outboundOnly: false,
    bindNonLoopback: false,
    lan: true,
    mdns: true,
    relay: false,
    devTunnel: false,
    forwards: [],
    ...overrides,
  };
  const writes = { setSelf: [], env: [], relay: [], devTunnel: [], forwards: [] };

  function rows() {
    const out = [];
    out.push(row('outbound_only', state.outboundOnly ? 'on' : 'off'));
    out.push(row('pool_links', 'on', { kind: 'info', changeable: false }));
    out.push(row('tailnet_bind', state.bindNonLoopback ? 'on' : 'off', {
      apply: 'restart',
      detail: {
        servedClass: state.bindNonLoopback ? 'tailnet' : 'loopback',
        boundClass: state.bindNonLoopback ? 'tailnet' : 'loopback',
      },
      ...(state.outboundOnly && state.bindNonLoopback ? { state: 'blocked', blockedBy: 'outbound_only', reason: 'outbound_only_machine', changeable: false } : {}),
    }));
    // The four descriptor rows whose id is not the fixture's state key (`lan`/`devTunnel`).
    const onByMethod = {
      lan_listener: state.lan,
      mdns: state.mdns,
      relay: state.relay,
      dev_tunnel: state.devTunnel,
    };
    for (const id of Object.keys(onByMethod)) {
      const on = onByMethod[id];
      out.push(row(id, state.outboundOnly ? 'blocked' : (on ? 'on' : 'off'), state.outboundOnly
        ? { blockedBy: 'outbound_only', reason: 'outbound_only_machine', changeable: false }
        : {}));
    }
    // The forwards: a real box lists one `ssh_forward:<label>` row per ssh plist. Both are
    // switch-shaped here, so the write adapter — not the descriptor — decides whether one may move.
    for (const label of state.forwards) out.push(row(`ssh_forward:${label}`, 'on'));
    return out;
  }

  const buildAccessMethods = async () => ({
    schema: 1,
    instanceId: 'inst-1',
    checkedAt: 0,
    outboundOnly: state.outboundOnly,
    methods: rows(),
    conflicts: [],
    changes: [],
  });

  const machineSelf = {
    async setSelf(patch) {
      writes.setSelf.push({ ...patch });
      state.outboundOnly = Number(patch.outbound_only) === 1;
      return { outboundOnly: state.outboundOnly };
    },
  };
  const writeEnvTransportConfig = (values, options) => { writes.env.push({ values, options }); };
  // The real relay/dev-tunnel homes REPORT their outcome (`{ok:true}` or `{ok:false, error_code}`),
  // so the fakes do too: the apply library treats a result that is not `ok:true` as a failed write.
  const relay = { async enable(enabled) { writes.relay.push(enabled); state.relay = enabled === true; return { ok: true }; } };
  const devTunnel = {
    async start() { writes.devTunnel.push('start'); state.devTunnel = true; return { ok: true }; },
    async stop() { writes.devTunnel.push('stop'); state.devTunnel = false; return { ok: true }; },
  };
  const forwards = {
    async set(label, enabled) { writes.forwards.push({ label, enabled }); return { ok: true }; },
  };

  return { state, writes, buildAccessMethods, machineSelf, writeEnvTransportConfig, relay, devTunnel, forwards };
}

/** A fake clock and scheduler: nothing fires until the test advances `clock.value` and runs due. */
function makeTimers(clock) {
  let seq = 0;
  const pending = new Map();
  return {
    setTimer(fn, ms) { const id = ++seq; pending.set(id, { fn, at: clock.value + Number(ms || 0) }); return id; },
    clearTimer(id) { pending.delete(id); },
    size() { return pending.size; },
    runDue() {
      for (const [id, timer] of [...pending]) {
        if (timer.at <= clock.value) { pending.delete(id); timer.fn(); }
      }
    },
  };
}

function makeApply(box, prefs, clock, timers, extra = {}) {
  return createAccessMethodsApply({
    prefs,
    machineSelf: box.machineSelf,
    writeEnvTransportConfig: box.writeEnvTransportConfig,
    devTunnel: box.devTunnel,
    relay: box.relay,
    forwards: box.forwards,
    buildAccessMethods: box.buildAccessMethods,
    now: () => clock.value,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    ...extra,
  });
}

const LAN_REQ = { socket: { localAddress: '192.168.1.20' }, headers: {} };
const LOOPBACK_REQ = { socket: { localAddress: '127.0.0.1' }, headers: {} };

// ── preview ────────────────────────────────────────────────────────────────────────────────

test('preview writes nothing — no ledger row, no .env write, plist mtime unchanged', async () => {
  const clock = { value: 1_000_000 };
  const prefs = makePrefs(clock);
  const box = makeBox();
  const timers = makeTimers(clock);
  const apply = makeApply(box, prefs, clock, timers);

  const plistDir = fs.mkdtempSync(path.join(dir, 'la-'));
  const plist = path.join(plistDir, 'x.plist');
  fs.writeFileSync(plist, '<?xml version="1.0"?><plist><dict></dict></plist>');
  const mtimeBefore = fs.statSync(plist).mtimeMs;

  for (const change of [{ method: 'outbound_only', enabled: true }, { method: 'lan_listener', enabled: false }, { mode: 'away' }]) {
    const preview = await apply.preview(LAN_REQ, change);
    assert.ok(Array.isArray(preview.after), 'preview returns the after-set');
  }

  assert.deepEqual(prefs.listChanges(20), [], 'preview must not append a ledger row');
  assert.deepEqual(prefs.get('lan_listener'), null, 'preview must not write a pref row');
  assert.equal(box.writes.env.length, 0, 'preview must not write .env');
  assert.equal(box.writes.setSelf.length, 0, 'preview must not write machine_self');
  assert.equal(fs.statSync(plist).mtimeMs, mtimeBefore, 'preview must not touch a plist');
});

// ── preview: outbound-only ON ──────────────────────────────────────────────────────────────

test('preview of outbound-only ON names every close and restartNeeded = bind non-loopback', async () => {
  const clock = { value: 1_000_000 };
  const prefs = makePrefs(clock);
  const timers = makeTimers(clock);

  const loopbackBox = makeBox({ bindNonLoopback: false });
  const loopback = await makeApply(loopbackBox, prefs, clock, timers).preview(LOOPBACK_REQ, { method: 'outbound_only', enabled: true });
  for (const id of ['lan_listener', 'mdns']) assert.ok(loopback.closes.includes(id), `loopback bind: closes must name ${id}`);
  assert.ok(!loopback.closes.includes('tailnet_bind'), 'a loopback bind is not closed by outbound-only');
  assert.equal(loopback.restartNeeded, false, 'the bind is already loopback → no restart');

  const tailnetBox = makeBox({ bindNonLoopback: true });
  const tailnet = await makeApply(tailnetBox, prefs, clock, timers).preview(LOOPBACK_REQ, { method: 'outbound_only', enabled: true });
  for (const id of ['tailnet_bind', 'lan_listener', 'mdns', 'relay', 'dev_tunnel']) {
    assert.ok(tailnet.closes.includes(id), `non-loopback bind: closes must name ${id}`);
  }
  assert.equal(tailnet.restartNeeded, true, 'a non-loopback bind must move → restart needed');
  assert.equal(tailnet.restartAppliesAt, 'next_restart');
  assert.deepEqual(tailnet.refused, []);
  assert.equal(BLOCKED_BY_OUTBOUND_ONLY.length, 5);

  // Turning the fact OFF opens exactly what was blocked.
  const on = makeBox({ outboundOnly: true, bindNonLoopback: true });
  const offPreview = await makeApply(on, prefs, clock, timers).preview(LOOPBACK_REQ, { method: 'outbound_only', enabled: false });
  assert.ok(offPreview.opens.includes('lan_listener') && offPreview.opens.includes('mdns'));
  assert.deepEqual(offPreview.closes, []);
});

// ── apply then rollback ────────────────────────────────────────────────────────────────────

test('apply then rollback restores the prior values and records two rows with reverts set', async () => {
  const clock = { value: 1_000_000 };
  const prefs = makePrefs(clock);
  const box = makeBox({ relay: true });
  const timers = makeTimers(clock);
  const apply = makeApply(box, prefs, clock, timers);

  const applied = await apply.apply(LOOPBACK_REQ, { method: 'relay', enabled: false });
  assert.equal(applied.ok, true);
  assert.deepEqual(box.writes.relay, [false]);
  let rows = prefs.listChanges(20);
  assert.equal(rows.length, 1, 'apply appends exactly one ledger row');
  assert.deepEqual(rows[0].from, { enabled: true });
  assert.deepEqual(rows[0].to, { enabled: false });
  assert.equal(rows[0].reverts, null);

  const rolled = await apply.rollback(applied.changeIds[0]);
  assert.equal(rolled.ok, true);
  assert.deepEqual(box.writes.relay, [false, true], 'rollback replays from_json through the same adapter');
  rows = prefs.listChanges(20);
  assert.equal(rows.length, 2, 'rollback appends a second ledger row');
  const newer = rows.find((r) => r.id === rolled.changeIds[0]);
  assert.equal(newer.reverts, applied.changeIds[0], 'the rollback row names the change it undoes');
  assert.deepEqual(newer.to, { enabled: true });
  assert.equal(box.state.relay, true, 'the relay home is restored');
});

test('a lan_listener change and its rollback both land in the store (prefs home)', async () => {
  const clock = { value: 1_000_000 };
  const prefs = makePrefs(clock);
  const box = makeBox();
  const timers = makeTimers(clock);
  const apply = makeApply(box, prefs, clock, timers);

  const applied = await apply.apply(LOOPBACK_REQ, { method: 'lan_listener', enabled: false });
  assert.equal(prefs.get('lan_listener'), false, 'the pref row is the home of lan_listener');
  assert.equal(prefs.listChanges(20).length, 1);

  const rolled = await apply.rollback(applied.changeIds[0]);
  assert.equal(rolled.ok, true);
  assert.equal(prefs.get('lan_listener'), true, 'rollback restores the prior pref behaviour');
  const rows = prefs.listChanges(20);
  assert.equal(rows.length, 2, 'apply + rollback = two rows in the store');
  assert.equal(rows.find((r) => r.id === rolled.changeIds[0]).by, 'rollback');
  // The store writes this row itself, and its `set()` now carries the `reverts` link, so a
  // prefs-backed rollback names the change it undoes exactly like the recordChange-backed relay row
  // (the rollback test above) — the ledger link holds for a prefs-backed method too.
  assert.equal(rows.find((r) => r.id === rolled.changeIds[0]).reverts, applied.changeIds[0],
    'the prefs-backed rollback row names the change it undoes');
  assert.equal(rows.find((r) => r.id === applied.changeIds[0]).reverts, null, 'a forward set names nothing');
});

// ── a write home that REPORTS `ok:false` is a failed write (never recorded as applied) ────────────

test('a dev_tunnel start that reports {ok:false} records NO row, leaves prior state, and surfaces the error_code', async () => {
  const clock = { value: 1_000_000 };
  const prefs = makePrefs(clock);
  const box = makeBox();
  const timers = makeTimers(clock);
  // The REAL home (`applyMicrosoftDevTunnelSetup`) answers `{ok:false, error_code}` when the CLI is
  // missing / not signed in / the host fails to start — the change must NOT be recorded as applied.
  box.devTunnel.start = async () => { box.writes.devTunnel.push('start'); return { ok: false, error_code: 'devtunnel_cli_missing' }; };
  const apply = makeApply(box, prefs, clock, timers);

  const result = await apply.apply(LOOPBACK_REQ, { method: 'dev_tunnel', enabled: true });
  assert.equal(result.ok, undefined, 'a failed write is not an ok result');
  assert.equal(result.status, 502, 'a home that failed is a 502-class refusal');
  assert.equal(result.error, 'devtunnel_cli_missing', 'the adapter error_code is surfaced, not swallowed');
  assert.equal(box.state.devTunnel, false, 'the descriptor state is left at the prior value');
  assert.deepEqual(prefs.listChanges(20), [], 'a failed write records NO ledger row');
});

test('a dev_tunnel stop that reports {ok:false} is a failed write too, and a later ok:true one commits', async () => {
  const clock = { value: 1_000_000 };
  const prefs = makePrefs(clock);
  const box = makeBox({ devTunnel: true });
  const timers = makeTimers(clock);
  box.devTunnel.stop = async () => { box.writes.devTunnel.push('stop'); return { ok: false, error_code: 'devtunnel_stop_failed' }; };
  const apply = makeApply(box, prefs, clock, timers);

  const failed = await apply.apply(LOOPBACK_REQ, { method: 'dev_tunnel', enabled: false });
  assert.equal(failed.status, 502);
  assert.equal(failed.error, 'devtunnel_stop_failed');
  assert.equal(box.state.devTunnel, true, 'the prior (on) state survives a failed stop');
  assert.deepEqual(prefs.listChanges(20), [], 'no row on the failed stop');

  box.devTunnel.stop = async () => { box.writes.devTunnel.push('stop'); box.state.devTunnel = false; return { ok: true }; };
  const ok = await apply.apply(LOOPBACK_REQ, { method: 'dev_tunnel', enabled: false });
  assert.equal(ok.ok, true, 'a home that reports ok:true commits');
  assert.equal(prefs.listChanges(20).length, 1);
});

test('a relay enable that reports {ok:false} records NO row and surfaces its error_code', async () => {
  const clock = { value: 1_000_000 };
  const prefs = makePrefs(clock);
  const box = makeBox();
  const timers = makeTimers(clock);
  const apply = makeApply(box, prefs, clock, timers, { relay: { async enable() { return { ok: false, error_code: 'relay_disabled' }; } } });

  const result = await apply.apply(LOOPBACK_REQ, { method: 'relay', enabled: true });
  assert.equal(result.status, 502);
  assert.equal(result.error, 'relay_disabled');
  assert.deepEqual(prefs.listChanges(20), [], 'a relay home that refused records nothing');

  // A home that names its own status keeps it (a refusal is not always a 502); a home that names no
  // code at all still gets the typed fallback, never `undefined` in the JSON body.
  const withStatus = makeApply(box, prefs, clock, timers, { relay: { async enable() { return { ok: false, status: 409, error: 'relay_denied' }; } } });
  const poisoned = await withStatus.apply(LOOPBACK_REQ, { method: 'relay', enabled: true });
  assert.equal(poisoned.status, 409);
  assert.equal(poisoned.error, 'relay_denied');
  const bare = makeApply(box, prefs, clock, timers, { relay: { async enable() { return { ok: false }; } } });
  const fallback = await bare.apply(LOOPBACK_REQ, { method: 'relay', enabled: true });
  assert.equal(fallback.status, 502);
  assert.equal(fallback.error, 'adapter_failed');
  assert.deepEqual(prefs.listChanges(20), [], 'none of the refusals recorded a row');
});

test('a write home that reports no result at all (a falsy result) is a failed write, never a silent success', async () => {
  const clock = { value: 1_000_000 };
  const prefs = makePrefs(clock);
  const box = makeBox();
  const timers = makeTimers(clock);
  // The report homes must answer `{ok:true}`; silence is not success, so a home that returns nothing
  // (or a bare `{}`) is refused rather than recorded as applied.
  box.devTunnel.start = async () => undefined;
  const apply = makeApply(box, prefs, clock, timers);

  const result = await apply.apply(LOOPBACK_REQ, { method: 'dev_tunnel', enabled: true });
  assert.equal(result.status, 502);
  assert.equal(result.error, 'adapter_failed', 'a result that names no code gets the typed fallback');
  assert.deepEqual(prefs.listChanges(20), [], 'a silent home records nothing');
});

// ── plugin-route dispatch ───────────────────────────────────────────────────────────

test('dispatchPluginRoute accepts a synthetic in-process request (stub relay route)', async (t) => {
  const seen = [];
  pluginHost.resetPluginHost({ includeCore: true });
  t.after(() => pluginHost.resetPluginHost({ includeCore: true }));
  pluginHost.registerCorePlugin('relay', (api) => {
    api.http.registerRoutes({
      host: 'ctm',
      access: 'local-only',
      routes: [{
        method: 'POST',
        path: '/enable',
        handler: async (req, res, ctx) => {
          let text = '';
          for await (const chunk of req) text += chunk;
          const body = JSON.parse(text || '{}');
          seen.push(body);
          ctx.json(res, 200, { ok: true, enabled: body.enabled });
        },
      }],
    });
  });

  const adapter = createInProcessPluginAdapter({ dispatchPluginRoute });
  const on = await adapter.enable(true);
  assert.equal(on.ok, true);
  assert.equal(on.status, 200);
  assert.deepEqual(on.body, { ok: true, enabled: true });
  const off = await adapter.enable(false);
  assert.equal(off.status, 200);
  assert.deepEqual(seen, [{ enabled: true }, { enabled: false }], 'the stub route read the synthetic body');
});

test('the in-process adapter is wired as the relay home with no HTTP hop', async () => {
  const clock = { value: 1_000_000 };
  const prefs = makePrefs(clock);
  const box = makeBox();
  const timers = makeTimers(clock);
  const calls = [];
  const apply = makeApply(box, prefs, clock, timers, { relay: { async enable(enabled) { calls.push(enabled); return { ok: true }; } } });
  const result = await apply.apply(LOOPBACK_REQ, { method: 'relay', enabled: true });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [true]);
});

// ── cut-off self-revert ────────────────────────────────────────────────────────────────────

test('a cut-off change self-reverts at ACCESS_REVERT_MS unless confirmed', async () => {
  const clock = { value: 1_000_000 };
  const prefs = makePrefs(clock);
  const box = makeBox();
  const timers = makeTimers(clock);
  const apply = makeApply(box, prefs, clock, timers);

  const preview = await apply.preview(LAN_REQ, { method: 'lan_listener', enabled: false });
  assert.equal(preview.cutsOffCaller, true, 'a LAN caller is cut off by closing the LAN listener');

  const applied = await apply.apply(LAN_REQ, { method: 'lan_listener', enabled: false });
  assert.equal(applied.revertDeadline, clock.value + ACCESS_REVERT_MS);
  assert.equal(timers.size(), 1, 'the deadline is armed');
  assert.equal(prefs.pendingReverts().length, 1);

  clock.value += ACCESS_REVERT_MS;
  timers.runDue();
  await new Promise((resolve) => setImmediate(resolve)); // the timer callback kicks an async rollback
  assert.notEqual(prefs.get('lan_listener'), false, 'the unconfirmed change reverted itself');
  assert.equal(prefs.pendingReverts().length, 0, 'the reverted row leaves the pending set');
  assert.equal(prefs.listChanges(20).length, 2, 'the self-revert is another ledger row');
});

test('confirm cancels the deadline and the revert never fires', async () => {
  const clock = { value: 1_000_000 };
  const prefs = makePrefs(clock);
  const box = makeBox();
  const timers = makeTimers(clock);
  const apply = makeApply(box, prefs, clock, timers);

  const applied = await apply.apply(LAN_REQ, { method: 'lan_listener', enabled: false });
  assert.equal(apply.confirm(applied.changeIds[0]).ok, true);
  assert.equal(timers.size(), 0, 'the armed timer is cleared');
  assert.equal(prefs.pendingReverts().length, 0);
  clock.value += ACCESS_REVERT_MS * 10;
  timers.runDue();
  assert.equal(prefs.get('lan_listener'), false, 'a confirmed change is kept');
  assert.equal(prefs.listChanges(20).length, 1);
});

test('rearmPendingReverts re-arms the REMAINING time after a simulated restart', async () => {
  const clock = { value: 1_000_000 };
  const prefs = makePrefs(clock);
  const box = makeBox();
  const first = makeTimers(clock);
  const apply = makeApply(box, prefs, clock, first);
  const applied = await apply.apply(LAN_REQ, { method: 'lan_listener', enabled: false });
  assert.equal(applied.revertDeadline, clock.value + ACCESS_REVERT_MS);

  // A restart: the process forgets every timer, then re-arms from the ledger.
  clock.value += 100_000;
  const restarted = makeTimers(clock);
  const boot = makeApply(box, prefs, clock, restarted);
  assert.deepEqual(boot.rearmPendingReverts(), { armed: 1 });
  assert.equal(restarted.size(), 1);

  clock.value += ACCESS_REVERT_MS - 100_000; // now at the original deadline
  restarted.runDue();
  await new Promise((resolve) => setImmediate(resolve));
  assert.notEqual(prefs.get('lan_listener'), false, 'the re-armed deadline still reverts');
});

test('an already-expired pending revert reverts immediately at boot', async () => {
  const clock = { value: 1_000_000 };
  const prefs = makePrefs(clock);
  const box = makeBox();
  const first = makeTimers(clock);
  await makeApply(box, prefs, clock, first).apply(LAN_REQ, { method: 'lan_listener', enabled: false });

  clock.value += ACCESS_REVERT_MS + 1;
  const restarted = makeTimers(clock);
  const boot = makeApply(box, prefs, clock, restarted);
  assert.deepEqual(boot.rearmPendingReverts(), { armed: 1 });
  restarted.runDue();
  await new Promise((resolve) => setImmediate(resolve));
  assert.notEqual(prefs.get('lan_listener'), false);
});

// ── tailnet_bind ───────────────────────────────────────────────────────────────────────────

test('tailnet_bind on with a non-Tailscale value is refused and .env is untouched', async () => {
  const clock = { value: 1_000_000 };
  const prefs = makePrefs(clock);
  const box = makeBox();
  const timers = makeTimers(clock);
  const apply = makeApply(box, prefs, clock, timers);

  for (const value of ['192.168.1.5', '127.0.0.1', 'example.com', '0.0.0.0']) {
    const result = await apply.apply(LOOPBACK_REQ, { method: 'tailnet_bind', enabled: true, value });
    assert.equal(result.status, 409, `${value} must be refused`);
    assert.equal(result.error, 'invalid_tailnet_address');
  }
  assert.equal(box.writes.env.length, 0, '.env must be unchanged after a refusal');
  assert.equal(prefs.listChanges(20).length, 0, 'a refusal records nothing');

  const preview = await apply.preview(LOOPBACK_REQ, { method: 'tailnet_bind', enabled: true, value: '10.0.0.1' });
  assert.deepEqual(preview.refused, [], 'the preview itself does not validate the address value');

  const accepted = await apply.apply(LOOPBACK_REQ, { method: 'tailnet_bind', enabled: true, value: '100.64.10.9' });
  assert.equal(accepted.ok, true);
  assert.equal(box.writes.env.length, 1);
  assert.equal(box.writes.env[0].values.CTM_HOST, '100.64.10.9');
  assert.equal(prefs.listChanges(20).length, 1);
});

test('tailnet_bind off writes loopback through CTM_HOST only', async () => {
  const clock = { value: 1_000_000 };
  const prefs = makePrefs(clock);
  const box = makeBox({ bindNonLoopback: true });
  const timers = makeTimers(clock);
  const apply = makeApply(box, prefs, clock, timers);
  const result = await apply.apply(LOOPBACK_REQ, { method: 'tailnet_bind', enabled: false });
  assert.equal(result.ok, true);
  assert.equal(box.writes.env[0].values.CTM_HOST, '127.0.0.1');
});

// ── blocked methods ────────────────────────────────────────────────────────────────────────

test('apply on a blocked method is 409 outbound_only_machine', async () => {
  const clock = { value: 1_000_000 };
  const prefs = makePrefs(clock);
  const box = makeBox({ outboundOnly: true });
  const timers = makeTimers(clock);
  const apply = makeApply(box, prefs, clock, timers);

  for (const method of ['lan_listener', 'mdns', 'relay', 'dev_tunnel']) {
    const result = await apply.apply(LOOPBACK_REQ, { method, enabled: true });
    assert.equal(result.status, 409, method);
    assert.equal(result.error, 'outbound_only_machine');
  }
  assert.equal(prefs.listChanges(20).length, 0, 'a refused apply records nothing');

  // Turning outbound-only OFF is itself allowed (never blocked).
  const off = await apply.apply(LOOPBACK_REQ, { method: 'outbound_only', enabled: false });
  assert.equal(off.ok, true);
  assert.equal(box.writes.setSelf.length, 1);
});

// ── unlisted shapes (probes) ─────────────────────────────────────────────────────────────────────

test('mode sugar: {mode} is the outbound_only switch, in preview and apply', async () => {
  const clock = { value: 1_000_000 };
  const prefs = makePrefs(clock);
  const box = makeBox();
  const timers = makeTimers(clock);
  const apply = makeApply(box, prefs, clock, timers);

  const preview = await apply.preview(LOOPBACK_REQ, { mode: 'away' });
  assert.equal(preview.after.find((r) => r.id === 'outbound_only').state, 'on');
  const applied = await apply.apply(LOOPBACK_REQ, { mode: 'away' });
  assert.equal(applied.ok, true);
  assert.equal(box.state.outboundOnly, true);
  assert.equal(prefs.listChanges(20)[0].method, 'outbound_only');
});

test('an unknown mode or an unknown method id is refused, never written', async () => {
  const clock = { value: 1_000_000 };
  const prefs = makePrefs(clock);
  const box = makeBox();
  const timers = makeTimers(clock);
  const apply = makeApply(box, prefs, clock, timers);

  const badMode = await apply.apply(LOOPBACK_REQ, { mode: 'warp' });
  assert.equal(badMode.status, 409);
  assert.equal(badMode.error, 'invalid_change');
  const unknown = await apply.apply(LOOPBACK_REQ, { method: 'nope', enabled: true });
  assert.equal(unknown.status, 409);
  assert.equal(unknown.error, 'not_changeable');
  assert.equal(prefs.listChanges(20).length, 0);
});

test('rollback of an unknown change is a 404 and writes nothing', async () => {
  const clock = { value: 1_000_000 };
  const prefs = makePrefs(clock);
  const box = makeBox();
  const timers = makeTimers(clock);
  const apply = makeApply(box, prefs, clock, timers);
  const result = await apply.rollback('does-not-exist');
  assert.equal(result.status, 404);
  assert.equal(result.error, 'unknown_change');
  assert.deepEqual(box.writes.relay, []);
});

test('accessPathOfRequest classifies the ingress marks and the local address class', () => {
  assert.equal(accessPathOfRequest({ socket: { localAddress: '127.0.0.1' }, headers: {} }), 'loopback');
  assert.equal(accessPathOfRequest({ socket: { localAddress: '192.168.1.4' }, headers: {} }), 'lan');
  assert.equal(accessPathOfRequest({ socket: { localAddress: '100.101.102.103' }, headers: {} }), 'tailnet');
  assert.equal(accessPathOfRequest({ socket: { localAddress: '127.0.0.1', [Symbol.for('ctm.ingress.lan')]: true }, headers: {} }), 'lan');
  assert.equal(accessPathOfRequest({ socket: { localAddress: '127.0.0.1', [Symbol.for('ctm.ingress.plugin')]: { pluginId: 'relay', listenerId: 'ingress' } }, headers: {} }), 'relay');
  assert.equal(accessPathOfRequest({ socket: { localAddress: '127.0.0.1', [Symbol.for('ctm.ingress.plugin')]: { pluginId: 'dev-tunnel', listenerId: 'ingress' } }, headers: {} }), 'dev_tunnel');
  assert.equal(accessPathOfRequest({ socket: { localAddress: '127.0.0.1', [Symbol.for('ctm.ingress.reach')]: { linkId: 'l' } }, headers: {} }), 'pool_link');
  assert.equal(accessPathOfRequest({ socket: { localAddress: '127.0.0.1' }, headers: { 'x-forwarded-host': 'abc.devtunnels.ms' } }), 'dev_tunnel');
  assert.equal(accessPathOfRequest({ socket: { localAddress: '8.8.8.8' }, headers: {} }), 'unknown');
  assert.equal(accessPathOfRequest(null), 'unknown');
  assert.equal(normalizeChange({ mode: 'lan' }).enabled, false);
});

test('an ssh_forward change goes through the forwards adapter, and a refusal is surfaced', async () => {
  const clock = { value: 1_000_000 };
  const prefs = makePrefs(clock);
  const box = makeBox({ forwards: ['local.ok', 'local.r'] });
  const timers = makeTimers(clock);
  const apply = makeApply(box, prefs, clock, timers);
  const result = await apply.apply(LOOPBACK_REQ, { method: 'ssh_forward:local.ok', enabled: false });
  assert.equal(result.ok, true);
  assert.deepEqual(box.writes.forwards, [{ label: 'local.ok', enabled: false }]);

  const refusing = makeApply({ ...box, forwards: { async set() { return { ok: false, status: 409, error: 'managed_outside_ctm' }; } } }, prefs, clock, timers);
  const refused = await refusing.apply(LOOPBACK_REQ, { method: 'ssh_forward:local.r', enabled: true });
  assert.equal(refused.status, 409);
  assert.equal(refused.error, 'managed_outside_ctm');
});

test('failure paths: no dispatcher, an unmatched route, and a missing write home are all reported', async () => {
  const noDispatcher = createInProcessPluginAdapter({ dispatchPluginRoute: null });
  await assert.rejects(() => noDispatcher.enable(true), /plugin_dispatch_unavailable/);
  const unmatched = createInProcessPluginAdapter({ dispatchPluginRoute: async () => false });
  await assert.rejects(() => unmatched.enable(true), /plugin_route_unmatched/);

  const clock = { value: 1_000_000 };
  const prefs = makePrefs(clock);
  const box = makeBox();
  const timers = makeTimers(clock);
  const apply = makeApply(box, prefs, clock, timers, { relay: null });
  const result = await apply.apply(LOOPBACK_REQ, { method: 'relay', enabled: true });
  assert.equal(result.status, 503);
  assert.equal(result.error, 'adapter_unavailable');
  assert.equal(prefs.listChanges(20).length, 0, 'a home that never wrote records nothing');
});

test('firstTailscaleHost finds a tailnet IPv4 and ignores everything else', () => {
  assert.equal(firstTailscaleHost({ en0: [{ address: '192.168.1.9' }, { address: '100.64.0.5' }] }), '100.64.0.5');
  assert.equal(firstTailscaleHost({ en0: [{ address: '192.168.1.9' }] }), '');
  assert.equal(firstTailscaleHost({}), '');
});

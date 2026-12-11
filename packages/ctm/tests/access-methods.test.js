'use strict';

// @test-inputs: ../lib/access-methods.js ../lib/access-methods/launch-agents.js ../lib/access-methods/tailscale-probe.js ../lib/transport-security.js ../lib/api/access-methods.js

// Unit tests for the READ-ONLY descriptor behind GET /api/access-methods and the thin route
// that publishes it.
//
//   - a normal fixture box reports the methods in the declared order (info rows stay info)
//   - outbound-only in force BLOCKS the managed methods (blocked / blockedBy) and pool_links.detail lists the mesh
//   - tailnet_bind.pendingRestart is true when the served CTM_HOST class ≠ the bound class
//   - a fixture LaunchAgents dir with one -L and one -R plist → one switchable row + one managed_outside_ctm
//   - the scope conflicts are produced from their fixtures
//   - no absolute home path appears in any source.where
//
// Tier: UNIT. Every reader is injected (the descriptor is pure given its deps); the one external seam the
// LaunchAgents fixture exercises — plutil/launchctl — is a fake execFile, so no launchd, plist or port is touched
// and no child process is spawned. A temp dir holds two plist files the real launch-agents adapter
// lists; the route module is driven through its exported handler with an injected dep builder.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads (the legacy
// brand is private data read at run time; a test must never spell the product's former one).
require('./helpers/legacy-brand-fixture');

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  buildAccessMethods, ACCESS_METHOD_ORDER, ACCESS_REVERT_MS, TAILSCALE_PROBE_TIMEOUT_MS, classOfHost,
} = require('../lib/access-methods');
const launchAgents = require('../lib/access-methods/launch-agents');
const api = require('../lib/api/access-methods');
// The old label domain (`com.<legacy brand>.*`) comes from the module under test, never a literal.
const { LEGACY_LABEL_DOMAIN } = launchAgents;

const RELAY_ON = { methods: [{ pluginId: 'relay', enabled: true, availability: 'available' }] };

/**
 * The deps object, every reader a fake. Defaults are the boring box: loopback bind, nothing
 * serving, no relay snapshot, no tunnel, no forwards, no Tailscale, no links. Each test overrides
 * only what it is about.
 */
function depsFixture(overrides = {}) {
  return {
    instanceId: 'inst-1',
    platform: 'darwin',
    now: () => 1_700_000_000_000,
    env: { CTM_HOST: '', CTM_ALLOWED_ORIGINS: '' },
    prefs: { get: () => null, listChanges: () => [] },
    machineSelf: {},
    outboundOnlyInForce: () => false,
    boundPrimaryHost: () => '127.0.0.1',
    outboundOnlyPendingRestart: () => false,
    lanSnapshot: () => ({ serving: false }),
    lanEnabled: () => true,
    mdnsEnabled: () => true,
    mdnsAdvertising: () => false,
    accessStatus: async () => ({ methods: [] }),
    devTunnelState: () => null,
    launchAgents: { list: async () => [], loaded: async () => false },
    tailscaleServe: async () => null,
    linkStatus: () => ({ inForce: false, links: [], isolated: false }),
    fileExists: async () => false,
    dataDir: '',
    // mode / offHomeLan:
    appliedOutboundShape: () => false,
    peerPath: { lastPath: () => null, directRecentlyFailed: () => false },
    coordinatorOrigin: () => '',
    lanAddresses: () => [{ interface: 'en0', address: '192.168.1.20', netmask: '255.255.255.0' }],
    ...overrides,
  };
}

function byId(descriptor, id) {
  const row = descriptor.methods.find((r) => r.id === id);
  assert.ok(row, `expected a ${id} row`);
  return row;
}

// ───────────────────────────────────────────────────────────────────────────────────────────────── ─────────────────────────────────────────────────────────────────────────────────────────

test('a fixture box reports every method in the fixed order, info rows kept info', async () => {
  const descriptor = await buildAccessMethods(depsFixture({
    boundPrimaryHost: () => '100.64.10.9',
    env: { CTM_HOST: '100.64.10.9' },
    lanSnapshot: () => ({ serving: true }),
    mdnsAdvertising: () => true,
    accessStatus: async () => RELAY_ON,
    devTunnelState: () => ({ tunnel_id: 't-1', desired_running: true }),
    launchAgents: {
      list: async () => [{ label: 'local.box-forward', args: ['ssh', '-N', '-L', '3500:localhost:3000', 'peer-a'], disabled: false }],
      loaded: async () => true,
    },
    tailscaleServe: async () => ({ serve: true, funnel: false }),
  }));

  assert.equal(descriptor.schema, 1);
  assert.equal(descriptor.instanceId, 'inst-1');
  assert.equal(descriptor.checkedAt, 1_700_000_000_000);
  assert.deepEqual(descriptor.methods.map((r) => r.id), [
    'outbound_only', 'pool_links', 'tailnet_bind', 'lan_listener', 'mdns', 'relay', 'dev_tunnel',
    'ssh_forward:local.box-forward', 'tailscale_serve',
  ], 'the ORDER constant is the wire order');
  // The descriptor spells the tail of the list from pool_links on — the outbound-only switch leads it.
  assert.deepEqual(descriptor.methods.slice(1).map((r) => r.id), [
    'pool_links', 'tailnet_bind', 'lan_listener', 'mdns', 'relay', 'dev_tunnel',
    'ssh_forward:local.box-forward', 'tailscale_serve',
  ]);
  assert.deepEqual(ACCESS_METHOD_ORDER, [
    'outbound_only', 'pool_links', 'tailnet_bind', 'lan_listener', 'mdns', 'relay', 'dev_tunnel',
    'ssh_forward', 'tailscale_serve',
  ]);

  assert.equal(byId(descriptor, 'pool_links').kind, 'info');
  assert.equal(byId(descriptor, 'pool_links').changeable, false);
  assert.equal(byId(descriptor, 'tailscale_serve').kind, 'info');
  assert.equal(byId(descriptor, 'tailscale_serve').changeable, false);

  // apply is static per method — the bind is the one restart-gated row.
  for (const row of descriptor.methods) {
    assert.equal(row.apply, row.id === 'tailnet_bind' ? 'restart' : 'live', row.id);
    assert.equal(typeof row.exposes.sentence, 'string', row.id);
    assert.ok(row.exposes.sentence.length > 0, row.id);
  }
  assert.equal(ACCESS_REVERT_MS, 120_000);
  assert.equal(TAILSCALE_PROBE_TIMEOUT_MS, 3000);
});

test('an off row sentence is "When on, " + lowercase-first; audiences are the fixed ones', async () => {
  const descriptor = await buildAccessMethods(depsFixture());
  const lan = byId(descriptor, 'lan_listener');
  assert.equal(lan.state, 'off');
  assert.equal(lan.exposes.audience, 'lan');
  assert.equal(
    lan.exposes.sentence,
    'When on, pool members on the same Wi-Fi or LAN can connect directly. Others are refused.',
  );
  assert.equal(byId(descriptor, 'relay').exposes.audience, 'internet');
  assert.equal(byId(descriptor, 'tailnet_bind').exposes.audience, 'tailnet');
  assert.equal(byId(descriptor, 'pool_links').exposes.audience, 'pool_links');
  assert.equal(byId(descriptor, 'outbound_only').exposes.audience, 'pool_links');
});

// ───────────────────────────────────────────────────────────────────────────────────────────────── ─────────────────────────────────────────────────────────────────────────────────────────

test('outbound-only blocks every non-loopback method and pool_links.detail lists the mesh', async () => {
  const descriptor = await buildAccessMethods(depsFixture({
    outboundOnlyInForce: () => true,
    boundPrimaryHost: () => '100.64.10.9',
    env: { CTM_HOST: '100.64.10.9' },
    linkStatus: () => ({
      inForce: true,
      links: [{ peerId: 'peer-a', state: 'linked', since: 5 }, { peerId: 'peer-b', state: 'no_url', since: 0 }],
      isolated: false,
    }),
    accessStatus: async () => RELAY_ON,
    devTunnelState: () => ({ tunnel_id: 't-1', desired_running: true }),
    lanSnapshot: () => ({ serving: true }),
    mdnsAdvertising: () => true,
  }));

  assert.equal(descriptor.outboundOnly, true);
  for (const id of ['tailnet_bind', 'lan_listener', 'mdns', 'relay', 'dev_tunnel']) {
    const row = byId(descriptor, id);
    assert.equal(row.state, 'blocked', id);
    assert.equal(row.blockedBy, 'outbound_only', id);
    assert.equal(row.reason, 'outbound_only_machine', id);
    assert.equal(row.changeable, false, `${id} must not be switchable while blocked`);
    assert.match(row.exposes.sentence, /^When on, /, id);
  }
  assert.equal(byId(descriptor, 'outbound_only').state, 'on');
  assert.equal(byId(descriptor, 'outbound_only').pendingRestart, false);
  assert.deepEqual(byId(descriptor, 'pool_links').detail.links.map((l) => l.peerId), ['peer-a', 'peer-b']);
  assert.deepEqual(byId(descriptor, 'pool_links').detail.links.map((l) => l.state), ['linked', 'no_url']);
});

test('with a loopback bind, outbound-only still blocks the other methods (a loopback bind is already off)', async () => {
  const descriptor = await buildAccessMethods(depsFixture({
    outboundOnlyInForce: () => true,
    boundPrimaryHost: () => '127.0.0.1',
    env: { CTM_HOST: '' },
    accessStatus: async () => RELAY_ON,
  }));
  // A loopback-only method: outbound-only does not "block" it — it reads off, not blocked. It
  // is blocked only when the bind is non-loopback.
  assert.equal(byId(descriptor, 'tailnet_bind').state, 'off');
  assert.equal(byId(descriptor, 'tailnet_bind').blockedBy, null);
  for (const id of ['lan_listener', 'mdns', 'relay', 'dev_tunnel']) {
    assert.equal(byId(descriptor, id).state, 'blocked', id);
    assert.equal(byId(descriptor, id).reason, 'outbound_only_machine', id);
  }
});

// ───────────────────────────────────────────────────────────────────────────────────────────────── ─────────────────────────────────────────────────────────────────────────────────────────

test('tailnet_bind.pendingRestart tracks served CTM_HOST class vs bound class', async () => {
  const pending = await buildAccessMethods(depsFixture({
    boundPrimaryHost: () => '127.0.0.1',
    env: { CTM_HOST: '100.64.10.9' },
  }));
  assert.equal(byId(pending, 'tailnet_bind').pendingRestart, true);
  assert.deepEqual(byId(pending, 'tailnet_bind').detail, { servedClass: 'tailnet', boundClass: 'loopback' });

  const settled = await buildAccessMethods(depsFixture({
    boundPrimaryHost: () => '100.64.10.9',
    env: { CTM_HOST: '100.64.10.9' },
  }));
  assert.equal(byId(settled, 'tailnet_bind').pendingRestart, false);
  assert.equal(byId(settled, 'tailnet_bind').state, 'on');

  // outboundOnlyPendingRestart alone also marks the bind as restart-pending.
  const forced = await buildAccessMethods(depsFixture({
    boundPrimaryHost: () => '127.0.0.1',
    outboundOnlyInForce: () => true,
    outboundOnlyPendingRestart: () => true,
  }));
  assert.equal(byId(forced, 'outbound_only').pendingRestart, true);
});

test('classOfHost classifies loopback / tailnet / other and never returns a literal', () => {
  assert.equal(classOfHost('127.0.0.1'), 'loopback');
  assert.equal(classOfHost('::1'), 'loopback');
  assert.equal(classOfHost(''), 'loopback');
  assert.equal(classOfHost('100.64.1.2'), 'tailnet');
  assert.equal(classOfHost('fd7a:115c:a1e0::1'), 'tailnet');
  assert.equal(classOfHost('10.0.0.5'), 'other');
  assert.equal(classOfHost('192.168.1.20'), 'other');
});

// ───────────────────────────────────────────────────────────────────────────────────────────────── ─────────────────────────────────────────────────────────────────────────────────────────

test('a fixture LaunchAgents dir yields one switchable -L row and one managed_outside_ctm -R row', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-access-methods-la-'));
  try {
    const dir = path.join(home, 'Library', 'LaunchAgents');
    fs.mkdirSync(dir, { recursive: true });
    const lPath = path.join(dir, 'local.box-forward.plist');
    const rPath = path.join(dir, 'local.reverse.plist');
    fs.writeFileSync(lPath, '');
    fs.writeFileSync(rPath, '');
    const plists = {
      [lPath]: { Label: 'local.box-forward', ProgramArguments: ['/usr/bin/ssh', '-N', '-L', '3500:localhost:3000', 'peer-a'] },
      [rPath]: { Label: 'local.reverse', ProgramArguments: ['/usr/bin/ssh', '-N', '-R', '4000:localhost:4000', 'peer-b'] },
    };
    // The one external seam: plutil must return each plist's JSON and launchctl must report loaded.
    const execFile = (file, args, opts, cb) => {
      if (file === 'plutil') {
        const parsed = plists[args[args.length - 1]];
        return parsed ? cb(null, JSON.stringify(parsed)) : cb(new Error('no plist'), '');
      }
      if (file === 'launchctl') return cb(null, '');
      return cb(new Error('unexpected program'), '');
    };
    const reader = launchAgents.createLaunchAgentReader({ execFile, platform: 'darwin', homeDir: home, uid: 501 });

    const descriptor = await buildAccessMethods(depsFixture({ launchAgents: reader }));
    const rows = descriptor.methods.filter((r) => r.id.startsWith('ssh_forward:'));
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => r.id).sort(), ['ssh_forward:local.box-forward', 'ssh_forward:local.reverse']);

    const lRow = rows.find((r) => r.id === 'ssh_forward:local.box-forward');
    assert.equal(lRow.changeable, true);
    assert.equal(lRow.state, 'on');
    assert.equal(lRow.reason, null);
    assert.equal(lRow.label, 'Forward to peer-a');
    assert.deepEqual(lRow.detail.forwards, [{ localPort: 3500, remoteHostClass: 'loopback', remotePort: 3000 }]);
    assert.equal(lRow.detail.peerLabel, 'peer-a');

    const rRow = rows.find((r) => r.id === 'ssh_forward:local.reverse');
    assert.equal(rRow.changeable, false, 'a -R forward is never switched by CTM');
    assert.equal(rRow.reason, 'managed_outside_ctm');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a non-darwin box emits no ssh_forward rows at all', async () => {
  const descriptor = await buildAccessMethods(depsFixture({
    platform: 'linux',
    launchAgents: {
      list: async () => [{ label: 'local.box-forward', args: ['ssh', '-N', '-L', '3500:localhost:3000', 'peer-a'], disabled: false }],
      loaded: async () => true,
    },
  }));
  assert.equal(descriptor.methods.some((r) => r.id.startsWith('ssh_forward:')), false);
});

test('classifies -L/-R/RemoteForward/protected labels exactly as the fence requires', () => {
  const light = { candidate: true, changeable: true, reason: null };
  assert.deepEqual(pick(launchAgents.classifySshPlist({ label: 'local.ok', args: ['ssh', '-N', '-L', '1:localhost:2', 'p'] })), light);
  assert.equal(launchAgents.classifySshPlist({ label: 'local.r', args: ['ssh', '-N', '-R', '1:localhost:2', 'p'] }).changeable, false);
  assert.equal(launchAgents.classifySshPlist({ label: 'local.d', args: ['ssh', '-N', '-D', '1080', 'p'] }).changeable, false);
  assert.equal(launchAgents.classifySshPlist({ label: 'local.w', args: ['ssh', '-N', '-W', 'host:22', 'p'] }).changeable, false);
  assert.equal(launchAgents.classifySshPlist({ label: 'com.ctm.agent', args: ['ssh', '-N', '-L', '1:localhost:2', 'p'] }).changeable, false);
  assert.equal(launchAgents.classifySshPlist({ label: `com.${LEGACY_LABEL_DOMAIN}.x`, args: ['ssh', '-N', '-L', '1:localhost:2', 'p'] }).changeable, false);
  assert.equal(launchAgents.classifySshPlist({ label: 'not-ssh', args: ['/bin/sh', '-c', 'true'] }).candidate, false);
  function pick(v) { return { candidate: v.candidate, changeable: v.changeable, reason: v.reason }; }
});

// ───────────────────────────────────────────────────────────────────────────────────────────────── ─────────────────────────────────────────────────────────────────────────────────────────

test('the three conflicts are produced from their fixtures', async () => {
  // 1. allowed_origin_without_tunnel — a dev-tunnel origin still allowed while the tunnel is off.
  const originConflict = await buildAccessMethods(depsFixture({
    env: { CTM_HOST: '', CTM_ALLOWED_ORIGINS: 'https://abc-1.devtunnels.ms,https://example.test' },
    devTunnelState: () => null,
  }));
  const c1 = originConflict.conflicts.find((c) => c.kind === 'allowed_origin_without_tunnel');
  assert.ok(c1, JSON.stringify(originConflict.conflicts));
  assert.deepEqual(c1.methods, ['dev_tunnel']);

  // 2. ingress_socket_without_policy — the relay ingress socket exists while the relay is off.
  const socketPath = path.join('/tmp/ctm-access-methods-fixture', 'relay', 'ingress.sock');
  const socketConflict = await buildAccessMethods(depsFixture({
    dataDir: '/tmp/ctm-access-methods-fixture',
    accessStatus: async () => ({ methods: [] }),
    fileExists: async (p) => p === socketPath,
  }));
  const c2 = socketConflict.conflicts.find((c) => c.kind === 'ingress_socket_without_policy');
  assert.ok(c2, JSON.stringify(socketConflict.conflicts));
  assert.deepEqual(c2.methods, ['relay']);

  // 3. forward_superseded_by_link — a forward is up while outbound-only rides a live link.
  const forwardConflict = await buildAccessMethods(depsFixture({
    outboundOnlyInForce: () => true,
    linkStatus: () => ({ inForce: true, links: [{ peerId: 'peer-a', state: 'linked', since: 5 }], isolated: false }),
    launchAgents: {
      list: async () => [{ label: 'local.box-forward', args: ['ssh', '-N', '-L', '3500:localhost:3000', 'peer-a'], disabled: false }],
      loaded: async () => true,
    },
  }));
  const c3 = forwardConflict.conflicts.find((c) => c.kind === 'forward_superseded_by_link');
  assert.ok(c3, JSON.stringify(forwardConflict.conflicts));
  assert.deepEqual(c3.methods, ['ssh_forward:local.box-forward']);

  // A box that disagrees on nothing reports an empty conflicts[] (only real disagreements).
  const clean = await buildAccessMethods(depsFixture({ devTunnelState: () => ({ tunnel_id: 't-1', desired_running: true }) }));
  assert.deepEqual(clean.conflicts, []);
});

// ───────────────────────────────────────────────────────────────────────────────────────────────── ──────────────────────────────────────────────────────────────────────────────────────────

test('a method whose state cannot be read is unknown with a reason, never absent', async () => {
  const descriptor = await buildAccessMethods(depsFixture({
    accessStatus: async () => null,
    tailscaleServe: async () => null,
  }));
  const relay = byId(descriptor, 'relay');
  assert.equal(relay.state, 'unknown');
  assert.equal(relay.reason, 'read_failed');

  const serve = byId(descriptor, 'tailscale_serve');
  assert.equal(serve.state, 'unknown');
  assert.equal(serve.reason, 'tailscale_cli_unavailable');
});

test('dev_tunnel with no tunnel id is off + not_set_up and not switchable here', async () => {
  const descriptor = await buildAccessMethods(depsFixture({ devTunnelState: () => null }));
  const tunnel = byId(descriptor, 'dev_tunnel');
  assert.equal(tunnel.state, 'off');
  assert.equal(tunnel.reason, 'not_set_up');
  assert.equal(tunnel.changeable, false);
});

test('relay is on iff enabled && availability ok; the last ledger row rides the row', async () => {
  const descriptor = await buildAccessMethods(depsFixture({
    accessStatus: async () => RELAY_ON,
    prefs: {
      get: () => null,
      listChanges: () => [
        { id: 'chg-2', at: 20, method: 'relay' },
        { id: 'chg-1', at: 10, method: 'lan_listener' },
      ],
    },
  }));
  assert.equal(byId(descriptor, 'relay').state, 'on');
  assert.deepEqual(byId(descriptor, 'relay').lastChange, { changeId: 'chg-2', at: 20 });
  assert.deepEqual(byId(descriptor, 'lan_listener').lastChange, { changeId: 'chg-1', at: 10 });
  assert.equal(byId(descriptor, 'mdns').lastChange, null);
  assert.equal(descriptor.changes.length, 2);
});

test('an unreadable reader degrades to the row default instead of failing the descriptor', async () => {
  const descriptor = await buildAccessMethods(depsFixture({
    lanSnapshot: () => { throw new Error('boom'); },
    accessStatus: async () => { throw new Error('boom'); },
    launchAgents: { list: async () => { throw new Error('boom'); }, loaded: async () => false },
  }));
  assert.equal(byId(descriptor, 'lan_listener').state, 'off');
  assert.equal(byId(descriptor, 'relay').state, 'unknown');
});

// ───────────────────────────────────────────────────────────────────────────────────────────────── ─────────────────────────────────────────────────────────────────────────────────────────

test('no source.where carries an absolute path, the home dir, or an address', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-access-methods-home-'));
  // The test needs the shape (an ssh -L forward to another host), not a LAN address: a TEST-NET-1
  // address (RFC 5737) is enough for the "no literal address in the payload" assertion.
  const forwardHost = '192.0.2.7';
  try {
    const dir = path.join(home, 'Library', 'LaunchAgents');
    fs.mkdirSync(dir, { recursive: true });
    const withIp = path.join(dir, 'local.ip.plist');
    fs.writeFileSync(withIp, '');
    const execFile = (file, args, opts, cb) => {
      if (file === 'plutil') {
        return cb(null, JSON.stringify({
          Label: 'local.ip',
          ProgramArguments: ['/usr/bin/ssh', '-N', '-L', `3500:${forwardHost}:3000`, forwardHost],
        }));
      }
      if (file === 'launchctl') return cb(null, '');
      return cb(new Error('nope'), '');
    };
    const reader = launchAgents.createLaunchAgentReader({ execFile, platform: 'darwin', homeDir: home, uid: 501 });
    const descriptor = await buildAccessMethods(depsFixture({
      launchAgents: reader,
      devTunnelState: () => ({ tunnel_id: 't-1', desired_running: true }),
      accessStatus: async () => RELAY_ON,
      dataDir: home,
      fileExists: async () => true,
    }));

    for (const row of descriptor.methods) {
      const where = row.source.where;
      assert.equal(typeof where, 'string', row.id);
      assert.ok(!path.isAbsolute(where), `${row.id} source.where must be a class, not a path: ${where}`);
      assert.ok(!where.includes(home), `${row.id} leaks the fixture dir`);
      assert.ok(!/\/(?:Users|home|private|var|tmp)\//.test(where), `${row.id}: ${where}`);
      assert.ok(!/\d{1,3}(?:\.\d{1,3}){3}/.test(where), `${row.id} leaks an address: ${where}`);
    }
    // The whole payload must be free of the fixture dir and of any literal address.
    const serialized = JSON.stringify(descriptor);
    assert.ok(!serialized.includes(home), 'the payload leaks the LaunchAgents dir');
    assert.ok(!serialized.includes(forwardHost), 'the payload leaks an address');
    assert.ok(!serialized.includes('/Users/'), 'the payload leaks a home path');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ── mode / modeOptions / offHomeLan ───────────────────────────────────────────────────────────────

test('mode.stored is away iff outbound-only is in force; the two-mode copy rides modeOptions', async () => {
  const normal = await buildAccessMethods(depsFixture());
  // A box whose fact is off is in mode lan, current and applied, nothing pending.
  assert.deepEqual(normal.mode, { stored: 'lan', applied: 'lan', pending: false, restartRequired: false });
  assert.deepEqual(normal.modeOptions.map((o) => o.id), ['lan', 'away'], 'order');
  assert.deepEqual(normal.modeOptions.map((o) => o.current), [true, false]);

  // stored = away iff outboundOnlyInForce(). Both modeOptions entries carry the fixed copy.
  const away = await buildAccessMethods(depsFixture({ outboundOnlyInForce: () => true }));
  assert.equal(away.mode.stored, 'away');
  const [lanOpt, awayOpt] = away.modeOptions;
  assert.equal(lanOpt.label, 'On my home network (LAN): connect both ways');
  assert.equal(
    lanOpt.exposes,
    'Other pool boxes on the same network can open this box, and this box can open them. '
      + 'If you turned them on, the tailnet address, relay and tunnels also work (see Advanced).',
  );
  assert.equal(awayOpt.label, 'Away from home: outbound only (no tunnel)');
  assert.equal(
    awayOpt.exposes,
    'This box opens no door to anyone. It only dials out to the pool, and the pool reaches it through '
      + 'those connections. The tailnet address, local network, announce, relay and tunnels are all off.',
  );
  // Both restart lines are the same fixed sentence.
  for (const opt of away.modeOptions) {
    assert.equal(opt.restart, 'Switching to this mode needs a restart of CTM on this box.');
  }
  // The current flag follows the STORED mode.
  assert.deepEqual(away.modeOptions.map((o) => o.current), [false, true]);
});

test('(shape): applied is the boot shape, so a live flip reads pending until a restart catches up', async () => {
  // The fact was just set on a process that booted in lan: stored away, applied lan, pending true.
  const justSet = await buildAccessMethods(depsFixture({
    outboundOnlyInForce: () => true, appliedOutboundShape: () => false,
  }));
  assert.deepEqual(justSet.mode, { stored: 'away', applied: 'lan', pending: true, restartRequired: true });

  // After the restart the running process is shaped away: stored away, applied away, nothing pending.
  const restarted = await buildAccessMethods(depsFixture({
    outboundOnlyInForce: () => true, appliedOutboundShape: () => true,
  }));
  assert.deepEqual(restarted.mode, { stored: 'away', applied: 'away', pending: false, restartRequired: false });

  // The other direction: the fact was just turned OFF on a process that booted away.
  const turnedOff = await buildAccessMethods(depsFixture({
    outboundOnlyInForce: () => false, appliedOutboundShape: () => true,
  }));
  assert.deepEqual(turnedOff.mode, { stored: 'lan', applied: 'away', pending: true, restartRequired: true });
});

test('offHomeLan.signal — coordinator_via_tunnel, then no_private_lan_address, then null', async () => {
  const ORIGIN = 'https://box-b.relay.example.test';

  // Primary: the path table says the coordinator dial is won by a tunnel AND the direct dial failed.
  const viaTunnel = await buildAccessMethods(depsFixture({
    coordinatorOrigin: () => ORIGIN,
    peerPath: {
      lastPath: () => ({ origin: ORIGIN, path: 'via:coord-1' }),
      directRecentlyFailed: () => true,
    },
    lanAddresses: () => [],
  }));
  assert.equal(viaTunnel.offHomeLan.signal, 'coordinator_via_tunnel');
  assert.equal(viaTunnel.offHomeLan.checkedAt, 1_700_000_000_000);

  // Fallback: no address at all and no via-tunnel read -> no_private_lan_address.
  const noAddress = await buildAccessMethods(depsFixture({
    coordinatorOrigin: () => ORIGIN,
    peerPath: { lastPath: () => ({ path: 'direct' }), directRecentlyFailed: () => true },
    lanAddresses: () => [],
  }));
  assert.equal(noAddress.offHomeLan.signal, 'no_private_lan_address');

  // A via path whose DIRECT dial did not fail recently is NOT the signal; an address present -> null.
  const viaNoFail = await buildAccessMethods(depsFixture({
    coordinatorOrigin: () => ORIGIN,
    peerPath: { lastPath: () => ({ path: 'via:coord-1' }), directRecentlyFailed: () => false },
    lanAddresses: () => [{ interface: 'en0', address: '192.168.1.20' }],
  }));
  assert.equal(viaNoFail.offHomeLan.signal, null);

  // No coordinator origin and an address present -> null (nothing to suggest).
  const noCoordinator = await buildAccessMethods(depsFixture({ coordinatorOrigin: () => '' }));
  assert.equal(noCoordinator.offHomeLan.signal, null);
});

test('a probing reader that throws yields signal null or the honest fallback, never a throw', async () => {
  // coordinatorOrigin throws -> no primary read; lanAddresses throws -> "unknown", not "no address".
  const bothThrow = await buildAccessMethods(depsFixture({
    coordinatorOrigin: () => { throw new Error('boom'); },
    lanAddresses: () => { throw new Error('boom'); },
  }));
  assert.equal(bothThrow.offHomeLan.signal, null);

  // lastPath throws -> not a via path; the fallback then measures the (empty) address list.
  const lastPathThrows = await buildAccessMethods(depsFixture({
    coordinatorOrigin: () => 'https://box-b.relay.example.test',
    peerPath: { lastPath: () => { throw new Error('boom'); }, directRecentlyFailed: () => { throw new Error('boom'); } },
    lanAddresses: () => [],
  }));
  assert.equal(lastPathThrows.offHomeLan.signal, 'no_private_lan_address');
});

test('the descriptor path writes nothing — no change row, no machine-self write', async () => {
  let recorded = 0;
  let selfWritten = 0;
  const base = depsFixture({
    outboundOnlyInForce: () => true,
    prefs: { get: () => null, listChanges: () => [], recordChange: () => { recorded += 1; } },
    machineSelf: { current: () => ({}), setSelf: () => { selfWritten += 1; } },
  });
  // A write-trapping view of deps: a descriptor that mutated its deps would throw under strict mode.
  const trapped = new Proxy(base, {
    set() { throw new Error('descriptor wrote to deps'); },
    defineProperty() { throw new Error('descriptor defined on deps'); },
    deleteProperty() { throw new Error('descriptor deleted from deps'); },
  });
  const descriptor = await buildAccessMethods(trapped);
  assert.equal(descriptor.mode.stored, 'away');
  assert.equal(recorded, 0, 'recordChange never runs on the descriptor path');
  assert.equal(selfWritten, 0, 'setSelf never runs on the descriptor path');
  // The fixture objects the readers handed over are unchanged.
  assert.deepEqual(base.env, { CTM_HOST: '', CTM_ALLOWED_ORIGINS: '' });
  assert.deepEqual(base.machineSelf.current(), {});
});

// ── the route (lib/api/access-methods.js) ────────────────────────────────────────────────────────

function fakeRes() {
  const res = {
    status: null, headers: null, body: '', headersSent: false, ended: false,
    setHeader() {},
    writeHead(status, headers) { res.status = status; res.headers = headers; res.headersSent = true; return res; },
    end(chunk) { if (chunk !== undefined) res.body += String(chunk); res.ended = true; },
  };
  return res;
}

test('the GET answers 200 with the descriptor, no-store, and 500 on a failed read', async () => {
  api.configure({ buildDeps: () => depsFixture({ instanceId: 'route-box' }), sendJsonResponse: null });
  const ok = fakeRes();
  await api.handleAccessMethodsGet({ method: 'GET' }, ok, new URL('http://localhost/api/access-methods'));
  assert.equal(ok.status, 200);
  const payload = JSON.parse(ok.body);
  assert.equal(payload.instanceId, 'route-box');
  assert.equal(payload.schema, 1);
  assert.equal(ok.headers['Cache-Control'], 'no-store', 'per-box state is never cacheable');

  api.configure({ buildDeps: () => { throw new Error('reader exploded'); }, sendJsonResponse: null });
  const bad = fakeRes();
  await api.handleAccessMethodsGet({ method: 'GET' }, bad, new URL('http://localhost/api/access-methods'));
  assert.equal(bad.status, 500);
  assert.equal(JSON.parse(bad.body).error, 'access_methods_read_failed');
});

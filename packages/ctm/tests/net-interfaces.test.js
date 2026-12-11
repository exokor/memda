'use strict';

// @test-inputs: ../../shared/platform/net-interfaces.js

// The structural "is this interface hardware-backed?" rule — the OS's OWN registry (Linux sysfs,
// macOS NetworkInterfaces.plist), never an interface-name list.
//
// Tier: unit. Every read is a fixture sysfs tree / fixture plist under a temp dir (H-7: never
// in-tree), nothing binds and nothing dials, and no address appears in this file at all (the
// registry classifies INTERFACES; addresses are lib/lan-listener.js's business and are assembled at
// run time there).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { loadInterfaceRegistry, _resetRegistryWarningForTests } = require('@memda/shared/platform/net-interfaces');

const WARN_LINE = '[lan-listener] interface registry unavailable (darwin): advertising every private address';

let tmpRoot = '';

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lan-registry-'));
});

after(() => {
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

/** A directory (parents included) under `root`; returns its path. */
function dir(root, ...segments) {
  const target = path.join(root, ...segments);
  fs.mkdirSync(target, { recursive: true });
  return target;
}

/**
 * Run `fn` with `console.warn` captured, and return the lines it printed (the registry's "unknown"
 * notice is process-global, so every case that counts lines resets the latch first).
 */
async function captureWarnings(fn) {
  const lines = [];
  const original = console.warn;
  console.warn = (...args) => { lines.push(args.map(String).join(' ')); };
  try {
    await fn();
  } finally {
    console.warn = original;
  }
  return lines;
}

/**
 * A fixture sysfs net class tree in the kernel's own shape: a real NIC carries a `device` symlink to
 * its bus device, a bridge carries `bridge/` plus one entry per port under `brif/`, a bond carries
 * `lower_<name>` entries, and a virtual netdev (veth, wireguard) carries none of them.
 */
function buildSysfs(root) {
  const busDevice = dir(root, 'bus-device');
  const nic = (name) => {
    const target = dir(root, name);
    fs.symlinkSync(busDevice, path.join(target, 'device'));
  };
  nic('eth0');
  nic('eth1');
  dir(root, 'veth0'); // a container veth port: no device, no bridge, no lower_*
  dir(root, 'wg0'); // wireguard: the same
  dir(root, 'docker0', 'bridge');
  dir(root, 'docker0', 'brif', 'veth0'); // a bridge whose only ports are veth pairs
  dir(root, 'br0', 'bridge');
  dir(root, 'br0', 'brif', 'eth0'); // a bridge over a real NIC
  dir(root, 'bond0');
  fs.mkdirSync(path.join(root, 'bond0', 'lower_eth1')); // a bond over a real NIC
  return root;
}

/** A `/proc/net/route` fixture: the default route (`Destination` 00000000) is on `iface`. */
function routeTable(iface) {
  return [
    'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT',
    `${iface}\t00000000\t00000000\t0003\t0\t0\t0\t00000000\t0\t0\t0`,
    'docker0\t0000A8C0\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0',
    '',
  ].join('\n');
}

/** A NetworkInterfaces.plist fixture in the OS's shape (XML, `<key>BSD Name</key>` + `<string>`). */
function plistXml(names) {
  const entries = names.flatMap((name) => [
    '\t\t<key>BSD Name</key>',
    `\t\t<string>${name}</string>`,
    '\t\t<key>Type</key>',
    '\t\t<string>Ethernet</string>',
  ]);
  return ['<?xml version="1.0" encoding="UTF-8"?>', '<plist version="1.0">', '\t<dict>', ...entries, '\t</dict>', '</plist>', ''].join('\n');
}

// ---------------------------------------------------------------------------------------------
// The Linux sysfs rule
// ---------------------------------------------------------------------------------------------

test('a fixture sysfs tree decides hardware-backed structurally, never by interface name', async () => {
  const sysfsRoot = buildSysfs(dir(tmpRoot, 'sysfs-plain'));
  const registry = await loadInterfaceRegistry({
    platform: 'linux',
    sysfsRoot,
    procRoute: path.join(sysfsRoot, 'no-route-table'),
    names: ['docker0', 'veth0', 'wg0', 'eth0', 'br0', 'bond0'],
  });

  assert.equal(registry.known, true, 'a readable sysfs root is a known registry');
  assert.equal(registry.hardwareBacked('docker0'), false, 'a bridge whose only ports are veth pairs is virtual');
  assert.equal(registry.hardwareBacked('veth0'), false, 'a veth port is virtual');
  assert.equal(registry.hardwareBacked('wg0'), false, 'a wireguard device is virtual');
  assert.equal(registry.hardwareBacked('eth0'), true, 'a NIC carrying a device link is hardware-backed');
  assert.equal(registry.hardwareBacked('br0'), true, 'a bridge over a NIC is hardware-backed');
  assert.equal(registry.hardwareBacked('bond0'), true, 'a bond over a NIC is hardware-backed');
});

test('a name this registry never read is UNKNOWN, never virtual', async () => {
  const sysfsRoot = buildSysfs(dir(tmpRoot, 'sysfs-unknown-name'));
  const registry = await loadInterfaceRegistry({
    platform: 'linux', sysfsRoot, procRoute: path.join(sysfsRoot, 'no-route-table'), names: ['eth0'],
  });
  assert.equal(registry.hardwareBacked('eth0'), true);
  assert.equal(registry.hardwareBacked('ctmtest0'), null, 'a name that is not on this host is unknown (keep)');
  assert.equal(registry.hardwareBacked(''), null);
  assert.equal(registry.hardwareBacked(undefined), null);
});

test('an unreadable sysfs root is unknown for every name and still reports a known=false registry', async () => {
  const registry = await loadInterfaceRegistry({
    platform: 'linux',
    sysfsRoot: path.join(tmpRoot, 'no-such-sysfs-root'),
    procRoute: path.join(tmpRoot, 'no-route-table'),
    names: ['eth0', 'docker0'],
  });
  assert.equal(registry.known, false);
  assert.equal(registry.hardwareBacked('eth0'), null);
  assert.equal(registry.hardwareBacked('docker0'), null);
  assert.equal(registry.rank('eth0'), 0, 'a known=false registry ranks nothing above another');
  assert.equal(registry.rank('docker0'), 0);
});

test('the interface carrying the IPv4 default route ranks first, every other interface ties', async () => {
  const sysfsRoot = buildSysfs(dir(tmpRoot, 'sysfs-route'));
  const procRoute = path.join(tmpRoot, 'proc-net-route');
  fs.writeFileSync(procRoute, routeTable('eth0'), 'utf8');
  const registry = await loadInterfaceRegistry({
    platform: 'linux', sysfsRoot, procRoute, names: ['eth0', 'docker0', 'br0'],
  });
  assert.equal(registry.rank('eth0'), 0);
  assert.equal(registry.rank('docker0'), 1);
  assert.equal(registry.rank('br0'), 1);
  assert.ok(registry.rank('eth0') < registry.rank('br0'));

  // No route table: no preference, so every interface ties and the caller's address order stands.
  const unrouted = await loadInterfaceRegistry({
    platform: 'linux', sysfsRoot, procRoute: path.join(tmpRoot, 'no-route-table'), names: ['eth0', 'br0'],
  });
  assert.equal(unrouted.rank('eth0'), 0);
  assert.equal(unrouted.rank('br0'), 0);
});

test('the lower_* recursion is bounded at depth 4', async () => {
  const sysfsRoot = buildSysfs(dir(tmpRoot, 'sysfs-depth'));
  const busDevice = dir(sysfsRoot, 'bus-device');
  const nic = (name) => {
    const target = dir(sysfsRoot, name);
    fs.symlinkSync(busDevice, path.join(target, 'device'));
  };
  // bond1 -> bond2 -> bond3 -> bond4 -> eth9(device): the NIC sits at depth 4 and is still reached.
  for (const [name, lower] of [['bond1', 'bond2'], ['bond2', 'bond3'], ['bond3', 'bond4'], ['bond4', 'eth9']]) {
    fs.mkdirSync(path.join(dir(sysfsRoot, name), `lower_${lower}`));
  }
  nic('eth9');
  const registry = await loadInterfaceRegistry({
    platform: 'linux', sysfsRoot, procRoute: path.join(sysfsRoot, 'none'), names: ['bond1'],
  });
  assert.equal(registry.hardwareBacked('bond1'), true, 'a NIC four levels down is still reached');

  // One level deeper (eth9 at depth 5) is past the bound: the stack is not proven hardware-backed.
  const deep = buildSysfs(dir(tmpRoot, 'sysfs-too-deep'));
  for (const [name, lower] of [['bond1', 'bond2'], ['bond2', 'bond3'], ['bond3', 'bond4'], ['bond4', 'bond5'], ['bond5', 'eth9']]) {
    fs.mkdirSync(path.join(dir(deep, name), `lower_${lower}`));
  }
  const deepNic = dir(deep, 'eth9');
  fs.symlinkSync(dir(deep, 'bus-device'), path.join(deepNic, 'device'));
  const deepRegistry = await loadInterfaceRegistry({
    platform: 'linux', sysfsRoot: deep, procRoute: path.join(deep, 'none'), names: ['bond1'],
  });
  assert.equal(deepRegistry.hardwareBacked('bond1'), false, 'the recursion stops at depth 4');
});

// ---------------------------------------------------------------------------------------------
// The macOS plist rule
// ---------------------------------------------------------------------------------------------

test('the plist lists the hardware ports, and its own order ranks them', async () => {
  const plistPath = path.join(tmpRoot, 'NetworkInterfaces.plist');
  fs.writeFileSync(plistPath, plistXml(['en0', 'en1']), 'utf8');
  const registry = await loadInterfaceRegistry({
    platform: 'darwin', plistPath, names: ['en0', 'en1', 'bridge100'],
  });

  assert.equal(registry.known, true);
  assert.equal(registry.hardwareBacked('en0'), true, 'a listed BSD name is a hardware port');
  assert.equal(registry.hardwareBacked('en1'), true);
  assert.equal(registry.hardwareBacked('bridge100'), false, 'a VM bridge is not in the registry');
  assert.ok(registry.rank('en0') < registry.rank('en1'), 'the plist order is the preference');
  assert.equal(registry.rank('en0'), 0);
  assert.equal(registry.rank('bridge100'), Number.MAX_SAFE_INTEGER, 'an unlisted interface ranks last');
  assert.equal(registry.hardwareBacked('ctmtest0'), null, 'a name the registry was not read for is unknown');
});

test('a missing plist is unknown for every name and warns exactly once per process', async () => {
  _resetRegistryWarningForTests();
  const plistPath = path.join(tmpRoot, 'no-such.plist');
  const captured = await captureWarnings(async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const registry = await loadInterfaceRegistry({ platform: 'darwin', plistPath, names: ['en0', 'bridge100'] });
      assert.equal(registry.known, false);
      assert.equal(registry.hardwareBacked('en0'), null);
      assert.equal(registry.hardwareBacked('bridge100'), null);
      assert.equal(registry.rank('en0'), 0, 'an unknown registry ranks nothing above another');
    }
  });
  assert.deepEqual(captured, [WARN_LINE], 'the "unknown" warning is one line per process, not one per load');

  // The reset hook is what makes "once per process" observable more than once in one process.
  _resetRegistryWarningForTests();
  const afterReset = await captureWarnings(() => loadInterfaceRegistry({ platform: 'darwin', plistPath, names: ['en0'] }));
  assert.deepEqual(afterReset, [WARN_LINE]);
});

test('a binary plist is not XML and is therefore unknown', async () => {
  _resetRegistryWarningForTests();
  const plistPath = path.join(tmpRoot, 'binary.plist');
  fs.writeFileSync(plistPath, Buffer.concat([Buffer.from('bplist00', 'latin1'), Buffer.from([0x00, 0x01, 0x02, 0x80])]));
  let registry = null;
  const captured = await captureWarnings(async () => {
    registry = await loadInterfaceRegistry({ platform: 'darwin', plistPath, names: ['en0', 'en1'] });
  });
  assert.equal(registry.known, false);
  assert.equal(registry.hardwareBacked('en0'), null);
  assert.equal(registry.hardwareBacked('en1'), null);
  assert.deepEqual(captured, [WARN_LINE]);
});

test('an unreadable file and an unlisted platform both answer null, never false', async () => {
  _resetRegistryWarningForTests();
  const captured = await captureWarnings(async () => {
    const directoryAsPlist = dir(tmpRoot, 'a-directory-not-a-plist');
    const unreadable = await loadInterfaceRegistry({ platform: 'darwin', plistPath: directoryAsPlist, names: ['en0'] });
    assert.equal(unreadable.known, false, 'a path that cannot be read as a file is unavailable');
    assert.equal(unreadable.hardwareBacked('en0'), null);

    for (const platform of ['win32', 'freebsd', '']) {
      const registry = await loadInterfaceRegistry({ platform, names: ['en0', 'eth0'] });
      assert.equal(registry.known, false, `${platform || '(empty)'} has no structural rule here`);
      assert.equal(registry.hardwareBacked('en0'), null);
      assert.equal(registry.rank('en0'), 0);
    }
  });
  assert.equal(captured.length, 1, 'still exactly one warn line in this process');
});

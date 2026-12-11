'use strict';

// The LAN-over-loopback CHILD preload, shared by tests-integration/lan-first-pair.test.js and
// tests-e2e/remote-machine-box-restart-browser.test.js. It moved here verbatim in
// behaviour from lan-first-pair's file-local copy: ONE implementation, so the join-pool browser case
// drives the exact same LAN path the integration suite proves.
//
// See tests-integration/lan-first-pair.test.js's header for the full statement of what this proves
// and what it does not. `preloadSource()` returns the source of a `--require`d script that
// substitutes exactly two things, in THAT CHILD process only:
//
//   1. `os.networkInterfaces()` reports `127.0.0.1` as a NON-internal IPv4, so
//      `lib/lan-listener.js` `listLanAddresses()` (lib/lan-listener.js:87-107) finds exactly one
//      address and binds ONE real https server to it; and
//   2. `lib/lan-shared.js`'s `isPrivateLanIPv4()` — the ONE classifier shared by the listener and
//      the dial path (`lib/peer-transport.js` `isPrivateLanHost`, :146-148) — also accepts
//      `127.0.0.1`.
//
// It also stubs the host interface registry to "unknown" (every address kept), because the fabricated
// interface above is not one the host's interface registry (Linux sysfs, the macOS
// NetworkInterfaces.plist) knows — exactly as it answers on a host with no readable registry.
//
// So the address under test is LOOPBACK, NOT a private LAN IPv4. Loopback is classified as private
// LAN here by a test-only preload, not by production policy.

const fs = require('node:fs');
const path = require('node:path');

// The two paths the generated child source needs, resolved from THIS file so a caller cannot pass a
// path that happens to resolve from a different directory. `lib/lan-shared.js` is two levels up from
// tests/helpers/; the interface registry is in the repository's packages/shared/ tree (three levels up).
const LAN_SHARED_PATH = path.resolve(__dirname, '..', '..', 'lib', 'lan-shared.js');
const REGISTRY_PATH = require.resolve('@memda/shared/platform/net-interfaces');

// The test-only child preload described in this file's header. Written into a caller's tmp root
// (never in-tree) and appended to the runner's own NODE_OPTIONS, which carries the preload chain
// (network guard, exit tripwire, live-data shield, CTM env guard) each child needs.
function preloadSource(lanSharedPath, registryPath) {
  return `'use strict';
// LAN-over-loopback test-only preload — see tests/helpers/lan-loopback-preload.js's header (and
// tests-integration/lan-first-pair.test.js's) for the full statement of what this proves and what it
// does not. It substitutes exactly two things, in this CHILD process only:
const os = require('node:os');
os.networkInterfaces = function networkInterfacesLoopbackLan() {
  return {
    ctmtest0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: '127.0.0.1/8' }],
  };
};
const lanShared = require(${JSON.stringify(lanSharedPath)});
const realIsPrivateLanIPv4 = lanShared.isPrivateLanIPv4;
lanShared.isPrivateLanIPv4 = function isPrivateLanIPv4OrLoopback(value) {
  return String(value === undefined || value === null ? '' : value).trim() === '127.0.0.1' || realIsPrivateLanIPv4(value);
};
// The fabricated interface above is not one the host's interface registry (Linux sysfs, the macOS
// NetworkInterfaces.plist) knows, so the registry is stubbed to "unknown" — every address kept, in
// address order — exactly as it answers on a host with no readable registry (LAN TLS).
const interfaceRegistry = require(${JSON.stringify(registryPath)});
interfaceRegistry.loadInterfaceRegistry = async function unknownInterfaceRegistry() {
  return { known: false, hardwareBacked: () => null, rank: () => 0 };
};
`;
}

/**
 * Write the loopback-LAN preload into `tmpRoot` (never in-tree) and return its path. The
 * convenience form for a caller that just wants the file, with both internal paths already resolved.
 * @param {string} tmpRoot
 * @param {string} [name] the file name inside `tmpRoot` (default 'lan-loopback-preload.cjs')
 * @returns {string} the written preload path
 */
function writeLanLoopbackPreload(tmpRoot, name) {
  const file = path.join(tmpRoot, name || 'lan-loopback-preload.cjs');
  fs.writeFileSync(file, preloadSource(LAN_SHARED_PATH, REGISTRY_PATH));
  return file;
}

module.exports = { preloadSource, writeLanLoopbackPreload, LAN_SHARED_PATH, REGISTRY_PATH };

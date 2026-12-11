'use strict';

// The structural
// "can a peer actually reach this interface?" question, answered from the OS's OWN registry of
// hardware ports — never from an interface-name list.
//
// WHY NOT A NAME LIST: Docker names user networks `br-<12hex>`, OrbStack and Apple
// VMs use `bridge100+`, and the next VM tool invents the next prefix; a name list misses it and the
// box advertises an address no peer can dial (observed: box A led with docker0 `172.17.0.1` and a
// peer's dial black-holed for 12 s). The kernel and macOS configd already say which
// interfaces are real:
//
//   Linux  (`/sys/class/net/<if>`)  hardware-backed ⇔ the netdev carries a `device` link; a BRIDGE
//                                   (`<if>/bridge` is a directory) is hardware-backed when any of
//                                   its ports (`<if>/brif/<port>`) is; a STACKED device (`lower_*`
//                                   entries in `<if>/`) is hardware-backed when any lower is.
//                                   Recursion is bounded (MAX_DEPTH). An interface whose sysfs dir
//                                   exists but matches none of those is virtual: docker0 with veth
//                                   ports, veth, tun, wireguard, dummy.
//   macOS  (`NetworkInterfaces.plist`) configd's registry of hardware ports: the BSD name is listed
//                                   (observed: en0..en8, en10 listed; bridge100..104 absent).
//   other  nothing is known → `null` for every name.
//
// `null` means UNKNOWN, and unknown is KEEP (fail open, one warn line per process): a platform or a
// registry this module cannot read must never silently stop advertising a machine's own addresses.
// `false` is a fact the OS reported and is the only answer that removes an address.
//
// WHY IT IS ITS OWN LEAF: lib/lan-listener.js is a standalone controller with a small line budget,
// and this module is pure policy — no requires of the listener, no TLS chain, and NO I/O AT REQUIRE
// TIME (every read happens inside `loadInterfaceRegistry`). The returned `hardwareBacked`/`rank`
// functions are pure lookups over what that one call read, so a caller can hold the answer and ask it
// per address without touching the filesystem again.
//
// Limit: classification only. It never enumerates addresses (the caller passes the names it cares
// about), never binds, never mints identity, and never decides policy beyond "the OS says yes / no /
// nothing".

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The Linux recursion bound: a bond over a bridge over a VLAN over a NIC is four levels. A
// chain deeper than this is not something a kernel netdev stack produces, so the recursion stops and
// contributes no `true` rather than walking an unbounded (or cyclic) `lower_*` graph.
const MAX_DEPTH = 4;
// A binary plist is not XML and is not parsed here (the module reads bytes, not `plutil`).
const BINARY_PLIST_MARKER = 'bplist';
// configd's own entry: `<key>BSD Name</key>` followed by the interface's `<string>`.
const BSD_NAME_RE = /<key>\s*BSD Name\s*<\/key>\s*<string>([^<]*)<\/string>/g;

// The one piece of process state: an unreadable registry is reported ONCE per process, not once per
// start (a boot path can start the listener more than once, and a warn per start would be noise).
let _unavailableWarned = false;

/** Test hook: forget the warn-once latch so "one line per process" is observable more than once. */
function _resetRegistryWarningForTests() {
  _unavailableWarned = false;
}

function _warnRegistryUnavailable(platform) {
  if (_unavailableWarned) return;
  _unavailableWarned = true;
  console.warn(`[lan-listener] interface registry unavailable (${platform}): advertising every private address`);
}

/** `fs.promises.stat`, or null — a path that is not there is an ANSWER, never an error. */
async function _statOrNull(fsp, target) {
  try {
    return await fsp.stat(target);
  } catch {
    return null; // expected: a missing/unreadable sysfs entry means "not present", which is the whole question here.
  }
}

/** `fs.promises.lstat`, or null — a `device` ENTRY counts even if its link target is gone (sysfs-rules:
 *  the structural fact is that the kernel created the link, and that is all this module tests). */
async function _lstatOrNull(fsp, target) {
  try {
    return await fsp.lstat(target);
  } catch {
    return null; // expected: a missing/unreadable sysfs entry is the virtual-interface answer, not a failure.
  }
}

async function _isDirectory(fsp, target) {
  const stats = await _statOrNull(fsp, target);
  return !!(stats && stats.isDirectory());
}

async function _readDirNames(fsp, target) {
  try {
    const entries = await fsp.readdir(target);
    return Array.isArray(entries) ? entries.map(String) : [];
  } catch {
    return []; // expected: an unreadable directory contributes no members to the "any lower/port is real" question.
  }
}

/**
 * Is the Linux netdev `name` hardware-backed? `true` / `false` for a name this sysfs root knows, or
 * `null` when the root has no `name` directory at all — the caller must not read "no structural fact"
 * as "virtual", because a name injected by a test (or an interface that vanished between the
 * enumeration and this read) is not the kernel saying anything.
 */
async function _classifyLinux(fsp, sysfsRoot, name, depth) {
  if (!name || depth > MAX_DEPTH) return false;
  const dir = path.join(sysfsRoot, name);
  if (!(await _isDirectory(fsp, dir))) return null;
  // A real netdev carries a `device` link to its bus device; a software netdev lives under
  // /sys/devices/virtual/net and carries none.
  if (await _lstatOrNull(fsp, path.join(dir, 'device'))) return true;
  // A bridge is as real as its ports: docker0's only ports are veth pairs, br0's is a PCI NIC.
  if (await _isDirectory(fsp, path.join(dir, 'bridge'))) {
    for (const port of await _readDirNames(fsp, path.join(dir, 'brif'))) {
      if ((await _classifyLinux(fsp, sysfsRoot, port, depth + 1)) === true) return true;
    }
  }
  // A stacked device (`lower_<name>`) is as real as the device under it: bond0/VLAN over eth1.
  for (const entry of await _readDirNames(fsp, dir)) {
    if (!entry.startsWith('lower_')) continue;
    if ((await _classifyLinux(fsp, sysfsRoot, entry.slice('lower_'.length), depth + 1)) === true) return true;
  }
  return false;
}

/** The interface carrying the IPv4 default route (`/proc/net/route`, Destination `00000000`), or ''. */
async function _linuxDefaultRoute(fsp, procRoute) {
  let text = '';
  try {
    text = String(await fsp.readFile(procRoute, 'utf8'));
  } catch {
    return ''; // expected: with no route table there is no default-route preference, so every rank is equal (today's order).
  }
  for (const line of text.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields.length >= 2 && fields[1] === '00000000' && fields[0]) return fields[0];
  }
  return '';
}

/** The BSD names configd lists, in file order (the file's own order IS the interface preference). */
function _parseBsdNames(text) {
  const names = [];
  BSD_NAME_RE.lastIndex = 0;
  let match = BSD_NAME_RE.exec(text);
  while (match !== null) {
    const name = String(match[1] || '').trim();
    if (name && !names.includes(name)) names.push(name);
    match = BSD_NAME_RE.exec(text);
  }
  return names;
}

/** The plist's bytes, or null when the file is missing, unreadable or a binary plist (never XML). */
async function _readPlistXml(fsp, plistPath) {
  let raw;
  try {
    raw = await fsp.readFile(plistPath);
  } catch {
    return null; // expected: an absent registry file is "unknown", which the caller reports once and fails open on.
  }
  const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw));
  if (buffer.subarray(0, BINARY_PLIST_MARKER.length).toString('latin1') === BINARY_PLIST_MARKER) return null;
  const text = buffer.toString('utf8');
  return text.includes('<?xml') ? text : null;
}

/** An answer for a registry that could not be read: unknown for every name, equal rank, warned once. */
function _unknownRegistry(platform) {
  _warnRegistryUnavailable(platform);
  return {
    known: false,
    hardwareBacked: () => null,
    rank: () => 0,
  };
}

function _knownRegistry(platform, facts, rankOf) {
  return {
    known: true,
    // Pure lookups: a name this process never asked about is UNKNOWN (null = keep), never "virtual".
    hardwareBacked: (ifname) => {
      const name = String(ifname === undefined || ifname === null ? '' : ifname);
      return facts.has(name) ? facts.get(name) : null;
    },
    rank: rankOf,
  };
}

async function _loadLinux({ fsp, sysfsRoot, procRoute, names }) {
  try {
    await fsp.readdir(sysfsRoot);
  } catch {
    return null; // expected: a host with no readable /sys/class/net has no structural fact to offer — unknown, not virtual.
  }
  const facts = new Map();
  for (const name of names) facts.set(name, await _classifyLinux(fsp, sysfsRoot, name, 0));
  const defaultRoute = await _linuxDefaultRoute(fsp, procRoute);
  // Default-route interface first, then the rest; with no route table every rank is equal (0), so the
  // caller's address tiebreak reproduces today's order exactly.
  return _knownRegistry('linux', facts, (ifname) => (!defaultRoute || String(ifname) === defaultRoute ? 0 : 1));
}

async function _loadDarwin({ fsp, plistPath, names }) {
  const text = await _readPlistXml(fsp, plistPath);
  if (text === null) return null;
  const order = _parseBsdNames(text);
  const facts = new Map();
  for (const name of names) facts.set(name, order.includes(name));
  // The plist's own order is the interface preference (en0 observed first); a name configd does not
  // list ranks last, so it can never lead the advertised list (ordering is a preference, never
  // a reachability claim — every kept address stays advertised).
  return _knownRegistry('darwin', facts, (ifname) => {
    const index = order.indexOf(String(ifname));
    return index === -1 ? Number.MAX_SAFE_INTEGER : index;
  });
}

/**
 * Read this platform's interface registry ONCE and return pure lookups over it.
 *
 * @param {object} [input]
 * @param {string} [input.platform] defaults to `process.platform`
 * @param {string} [input.sysfsRoot] Linux sysfs net class dir
 * @param {string} [input.procRoute] Linux IPv4 route table (the default-route interface)
 * @param {string} [input.plistPath] macOS SystemConfiguration plist
 * @param {object} [input.fsImpl] `fs.promises`-shaped implementation (injected in tests)
 * @param {string[]} [input.names] the interface names to classify; defaults to this host's own
 *   `os.networkInterfaces()` keys. A name outside this list is UNKNOWN at lookup time.
 * @returns {Promise<{hardwareBacked:(ifname:string)=>true|false|null, rank:(ifname:string)=>number, known:boolean, platform:string}>}
 */
async function loadInterfaceRegistry({
  platform = process.platform,
  sysfsRoot = '/sys/class/net',
  procRoute = '/proc/net/route',
  plistPath = '/Library/Preferences/SystemConfiguration/NetworkInterfaces.plist',
  fsImpl = null,
  names = null,
} = {}) {
  const plat = String(platform || '');
  const fsp = fsImpl && typeof fsImpl === 'object' ? fsImpl : fs.promises;
  const requested = Array.isArray(names)
    ? [...new Set(names.map((name) => String(name || '')).filter(Boolean))]
    : Object.keys(os.networkInterfaces() || {});

  let registry = null;
  if (plat === 'linux') registry = await _loadLinux({ fsp, sysfsRoot, procRoute, names: requested });
  else if (plat === 'darwin') registry = await _loadDarwin({ fsp, plistPath, names: requested });
  // Every other platform (win32, freebsd, an empty string) has no structural rule here: unknown.
  return registry || _unknownRegistry(plat || 'unknown');
}

module.exports = {
  loadInterfaceRegistry,
  _resetRegistryWarningForTests,
};

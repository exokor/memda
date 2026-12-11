'use strict';

// The WSL2 view of the platform seam.
//
// Why here. WSL2 has no syscall that says "you are a Windows guest": the only witness is `/proc`,
// and `/proc` is a POSIX-only primitive that tools/platform-seam-lint.js confines to this directory
// (`seamDir`). The egress-proxy detection in `packages/shared/network/egress-detect.js` needs exactly two
// facts from it — the version banner and the default-route gateway — so they live here and nowhere
// else. Nothing here shells out (`uname`, `ip route` and friends are never spawned), and nothing
// here reads a real file on a host without `/proc`: an unreadable path is "not this platform
// shape", never an error.
//
// `fsImpl` is injected so a test can hand in a canned `/proc` (the callers pass the real `node:fs`
// by default). Node core only.

const nodeFs = require('node:fs');

const WSL_VERSION_FILE = '/proc/version';
const WSL_ROUTE_FILE = '/proc/net/route';

function readProcFile(file, fsImpl) {
  try {
    return String((fsImpl || nodeFs).readFileSync(file, 'utf8') || '');
  } catch {
    /* expected: an absent or unreadable /proc entry is "not this platform shape", never a throw */
    return '';
  }
}

/**
 * Is this host a WSL2 guest? The kernel banner `/proc/version` carries `microsoft` (as in
 * `5.15.90.1-microsoft-standard-WSL2`); a stock Linux kernel and every non-Linux host do not.
 *
 * @param {{readFileSync: Function}} [fsImpl]
 * @returns {boolean}
 */
function isWsl(fsImpl = nodeFs) {
  return /microsoft/i.test(readProcFile(WSL_VERSION_FILE, fsImpl));
}

/**
 * The default-route gateway of this WSL guest as a dotted quad, or null when there is none.
 * `/proc/net/route` writes the gateway LITTLE-ENDIAN in hex (`0100007F` is 127.0.0.1), and the
 * default route is the row whose Destination column is `00000000`.
 *
 * @param {{readFileSync: Function}} [fsImpl]
 * @returns {string|null}
 */
function wslDefaultGateway(fsImpl = nodeFs) {
  for (const line of readProcFile(WSL_ROUTE_FILE, fsImpl).split('\n').slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 3 || cols[1] !== '00000000') continue;
    const bytes = cols[2].match(/../g);
    if (!bytes || bytes.length !== 4) continue;
    return bytes.map((byte) => parseInt(byte, 16)).reverse().join('.');
  }
  return null;
}

module.exports = { isWsl, wslDefaultGateway };

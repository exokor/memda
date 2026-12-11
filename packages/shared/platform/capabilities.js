'use strict';

// The one
// source for "does this feature exist on this host".
//
// Pure: no system access at all. A feature that is off has a structured result (unavailable()) and
// never throws, never spawns a missing program, and its control is hidden.

const UNAVAILABLE_CODE = 'UNAVAILABLE_ON_PLATFORM';

const CAPABILITY_KEYS = [
  'service',
  'sessionShell',
  'gracefulSignal',
  'procCwd',
  'resourceSampling',
  'shellSandbox',
  'commandAutoApprove',
  'keepAwake',
  'desktopNotify',
  'appleAutomation',
  'keychain',
  'mlx',
  'fsEventsSampling',
  'vectorSearch',
  'devTunnelInstall',
];

// The platform capability table. `arch` only decides the one arm64 case (vector search, which is
// off on Windows ARM64 because sqlite-vec publishes no win32-arm64 package).
function platformCapabilities({ platform = process.platform, arch = process.arch } = {}) {
  const darwin = platform === 'darwin';
  const linux = platform === 'linux';
  const win32 = platform === 'win32';
  return {
    service: darwin ? 'launchd' : (linux ? 'systemd' : (win32 ? 'task-scheduler' : 'none')),
    sessionShell: win32 ? 'powershell' : 'posix',
    gracefulSignal: darwin || linux,
    procCwd: darwin || linux,
    resourceSampling: darwin || linux,
    shellSandbox: darwin ? 'seatbelt' : (linux ? 'bwrap' : 'none'),
    commandAutoApprove: win32 ? 'bash-only' : 'bash',
    keepAwake: darwin || linux,
    desktopNotify: darwin,
    appleAutomation: darwin,
    keychain: darwin,
    mlx: darwin && arch === 'arm64',
    fsEventsSampling: darwin,
    vectorSearch: (darwin || linux) || (win32 && arch === 'x64'),
    devTunnelInstall: darwin ? 'brew' : (linux ? 'script' : false),
  };
}

// The structured result every unavailable entry point returns instead of throwing or spawning a
// missing program. `feature` must be a key of platformCapabilities() — enforced by the capability
// parity test.
function unavailable(feature, { platform = process.platform, arch = process.arch } = {}) {
  if (!CAPABILITY_KEYS.includes(feature)) throw new Error(`unknown capability: ${feature}`);
  return { ok: false, code: UNAVAILABLE_CODE, feature, platform, arch };
}

module.exports = { UNAVAILABLE_CODE, CAPABILITY_KEYS, platformCapabilities, unavailable };

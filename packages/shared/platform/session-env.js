'use strict';

// The two platform facts the ssh-agent
// discovery probe needs, owned by the platform seam.
//
// Maps pattern 2 (`/tmp` literal) to the `fs-path` seam and pattern 12 (service-manager program)
// to the `service` seam. Neither fact is a temp root and neither is a Windows service, so they live
// in this NEW sibling module rather than widening `fs-path.js`'s documented sixteen-name export
// surface: the caller reaches each primitive through here and never spells its literal.
//
// PURE: no system access, no spawn, no fs — a value is computed from the platform alone. Every
// export takes the platform as a parameter, so a test drives darwin/linux/win32 with no host
// present. Node core only, and in fact nothing at all here.

// macOS' launchd keeps every session's per-user IPC sockets in this ONE FIXED directory — a socket
// is `<LAUNCHD_SOCKET_ROOT>/com.apple.launchd.<session-id>/Listeners`. It is NOT a temporary root:
// on darwin `os.tmpdir()` is `/var/folders/...`, so a launchd probe pointed at the temp root would
// never find the socket. The literal lives HERE so no caller spells it (pattern 2).
const LAUNCHD_SOCKET_ROOT = '/private/tmp';

/**
 * The fixed directory that holds launchd's per-session IPC sockets, or null off darwin
 * (pattern 2). NOT a temp root — see the header.
 *
 * @param {{platform?: string}} [options]
 * @returns {string|null}
 */
function launchdSocketRoot({ platform = process.platform } = {}) {
  return platform === 'darwin' ? LAUNCHD_SOCKET_ROOT : null;
}

/**
 * The POSIX session manager's environment probe for the CTM user's agent, or null where there is no
 * POSIX session manager (win32 and everything unnamed), so no caller spells a
 * manager program name or invents its own source label.
 *
 * `format` tells the caller how to read stdout: `'value'` — stdout IS the value (`launchctl getenv
 * SSH_AUTH_SOCK`); `'env'` — stdout is `KEY=VALUE` lines (`systemctl --user show-environment`), so
 * the caller picks `SSH_AUTH_SOCK` out of them.
 *
 * @param {{platform?: string}} [options]
 * @returns {{program: string, args: string[], source: string, format: 'value'|'env'}|null}
 */
function managerEnvironmentProbe({ platform = process.platform } = {}) {
  if (platform === 'darwin') {
    return { program: 'launchctl', args: ['getenv', 'SSH_AUTH_SOCK'], source: 'launchctl', format: 'value' };
  }
  if (platform === 'linux') {
    return { program: 'systemctl', args: ['--user', 'show-environment'], source: 'systemctl', format: 'env' };
  }
  return null;
}

module.exports = { launchdSocketRoot, managerEnvironmentProbe };

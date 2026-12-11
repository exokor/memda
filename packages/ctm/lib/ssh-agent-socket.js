'use strict';

// Which ssh-agent socket the hub
// uses for `POST /api/machines/ssh-add`. The hub is normally the launchd / systemd-user CTM service,
// whose environment carries NO usable `SSH_AUTH_SOCK` — so the owner's agent must be DISCOVERED. This
// module is the discovery, in the order fixed below:
//
//   1. the explicit Settings value        `machines.sshAgentSocket`
//   2. `env.SSH_AUTH_SOCK`
//   3. macOS:  the launchd session's own agent — the seam's session-manager environment probe — then
//              the per-user launchd Listeners sockets under the seam's FIXED launchd socket root
//              (both facts come from `packages/shared/platform/session-env.js`; the literals are the seam's)
//   4. Linux:  `$XDG_RUNTIME_DIR/ssh-agent.socket`, `$XDG_RUNTIME_DIR/gnupg/S.gpg-agent.ssh`,
//              `$XDG_RUNTIME_DIR/keyring/ssh`, then `SSH_AUTH_SOCK` from the seam's session-manager
//              environment probe
//
// A candidate only QUALIFIES when the socket exists, is owned by CTM's own user, AND `ssh-add -l`
// against it exits 0 (keys present) or 1 (agent reachable, no keys). "CTM's own user" comes from the
// platform seam (`packages/shared/platform/secure-fs.js` `currentUserKey`), which owns the per-user id read on
// every platform — so no POSIX-only id call is spelled here — and the check is "the same user that
// runs CTM". CTM never reads, copies or stores a key file; `ssh-add -l` only LISTS identities and
// needs no key bytes.
//
// main-thread-lint: this module runs INSIDE the CTM server process, so it holds no
// `node:child_process` require and no literal launcher call token — every probe goes through the
// BROKERED launcher (`lib/process-launch.js`'s execFile), which is a PARAMETER default of
// `resolveAgentSocket` / of the `_exec(runChild, …)` helper, exactly the idiom lib/pool-discovery.js
// uses. On Linux the fork happens in the ~60 MB spawn broker, never in the multi-GB CTM main process.
// The fs seam is promises-shaped for the same reason: no synchronous call blocks a request thread.
//
// PURE-ish: every side effect (fs, exec) is injected, so a unit test drives a fake fs and a fake
// `ssh-add` and asserts the order and the qualification rule with no real agent present.

const os = require('node:os');
const path = require('node:path');
const nodeFs = require('node:fs');
const { execFile: launchThroughBroker } = require('./process-launch');
// The platform seam owns the per-user id read: this
// module never spells a raw owner id, on POSIX or on win32.
const { currentUserKey } = require('@memda/shared/platform/secure-fs.js');
// The platform seam also owns the two session facts: the fixed launchd IPC
// socket root and the session-manager environment probe (its program, argv and source label). Neither
// is a temp root and neither is a Windows service, so they live in their own seam module — no literal
// is spelled here.
const { launchdSocketRoot, managerEnvironmentProbe } = require('@memda/shared/platform/session-env.js');

// The fs seam's default: the promises API, so nothing here blocks the main thread.
const fsp = nodeFs.promises;
// Every discovery probe is a local, bounded one-shot (`ssh-add -l`, `launchctl`, `systemctl`).
const PROBE_TIMEOUT_MS = 5000;
const PROBE_MAX_BUFFER = 1 << 20;

/** `fsp.access` as a boolean: a probe target that is not there is simply "not there". */
async function _exists(fsImpl, target) {
  try {
    await fsImpl.access(target);
    return true;
  } catch {
    return false; // expected: ENOENT/EACCES on a probe target — absence, not an error
  }
}

/**
 * The "CTM user" a candidate socket must belong to, read through the platform seam: `currentUserKey`
 * is the seam's per-user id on every platform (a uid number on POSIX, the SID on win32), so the raw
 * read is never spelled in this file. null = unknown — ownership then cannot be checked.
 */
async function _ownerId(platform) {
  try {
    return await currentUserKey({ platform });
  } catch {
    return null; // expected: no per-user id on this host — ownership then cannot be checked
  }
}

/** Is `candidate` a unix socket, owned by `ownerId` (when known)? Never throws. */
async function _isOwnedSocket(candidate, ownerId, fsImpl) {
  if (!candidate || typeof candidate !== 'string') return false;
  let st;
  try {
    st = await fsImpl.stat(candidate);
  } catch {
    return false; // expected: a candidate that does not exist is not a socket
  }
  const isSocket = typeof st.isSocket === 'function' ? st.isSocket() : ((st.mode & 0o170000) === 0o140000);
  if (!isSocket) return false;
  if (ownerId === null || ownerId === undefined) return true; // owner unknown: existence is the only evidence
  return String(st.uid) === String(ownerId);
}

/**
 * Run `ssh-add -l` through the injected launcher. Exit 0 (keys) or 1 (reachable, no keys) qualifies;
 * anything else — including a thrown launch — does not. The socket rides in ENV, never argv.
 */
function _sshAddQualifies(socket, runChild) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => { if (!settled) { settled = true; resolve(value); } };
    try {
      runChild('ssh-add', ['-l'], {
        env: { ...process.env, SSH_AUTH_SOCK: socket },
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: PROBE_MAX_BUFFER,
        encoding: 'utf8',
      }, (error) => {
        if (!error) return finish(true);
        const code = error && typeof error.code === 'number' ? error.code
          : (error && typeof error.status === 'number' ? error.status : null);
        finish(code === 0 || code === 1);
      });
    } catch {
      finish(false); // expected: no ssh-add binary (or no broker) — an unusable candidate
    }
  });
}

/** One string-result probe through the injected launcher; a missing tool is one failed probe. */
function _exec(runChild, cmd, args) {
  return new Promise((resolve) => {
    try {
      runChild(cmd, args, { timeout: PROBE_TIMEOUT_MS, maxBuffer: PROBE_MAX_BUFFER, encoding: 'utf8' }, (error, stdout) => {
        resolve({ ok: !error, stdout: String(stdout || '') });
      });
    } catch {
      resolve({ ok: false, stdout: '' }); // expected: a missing tool is one failed probe
    }
  });
}

/**
 * The first Settings value in the discovery order. CTM stores Settings rows in its own DB (`db.getSetting`), not in a JSON
 * file, so the caller that OWNS the db seam passes the VALUE here as `settingsSocket` — that is the
 * real path (`lib/api/machines/parts/02-handle-machine.js` reads `machines.sshAgentSocket` and hands it
 * over). `settingsPath` is kept for a caller that still points at a Settings JSON file: when no explicit
 * `settingsSocket` string is given, `machines.sshAgentSocket` is read out of that file. '' means unset,
 * so discovery continues down the order.
 */
async function _settingsSocket(settingsSocket, settingsPath, fsImpl) {
  if (typeof settingsSocket === 'string') return settingsSocket.trim();
  if (!settingsPath) return '';
  try {
    const parsed = JSON.parse(await fsImpl.readFile(settingsPath, 'utf8'));
    const machines = parsed && parsed.machines;
    const value = machines && machines.sshAgentSocket;
    return typeof value === 'string' ? value.trim() : '';
  } catch {
    return ''; // expected: no Settings file / unparsable JSON — discovery continues
  }
}

/**
 * The session manager's environment probe, driven by the platform seam: which manager answers, its
 * argv and its source label are ONE platform fact (`managerEnvironmentProbe`), so no program name is
 * spelled here. `format: 'value'` — stdout IS the value; `format: 'env'` — stdout is `KEY=VALUE`
 * lines and `SSH_AUTH_SOCK` is picked out of them. A platform with no POSIX manager (win32) yields
 * no candidate and launches nothing.
 *
 * @returns {Promise<{value: string, source: string}>}
 */
async function _managerEnvironmentSocket(platform, runChild) {
  const probe = managerEnvironmentProbe({ platform });
  if (!probe) return { value: '', source: '' };
  const res = await _exec(runChild, probe.program, probe.args);
  if (!res.ok) return { value: '', source: probe.source };
  if (probe.format === 'value') return { value: res.stdout.trim(), source: probe.source };
  for (const line of res.stdout.split('\n')) {
    const match = /^SSH_AUTH_SOCK=(.*)$/.exec(line.trim());
    if (match) return { value: match[1].trim(), source: probe.source };
  }
  return { value: '', source: probe.source };
}

/** macOS: the per-user launchd Listeners sockets, found by listing the seam's fixed launchd dir. */
async function _launchdListeners(platform, fsImpl) {
  const root = launchdSocketRoot({ platform });
  if (!root) return [];
  const found = [];
  try {
    for (const name of await fsImpl.readdir(root)) {
      if (name.startsWith('com.apple.launchd.')) found.push(path.join(root, name, 'Listeners'));
    }
  } catch {
    return found; // expected: an unreadable launchd dir — no candidates
  }
  return found;
}

/** The ordered `{ value, source }` candidates, before any qualification check. */
async function _candidates({ env, platform, settingsSocket, settingsPath, fsImpl, runChild }) {
  const list = [];
  const push = (value, source) => { if (value) list.push({ value: String(value).trim(), source }); };

  push(await _settingsSocket(settingsSocket, settingsPath, fsImpl), 'settings');
  push(env && env.SSH_AUTH_SOCK, 'env');

  if (platform === 'darwin') {
    const manager = await _managerEnvironmentSocket(platform, runChild);
    push(manager.value, manager.source);
    for (const listeners of await _launchdListeners(platform, fsImpl)) push(listeners, 'launchd-listeners');
  } else {
    const xdg = (env && env.XDG_RUNTIME_DIR) || '';
    if (xdg) {
      push(path.join(xdg, 'ssh-agent.socket'), 'xdg-ssh-agent');
      push(path.join(xdg, 'gnupg', 'S.gpg-agent.ssh'), 'xdg-gpg-agent');
      push(path.join(xdg, 'keyring', 'ssh'), 'xdg-keyring');
    }
    const manager = await _managerEnvironmentSocket(platform, runChild);
    push(manager.value, manager.source);
  }
  return list;
}

/**
 * Resolve the ssh-agent socket in the discovery order.
 *
 * @param {object} [deps]
 * @param {object} [deps.env] process environment (injectable)
 * @param {string} [deps.platform] `process.platform` (injectable)
 * @param {string} [deps.settingsSocket] the Settings value `machines.sshAgentSocket`; a
 *   non-empty string wins over env and discovery, '' means unset. This is the real CTM path.
 * @param {string} [deps.settingsPath] a Settings JSON file holding `machines.sshAgentSocket`, read
 *   only when no explicit `settingsSocket` string was given (a legacy/seam-optional caller)
 * @param {object} [deps.fs] a PROMISES-shaped fs (defaults to `fs.promises`)
 * @param {Function} [deps.execFile] the launcher; defaults to lib/process-launch.js's brokered one
 * @returns {Promise<{socket:string, source:string} | {socket:null, tried:string[]}>}
 *   `tried` lists EVERY candidate examined (qualified or not), so the caller's refusal can name them.
 */
async function resolveAgentSocket({
  env = process.env,
  platform = process.platform,
  settingsSocket,
  settingsPath = '',
  fs = fsp,
  execFile = launchThroughBroker,
} = {}) {
  const candidates = await _candidates({ env, platform, settingsSocket, settingsPath, fsImpl: fs, runChild: execFile });
  // The owner id is read only when there is something to check: on win32 the seam's read runs a
  // powershell, and an empty candidate list never needs it.
  const ownerId = candidates.length ? await _ownerId(platform) : null;
  const tried = [];
  for (const candidate of candidates) {
    tried.push(candidate.value);
    if (!(await _isOwnedSocket(candidate.value, ownerId, fs))) continue;
    if (await _sshAddQualifies(candidate.value, execFile)) {
      return { socket: candidate.value, source: candidate.source };
    }
  }
  return { socket: null, tried };
}

module.exports = { resolveAgentSocket };

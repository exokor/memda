'use strict';

// Shared "no other account can write through this path" predicate for paths CTM and
// Memda did not create themselves (a Codex sessions root, an enrolled provider root,
// a data directory handed in by an installer, ~/.memda/data).
//
// The rule is Debian OpenSSH's `user-group-modes.patch` rule, adapted: world write is
// never acceptable, and group write is acceptable ONLY when the owning group is the
// current user's own one-member private group (the user-private-group scheme that
// `pam_umask(8)` sets up as umask 002 on every Debian/Ubuntu/Fedora login). On a shared
// group (`staff` on macOS, `users` on many hosts) the check is exactly as strict as
// before.
//
// Accepted gap (same as the Debian patch): a group password held in `/etc/gshadow`
// (usable through `newgrp`) and accounts that exist only in NSS (LDAP/SSSD) are invisible
// to the `/etc/group` + `/etc/passwd` parse this module performs, so a gid that cannot be
// proven from the local files is refused — the check always fails closed.

const fs = require('node:fs');
const os = require('node:os');

const MAX_DB_BYTES = 1024 * 1024;
const GROUP_PATH = '/etc/group';
const PASSWD_PATH = '/etc/passwd';

/** Default reader: one bounded read (≤ MAX_DB_BYTES), the fd always closed. */
function _readBoundedFile(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (Number(stat.size) > MAX_DB_BYTES) {
      throw new Error(`${filePath} is larger than ${MAX_DB_BYTES} bytes`);
    }
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

// A seam explicitly passed as `null` means "this platform has no such call" (the Windows
// shape); `undefined` means "use the process default".
function _seam(deps, name, fallback) {
  if (deps[name] === null) return null;
  if (typeof deps[name] === 'function') return deps[name];
  return typeof fallback === 'function' ? fallback : null;
}

// Split a local-database file into usable lines: blanks and `#` comments are skipped, and a
// `+`/`-` NIS compat line makes the whole file unprovable (return null).
function _usableLines(text) {
  const lines = [];
  for (const raw of String(text).split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('+') || line.startsWith('-')) return null;
    lines.push(line);
  }
  return lines;
}

function _numericField(value) {
  return /^\d+$/.test(value || '') ? Number(value) : null;
}

/**
 * The process's EFFECTIVE user id, or `null` where the platform has no such
 * call (the Windows shape). This is the module's ONE owner of the euid primitive: the install
 * preflight in `packages/installer/bin/create-memda.js` reads root-ness through this function instead of
 * naming a POSIX primitive itself (platform-seam pattern 4). `deps` is the same seam shape as
 * `isUserPrivateGroup`: an explicit `null` means "this platform has no such call".
 * @param {{ geteuid?: (() => number)|null }} [deps]  test seam
 * @returns {number|null}
 */
function currentEuid(deps = {}) {
  const euidOf = _seam(deps, 'geteuid', process.geteuid);
  return typeof euidOf === 'function' ? Number(euidOf()) : null;
}

/** `gid` is the current user's one-member private group. Any doubt ⇒ false. */
function isUserPrivateGroup(gid, deps = {}) {
  try {
    const uidOf = _seam(deps, 'getuid', process.getuid);
    const getgid = _seam(deps, 'getgid', process.getgid);
    if (typeof uidOf !== 'function' || typeof getgid !== 'function') return false;
    const targetGid = _numericField(String(gid));
    if (targetGid === null) return false;
    if (Number(getgid()) !== targetGid) return false;
    const uid = Number(uidOf());
    const usernameFn = _seam(deps, 'username', () => os.userInfo().username);
    if (typeof usernameFn !== 'function') return false;
    const username = String(usernameFn() || '');
    if (!username) return false;
    const readFile = _seam(deps, 'readFile', _readBoundedFile);
    if (typeof readFile !== 'function') return false;

    // (b) /etc/group: exactly one line with this gid, named after the login, members ⊆ {login}.
    const groupLines = _usableLines(readFile(GROUP_PATH));
    if (!groupLines) return false;
    const groupEntries = [];
    for (const line of groupLines) {
      const fields = line.split(':');
      const lineGid = fields.length >= 3 ? _numericField(fields[2]) : null;
      if (lineGid === null || lineGid !== targetGid) continue;
      if (fields.length !== 4) return false;
      groupEntries.push({ name: fields[0], members: fields[3].split(',').map(m => m.trim()).filter(Boolean) });
    }
    if (groupEntries.length !== 1) return false;
    const group = groupEntries[0];
    if (group.name !== username) return false;
    if (group.members.length > 1) return false;
    if (group.members.length === 1 && group.members[0] !== username) return false;

    // (c) /etc/passwd: every account whose primary gid is this gid is this uid, and one exists.
    const passwdLines = _usableLines(readFile(PASSWD_PATH));
    if (!passwdLines) return false;
    let primaryAccounts = 0;
    for (const line of passwdLines) {
      const fields = line.split(':');
      const lineGid = fields.length >= 4 ? _numericField(fields[3]) : null;
      if (lineGid === null || lineGid !== targetGid) continue;
      if (fields.length !== 7) return false;
      primaryAccounts += 1;
      const lineUid = _numericField(fields[2]);
      if (lineUid === null || lineUid !== uid) return false;
    }
    if (primaryAccounts === 0) return false;
    return true;
  } catch {
    /* expected: any unreadable or unparsable account database fails closed */
    return false;
  }
}

/**
 * True iff no account other than the current user can write through `stat`'s permission bits.
 * Accepts fs.Stats (Number) and fs.BigIntStats (bigint) alike.
 * @param {{ mode: number|bigint, gid: number|bigint }} stat
 * @param {{ readFile?: (p: string) => string, getuid?: () => number, getgid?: () => number,
 *           username?: () => string }} [deps]  test seams
 * @returns {boolean}
 */
function isWritableOnlyByOwner(stat, deps = {}) {
  const mode = Number(stat.mode);
  if ((mode & 0o002) !== 0) return false; // world write is never acceptable
  if ((mode & 0o020) === 0) return true; // no group write: no file is read
  return isUserPrivateGroup(Number(stat.gid), deps);
}

module.exports = { isWritableOnlyByOwner, isUserPrivateGroup, currentEuid, MAX_DB_BYTES, _readBoundedFile };

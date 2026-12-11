'use strict';

// Owner-only storage: the two verified roots, the private predicate and the portable chmod.
//
// File modes are not permissions on NTFS, so on Windows privacy comes from containment inside a
// root whose access list was verified at boot. Node core only; every system access arrives through
// the injected `run` (child_process.execFile shape) and `fs` (node:fs shape).

const { execFile, spawnSync } = require('node:child_process');
const nodeFs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fsPath = require('./fs-path.js');

const SYSTEM_SID = 'S-1-5-18';
const ADMINISTRATORS_SID = 'S-1-5-32-544';
const WRITE_CLASS_RIGHTS = 0x2 | 0x4 | 0x10 | 0x100 | 0x10000 | 0x40 | 0x40000 | 0x80000;
// The owner-only FILE mode, published here so callers outside the seam never spell a raw mode literal
// (platform-seam-lint pattern 6). On Windows the private root's ACL, not this mode, is what protects a file.
const OWNER_FILE_MODE = 0o600;

// The principals both root kinds trust, spelled once so the 'private' and 'profile' branches cannot
// drift: this user, SYSTEM and BUILTIN\Administrators. A stock Windows profile's access list grants
// all three full control — the OWNER-ONLY root the icacls recipe creates does too — so either set
// being present says nothing about a shared root. A profile root's ACL carries three rules at
// FileSystemRights 2032127, and a fourth at 1048608 — Synchronize|Traverse, not write-class.
// Anything else holding a write-class right is a refusal.
function trustedPrincipals(user) {
  return new Set([user, SYSTEM_SID, ADMINISTRATORS_SID]);
}

// The fixed verify script: its one input travels in MEMDA_ACL_PATH and it prints one
// line of JSON. It is passed as a single -Command argument; nothing is interpolated into it.
const ACL_SCRIPT = '$p=$env:MEMDA_ACL_PATH; $a=Get-Acl -LiteralPath $p; '
  + '$t=[System.Security.Principal.SecurityIdentifier]; '
  + '@{ user=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; '
  + 'protected=$a.AreAccessRulesProtected; '
  + 'rules=@($a.GetAccessRules($true,$true,$t) | ForEach-Object { '
  + '@{ sid=$_.IdentityReference.Value; rights=[int]$_.FileSystemRights; '
  + "allow=($_.AccessControlType -eq 'Allow'); inherited=$_.IsInherited } }) } "
  + '| ConvertTo-Json -Compress -Depth 4';

const verifiedRoots = new Set();
let cachedUserKey = null;

function seamError(code, message, detail) {
  const error = new Error(message);
  error.code = code;
  if (detail !== undefined) error.detail = detail;
  return error;
}

// Is this flavor Windows? The ONE place the win32 decision may be read: a caller outside this
// directory branches on the seam's answer instead of spelling `process.platform === 'win32'` itself.
function isWindows(platform = process.platform) {
  return platform === 'win32';
}

function defaultRun(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

// The synchronous twin of defaultRun, for the boot path (an `await` cannot sit before the first
// store opens: both entries reach their stores through a synchronous top-level require chain).
function defaultRunSync(file, args, options = {}) {
  const result = spawnSync(file, args, { encoding: 'utf8', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const error = new Error(`${file} exited with status ${result.status}`);
    error.code = `EXIT_${result.status}`;
    error.stdout = result.stdout;
    error.stderr = result.stderr;
    throw error;
  }
  return { stdout: result.stdout, stderr: result.stderr };
}

function runPowerShell(run, env, options = {}) {
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ACL_SCRIPT], {
    windowsHide: true,
    env: { ...env, MEMDA_ACL_PATH: options.aclPath },
  });
}

function runPowerShellSync(runSync, env, options = {}) {
  return runSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ACL_SCRIPT], {
    windowsHide: true,
    env: { ...env, MEMDA_ACL_PATH: options.aclPath },
  });
}

function aclFor(dir, { run, env }) {
  return runPowerShell(run, env, { aclPath: dir }).then(({ stdout }) => JSON.parse(String(stdout).trim()));
}

function aclForSync(dir, { runSync, env }) {
  return JSON.parse(String(runPowerShellSync(runSync, env, { aclPath: dir }).stdout).trim());
}

// A stable per-user token for names such as ctmruns<uid>. win32: the user's SID, read once per
// process from the verify script.
async function currentUserKey({ platform = process.platform, run = defaultRun, env = process.env } = {}) {
  if (platform !== 'win32') return String(process.getuid());
  if (cachedUserKey !== null) return cachedUserKey;
  const profile = env.USERPROFILE || os.homedir();
  const acl = await aclFor(profile, { run, env });
  cachedUserKey = String(acl.user);
  return cachedUserKey;
}

function currentUserKeySync({ platform = process.platform, runSync = defaultRunSync, env = process.env } = {}) {
  if (platform !== 'win32') return String(process.getuid());
  if (cachedUserKey !== null) return cachedUserKey;
  const profile = env.USERPROFILE || os.homedir();
  cachedUserKey = String(aclForSync(profile, { runSync, env }).user);
  return cachedUserKey;
}

function rememberRoot(dir, kind) {
  verifiedRoots.add(`${kind}:${fsPath.normalizeForCompare(dir, fsPath.WIN32)}`);
}

// The ONE rule checker both the async and the sync verifyRoot run: the whole difference between them
// is how the ACL document arrives, never what it has to say. Throws 'ROOT_NOT_PRIVATE'.
function checkAcl(acl, kind, dir) {
  const user = String(acl && acl.user);
  const trusted = trustedPrincipals(user);
  if (kind === 'private') {
    if (acl.protected !== true) throw seamError('ROOT_NOT_PRIVATE', `${dir} inherits from its parent`, 'inheritance-on');
    for (const rule of acl.rules || []) {
      const sid = String(rule.sid);
      if (!trusted.has(sid)) throw seamError('ROOT_NOT_PRIVATE', `${dir} grants ${sid}`, sid);
    }
    return;
  }
  if (kind !== 'profile') throw seamError('ROOT_NOT_PRIVATE', `unknown root kind: ${kind}`, kind);
  for (const rule of acl.rules || []) {
    const sid = String(rule.sid);
    if (trusted.has(sid)) continue;
    if (rule.allow === false) continue;
    if ((Number(rule.rights) & WRITE_CLASS_RIGHTS) !== 0) throw seamError('ROOT_NOT_PRIVATE', `${dir} grants a write right to ${sid}`, sid);
  }
}

// Verify and remember a root.
//   kind 'private': every access rule's SID must be the user, SYSTEM or Administrators, and
//     inheritance from the parent must be off.
//   kind 'profile': only a rule naming the user, SYSTEM or Administrators may hold a write-class
//     right; a deny rule grants nothing and is ignored. A stock profile (full control to all three
//     trusted principals) is admitted; Users, Everyone, Authenticated Users and the like are not.
// POSIX: stat.uid === getuid() and, for 'private', (mode & 0o077) === 0.
async function verifyRoot(dir, kind, { platform = process.platform, run = defaultRun, fs = nodeFs, env = process.env } = {}) {
  if (platform !== 'win32') {
    const stats = fs.lstatSync(dir);
    if (stats.uid !== process.getuid()) throw seamError('ROOT_NOT_PRIVATE', `${dir} is not owned by this user`, stats.uid);
    if (kind === 'private' && (stats.mode & 0o077) !== 0) {
      throw seamError('ROOT_NOT_PRIVATE', `${dir} is not owner-only`, stats.mode & 0o777);
    }
    rememberRoot(dir, kind);
    return { ok: true, kind, dir };
  }
  checkAcl(await aclFor(dir, { run, env }), kind, dir);
  rememberRoot(dir, kind);
  return { ok: true, kind, dir };
}

// The synchronous twin of verifyRoot (same contract, error codes and rememberRoot effect): the boot
// path cannot await, and this is the one call that may not be deferred.
function verifyRootSync(dir, kind, { platform = process.platform, runSync = defaultRunSync, fs = nodeFs, env = process.env } = {}) {
  if (platform !== 'win32') {
    const stats = fs.lstatSync(dir);
    if (stats.uid !== process.getuid()) throw seamError('ROOT_NOT_PRIVATE', `${dir} is not owned by this user`, stats.uid);
    if (kind === 'private' && (stats.mode & 0o077) !== 0) {
      throw seamError('ROOT_NOT_PRIVATE', `${dir} is not owner-only`, stats.mode & 0o777);
    }
    rememberRoot(dir, kind);
    return { ok: true, kind, dir };
  }
  checkAcl(aclForSync(dir, { runSync, env }), kind, dir);
  rememberRoot(dir, kind);
  return { ok: true, kind, dir };
}

// Synchronous predicate used at every former mode/uid check. Throws code 'NOT_PRIVATE'; before any
// root is verified on win32 it throws 'ROOTS_UNVERIFIED'.
function assertPrivate(p, { expectedMode, platform = process.platform, fs = nodeFs } = {}) {
  if (platform !== 'win32') {
    const stats = fs.lstatSync(p);
    if (stats.uid !== process.getuid()) throw seamError('NOT_PRIVATE', `${p} is not owned by this user`);
    const mode = stats.mode & 0o777;
    if (expectedMode === undefined ? (stats.mode & 0o077) !== 0 : mode !== expectedMode) {
      throw seamError('NOT_PRIVATE', `${p} has mode ${mode.toString(8)}`);
    }
    return true;
  }
  if (verifiedRoots.size === 0) throw seamError('ROOTS_UNVERIFIED', 'no verified root in this process');
  const realDir = fs.realpathSync.native(path.win32.dirname(String(p)));
  const insideRoot = [...verifiedRoots].some((entry) => fsPath.isUnder(realDir, entry.slice(entry.indexOf(':') + 1), fsPath.WIN32));
  if (!insideRoot) throw seamError('NOT_PRIVATE', `${p} is outside every verified root`);
  if (fs.lstatSync(p).isSymbolicLink()) throw seamError('NOT_PRIVATE', `${p} is a link`);
  return true;
}

// chmod that is safe on NTFS. Windows only tracks the read-only attribute (= the owner write bit),
// so a mode that clears it, or that differs from 0600 only in group/other bits, is not applied.
function chmodPortable(p, mode, { platform = process.platform, fs = nodeFs } = {}) {
  if (platform !== 'win32') {
    fs.chmodSync(p, mode);
    return;
  }
  if ((mode & 0o200) === 0) return;
  if ((mode & 0o700) === 0o600) return;
  fs.chmodSync(p, mode);
}

// Create dir and make it owner-only. Resolves { ok: true } or rejects with code 'PRIVATE_ROOT_SETUP'.
async function ensurePrivateRoot(dir, { platform = process.platform, run = defaultRun, fs = nodeFs, env = process.env } = {}) {
  try {
    if (platform !== 'win32') {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700);
      return { ok: true };
    }
    fs.mkdirSync(dir, { recursive: true });
    const sid = await currentUserKey({ platform, run, env });
    await run('icacls', [
      String(dir),
      '/inheritancelevel:r',
      '/grant:r',
      `*${sid}:(OI)(CI)F`,
      `*${SYSTEM_SID}:(OI)(CI)F`,
      `*${ADMINISTRATORS_SID}:(OI)(CI)F`,
    ], { windowsHide: true });
    return { ok: true };
  } catch (error) {
    if (error && error.code === 'PRIVATE_ROOT_SETUP') throw error;
    throw seamError('PRIVATE_ROOT_SETUP', `could not make ${dir} owner-only: ${error && error.message}`, error && error.code);
  }
}

// The synchronous twin of ensurePrivateRoot (same contract, error codes and icacls form).
function ensurePrivateRootSync(dir, { platform = process.platform, runSync = defaultRunSync, fs = nodeFs, env = process.env } = {}) {
  try {
    if (platform !== 'win32') {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700);
      return { ok: true };
    }
    fs.mkdirSync(dir, { recursive: true });
    const sid = currentUserKeySync({ platform, runSync, env });
    runSync('icacls', [
      String(dir),
      '/inheritancelevel:r',
      '/grant:r',
      `*${sid}:(OI)(CI)F`,
      `*${SYSTEM_SID}:(OI)(CI)F`,
      `*${ADMINISTRATORS_SID}:(OI)(CI)F`,
    ], { windowsHide: true });
    return { ok: true };
  } catch (error) {
    if (error && error.code === 'PRIVATE_ROOT_SETUP') throw error;
    throw seamError('PRIVATE_ROOT_SETUP', `could not make ${dir} owner-only: ${error && error.message}`, error && error.code);
  }
}

// The boot-time root verification, run as the FIRST statement of each server entry (an `await`
// cannot sit before the first store opens, so the whole path is synchronous). win32: create + verify
// the data root as a private root, then verify the profile root. Every other platform: nothing --
// POSIX boot behaviour is unchanged and no existing `~/.memda` is chmod'd here.
// A rejection stops the boot; its message names the offending SID (`error.detail`).
function verifyBootRoots({ platform = process.platform, dataRoot, home, runSync = defaultRunSync, fs = nodeFs, env = process.env } = {}) {
  if (platform !== 'win32') return { ok: true, skipped: 'posix' };
  ensurePrivateRootSync(dataRoot, { platform, runSync, fs, env });
  verifyRootSync(dataRoot, 'private', { platform, runSync, fs, env });
  verifyRootSync(home, 'profile', { platform, runSync, fs, env });
  return { ok: true, dataRoot, home };
}

// Test seam: forget every root this process verified. Used by tests that assert the
// ROOTS_UNVERIFIED refusal; production code never calls it.
function resetVerifiedRoots() {
  verifiedRoots.clear();
  cachedUserKey = null;
}

// The roots a `worker_thread` can still see are the ones its OWN isolate holds. A worker has a separate V8 isolate
// and module registry, so the roots the parent verified at boot are invisible inside it — the CTM
// launch-plan worker acquires the same client-config lock as its parent and would refuse with
// ROOTS_UNVERIFIED. The two functions below are the hand-over: the parent reads what it verified
// (`listVerifiedRoots`), the worker adopts it (`installVerifiedRoots`). Nothing is re-derived and no
// icacls/whoami runs a second time — the worker group is the same user's process tree, so the ACL fact
// the parent read is the fact the worker relies on, passed as ordinary worker input.
//
// The tokens are exactly what `rememberRoot` stores (`<kind>:<normalized path>`), so the set keeps its
// one invariant. `installVerifiedRoots` adopts ONLY well-formed tokens and ignores everything else, so a
// corrupt or hostile payload can never widen admission.
const ROOT_KINDS = new Set(['private', 'profile']);

function listVerifiedRoots() {
  return [...verifiedRoots];
}

function installVerifiedRoots(entries) {
  if (!Array.isArray(entries)) return 0;
  let adopted = 0;
  for (const entry of entries) {
    if (typeof entry !== 'string') continue;
    const separator = entry.indexOf(':');
    if (separator <= 0 || separator === entry.length - 1) continue;
    if (!ROOT_KINDS.has(entry.slice(0, separator))) continue;
    verifiedRoots.add(entry);
    adopted += 1;
  }
  return adopted;
}

module.exports = {
  ACL_SCRIPT,
  SYSTEM_SID,
  ADMINISTRATORS_SID,
  WRITE_CLASS_RIGHTS,
  OWNER_FILE_MODE,
  isWindows,
  currentUserKey,
  currentUserKeySync,
  ensurePrivateRoot,
  ensurePrivateRootSync,
  verifyRoot,
  verifyRootSync,
  verifyBootRoots,
  assertPrivate,
  chmodPortable,
  resetVerifiedRoots,
  listVerifiedRoots,
  installVerifiedRoots,
};

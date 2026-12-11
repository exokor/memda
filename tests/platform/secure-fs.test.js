'use strict';

// packages/shared/platform/secure-fs.js.
//
// The win32 branch is driven through an injected `run` (execFile shape) that answers with the fixed
// verify script's JSON; the POSIX branch runs against an injected stat. The module remembers the
// roots it verified, so the test seam resetVerifiedRoots() runs before every test.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { beforeEach, test } = require('node:test');

const secureFs = require('../../packages/shared/platform/secure-fs.js');

const USER = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
const OTHER = 'S-1-5-21-9999999999-8888888888-7777777777-1002';

// FileSystemRights values, spelled so the fixtures carry what the fixed verify script really prints
// (`rights=[int]$_.FileSystemRights`). FullControl = 2032127 is the value a stock profile's
// rules carry — three rules at 2032127 plus one at
// 1048608 (Synchronize|Traverse, not write class) — and the same value
// the existing win32-owner fixtures use (packages/installer/tests/public-runtime-win32-owner.test.js).
// The other two are the standard sums of the bit names the platform defines
// Modify = ReadAndExecute plus the
// write-class bits = 1245631 (refused), ReadAndExecute = ReadData|ReadAttributes|
// ReadExtendedAttributes|ReadPermissions|ExecuteFile|Synchronize = 1179817 (admitted). A rule with no
// `rights` reads as 0 — the blind spot that let a stock profile pass while the real box refused — so
// every rule below carries a real value.
const FULL_CONTROL = 2032127;
const MODIFY = 1245631;
const READ_AND_EXECUTE = 1179817;
const EVERYONE = 'S-1-1-0';
const USERS = 'S-1-5-32-545';
const AUTHENTICATED_USERS = 'S-1-5-11';

// The access list a stock Windows profile carries: full control to this user, SYSTEM and
// BUILTIN\Administrators. The `private` branch ignores `rights`; the `profile` branch reads them.
function acl(overrides = {}) {
  return {
    user: USER,
    protected: true,
    rules: [
      { sid: USER, rights: FULL_CONTROL, allow: true },
      { sid: secureFs.SYSTEM_SID, rights: FULL_CONTROL, allow: true },
      { sid: secureFs.ADMINISTRATORS_SID, rights: FULL_CONTROL, allow: true },
    ],
    ...overrides,
  };
}

// The stock access list plus one more rule, as a real box would show after a foreign grant.
function aclWith(sid, rights, allow = true) {
  const base = acl();
  return acl({ rules: [...base.rules, { sid, rights, allow }] });
}

function aclRun(document, seen = []) {
  return async (file, args, options) => {
    seen.push({ file, args, options });
    return { stdout: JSON.stringify(document), stderr: '' };
  };
}

function stat({ uid = process.getuid(), mode = 0o40700, link = false } = {}) {
  return { lstatSync: () => ({ uid, mode, isSymbolicLink: () => link }) };
}

// The synchronous twin of aclRun: the boot path cannot await, so it hands the seam a runSync of the
// spawnSync shape. `document` may be a function of the queried path (MEMDA_ACL_PATH).
function aclRunSync(document, seen = []) {
  return (file, args, options) => {
    seen.push({ file, args, options });
    if (file !== 'powershell.exe') return { stdout: '', stderr: '' };
    const doc = typeof document === 'function' ? document(options.env.MEMDA_ACL_PATH) : document;
    return { stdout: JSON.stringify(doc), stderr: '' };
  };
}

async function verdict(kind, document) {
  try {
    await secureFs.verifyRoot('C:\\r', kind, { platform: 'win32', run: aclRun(document), env: {} });
    return 'ok';
  } catch (error) {
    return `${error.code}:${error.detail}`;
  }
}

function verdictSync(kind, document) {
  try {
    secureFs.verifyRootSync('C:\\r', kind, { platform: 'win32', runSync: aclRunSync(document), env: {} });
    return 'ok';
  } catch (error) {
    return `${error.code}:${error.detail}`;
  }
}

beforeEach(() => secureFs.resetVerifiedRoots());

test('ACL_SCRIPT is a fixed one-line script whose only input is MEMDA_ACL_PATH', () => {
  assert.match(secureFs.ACL_SCRIPT, /Get-Acl -LiteralPath \$p/);
  assert.match(secureFs.ACL_SCRIPT, /\$env:MEMDA_ACL_PATH/);
  assert.match(secureFs.ACL_SCRIPT, /ConvertTo-Json -Compress/);
  assert.equal(secureFs.SYSTEM_SID, 'S-1-5-18');
  assert.equal(secureFs.ADMINISTRATORS_SID, 'S-1-5-32-544');
  assert.equal(secureFs.WRITE_CLASS_RIGHTS, 0x2 | 0x4 | 0x10 | 0x100 | 0x10000 | 0x40 | 0x40000 | 0x80000);
});

test('currentUserKey is the SID on win32 (read once) and the numeric uid on linux', async () => {
  const seen = [];
  const run = aclRun(acl(), seen);
  assert.equal(await secureFs.currentUserKey({ platform: 'win32', run, env: { USERPROFILE: 'C:\\Users\\me' } }), USER);
  assert.equal(seen[0].file, 'powershell.exe');
  assert.deepEqual(seen[0].args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
  assert.equal(seen[0].args[3], secureFs.ACL_SCRIPT);
  assert.equal(seen[0].options.windowsHide, true);
  assert.equal(seen[0].options.env.MEMDA_ACL_PATH, 'C:\\Users\\me');
  await secureFs.currentUserKey({ platform: 'win32', run, env: { USERPROFILE: 'C:\\Users\\me' } });
  assert.equal(seen.length, 1, 'the SID is read once per process');
  assert.equal(await secureFs.currentUserKey({ platform: 'linux' }), String(process.getuid()));
});

test('currentUserKeySync gives currentUserKey\'s answer without awaiting, and isWindows names win32 only', () => {
  const seen = [];
  const runSync = aclRunSync(acl(), seen);
  assert.equal(secureFs.currentUserKeySync({ platform: 'win32', runSync, env: { USERPROFILE: 'C:\\Users\\me' } }), USER);
  assert.equal(seen[0].file, 'powershell.exe');
  assert.equal(seen[0].options.env.MEMDA_ACL_PATH, 'C:\\Users\\me');
  secureFs.currentUserKeySync({ platform: 'win32', runSync, env: { USERPROFILE: 'C:\\Users\\me' } });
  assert.equal(seen.length, 1, 'the SID is read once per process');
  assert.equal(secureFs.currentUserKeySync({ platform: 'linux' }), String(process.getuid()));
  assert.equal(secureFs.isWindows('win32'), true);
  assert.equal(secureFs.isWindows('linux'), false);
});

test('verifyRoot on linux requires this user and, for a private root, mode 0700', async () => {
  assert.deepEqual(
    await secureFs.verifyRoot('/home/me/.memda', 'private', { platform: 'linux', fs: stat() }),
    { ok: true, kind: 'private', dir: '/home/me/.memda' },
  );
  await assert.rejects(
    secureFs.verifyRoot('/home/me/.memda', 'private', { platform: 'linux', fs: stat({ uid: process.getuid() + 1 }) }),
    (error) => error.code === 'ROOT_NOT_PRIVATE',
  );
  await assert.rejects(
    secureFs.verifyRoot('/home/me/.memda', 'private', { platform: 'linux', fs: stat({ mode: 0o40755 }) }),
    (error) => error.code === 'ROOT_NOT_PRIVATE',
  );
  // A profile root only has to belong to this user.
  assert.equal((await secureFs.verifyRoot('/Users/me', 'profile', { platform: 'linux', fs: stat({ mode: 0o40755 }) })).ok, true);
});

test('verifyRoot on win32 accepts only the user, SYSTEM and Administrators, with inheritance off', async () => {
  const dir = 'C:\\Users\\me\\.memda';
  assert.deepEqual(
    await secureFs.verifyRoot(dir, 'private', { platform: 'win32', run: aclRun(acl()), env: {} }),
    { ok: true, kind: 'private', dir },
  );
  await assert.rejects(
    secureFs.verifyRoot(dir, 'private', { platform: 'win32', run: aclRun(acl({ protected: false })), env: {} }),
    (error) => error.code === 'ROOT_NOT_PRIVATE' && error.detail === 'inheritance-on',
  );
  await assert.rejects(
    secureFs.verifyRoot(dir, 'private', { platform: 'win32', run: aclRun(acl({ rules: [{ sid: USER }, { sid: OTHER }] })), env: {} }),
    (error) => error.code === 'ROOT_NOT_PRIVATE' && error.detail === OTHER,
  );
  await assert.rejects(
    secureFs.verifyRoot(dir, 'sideways', { platform: 'win32', run: aclRun(acl()), env: {} }),
    (error) => error.code === 'ROOT_NOT_PRIVATE' && error.detail === 'sideways',
  );
});

test('verifyRoot on win32 refuses a profile root that grants any other SID a write-class right', async () => {
  const profile = 'C:\\Users\\me';
  const writeRule = { sid: OTHER, rights: 0x2, allow: true };
  await assert.rejects(
    secureFs.verifyRoot(profile, 'profile', { platform: 'win32', run: aclRun(acl({ rules: [{ sid: USER }, writeRule] })), env: {} }),
    (error) => error.code === 'ROOT_NOT_PRIVATE' && error.detail === OTHER,
  );
  // A read-only grant to another SID is fine, and so is a deny rule.
  const readRule = { sid: OTHER, rights: 0x1, allow: true };
  const denyRule = { sid: OTHER, rights: 0x2, allow: false };
  assert.equal(
    (await secureFs.verifyRoot(profile, 'profile', { platform: 'win32', run: aclRun(acl({ rules: [readRule, denyRule] })), env: {} })).ok,
    true,
  );
});

// The stock-profile regression: every unmodified Windows profile grants SYSTEM and Administrators
// full control, and the boot path used to refuse exactly that (ROOT_NOT_PRIVATE, writing S-1-5-18).
test('verifyRoot on win32 admits a stock profile: full control to the user, SYSTEM and Administrators', async () => {
  const profile = 'C:\\Users\\me';
  const stock = acl();
  assert.deepEqual(
    await secureFs.verifyRoot(profile, 'profile', { platform: 'win32', run: aclRun(stock), env: {} }),
    { ok: true, kind: 'profile', dir: profile },
  );
  assert.equal(verdictSync('profile', stock), 'ok');
  // The probe's fourth rule (1048608, Synchronize|Traverse) grants no write-class right, so a
  // read/execute-only grant to a SID outside the trusted set is admitted too — READ_AND_EXECUTE
  // stands in for it here, and the same rule at Modify would not be.
  assert.equal(verdictSync('profile', aclWith(EVERYONE, READ_AND_EXECUTE)), 'ok');
  assert.equal(verdictSync('profile', aclWith(USERS, READ_AND_EXECUTE)), 'ok');
});

test('verifyRoot on win32 refuses write-class rights held by Users, Everyone or Authenticated Users', async () => {
  const profile = 'C:\\Users\\me';
  for (const [sid, rights] of [[USERS, MODIFY], [EVERYONE, FULL_CONTROL], [AUTHENTICATED_USERS, MODIFY], [USERS, FULL_CONTROL]]) {
    const document = aclWith(sid, rights);
    await assert.rejects(
      secureFs.verifyRoot(profile, 'profile', { platform: 'win32', run: aclRun(document), env: {} }),
      (error) => error.code === 'ROOT_NOT_PRIVATE' && error.detail === sid,
      `${sid} at ${rights} is refused`,
    );
    assert.equal(verdictSync('profile', document), `ROOT_NOT_PRIVATE:${sid}`);
  }
});

test('verifyRoot on win32 ignores a deny rule: a deny grants nothing and is never a refusal', async () => {
  const profile = 'C:\\Users\\me';
  const deny = aclWith(EVERYONE, FULL_CONTROL, false);
  assert.equal(
    (await secureFs.verifyRoot(profile, 'profile', { platform: 'win32', run: aclRun(deny), env: {} })).ok,
    true,
  );
  assert.equal(verdictSync('profile', deny), 'ok');
});

test('assertPrivate checks the owner and mode on linux', () => {
  assert.equal(secureFs.assertPrivate('/home/me/.memda/id_rsa', { platform: 'linux', fs: stat({ mode: 0o100600 }) }), true);
  assert.throws(
    () => secureFs.assertPrivate('/home/me/.memda/id_rsa', { platform: 'linux', fs: stat({ uid: process.getuid() + 1 }) }),
    (error) => error.code === 'NOT_PRIVATE',
  );
  assert.throws(
    () => secureFs.assertPrivate('/home/me/.memda/id_rsa', { platform: 'linux', fs: stat({ mode: 0o100644 }) }),
    (error) => error.code === 'NOT_PRIVATE',
  );
  assert.equal(
    secureFs.assertPrivate('/home/me/.memda/id_rsa', { platform: 'linux', fs: stat({ mode: 0o100644 }), expectedMode: 0o644 }),
    true,
  );
});

test('assertPrivate on win32 requires a verified root, containment and no link', async () => {
  const root = 'C:\\Users\\me\\.memda';
  const win32Fs = () => ({
    realpathSync: Object.assign(() => {}, { native: (p) => p }),
    lstatSync: () => ({ isSymbolicLink: () => false }),
    chmodSync: () => {},
  });
  assert.throws(
    () => secureFs.assertPrivate('C:\\Users\\me\\.memda\\id', { platform: 'win32', fs: win32Fs() }),
    (error) => error.code === 'ROOTS_UNVERIFIED',
  );
  await secureFs.verifyRoot(root, 'private', { platform: 'win32', run: aclRun(acl()), env: {} });
  assert.equal(secureFs.assertPrivate('C:\\Users\\me\\.memda\\sub\\id', { platform: 'win32', fs: win32Fs() }), true);
  assert.throws(
    () => secureFs.assertPrivate('C:\\Temp\\id', { platform: 'win32', fs: win32Fs() }),
    (error) => error.code === 'NOT_PRIVATE',
  );
  const linkFs = win32Fs();
  linkFs.lstatSync = () => ({ isSymbolicLink: () => true });
  assert.throws(
    () => secureFs.assertPrivate('C:\\Users\\me\\.memda\\id', { platform: 'win32', fs: linkFs }),
    (error) => error.code === 'NOT_PRIVATE',
  );
});

test('chmodPortable applies a mode on posix and only the read-only bit on win32', () => {
  const posixCalls = [];
  secureFs.chmodPortable('/home/me/x', 0o600, { platform: 'linux', fs: { chmodSync: (p, mode) => posixCalls.push([p, mode]) } });
  assert.deepEqual(posixCalls, [['/home/me/x', 0o600]]);

  const winCalls = [];
  const win32Fs = { chmodSync: (p, mode) => winCalls.push([p, mode]) };
  secureFs.chmodPortable('C:\\x', 0o600, { platform: 'win32', fs: win32Fs });
  secureFs.chmodPortable('C:\\x', 0o400, { platform: 'win32', fs: win32Fs });
  assert.deepEqual(winCalls, [], 'a win32 mode that clears the owner write bit is not applied');
  secureFs.chmodPortable('C:\\x', 0o755, { platform: 'win32', fs: win32Fs });
  assert.deepEqual(winCalls, [['C:\\x', 0o755]]);
});

test('ensurePrivateRoot makes the directory owner-only on linux and via icacls on win32', async () => {
  const linuxCalls = [];
  const linuxFs = {
    mkdirSync: (dir, options) => linuxCalls.push(['mkdirSync', dir, options]),
    chmodSync: (dir, mode) => linuxCalls.push(['chmodSync', dir, mode]),
  };
  assert.deepEqual(await secureFs.ensurePrivateRoot('/home/me/.memda', { platform: 'linux', fs: linuxFs }), { ok: true });
  assert.deepEqual(linuxCalls, [
    ['mkdirSync', '/home/me/.memda', { recursive: true, mode: 0o700 }],
    ['chmodSync', '/home/me/.memda', 0o700],
  ]);

  const seen = [];
  const winFs = { mkdirSync: () => {} };
  const run = aclRun(acl(), seen);
  assert.deepEqual(
    await secureFs.ensurePrivateRoot('C:\\Users\\me\\.memda', { platform: 'win32', run, fs: winFs, env: {} }),
    { ok: true },
  );
  const icacls = seen.find((call) => call.file === 'icacls');
  assert.deepEqual(icacls.args, [
    'C:\\Users\\me\\.memda',
    '/inheritancelevel:r',
    '/grant:r',
    `*${USER}:(OI)(CI)F`,
    `*${secureFs.SYSTEM_SID}:(OI)(CI)F`,
    `*${secureFs.ADMINISTRATORS_SID}:(OI)(CI)F`,
  ]);
  assert.equal(icacls.options.windowsHide, true);

  await assert.rejects(
    secureFs.ensurePrivateRoot('C:\\Users\\me\\.memda', {
      platform: 'win32',
      run: async () => { const error = new Error('Access is denied.'); error.code = 'EACCES'; throw error; },
      fs: winFs,
      env: {},
    }),
    (error) => error.code === 'PRIVATE_ROOT_SETUP' && error.detail === 'EACCES',
  );
});

// --- The synchronous boot seam and verifyBootRoots ----------------------------------------

test('ensurePrivateRootSync mirrors ensurePrivateRoot: icacls on win32, mkdir+chmod on posix', () => {
  const linuxCalls = [];
  const linuxFs = {
    mkdirSync: (dir, options) => linuxCalls.push(['mkdirSync', dir, options]),
    chmodSync: (dir, mode) => linuxCalls.push(['chmodSync', dir, mode]),
  };
  assert.deepEqual(secureFs.ensurePrivateRootSync('/home/me/.memda', { platform: 'linux', fs: linuxFs }), { ok: true });
  assert.deepEqual(linuxCalls, [
    ['mkdirSync', '/home/me/.memda', { recursive: true, mode: 0o700 }],
    ['chmodSync', '/home/me/.memda', 0o700],
  ]);

  const seen = [];
  const winFs = { mkdirSync: () => {} };
  assert.deepEqual(
    secureFs.ensurePrivateRootSync('C:\\Users\\me\\.memda', { platform: 'win32', runSync: aclRunSync(acl(), seen), fs: winFs, env: { USERPROFILE: 'C:\\Users\\me' } }),
    { ok: true },
  );
  const icacls = seen.find((call) => call.file === 'icacls');
  assert.deepEqual(icacls.args, [
    'C:\\Users\\me\\.memda',
    '/inheritancelevel:r',
    '/grant:r',
    `*${USER}:(OI)(CI)F`,
    `*${secureFs.SYSTEM_SID}:(OI)(CI)F`,
    `*${secureFs.ADMINISTRATORS_SID}:(OI)(CI)F`,
  ]);
  assert.equal(icacls.options.windowsHide, true);
});

test('verifyRootSync gives verifyRoot\'s verdict for every fixture', async () => {
  const fixtures = [
    ['private', acl()],
    ['private', acl({ protected: false })],
    ['private', acl({ rules: [{ sid: USER }, { sid: 'S-1-1-0' }] })],
    ['private', acl({ rules: [{ sid: USER }, { sid: OTHER }] })],
    ['profile', acl({ rules: [{ sid: USER }, { sid: OTHER, rights: 0x2, allow: true }] })],
    ['profile', acl({ rules: [{ sid: USER }, { sid: OTHER, rights: 0x1, allow: true }, { sid: OTHER, rights: 0x2, allow: false }] })],
    ['sideways', acl()],
  ];
  for (const [kind, document] of fixtures) {
    assert.equal(verdictSync(kind, document), await verdict(kind, document), `${kind} ${JSON.stringify(document)}`);
  }
  // The concrete verdicts, spelled out.
  assert.equal(verdictSync('private', acl({ rules: [{ sid: USER }, { sid: 'S-1-1-0' }] })), 'ROOT_NOT_PRIVATE:S-1-1-0');
  assert.equal(verdictSync('private', acl({ protected: false })), 'ROOT_NOT_PRIVATE:inheritance-on');
  assert.equal(verdictSync('profile', acl({ rules: [{ sid: USER }, { sid: OTHER, rights: 0x1, allow: true }] })), 'ok');
  assert.equal(verdictSync('profile', acl({ rules: [{ sid: USER }, { sid: OTHER, rights: 0x4, allow: true }] })), `ROOT_NOT_PRIVATE:${OTHER}`);
});

test('verifyRootSync and assertPrivate on posix keep verifyRoot\'s verdict', () => {
  assert.deepEqual(
    secureFs.verifyRootSync('/home/me/.memda', 'private', { platform: 'linux', fs: stat() }),
    { ok: true, kind: 'private', dir: '/home/me/.memda' },
  );
  assert.throws(
    () => secureFs.verifyRootSync('/home/me/.memda', 'private', { platform: 'linux', fs: stat({ mode: 0o40755 }) }),
    (error) => error.code === 'ROOT_NOT_PRIVATE' && /is not owner-only/.test(error.message),
  );
  assert.equal(secureFs.assertPrivate('/home/me/.memda/id', { platform: 'linux', fs: stat({ mode: 0o100600 }) }), true);
  assert.throws(
    () => secureFs.assertPrivate('/home/me/.memda/id', { platform: 'linux', fs: stat({ mode: 0o100640 }) }),
    (error) => error.code === 'NOT_PRIVATE' && /has mode 640/.test(error.message),
  );
});

test('assertPrivate needs a verified root, accepts inside it and rejects a junction that leaves (win32)', () => {
  const root = 'C:\\Users\\me\\.memda';
  const junctionFs = (nativeTarget) => ({
    realpathSync: Object.assign(() => {}, { native: () => nativeTarget }),
    lstatSync: () => ({ isSymbolicLink: () => false }),
  });
  assert.throws(
    () => secureFs.assertPrivate('C:\\Users\\me\\.memda\\sub\\id', { platform: 'win32', fs: junctionFs(root) }),
    (error) => error.code === 'ROOTS_UNVERIFIED',
  );
  secureFs.verifyRootSync(root, 'private', { platform: 'win32', runSync: aclRunSync(acl()), env: {} });
  assert.equal(
    secureFs.assertPrivate('C:\\Users\\me\\.memda\\sub\\id', { platform: 'win32', fs: junctionFs('C:\\Users\\me\\.memda\\sub') }),
    true,
  );
  // The junction case: the file is under the root by name, but its real parent resolves outside it.
  assert.throws(
    () => secureFs.assertPrivate('C:\\Users\\me\\.memda\\sub\\id', { platform: 'win32', fs: junctionFs('C:\\Windows\\Temp') }),
    (error) => error.code === 'NOT_PRIVATE' && /outside every verified root/.test(error.message),
  );
});

test('verifyBootRoots runs nothing and touches no file mode on linux', () => {
  const runs = [];
  const modes = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secure-fs-boot-'));
  fs.chmodSync(dir, 0o755);
  try {
    const before = fs.statSync(dir).mode & 0o777;
    assert.deepEqual(
      secureFs.verifyBootRoots({
        platform: 'linux',
        dataRoot: path.join(dir, 'data'),
        home: dir,
        runSync: (file, args, options) => { runs.push({ file, args, options }); return { stdout: '{}', stderr: '' }; },
        fs: { chmodSync: (...args) => modes.push(args), mkdirSync: (...args) => modes.push(args) },
      }),
      { ok: true, skipped: 'posix' },
    );
    assert.deepEqual(runs, [], 'the linux boot path spawns nothing');
    assert.deepEqual(modes, [], 'the linux boot path chmods nothing');
    assert.equal(fs.statSync(dir).mode & 0o777, before, "an existing ~/.memda is not re-chmod'd at boot");
    assert.equal(fs.existsSync(path.join(dir, 'data')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyBootRoots on win32 creates+verifies the data root and verifies the profile', () => {
  const dataRoot = 'C:\\Users\\me\\AppData\\Local\\memda';
  const home = 'C:\\Users\\me';
  const mkdirs = [];
  const seen = [];
  const runSync = aclRunSync((aclPath) => (aclPath === dataRoot ? acl() : acl({ rules: [{ sid: USER }, { sid: secureFs.SYSTEM_SID }] })), seen);
  assert.deepEqual(
    secureFs.verifyBootRoots({ platform: 'win32', dataRoot, home, runSync, fs: { mkdirSync: (dir) => mkdirs.push(dir) }, env: { USERPROFILE: home } }),
    { ok: true, dataRoot, home },
  );
  assert.deepEqual(mkdirs, [dataRoot], 'the data root is created');
  const icacls = seen.find((call) => call.file === 'icacls');
  assert.equal(icacls.args[0], dataRoot);
  // Both roots are remembered, so a path inside the data root is accepted by assertPrivate.
  assert.equal(
    secureFs.assertPrivate(`${dataRoot}\\releases\\x`, { platform: 'win32', fs: { realpathSync: Object.assign(() => {}, { native: () => `${dataRoot}\\releases` }), lstatSync: () => ({ isSymbolicLink: () => false }) } }),
    true,
  );
});

test('verifyBootRoots on win32 refuses an Everyone-granting data root, naming the SID', () => {
  const dataRoot = 'C:\\Users\\me\\AppData\\Local\\memda';
  const seen = [];
  const runSync = aclRunSync((aclPath) => (aclPath === dataRoot
    ? acl({ rules: [{ sid: USER }, { sid: secureFs.SYSTEM_SID }, { sid: 'S-1-1-0' }] })
    : acl()), seen);
  assert.throws(
    () => secureFs.verifyBootRoots({ platform: 'win32', dataRoot, home: 'C:\\Users\\me', runSync, fs: { mkdirSync: () => {} }, env: { USERPROFILE: 'C:\\Users\\me' } }),
    (error) => error.code === 'ROOT_NOT_PRIVATE' && error.detail === 'S-1-1-0' && error.message.includes('S-1-1-0'),
  );
});

test('listVerifiedRoots hands over what was verified; installVerifiedRoots adopts only well-formed tokens', () => {
  assert.deepEqual(secureFs.listVerifiedRoots(), [], 'nothing verified after a reset');
  const adopted = secureFs.installVerifiedRoots([
    'private:/home/u/.memda',
    'profile:/home/u',
    'bogus:/x', // unknown kind
    ':/no-kind',
    'private:', // no path
    42,
  ]);
  assert.equal(adopted, 2);
  assert.deepEqual(secureFs.listVerifiedRoots().sort(), ['private:/home/u/.memda', 'profile:/home/u']);
  assert.equal(secureFs.installVerifiedRoots('private:/x'), 0, 'a non-array payload adopts nothing');
});

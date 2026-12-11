// Unit coverage for lib/macos-capabilities.js — the helpers behind the fix for the repeating
// "…would like to access files on a network volume" TCC prompt.
//   - non-local volume classification (Dropbox CloudStorage, NFS/SMB mounts, /Volumes) — pure,
//     never touches the FS, so the startup guard can defer statting those paths at cold boot.
//   - Full Disk Access detection — a SILENT probe (granted / denied / unknown).
//   - FDA guidance — bundle path + System Settings deep link shown to the user.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const cap = require('../lib/macos-capabilities');

const HOME = '/Users/example';
const MOUNT_SAMPLE = [
  '/dev/disk3s5 on / (apfs, local, journaled)',
  '/dev/disk3s6 on /System/Volumes/Data (apfs, local, journaled)',
  'OrbStack:/OrbStack on /Users/example/OrbStack (nfs, nodev, nosuid, noatime, mounted by example)',
  '//guest@nas/share on /Volumes/share (smbfs, nodev, nosuid, mounted by example)',
  'map auto_home on /System/Volumes/Data/home (autofs, automounted, nobrowse)',
].join('\n');

test('parseNonLocalMountpoints picks only nfs/smb/etc. mounts, never the local apfs root', () => {
  const mps = cap.parseNonLocalMountpoints(MOUNT_SAMPLE);
  assert.ok(mps.includes('/Users/example/OrbStack'), 'NFS OrbStack mount included');
  assert.ok(mps.includes('/Volumes/share'), 'SMB share included');
  assert.ok(!mps.includes('/'), 'local apfs root excluded');
  assert.ok(!mps.some((m) => m.includes('System/Volumes/Data') && !m.includes('share')), 'local data volume excluded');
});

test('nonLocalVolumePrefixes always includes CloudStorage + /Volumes, plus parsed mounts', () => {
  const pre = cap.nonLocalVolumePrefixes({ mountOutput: MOUNT_SAMPLE, home: HOME });
  assert.ok(pre.includes(path.join(HOME, 'Library', 'CloudStorage') + path.sep), 'Dropbox/iCloud CloudStorage prefix');
  assert.ok(pre.includes('/Volumes/'), '/Volumes prefix');
  assert.ok(pre.includes('/Users/example/OrbStack/'), 'NFS mount prefix (with trailing sep)');
});

test('isPathOnNonLocalVolume: Dropbox / NFS / Volumes => true; local repo => false', () => {
  const prefixes = cap.nonLocalVolumePrefixes({ mountOutput: MOUNT_SAMPLE, home: HOME });
  const onNL = (p) => cap.isPathOnNonLocalVolume(p, prefixes);

  assert.equal(onNL(path.join(HOME, 'Library/CloudStorage/Dropbox/work/project')), true);
  assert.equal(onNL(path.join(HOME, 'Library/CloudStorage/Dropbox/personal/notes')), true);
  assert.equal(onNL('/Users/example/OrbStack/project'), true);
  assert.equal(onNL('/Volumes/share/repo'), true);
  assert.equal(onNL('/Volumes'), true); // the mountpoint itself, not just children

  assert.equal(onNL('/Users/example/ws/project'), false);
  assert.equal(onNL('/Users/example/.claude/projects'), false);
  assert.equal(onNL(''), false);
  assert.equal(onNL(null), false);
});

test('nonLocalVolumePrefixes also covers legacy ~/Dropbox (where ~/.codex often symlinks)', () => {
  const pre = cap.nonLocalVolumePrefixes({ mountOutput: '', home: HOME });
  assert.ok(pre.includes(path.join(HOME, 'Dropbox') + path.sep), 'legacy ~/Dropbox prefix present');
  const onNL = (p) => cap.isPathOnNonLocalVolume(p, pre);
  assert.equal(onNL('/Users/example/Dropbox/work/codex'), true);
  assert.equal(onNL('/Users/example/Dropbox'), true);
  assert.equal(onNL('/Users/example/Dropbox-archive/x'), false, 'sibling sharing the name prefix must not match');
});

test('probePathReadDenied: EPERM/EACCES => the code; readable/missing => null; off-macOS => null', () => {
  const real = (p) => p; // identity realpath (no symlink in these unit cases)
  const denyWith = (code) => () => { const e = new Error('x'); e.code = code; throw e; };

  assert.equal(cap.probePathReadDenied('/Users/example/.codex/config.toml', {
    platform: 'darwin', realpathSync: real, accessSync: denyWith('EPERM'),
  }), 'EPERM', 'TCC / File-Provider denial surfaces as EPERM');

  assert.equal(cap.probePathReadDenied('/x', {
    platform: 'darwin', realpathSync: real, accessSync: denyWith('EACCES'),
  }), 'EACCES', 'plain permission denial surfaces as EACCES');

  assert.equal(cap.probePathReadDenied('/x', {
    platform: 'darwin', realpathSync: real, accessSync: () => undefined,
  }), null, 'readable => not denied');

  assert.equal(cap.probePathReadDenied('/x', {
    platform: 'darwin', realpathSync: real, accessSync: denyWith('ENOENT'),
  }), null, 'missing file is not an access denial we can fix with FDA');

  assert.equal(cap.probePathReadDenied('/x', {
    platform: 'linux', realpathSync: real, accessSync: denyWith('EPERM'),
  }), null, 'never probes off macOS');

  assert.equal(cap.probePathReadDenied('', { platform: 'darwin' }), null, 'empty path => null');
});

test('probePathReadDenied follows the symlink (probes the real Dropbox target, not the link)', () => {
  const seen = [];
  const code = cap.probePathReadDenied('/Users/example/.codex/config.toml', {
    platform: 'darwin',
    realpathSync: () => '/Users/example/Dropbox/work/codex/config.toml',
    accessSync: (p) => { seen.push(p); const e = new Error('x'); e.code = 'EPERM'; throw e; },
  });
  assert.equal(code, 'EPERM');
  assert.deepEqual(seen, ['/Users/example/Dropbox/work/codex/config.toml'], 'probed the resolved real path');
});

test('pathHasNonLocalPrefix does not false-match a sibling that shares a name prefix', () => {
  // "/Volumes-backup" must NOT match the "/Volumes/" prefix.
  assert.equal(cap.pathHasNonLocalPrefix('/Volumes-backup/x', ['/Volumes/']), false);
  assert.equal(cap.pathHasNonLocalPrefix('/Volumes/x', ['/Volumes/']), true);
});

test('fullDiskAccessGranted returns true when an FDA-gated file is readable', () => {
  const probePaths = ['/Users/example/Library/Application Support/com.apple.TCC/TCC.db'];
  const granted = cap.fullDiskAccessGranted({
    platform: 'darwin',
    probePaths,
    existsSync: () => true,
    accessSync: () => undefined, // read succeeds
  });
  assert.equal(granted, true);
});

test('fullDiskAccessGranted returns false on EPERM (gated, no dialog)', () => {
  const probePaths = ['/Users/example/Library/Application Support/com.apple.TCC/TCC.db'];
  const granted = cap.fullDiskAccessGranted({
    platform: 'darwin',
    probePaths,
    existsSync: () => true,
    accessSync: () => { const e = new Error('denied'); e.code = 'EPERM'; throw e; },
  });
  assert.equal(granted, false);
});

test('fullDiskAccessGranted returns null when no probe file exists (undeterminable, do not nag)', () => {
  const granted = cap.fullDiskAccessGranted({
    platform: 'darwin',
    probePaths: ['/nope/TCC.db'],
    existsSync: () => false,
    accessSync: () => undefined,
  });
  assert.equal(granted, null);
});

test('fullDiskAccessGranted is true (n/a) off macOS', () => {
  assert.equal(cap.fullDiskAccessGranted({ platform: 'linux' }), true);
});

// The probe list is the shared registry's, and the old leading TCC.db entry (absent on
// Darwin 27) is gone — an absent probe file must read "unknown", never "denied".
test('_fdaProbePaths no longer lists TCC.db and matches the shared registry', () => {
  const paths = cap._fdaProbePaths('/Users/example');
  assert.ok(!paths.some((p) => p.includes('com.apple.TCC')), 'TCC.db is not a probe path');
  assert.ok(paths.some((p) => p.endsWith('Library/Messages/chat.db')), 'chat.db is a probe path');
  assert.equal(paths.length, require('@memda/shared/macos-permissions').FDA_PROBE_PATHS('/Users/example').length);
});

test('TCC.db ENOENT + chat.db EPERM ⇒ denied (a missing TCC.db never masks a real denial)', () => {
  const TCC = '/h/Library/Application Support/com.apple.TCC/TCC.db';
  const CHAT = '/h/Library/Messages/chat.db';
  const granted = cap.fullDiskAccessGranted({
    platform: 'darwin',
    probePaths: [TCC, CHAT],
    existsSync: (p) => p === CHAT, // TCC.db does not exist on this machine
    accessSync: () => { const e = new Error('denied'); e.code = 'EPERM'; throw e; },
  });
  assert.equal(granted, false);
});

test('only an absent TCC.db ⇒ null (undeterminable, do not nag)', () => {
  const granted = cap.fullDiskAccessGranted({
    platform: 'darwin',
    probePaths: ['/h/Library/Application Support/com.apple.TCC/TCC.db'],
    existsSync: () => false,
    accessSync: () => undefined,
  });
  assert.equal(granted, null);
});

// EACCES is a plain chmod, NOT a TCC denial — a run that only sees EACCES must read
// "undeterminable" so the UI never nags for Full Disk Access it could not fix.
test('EACCES alone is not a TCC denial (fullDiskAccessGranted ⇒ null)', () => {
  const CHAT = '/h/Library/Messages/chat.db';
  const granted = cap.fullDiskAccessGranted({
    platform: 'darwin',
    probePaths: [CHAT],
    existsSync: () => true,
    accessSync: () => { const e = new Error('chmod'); e.code = 'EACCES'; throw e; },
  });
  assert.equal(granted, null, 'EACCES alone never proves an FDA denial');
});

test('isFdaDenial accepts only EPERM', () => {
  assert.equal(cap.isFdaDenial('EPERM'), true);
  assert.equal(cap.isFdaDenial('EACCES'), false);
  assert.equal(cap.isFdaDenial('ENOENT'), false);
  assert.equal(cap.isFdaDenial(null), false);
});

// The guidance names the exec that actually runs — the product's notarized
// node binary for both CTM and Memda — never an app bundle that is not installed.
const NODE_TARGET = {
  kind: 'binary',
  path: '/h/.memda/notarized-node/bin/node',
  displayName: 'node',
  exists: true,
};

test('fdaGuidance names the running binary, warns about other "node" rows, and keeps the deep link', () => {
  const g = cap.fdaGuidance({ targets: [NODE_TARGET] });
  assert.equal(g.settingsUrl, 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles');
  assert.equal(g.bundlePath, NODE_TARGET.path);
  assert.deepEqual(g.targets, [NODE_TARGET]);
  assert.match(g.hint, /Full Disk Access/);
  assert.ok(g.hint.includes(NODE_TARGET.path), 'the hint must name the path the user pastes');
  assert.match(g.hint, /Settings lists it as “node”; other “node” rows \(for example Homebrew’s\) do not count\./);
});

test('fdaGuidance lists every target path and omits the "node" caveat when no binary is named node', () => {
  const app = { kind: 'app', path: '/Applications/Memda.app', displayName: 'Memda', exists: true };
  const g = cap.fdaGuidance({ targets: [NODE_TARGET, app] });
  assert.equal(g.bundlePath, NODE_TARGET.path); // targets[0] decides bundlePath
  assert.ok(g.hint.includes(NODE_TARGET.path));
  assert.ok(g.hint.includes(app.path));
  const nonNode = cap.fdaGuidance({ targets: [app] });
  assert.doesNotMatch(nonNode.hint, /other “node” rows/);
});

test('fdaGuidance with no targets stays a generic sentence with no path', () => {
  const g = cap.fdaGuidance();
  assert.equal(g.bundlePath, '');
  assert.deepEqual(g.targets, []);
  assert.equal(
    g.hint,
    'Open System Settings → Privacy & Security → Full Disk Access, click +, press ⌘⇧G, and turn it on.',
  );
});

// Source scan: the deleted default (a `<name>.app` bundle path) is not silently
// reintroduced. The retired bundle name is deliberately not spelled here — the scan pins the
// positive (the file names the current app in its TCC-prompt quote) and forbids any
// hard-coded `.app` bundle path by shape.
test('lib/macos-capabilities.js names the current app and hard-codes no bundle app path', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'macos-capabilities.js'), 'utf8');
  // The quoted TCC prompt wraps across two comment lines, so join `// ` continuations before matching.
  const prose = source.replace(/\n\/\/ ?/g, ' ');
  assert.match(prose, /Memda would like to access files on a network volume/);
  assert.doesNotMatch(source, /['"`][^'"`\n]*\.app['"`]/, 'no hard-coded `.app` bundle path');
  assert.doesNotMatch(source, /ctmBundleAppPath/);
});

test('fdaOpenCommands opens the settings pane first and reveals only existing targets', () => {
  const missing = { kind: 'binary', path: '/gone/node', displayName: 'node', exists: false };
  const g = cap.fdaGuidance({ targets: [NODE_TARGET, missing] });
  assert.deepEqual(cap.fdaOpenCommands(g), [
    ['x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles'],
    ['-R', NODE_TARGET.path],
  ]);
  assert.deepEqual(cap.fdaOpenCommands(cap.fdaGuidance()), [
    ['x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles'],
  ]);
});

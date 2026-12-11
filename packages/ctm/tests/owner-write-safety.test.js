'use strict';
// @test-inputs: ../../shared/owner-write-safety.js ../../shared/public-runtime.js ../../agent/lib/mcp-integration.js ../../agent/lib/client-config-lock.js ../../agent/lib/client-config-lock/ ../../agent/lib/mcp-integration/

// The shared "no other user can write through this
// path" predicate and the source sentinel that keeps the eleven checks converted.
//
// The rule (Debian OpenSSH user-group-modes.patch, adapted): world write is never acceptable;
// group write is acceptable ONLY when the owning group is the current user's own one-member
// private group (umask 002 / USERGROUPS_ENAB). Every case below is driven through the `deps`
// seams, so the rule is proven here without a user-private-group host, without reading the real
// /etc/group, and without touching process.env.

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  isWritableOnlyByOwner,
  isUserPrivateGroup,
  MAX_DB_BYTES,
  _readBoundedFile,
} = require('@memda/shared/owner-write-safety');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

// A user-private-group host: the login's own group, gid == getgid, named after the login,
// with the login as the only (primary) member.
const UPG_GROUP = 'alice:x:1000:\n';
const UPG_PASSWD = 'alice:x:1000:1000::/home/example-alice:/bin/bash\n';

// deps factory: every seam is explicit, and `calls` records every file read the predicate makes.
function depsFor({ group = UPG_GROUP, passwd = UPG_PASSWD, gid = 1000, uid = 1000, username = 'alice', readFile } = {}) {
  const calls = [];
  const files = { '/etc/group': group, '/etc/passwd': passwd };
  return {
    calls,
    deps: {
      getgid: () => gid,
      getuid: () => uid,
      username: () => username,
      readFile: readFile || ((filePath) => { calls.push(filePath); return files[filePath]; }),
    },
  };
}

function statWith(mode, gid = 1000) {
  return { mode, gid };
}

describe('isWritableOnlyByOwner — mode bits (no file is read unless the group bit is set)', () => {
  test('0o40755 passes and reads nothing', () => {
    const { deps, calls } = depsFor();
    assert.equal(isWritableOnlyByOwner(statWith(0o40755), deps), true);
    assert.deepEqual(calls, []);
  });

  test('world write (0o40757, 0o40777) is refused and reads nothing', () => {
    for (const mode of [0o40757, 0o40777]) {
      const { deps, calls } = depsFor();
      assert.equal(isWritableOnlyByOwner(statWith(mode), deps), false, `mode ${mode.toString(8)}`);
      assert.deepEqual(calls, [], `mode ${mode.toString(8)}`);
    }
  });

  test('group write + a proven one-member private group passes', () => {
    const { deps } = depsFor();
    assert.equal(isWritableOnlyByOwner(statWith(0o40775), deps), true);
  });

  test('the group member list may name the login itself', () => {
    const { deps } = depsFor({ group: 'alice:x:1000:alice\n' });
    assert.equal(isWritableOnlyByOwner(statWith(0o40775), deps), true);
  });

  test('a supplementary member makes the group shared', () => {
    const { deps } = depsFor({ group: 'alice:x:1000:alice,bob\n' });
    assert.equal(isWritableOnlyByOwner(statWith(0o40775), deps), false);
  });

  test('another account whose primary gid is this gid makes the group shared', () => {
    const { deps } = depsFor({ passwd: `${UPG_PASSWD}bob:x:1001:1000::/home/example-bob:/bin/sh\n` });
    assert.equal(isWritableOnlyByOwner(statWith(0o40775), deps), false);
  });

  test('a group not named after the login (macOS staff) stays refused', () => {
    const { deps } = depsFor({
      group: 'staff:x:20:\n',
      passwd: 'alice:x:1000:20::/home/example-alice:/bin/bash\n',
      gid: 20,
    });
    assert.equal(isWritableOnlyByOwner(statWith(0o40775, 20), deps), false);
  });

  test('gid !== getgid() is refused', () => {
    const { deps } = depsFor({ gid: 1001 });
    assert.equal(isWritableOnlyByOwner(statWith(0o40775, 1000), deps), false);
  });

  test('every unprovable local-file shape fails closed', () => {
    const cases = [
      ['gid absent from /etc/group', { group: 'bob:x:1001:\n' }],
      ['readFile throws', { readFile: () => { throw new Error('EACCES'); } }],
      ['duplicate gid lines', { group: 'alice:x:1000:\ncarol:x:1000:\n' }],
      ['NIS compat line', { group: `${UPG_GROUP}+::::\n` }],
      ['no /etc/passwd entry with this gid', { passwd: 'bob:x:1001:1001::/home/example-bob:/bin/sh\n' }],
      ['group member list is a different account', { group: 'alice:x:1000:bob\n' }],
      ['malformed matching group line', { group: 'alice:x:1000\n' }],
      ['empty passwd primary uid field', { passwd: 'alice:x::1000::/home/example-alice:/bin/bash\n' }],
    ];
    for (const [label, overrides] of cases) {
      const { deps } = depsFor(overrides);
      assert.equal(isWritableOnlyByOwner(statWith(0o40775), deps), false, label);
      assert.equal(isUserPrivateGroup(1000, deps), false, label);
    }
  });

  test('BigIntStats answers exactly as fs.Stats does', () => {
    const privateGroup = depsFor();
    assert.equal(isWritableOnlyByOwner({ mode: 0o40775n, gid: 1000n }, privateGroup.deps), true);
    const sharedGroup = depsFor({ group: 'alice:x:1000:alice,bob\n' });
    assert.equal(isWritableOnlyByOwner({ mode: 0o40775n, gid: 1000n }, sharedGroup.deps), false);
    const modeOnly = depsFor();
    assert.equal(isWritableOnlyByOwner({ mode: 0o40755n, gid: 1000n }, modeOnly.deps), true);
    assert.deepEqual(modeOnly.calls, []);
  });

  test('a null getuid/getgid seam means "unavailable" (Windows shape) and fails closed', () => {
    const { deps, calls } = depsFor();
    const windows = { ...deps, getuid: null, getgid: null };
    assert.equal(isWritableOnlyByOwner(statWith(0o40775), windows), false);
    assert.deepEqual(calls, []);
    assert.equal(isUserPrivateGroup(1000, windows), false);

    // An `undefined` seam is the opposite: it must fall back to process.*/os.userInfo().
    // Judged here against this host's REAL gid/uid/username and a group file describing them
    // as a one-member private group, so nothing but the fallback is under test.
    if (typeof process.getuid === 'function' && typeof process.getgid === 'function') {
      const realGid = process.getgid();
      const realUid = process.getuid();
      const login = os.userInfo().username;
      const defaults = {
        getuid: undefined,
        getgid: undefined,
        username: undefined,
        readFile: (filePath) => (filePath === '/etc/group'
          ? `${login}:x:${realGid}:\n`
          : `${login}:x:${realUid}:${realGid}::/home/${login}:/bin/sh\n`),
      };
      assert.equal(isWritableOnlyByOwner(statWith(0o40775, realGid), defaults), true);
      assert.equal(isWritableOnlyByOwner(statWith(0o40775, realGid + 1), defaults), false);
    }
  });
});

describe('_readBoundedFile — the default reader', () => {
  test('reads a small file and refuses one byte over MAX_DB_BYTES', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ows-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const small = path.join(dir, 'small');
    fs.writeFileSync(small, 'alice:x:1000:\n');
    assert.equal(_readBoundedFile(small), 'alice:x:1000:\n');

    const exact = path.join(dir, 'exact');
    fs.writeFileSync(exact, Buffer.alloc(MAX_DB_BYTES, 0x61));
    assert.equal(_readBoundedFile(exact).length, MAX_DB_BYTES);

    const tooBig = path.join(dir, 'too-big');
    fs.writeFileSync(tooBig, Buffer.alloc(MAX_DB_BYTES + 1, 0x61));
    assert.throws(() => _readBoundedFile(tooBig), /larger than/);

    // The predicate turns that throw into a refusal, not a crash — also for a missing file.
    const missing = path.join(dir, 'missing');
    assert.throws(() => _readBoundedFile(missing));
    assert.equal(isWritableOnlyByOwner(statWith(0o40775), {
      ...depsFor().deps,
      readFile: () => _readBoundedFile(missing),
    }), false);
  });
});

// Source sentinel: every `0o022` left in either lib tree is a bug. The
// five Memda sites were the burn-down list and are now converted, so the list is empty and the
// predicate is the only spelling of the rule in packages/agent/lib too.
const MEMDA_PENDING = [];

function walkJsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJsFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

// A `0o022` is an offender unless the line is a creation context (`mode:` / `chmod`), which can
// only ever clear bits and is therefore umask-proof.
function offendersIn(dir) {
  const offenders = [];
  for (const file of walkJsFiles(dir)) {
    const rel = path.relative(REPO_ROOT, file);
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((line, index) => {
      const code = line.split('//')[0];
      if (!/0o022n?/.test(code)) return;
      if (code.includes('mode:') || code.includes('chmod')) return;
      offenders.push({ file: rel, line: index + 1, text: line.trim().replace(/\s+/g, ' ') });
    });
  }
  return offenders;
}

describe('source sentinel: no bare 0o022 mode test is left in a lib tree', () => {
  test('the CTM lib tree is clean and the Memda sites match MEMDA_PENDING exactly', () => {
    const ctm = offendersIn(path.join(REPO_ROOT, 'packages', 'ctm', 'lib'));
    assert.deepEqual(
      ctm.map(o => `${o.file}:${o.line}`),
      [],
      `CTM still refuses group-writable roots by hand at ${ctm.map(o => `${o.file}:${o.line} (${o.text})`).join('; ')} — `
        + 'use isWritableOnlyByOwner from packages/shared/owner-write-safety.js',
    );

    const memda = offendersIn(path.join(REPO_ROOT, 'packages', 'agent', 'lib'));
    const matched = new Map();
    const unlisted = [];
    for (const offender of memda) {
      const entry = MEMDA_PENDING.find(p => p.file === offender.file && offender.text.includes(p.includes));
      if (!entry) unlisted.push(`${offender.file}:${offender.line} (${offender.text})`);
      else matched.set(entry, (matched.get(entry) || 0) + 1);
    }
    assert.deepEqual(unlisted, [], `unlisted Memda 0o022 sites — the predicate belongs here too: ${unlisted.join('; ')}`);
    for (const entry of MEMDA_PENDING) {
      assert.equal(
        matched.get(entry) || 0,
        entry.count,
        `${entry.file} should still hold ${entry.count} site(s) matching "${entry.includes}" until they are converted`,
      );
    }

    // The shared tree is the SAME spelling of the rule, so the installer's cache admission must
    // use `isWritableOnlyByOwner` from packages/shared/owner-write-safety.js rather than its own mode-bit test.
    const shared = offendersIn(path.join(REPO_ROOT, 'packages/shared'));
    assert.deepEqual(
      shared.map(o => `${o.file}:${o.line}`),
      [],
      `packages/shared/ still decides "no other account can write through this path" by hand at `
        + `${shared.map(o => `${o.file}:${o.line} (${o.text})`).join('; ')} — `
        + 'use isWritableOnlyByOwner from packages/shared/owner-write-safety.js',
    );
  });
});

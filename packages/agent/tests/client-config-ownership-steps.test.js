'use strict';
// `CLIENT_CONFIG_OWNERSHIP_LOST` named only the compare-and-swap
// refusal, never WHICH branch refused — the same blindness an earlier change
// removed for `CLIENT_CONFIG_LOCK_UNAVAILABLE`. The refusal now carries one token
// of a frozen `OWNERSHIP_STEPS` vocabulary, attached at every throw site on the
// capture / revalidate / replace path.
//
// The legs below drive the REAL capture/replace with ONE targeted perturbation per
// phase, so every assertion is about a site production reaches — never a hand-built
// error. They live in their own file (moved out of
// `client-config-error-attribution.test.js`, which is at its file-size cap, and out
// of the size-FROZEN `tests-integration/client-config-lock.test.js`, whose three
// step assertions moved here too). Every fixture HOME is an `fs.mkdtemp` directory;
// the real `~/.claude.json` is never read or written.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ClientConfigError, isClientConfigError } = require('../lib/mcp-client-config');
const {
  DB_FILE_NAME: LOCK_DB_FILE_NAME,
  captureClientConfigFile,
  withClientConfigLock,
} = require('../lib/client-config-lock');
// The lock parts read the frozen ownership vocabulary from its owner
// (`lib/mcp-client-config/init/01.js`); this file asserts the SAME list the throw
// sites tag, so a moved or dropped site fails here.
const lockErrno = require('../lib/client-config-lock/parts/02-errno');

function cleanup(t, dir) {
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function capturedConfigDir(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dir = path.join(root, 'cfg');
  fs.mkdirSync(dir, { mode: 0o700 });
  return { root, dir, file: path.join(dir, '.claude.json') };
}

const BEFORE_TEXT = '{"mcpServers":{}}\n';
const AFTER_TEXT = '{"mcpServers":{"memda":{"command":"npx","args":["@memda/mcp"]}}}\n';

// Run `fn`, expecting a refusal, and return the thrown error (or null) — the same
// "a non-throwing call is a test failure, never a silent undefined" discipline the
// other capture legs use.
function locatedCall(fn) {
  try {
    fn();
    return null;
  } catch (error) {
    return error;
  }
}

// ---------------------------------------------------------------------------
// (1): the vocabulary itself — a frozen list of short snake_case phase
// tokens, each admitted by the class as an own non-writable DATA property, and
// free text (a path, a padded token, an unknown phase) refused at construction.
// ---------------------------------------------------------------------------
test('OWNERSHIP_STEPS is a frozen vocabulary of short snake_case phase tokens', () => {
  const steps = lockErrno.OWNERSHIP_STEPS;
  assert.ok(Object.isFrozen(steps), 'the ownership-step vocabulary is frozen');
  assert.deepEqual([...steps], [
    'capture_inode_swap', 'capture_torn_read', 'capture_read_failed',
    'revalidate_presence', 'revalidate_identity', 'revalidate_bytes', 'revalidate_symlink',
    'replace_scratch', 'parent_deferred', 'parent_binding',
  ]);
  for (const step of steps) {
    assert.match(step, /^[a-z][a-z0-9_]*$/, `step token ${step} is short snake_case`);
    // Every token is admitted by the class, as an own, non-writable DATA property.
    const error = new ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST', { step });
    assert.equal(error.step, step);
    assert.deepEqual(
      Object.getOwnPropertyDescriptor(error, 'step'),
      { value: step, enumerable: true, writable: false, configurable: false },
    );
  }
  // Free text — a path, a trailing space, an unknown phase — is refused by construction.
  for (const step of ['/Users/x/.claude.json', 'capture_inode_swap ', 'capture_other', '', true, 1, null]) {
    assert.throws(
      () => new ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST', { step }),
      TypeError,
      `step ${JSON.stringify(step)} must be refused`,
    );
  }
});

// A real-fs seam that perturbs ONLY the source descriptor's own fstat bracket (the
// open→fstat→read sequence the capture runs on the physical target), so each
// capture-internal refusal is reached with one deterministic disturbance.
// `__failNextFstat` forces the next fstat to fail raw, for the parent-binding leg.
function ownershipProbeFsOps(flag, file) {
  const ops = Object.create(fs);
  const openPath = new Map();
  const fstatCount = new Map();
  ops.__failNextFstat = false;
  ops.openSync = (target, flags, mode) => {
    const fd = fs.openSync(target, flags, mode);
    openPath.set(fd, String(target));
    fstatCount.set(fd, 0);
    return fd;
  };
  ops.closeSync = (fd) => { openPath.delete(fd); fstatCount.delete(fd); return fs.closeSync(fd); };
  ops.fstatSync = (fd, options) => {
    if (ops.__failNextFstat) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
    const n = (fstatCount.get(fd) || 0) + 1;
    fstatCount.set(fd, n);
    const stat = fs.fstatSync(fd, options);
    const onTarget = openPath.get(fd) === String(file);
    if (onTarget && flag === 'capture_inode_swap' && n === 1) return { ...stat, ino: stat.ino + 1n };
    if (onTarget && flag === 'capture_torn_read' && n === 2) return { ...stat, size: stat.size + 1n };
    if (onTarget && flag === 'capture_read_failed' && n === 1) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
    return stat;
  };
  return ops;
}

function stepConfig(prefix) {
  const ctx = capturedConfigDir(prefix);
  fs.writeFileSync(ctx.file, BEFORE_TEXT, { mode: 0o600 });
  return ctx;
}

function assertOwnershipStep(error, step) {
  assert.ok(error, `expected an OWNERSHIP_LOST refusal for step ${step}`);
  assert.equal(isClientConfigError(error), true, `${step}: a typed ClientConfigError, never a raw throw`);
  assert.equal(error.code, 'CLIENT_CONFIG_OWNERSHIP_LOST', step);
  assert.equal(error.step, step);
  return true;
}

test('every OWNERSHIP_LOST phase is attributed on a real capture/replace refusal', (t) => {
  const observed = new Set();

  // capture_inode_swap / capture_torn_read / capture_read_failed — the capture's own open→fstat→read bracket.
  for (const step of ['capture_inode_swap', 'capture_torn_read', 'capture_read_failed']) {
    const { root, file } = stepConfig(`cc-wp1-${step}-`);
    cleanup(t, root);
    const error = locatedCall(() => captureClientConfigFile(file, { fsOps: ownershipProbeFsOps(step, file) }));
    assertOwnershipStep(error, step);
    observed.add(step);
  }

  // revalidate_presence — the target disappears between capture and replace.
  {
    const { root, file } = stepConfig('cc-wp1-presence-');
    cleanup(t, root);
    const source = captureClientConfigFile(file, { fsOps: fs });
    fs.rmSync(file);
    assertOwnershipStep(locatedCall(() => source.replace(AFTER_TEXT)), 'revalidate_presence');
    source.close();
    observed.add('revalidate_presence');
  }

  // revalidate_identity — a NEW inode is moved onto the target path.
  {
    const { root, dir, file } = stepConfig('cc-wp1-identity-');
    cleanup(t, root);
    const other = path.join(dir, 'other.json');
    fs.writeFileSync(other, `${BEFORE_TEXT} `);
    const source = captureClientConfigFile(file, { fsOps: fs });
    fs.renameSync(other, file);
    assertOwnershipStep(locatedCall(() => source.replace(AFTER_TEXT)), 'revalidate_identity');
    source.close();
    observed.add('revalidate_identity');
  }

  // revalidate_bytes — the SAME inode is rewritten with different bytes.
  {
    const { root, file } = stepConfig('cc-wp1-bytes-');
    cleanup(t, root);
    const source = captureClientConfigFile(file, { fsOps: fs });
    fs.writeFileSync(file, '{"mcpServers":{"other":{"command":"x"}}}\n');
    assertOwnershipStep(locatedCall(() => source.replace(AFTER_TEXT)), 'revalidate_bytes');
    source.close();
    observed.add('revalidate_bytes');
  }

  // revalidate_symlink — the leaf alias is replaced by a NEW symlink to the SAME
  // target. The replacement is built under its own name and RENAMED over the leaf
  // (its inode is allocated while the old link still exists, so it is provably
  // distinct — a plain rm+symlink can reuse the freed inode and hide the swap).
  {
    const { root, dir } = capturedConfigDir('cc-wp1-symlink-');
    cleanup(t, root);
    const target = path.join(dir, 'real.json');
    const link = path.join(dir, 'link.json');
    fs.writeFileSync(target, BEFORE_TEXT, { mode: 0o600 });
    fs.symlinkSync(target, link);
    const source = captureClientConfigFile(link, { fsOps: fs });
    const replacement = path.join(dir, 'replacement-link.json');
    fs.symlinkSync(target, replacement);
    fs.renameSync(replacement, link);
    assertOwnershipStep(locatedCall(() => source.replace(AFTER_TEXT)), 'revalidate_symlink');
    source.close();
    observed.add('revalidate_symlink');
  }

  // parent_binding — the held parent descriptor stops resolving (a raw fstat failure inside the walk).
  {
    const { root, file } = stepConfig('cc-wp1-parent-binding-');
    cleanup(t, root);
    const ops = ownershipProbeFsOps(null, file);
    const source = captureClientConfigFile(file, { fsOps: ops });
    ops.__failNextFstat = true;
    assertOwnershipStep(locatedCall(() => source.replace(AFTER_TEXT)), 'parent_binding');
    source.close();
    observed.add('parent_binding');
  }

  // parent_deferred — the deferred-parent preparation runs on an already-closed capture.
  {
    const { root, file } = stepConfig('cc-wp1-parent-deferred-');
    cleanup(t, root);
    const source = captureClientConfigFile(file, { fsOps: fs });
    source.close();
    assertOwnershipStep(locatedCall(() => source.prepareParents()), 'parent_deferred');
    observed.add('parent_deferred');
  }

  // replace_scratch (a) — replace on an already-closed capture.
  {
    const { root, file } = stepConfig('cc-wp1-scratch-closed-');
    cleanup(t, root);
    const source = captureClientConfigFile(file, { fsOps: fs });
    source.close();
    assertOwnershipStep(locatedCall(() => source.replace(AFTER_TEXT)), 'replace_scratch');
    observed.add('replace_scratch');
  }

  // replace_scratch (b) — the scratch leaf itself is substituted before the rename.
  {
    const { root, file } = stepConfig('cc-wp1-scratch-swap-');
    cleanup(t, root);
    const ops = Object.create(fs);
    ops.lstatSync = (target, options) => {
      const stat = fs.lstatSync(target, options);
      return String(target).includes('.memda-') ? { ...stat, ino: stat.ino + 1n } : stat;
    };
    const source = captureClientConfigFile(file, { fsOps: ops });
    assertOwnershipStep(locatedCall(() => source.replace(AFTER_TEXT)), 'replace_scratch');
    source.close();
  }

  // Every token of the frozen vocabulary was reached by a real refusal — a moved or dropped site fails here.
  assert.deepEqual([...observed].sort(), [...lockErrno.OWNERSHIP_STEPS].sort());
});

// ---------------------------------------------------------------------------
// The three step assertions moved out of the size-FROZEN
// `tests-integration/client-config-lock.test.js` (with the fixtures they need):
// a raw source-fstat failure in the capture bracket names `capture_read_failed`
// (direct AND through the lock, where the token must survive `_carryAttribution`'s
// rebuild), a retargeted leaf alias is `revalidate_presence`, and a same-inode
// byte change is `revalidate_bytes`.
// ---------------------------------------------------------------------------

// The capture unwinds through _unwindSourceHandles, which closes the source FD and
// then the held parent directory FD. Both are tracked by PATH (never a numeric FD)
// so "attempted exactly once" is provable.
function captureUnwindFsOps(configPath, { failCloses }) {
  const openedFor = new Map();
  const closeAttempts = new Map();
  return {
    closeAttempts,
    ops: {
      openSync(target, ...rest) {
        const fd = fs.openSync(target, ...rest);
        openedFor.set(fd, String(target));
        return fd;
      },
      fstatSync(fd, ...rest) {
        if (openedFor.get(fd) === configPath) {
          const error = new Error('EIO: injected source fstat failure');
          error.code = 'EIO';
          throw error;
        }
        return fs.fstatSync(fd, ...rest);
      },
      closeSync(fd) {
        const target = openedFor.get(fd);
        closeAttempts.set(target, (closeAttempts.get(target) || 0) + 1);
        if (failCloses) {
          fs.closeSync(fd); // the real descriptor is released; the OBSERVATION still fails
          const error = new Error('EBADF: injected close failure');
          error.code = 'EBADF';
          throw error;
        }
        return fs.closeSync(fd);
      },
    },
  };
}

test('capture_read_failed is named on a raw source-fstat failure, direct and through the lock', async (t) => {
  // (a) direct capture: the fstat bracket fails raw -> capture_read_failed.
  const direct = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-wp1-unwind-'));
  cleanup(t, direct);
  const directPath = path.join(fs.realpathSync(direct), '.claude.json');
  fs.writeFileSync(directPath, BEFORE_TEXT, { mode: 0o600 });
  const directSeam = captureUnwindFsOps(directPath, { failCloses: false });
  const directError = locatedCall(() => captureClientConfigFile(directPath, { fsOps: directSeam.ops }));
  assert.equal(directError.code, 'CLIENT_CONFIG_OWNERSHIP_LOST');
  assert.equal(directError.step, 'capture_read_failed', 'the refusal names its phase');
  assert.equal(directSeam.closeAttempts.get(directPath), 1, 'the source FD is closed exactly once');

  // (b) through the lock: the SAME token must survive the boundary's rebuild.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-wp1-unwind-lock-'));
  cleanup(t, root);
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { mode: 0o700 });
  const lockDir = path.join(home, '.memda', 'locks');
  fs.mkdirSync(lockDir, { recursive: true, mode: 0o755 });
  fs.chmodSync(lockDir, 0o755);
  const configPath = path.join(fs.realpathSync(home), '.claude.json');
  fs.writeFileSync(configPath, BEFORE_TEXT, { mode: 0o600 });
  const seam = captureUnwindFsOps(configPath, { failCloses: true });
  await assert.rejects(
    withClientConfigLock(() => { captureClientConfigFile(configPath, { fsOps: seam.ops }); }, { homeDir: home, lockDir }),
    (error) => {
      assert.equal(error.code, 'CLIENT_CONFIG_OWNERSHIP_LOST', 'the safe primary code is retained');
      assert.equal(error.step, 'capture_read_failed', 'the phase token survives to the lock boundary');
      assert.deepEqual(error.secondaryIssues, [{ phase: 'directory-close', code: 'IO_ERROR' }],
        'the ACTUAL close failure (EBADF -> IO_ERROR) is the recorded observation');
      assert.doesNotMatch(error.message, /EBADF|EIO|injected/, 'no raw error text reaches the public message');
      return true;
    },
  );
});

test('a retargeted leaf alias is revalidate_presence and a same-inode byte change is revalidate_bytes', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-wp1-revalidate-'));
  cleanup(t, root);
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { mode: 0o700 });

  // A leaf alias that now resolves elsewhere is revalidate_presence (the alias no
  // longer resolves to the captured physical target).
  const retarget = path.join(home, 'retarget.json');
  const firstTarget = path.join(root, 'first.json');
  const secondTarget = path.join(root, 'second.json');
  fs.writeFileSync(firstTarget, '{}\n');
  fs.writeFileSync(secondTarget, '{}\n');
  fs.symlinkSync(firstTarget, retarget);
  const retargeted = captureClientConfigFile(retarget, {});
  fs.unlinkSync(retarget);
  fs.symlinkSync(secondTarget, retarget);
  assert.throws(() => retargeted.revalidate(), (error) => {
    assert.equal(error.code, 'CLIENT_CONFIG_OWNERSHIP_LOST');
    assert.equal(error.step, 'revalidate_presence');
    return true;
  });
  retargeted.close();

  // …and a same-inode byte change is revalidate_bytes.
  const mutated = path.join(home, 'mutated.json');
  fs.writeFileSync(mutated, '{"a":1}\n');
  const mutatedSource = captureClientConfigFile(mutated, {});
  fs.writeFileSync(mutated, '{"a":9}\n');
  assert.throws(() => mutatedSource.replace('{"a":2}\n'), (error) => {
    assert.equal(error.code, 'CLIENT_CONFIG_OWNERSHIP_LOST');
    assert.equal(error.step, 'revalidate_bytes');
    return true;
  });
  mutatedSource.close();
});

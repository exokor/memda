'use strict';
const S = require('../state');
const ptmpHome = require('../parts/01-tmp-home');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const RAW_NODE = '/opt/memda-raw24/bin/node';



S.test('a PUBLIC installation yields the retained RAW command and the stable script', async () => {
  await ptmpHome.withInstall('memda-own-authority-install-', async (installRoot) => {
    const layout = ptmpHome.installPaths(installRoot);
    const api = ptmpHome.loadOwnAuthority({
      managedRuntime: ptmpHome.managedRuntimeSeam(),
      releaseFilesystem: ptmpHome.readOwnershipSeam(),
    });

    // The CLI forwarder passes its own INTERNAL root: the authority resolves the
    // ACTUAL current code root from the inspected installation.
    const byExplicitRoot = api.captureOwnManagedRuntime({
      managedInstallRoot: installRoot,
      stdioScript: layout.script,
    });
    assert.equal(byExplicitRoot.mode, 'managed');
    assert.equal(byExplicitRoot.command, RAW_NODE, 'the retained RAW executable is the managed command');
    assert.equal(byExplicitRoot.script, layout.script, 'the stable compatibility spelling is emitted');
    assert.equal(byExplicitRoot.codeRoot, layout.currentSlot);
    assert.equal(byExplicitRoot.installRoot, layout.installRoot);

    // The daemon/CTM default (its own code root IS the current release slot)
    // resolves the SAME authority, so both writers agree byte for byte.
    const byOwnRoot = api.captureOwnManagedRuntime({ codeRoot: layout.slotDir });
    assert.deepEqual(
      [byOwnRoot.mode, byOwnRoot.command, byOwnRoot.script],
      [byExplicitRoot.mode, byExplicitRoot.command, byExplicitRoot.script],
    );

    // ONE full fresh verification (async probe/hash/bookends) followed by the
    // cheap post-proof bookend both succeed on an unchanged installation.
    const verified = await api.verifyOwnManagedRuntimeAsync(byExplicitRoot);
    assert.ok(verified, 'the managed authority verifies');
    assert.equal(api.assertOwnManagedRuntimeSelection(byExplicitRoot), true);

    // A noncanonical caller-supplied script refuses: the alias names the same
    // inode but is never the authored spelling.
    assert.throws(
      () => api.captureOwnManagedRuntime({ managedInstallRoot: installRoot, stdioScript: layout.slotScript }),
      (error) => api.isMcpOwnAuthorityError(error) && error.phase === 'script',
    );
  });
});

S.test('the REAL release-filesystem reads the POSIX symlink pointer set, and win32 never trusts it', async () => {
  await ptmpHome.withInstall('memda-own-authority-real-posix-', async (installRoot) => {
    const layout = ptmpHome.installPaths(installRoot);
    const filesystem = ptmpHome.realReleaseFilesystem();
    const api = ptmpHome.ownAuthorityApi({ releaseFilesystem: filesystem });

    assert.equal(filesystem.inspectReleaseOwnership(installRoot).pointers.current.slotId, 's0');
    assert.equal(
      filesystem.inspectReleaseOwnership(installRoot, { platform: 'win32' }).pointers.current,
      null,
      'on win32 the pointer SET is the `pointers.json` fact, never the convenience junction',
    );

    const captured = api.captureOwnManagedRuntime({ managedInstallRoot: installRoot, stdioScript: layout.script });
    assert.equal(captured.mode, 'managed');
    assert.equal(captured.layoutMode, 'slot');
    assert.equal(captured.command, RAW_NODE);
    assert.equal(captured.script, layout.script);
    assert.equal(captured.codeRoot, layout.slotDir);
    assert.equal(api.assertOwnManagedRuntimeSelection(captured), true);
  });
});

S.test('(native win32): `pointers.json` alone admits the installer spelling, no caller script and the daemon default', async () => {
  await ptmpHome.withInstall('memda-own-authority-win32-', async (installRoot) => {
    const paths = ptmpHome.win32Paths(installRoot);
    const api = ptmpHome.ownAuthorityApi({ releaseFilesystem: ptmpHome.realReleaseFilesystem() });

    // The installer's own win32 spelling: `resolveInstalledCodePath` names the ACTIVE RELEASE's own
    // payload script, because there is no `<install>/memda` entry on a platform with no traversable
    // directory link.
    const byExplicitRoot = api.captureOwnManagedRuntime({
      managedInstallRoot: installRoot,
      stdioScript: paths.script,
      platform: 'win32',
    });
    assert.equal(byExplicitRoot.mode, 'managed');
    assert.equal(byExplicitRoot.layoutMode, 'slot');
    assert.equal(byExplicitRoot.command, RAW_NODE);
    assert.equal(byExplicitRoot.script, paths.script, 'the win32 payload script IS the canonical spelling');
    assert.equal(byExplicitRoot.codeRoot, paths.slotDir);
    assert.equal(byExplicitRoot.slotId, 's0');

    // An absent caller script resolves to that same canonical spelling.
    const noScript = api.captureOwnManagedRuntime({ managedInstallRoot: installRoot, platform: 'win32' });
    assert.deepEqual([noScript.mode, noScript.script], ['managed', paths.script]);

    // The daemon/CTM default: the loaded module root IS the current release slot.
    const byOwnRoot = api.captureOwnManagedRuntime({ codeRoot: paths.slotDir, platform: 'win32' });
    assert.deepEqual([byOwnRoot.mode, byOwnRoot.script], ['managed', paths.script]);

    // ONE full fresh verification plus the cheap post-proof bookend both succeed on an unchanged
    // installation -- the win32 identity is proved from the slot itself, not from a missing link.
    assert.ok(await api.verifyOwnManagedRuntimeAsync(byExplicitRoot));
    assert.equal(api.assertOwnManagedRuntimeSelection(byExplicitRoot), true);

    // Admission is not a wildcard: any OTHER caller spelling still refuses. The POSIX-style
    // installation-root compatibility path is the one a caller migrating an existing config would
    // name, and no win32 installation authors it.
    assert.throws(
      () => api.captureOwnManagedRuntime({
        managedInstallRoot: installRoot,
        stdioScript: ptmpHome.posixCompatSpelling(installRoot),
        platform: 'win32',
      }),
      (error) => api.isMcpOwnAuthorityError(error) && error.phase === 'script',
    );
  }, { platform: 'win32' });
});

S.test('(native win32): an absolute or escaping `pointers.json` target refuses', async () => {
  await ptmpHome.withInstall('memda-own-authority-win32-pointer-', async (installRoot) => {
    const api = ptmpHome.ownAuthorityApi({ releaseFilesystem: ptmpHome.realReleaseFilesystem() });
    const targets = [
      path.resolve(installRoot, 'releases', 's0'),
      path.join('releases', '..', '..', 'escape'),
      'C:\\elsewhere',
    ];
    for (const target of targets) {
      ptmpHome.writePointerSet(installRoot, { current: target, previous: null });
      assert.throws(
        () => api.captureOwnManagedRuntime({ managedInstallRoot: installRoot, platform: 'win32' }),
        (error) => api.isMcpOwnAuthorityError(error) && error.phase === 'install-root',
        `a non-canonical pointer target refuses: ${target}`,
      );
    }
  }, { platform: 'win32' });
});

S.test('(native win32): a pointer SET with nothing written yet is "no current pointer"', async () => {
  await ptmpHome.withInstall('memda-own-authority-win32-fresh-', async (installRoot) => {
    const api = ptmpHome.ownAuthorityApi({ releaseFilesystem: ptmpHome.realReleaseFilesystem() });
    ptmpHome.writePointerSet(installRoot, { current: null, previous: null });
    assert.throws(
      () => api.captureOwnManagedRuntime({ managedInstallRoot: installRoot, platform: 'win32' }),
      (error) => api.isMcpOwnAuthorityError(error) && error.phase === 'pointer',
      'an unwritten win32 pointer set is the pointer refusal, never an unreadable-file crash',
    );
  }, { platform: 'win32' });
});

S.test('a SOURCE root stays unmanaged and makes no runtime claim', async () => {
  const api = ptmpHome.ownAuthorityApi({ managedRuntime: { role: 'source' } });
  // A SOURCE code root is an ordinary real directory (a checkout, not a release slot) that declares
  // its own unmanaged role. It is never given a managed profile, a command or a script.
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-own-authority-source-'));
  ptmpHome.writeOwnReceipt(checkout, { role: 'source' });
  const source = api.captureOwnManagedRuntime({ codeRoot: checkout });
  assert.equal(source.mode, 'source');
  assert.equal(source.layoutMode, null, 'a source selection has no managed layout');
  assert.equal(source.command, null);
  assert.equal(source.script, null);
  assert.equal(source.context, null);
  assert.equal(await api.verifyOwnManagedRuntimeAsync(source), null, 'a source selection is not a runtime claim');
  assert.equal(api.assertOwnManagedRuntimeSelection(source), true);
  fs.rmSync(checkout, { recursive: true, force: true });
});

S.test('an unknown role, an UNQUALIFIED bare public root and a stale slot all refuse', async () => {
  await ptmpHome.withInstall('memda-own-authority-refusals-', async (installRoot) => {
    const layout = ptmpHome.installPaths(installRoot);
    const api = ptmpHome.ownAuthorityApi();

    // An unknown role is a refusal, never a source/PATH permission.
    const unknownRole = ptmpHome.ownAuthorityApi({ managedRuntime: { role: 'controller' } });
    assert.throws(
      () => unknownRole.captureOwnManagedRuntime({ codeRoot: layout.slotDir }),
      (error) => unknownRole.isMcpOwnAuthorityError(error) && error.phase === 'role',
    );

    // The loaded module is the PREVIOUS slot: its own temporary tuple is never emitted.
    assert.throws(
      () => api.captureOwnManagedRuntime({ codeRoot: path.join(installRoot, 'releases', 's1') }),
      (error) => api.isMcpOwnAuthorityError(error) && error.phase === 'slot',
    );

    // A BARE public template directory (the flat payload SHAPE, but with no modern captured
    // receipt) is UNQUALIFIED. The canonical reader refuses it BEFORE any layout is considered, so it
    // is never read as flat and never downgraded to the source/PATH selection.
    const bareRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-own-authority-bare-'));
    try {
      fs.mkdirSync(path.join(bareRoot, ptmpHome.ownEntryDir(), 'bin'), { recursive: true });
      fs.writeFileSync(path.join(bareRoot, ptmpHome.ownEntryDir(), 'bin', 'memda-mcp-stdio.js'), '// bare\n');
      for (const options of [{ codeRoot: bareRoot }, { managedInstallRoot: bareRoot }]) {
        assert.throws(
          () => api.captureOwnManagedRuntime(options),
          (error) => api.isMcpOwnAuthorityError(error) && error.phase === 'context',
          'a bare public template is refused before any layout',
        );
      }
    } finally {
      fs.rmSync(bareRoot, { recursive: true, force: true });
    }

    // An explicit root that carries a managed control but no admitted current release refuses: a
    // broken managed control is never read as "flat".
    const brokenRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-own-authority-broken-'));
    try {
      fs.mkdirSync(path.join(brokenRoot, 'releases'), { recursive: true });
      assert.throws(
        () => api.captureOwnManagedRuntime({ managedInstallRoot: brokenRoot }),
        (error) => api.isMcpOwnAuthorityError(error) && error.phase === 'pointer',
      );
    } finally {
      fs.rmSync(brokenRoot, { recursive: true, force: true });
    }

    // A relative explicit root is never admitted.
    assert.throws(
      () => api.captureOwnManagedRuntime({ managedInstallRoot: 'relative/root' }),
      (error) => api.isMcpOwnAuthorityError(error) && error.phase === 'install-root',
    );
  });
});

S.test('a missing or non-authored compatibility link refuses before any effect', async () => {
  const installRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-own-authority-links-'));
  try {
    const slotDir = path.join(installRoot, 'releases', 's0');
    const binDir = path.join(slotDir, ptmpHome.ownEntryDir(), 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'memda-mcp-stdio.js'), '// s0\n');
    ptmpHome.writeOwnReceipt(slotDir);
    fs.symlinkSync(path.join('releases', 's0'), path.join(installRoot, 'current'));
    const api = ptmpHome.ownAuthorityApi();

    // No compatibility link yet (mid-activation): refuse. A planned missing link
    // is never inferred and no updater lease is waited on.
    assert.throws(
      () => api.captureOwnManagedRuntime({ managedInstallRoot: installRoot }),
      (error) => api.isMcpOwnAuthorityError(error) && error.phase === 'compat-link',
    );

    // An alias resolving to the SAME real path but not the authored literal refuses.
    fs.symlinkSync(path.join('releases', 's0', ptmpHome.ownEntryDir()), path.join(installRoot, 'memda'));
    assert.throws(
      () => api.captureOwnManagedRuntime({ managedInstallRoot: installRoot }),
      (error) => api.isMcpOwnAuthorityError(error) && error.phase === 'compat-link',
    );
  } finally {
    fs.rmSync(installRoot, { recursive: true, force: true });
  }
});

S.test('the post-proof bookend refuses pointer, link and script drift', async () => {
  await ptmpHome.withInstall('memda-own-authority-drift-', async (installRoot) => {
    const script = path.join(installRoot, 'releases', 's0', ptmpHome.ownEntryDir(), 'bin', 'memda-mcp-stdio.js');
    const api = ptmpHome.ownAuthorityApi();

    // (a) the current pointer moves after capture.
    const captured = api.captureOwnManagedRuntime({ managedInstallRoot: installRoot });
    fs.unlinkSync(path.join(installRoot, 'current'));
    fs.symlinkSync(path.join('releases', 's1'), path.join(installRoot, 'current'));
    assert.throws(
      () => api.assertOwnManagedRuntimeSelection(captured),
      (error) => api.isMcpOwnAuthorityError(error) && error.phase === 'pointer',
    );

    // (b) the authored compatibility literal changes after capture.
    fs.unlinkSync(path.join(installRoot, 'current'));
    fs.symlinkSync(path.join('releases', 's0'), path.join(installRoot, 'current'));
    const linked = api.captureOwnManagedRuntime({ managedInstallRoot: installRoot });
    fs.unlinkSync(path.join(installRoot, 'memda'));
    fs.symlinkSync(path.join('releases', 's0', ptmpHome.ownEntryDir()), path.join(installRoot, 'memda'));
    assert.throws(
      () => api.assertOwnManagedRuntimeSelection(linked),
      (error) => api.isMcpOwnAuthorityError(error),
    );

    // (c) the script leaf is replaced after capture.
    fs.unlinkSync(path.join(installRoot, 'memda'));
    fs.symlinkSync(path.join('current', ptmpHome.ownEntryDir()), path.join(installRoot, 'memda'));
    const scripted = api.captureOwnManagedRuntime({ managedInstallRoot: installRoot });
    fs.rmSync(script);
    fs.writeFileSync(script, '// replaced\n');
    assert.throws(
      () => api.assertOwnManagedRuntimeSelection(scripted),
      (error) => api.isMcpOwnAuthorityError(error) && error.phase === 'identity',
    );

    // (d) a genuine selection mismatch is still refused by the shared bookend.
    const drifted = ptmpHome.loadOwnAuthority({
      managedRuntime: Object.assign(ptmpHome.managedRuntimeSeam(), {
        assertContextSelection() { throw new Error('selection moved'); },
      }),
      releaseFilesystem: ptmpHome.readOwnershipSeam(),
    });
    const recaptured = drifted.captureOwnManagedRuntime({ managedInstallRoot: installRoot });
    assert.throws(
      () => drifted.assertOwnManagedRuntimeSelection(recaptured),
      (error) => drifted.isMcpOwnAuthorityError(error) && error.phase === 'selection',
    );
  });
});

// ---------------------------------------------------------------------------
// The fully QUALIFIED FLAT public profile -- the payload shape the existing cloud
// container deployment already ships (`<root>/memda/bin/memda-mcp-stdio.js`, no `current` pointer,
// no compatibility link). The reader seam supplies an admitted FAKE public context (an honest test
// seam, NOT a qualification claim); every installation RELATION proved below is a REAL temporary
// filesystem layout, and ROOT's own Node-24/Node-25/container runs carry the real qualification.
// ---------------------------------------------------------------------------
S.test('a qualified FLAT public payload is the managed profile, with the same command and proof', async () => {
  await ptmpHome.withFlatPayload(async (flatRoot) => {
    const real = fs.realpathSync(flatRoot);
    const script = ptmpHome.flatScriptOf(flatRoot);
    const api = ptmpHome.ownAuthorityApi();

    // The daemon/CTM default: the flat payload IS the caller's own code root.
    const byOwnRoot = api.captureOwnManagedRuntime({ codeRoot: flatRoot });
    assert.equal(byOwnRoot.mode, 'managed', 'a qualified flat payload is MANAGED, never the source selection');
    assert.equal(byOwnRoot.layoutMode, 'flat');
    assert.equal(byOwnRoot.command, RAW_NODE, 'the retained RAW receipt executable is the managed command');
    assert.equal(byOwnRoot.script, script, 'the script is the exact physical flat spelling');
    assert.equal(byOwnRoot.installRoot, real);
    assert.equal(byOwnRoot.slotId, null, 'a flat payload has no release slot');

    // The installer CLI's INTERNAL explicit root resolves the SAME authority, so both writers agree.
    const byExplicitRoot = api.captureOwnManagedRuntime({ managedInstallRoot: flatRoot, stdioScript: script });
    assert.deepEqual(
      [byExplicitRoot.mode, byExplicitRoot.layoutMode, byExplicitRoot.command, byExplicitRoot.script],
      ['managed', 'flat', RAW_NODE, script],
    );

    // The SAME one fresh async proof and the SAME cheap original bookend as the slot profile.
    assert.ok(await api.verifyOwnManagedRuntimeAsync(byOwnRoot), 'the flat authority verifies');
    assert.equal(api.assertOwnManagedRuntimeSelection(byOwnRoot), true);
    assert.equal(api.assertOwnManagedRuntimeSelection(byExplicitRoot), true);

    // A caller-named script that is not the EXACT flat physical spelling refuses (an alias is not
    // authority), while an empty/absent value means "use the canonical spelling".
    assert.throws(
      () => api.captureOwnManagedRuntime({ managedInstallRoot: flatRoot, stdioScript: path.join(real, 'memda', 'bin', 'other.js') }),
      (error) => api.isMcpOwnAuthorityError(error) && error.phase === 'script',
    );
    assert.equal(api.captureOwnManagedRuntime({ managedInstallRoot: flatRoot, stdioScript: '' }).script, script);
  });
});

S.test('every PRESENT installer control refuses flat, and never downgrades', async () => {
  const variants = [
    { name: 'a real control directory', make: (target) => fs.mkdirSync(target, { recursive: true }) },
    { name: 'a dangling control symlink', make: (target) => fs.symlinkSync('nowhere-at-all', target) },
    { name: 'a malformed control file', make: (target) => fs.writeFileSync(target, '\u0000not json\n') },
  ];
  for (const control of S.FLAT_CONTROL_NAMES) {
    for (const variant of variants) {
      await ptmpHome.withFlatPayload(async (flatRoot) => {
        variant.make(path.join(flatRoot, control));
        const api = ptmpHome.ownAuthorityApi();
        // The own-code-root path is decided by the FLAT absence proof alone.
        assert.throws(
          () => api.captureOwnManagedRuntime({ codeRoot: flatRoot }),
          (error) => api.isMcpOwnAuthorityError(error) && error.phase === 'flat',
          `${control}: ${variant.name} refuses the flat profile`,
        );
        // The explicit internal root is decided by the STRICT managed law, which refuses a broken
        // control too -- the point is that it refuses, never that it falls back to source.
        assert.throws(
          () => api.captureOwnManagedRuntime({ managedInstallRoot: flatRoot }),
          (error) => api.isMcpOwnAuthorityError(error),
          `${control}: ${variant.name} refuses the explicit managed root`,
        );
      });
    }
  }
});

S.test('a flat-shaped root with an unknown role, and every alias relation, refuse', async () => {
  // An unknown role is a refusal even when the flat shape is perfect: the reader decides the role, and
  // an unknown one is never a source/PATH permission.
  await ptmpHome.withFlatPayload(async (flatRoot) => {
    const unknown = ptmpHome.ownAuthorityApi({ managedRuntime: { role: 'controller' } });
    assert.throws(
      () => unknown.captureOwnManagedRuntime({ codeRoot: flatRoot }),
      (error) => unknown.isMcpOwnAuthorityError(error) && error.phase === 'role',
    );
  });

  // A parent that is an alias (a symlink to a real directory) is not a real non-link parent.
  await ptmpHome.withFlatPayload(async (flatRoot) => {
    const payload = path.join(flatRoot, 'payload');
    fs.mkdirSync(path.join(payload, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(payload, 'bin', 'memda-mcp-stdio.js'), '// real\n');
    fs.rmSync(path.join(flatRoot, ptmpHome.ownEntryDir()), { recursive: true, force: true });
    fs.symlinkSync('payload', path.join(flatRoot, ptmpHome.ownEntryDir()));
    const api = ptmpHome.ownAuthorityApi();
    assert.throws(
      () => api.captureOwnManagedRuntime({ codeRoot: flatRoot }),
      (error) => api.isMcpOwnAuthorityError(error) && error.phase === 'flat',
    );
  });

  // A final leaf that is an alias (a symlink to a real file) is not a regular non-link leaf.
  await ptmpHome.withFlatPayload(async (flatRoot) => {
    const script = ptmpHome.flatScriptOf(flatRoot);
    fs.writeFileSync(`${script}.real`, fs.readFileSync(script));
    fs.rmSync(script);
    fs.symlinkSync('memda-mcp-stdio.js.real', script);
    const api = ptmpHome.ownAuthorityApi();
    assert.throws(
      () => api.captureOwnManagedRuntime({ codeRoot: flatRoot }),
      (error) => api.isMcpOwnAuthorityError(error) && error.phase === 'script',
    );
  });
});

S.test('the flat bookend refuses a new control, a replaced script and changed receipt DATA', async () => {
  // A control introduced AFTER capture: the pre-effect re-proof repeats the ABSENCE proof.
  await ptmpHome.withFlatPayload(async (flatRoot) => {
    const api = ptmpHome.ownAuthorityApi();
    const captured = api.captureOwnManagedRuntime({ codeRoot: flatRoot });
    fs.mkdirSync(path.join(flatRoot, 'current'));
    assert.throws(
      () => api.assertOwnManagedRuntimeSelection(captured),
      (error) => api.isMcpOwnAuthorityError(error) && error.phase === 'flat',
    );
  });

  // The script leaf replaced after capture: same inode, rewritten bytes are still a substitution.
  await ptmpHome.withFlatPayload(async (flatRoot) => {
    const api = ptmpHome.ownAuthorityApi();
    const captured = api.captureOwnManagedRuntime({ codeRoot: flatRoot });
    fs.writeFileSync(ptmpHome.flatScriptOf(flatRoot), '// replaced\n');
    assert.throws(
      () => api.assertOwnManagedRuntimeSelection(captured),
      (error) => api.isMcpOwnAuthorityError(error) && error.phase === 'identity',
    );
  });

  // The root's own receipt/policy DATA rewritten after capture: the shared bookend refuses it, and the
  // owner reports ONE fixed selection refusal.
  await ptmpHome.withFlatPayload(async (flatRoot) => {
    const api = ptmpHome.ownAuthorityApi();
    const captured = api.captureOwnManagedRuntime({ codeRoot: flatRoot });
    ptmpHome.writeOwnReceipt(flatRoot, { command: '/opt/memda-raw25/bin/node' });
    assert.throws(
      () => api.assertOwnManagedRuntimeSelection(captured),
      (error) => api.isMcpOwnAuthorityError(error) && error.phase === 'selection',
    );
  });
});

// ---------------------------------------------------------------------------
// The agent-instruction WRITER boundary. The write
// itself stays deliberately unlocked (these files are not contended), but a raw
// fs failure must never reach the CLI/boot caller: an `EACCES`/`ENOTDIR`
// message carries the user's real HOME path. Both failure shapes are produced
// by the production path itself (no seam, no monkey-patched fs): a `mkdir`
// refusal, then a `writeFile` refusal.
// ---------------------------------------------------------------------------

S.test('mkdir/write failures in the instruction writer become ONE fixed safe refusal', (t) => {
  const SENTINEL = 'memda-gen11-private-sentinel';
  const homes = [];
  const makeHome = () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), `${SENTINEL}-`));
    homes.push(homeDir);
    return homeDir;
  };
  t.after(() => {
    for (const homeDir of homes) {
      for (const dir of [homeDir, path.join(homeDir, '.claude')]) {
        try { fs.chmodSync(dir, 0o700); } catch { /* expected: not every fixture has this leaf */ }
      }
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });

  // (1) The DETECTED target's instruction leaf cannot be CREATED: the admitted
  // home is not writable, so the writer's own mkdir fails with a raw EACCES
  // whose message carries this fixture's path.
  const mkdirHome = makeHome();
  fs.writeFileSync(path.join(mkdirHome, '.claude.json'), '{}\n');
  fs.chmodSync(mkdirHome, 0o500);

  // (2) The leaf's parent exists but is not writable, so the WRITE itself fails
  // with a raw EACCES on the instruction file it would have created.
  const writeHome = makeHome();
  fs.mkdirSync(path.join(writeHome, '.claude'));
  fs.chmodSync(path.join(writeHome, '.claude'), 0o500);

  for (const homeDir of [mkdirHome, writeHome]) {
    assert.throws(() => S.ensureAgentMemoryInstructions(3457, { homeDir }), (error) => {
      assert.equal(S.isClientConfigError(error), true, 'the public boundary surfaces an OWNED safe error');
      assert.equal(error.code, 'CLIENT_CONFIG_UPDATE_FAILED');
      assert.equal(error.operationCompleted, undefined, 'a failure never claims the operation completed');
      assert.equal(error.cause, undefined, 'no raw cause is exported');
      assert.equal(error.secondaryIssues, undefined);
      assert.doesNotMatch(error.message, /memda-gen11-private-sentinel/, 'the private path never reaches the caller');
      assert.doesNotMatch(error.message, /EACCES|EPERM|ENOTDIR|EISDIR|mkdir|writeFile/i, 'nor any raw error text');
      return true;
    });
  }

  // Non-vacuity control: the SAME failure really does carry the private path
  // when it is taken raw — so "the message has no path" is a real observation
  // about the boundary, not an accident of the fixture.
  let raw = null;
  try {
    fs.mkdirSync(path.join(mkdirHome, '.claude'), { recursive: true });
  } catch (error) {
    raw = error;
  }
  assert.ok(raw && String(raw.message).includes(SENTINEL), 'the unwrapped failure carries the private path');
});

S.test('the Codex hooks array-of-tables fixture parses and the Memda block still decodes', () => {
  const text = ptmpHome.codexHooksFixture();
  const doc = S.parseClientConfig(text, { format: 'toml' });
  assert.equal(doc.format, 'toml');
  // The hook construct is present but OPAQUE (never decoded).
  assert.equal(doc.exists(['hooks', 'SessionStart']), true);
  // The unaffected Memda block still decodes: the whole point of the change.
  const memda = doc.valueAt(['mcp_servers', 'memda']);
  assert.equal(memda.command, S.memdaMcpStdioConfig().command);
  assert.deepEqual(memda.args, [S.memdaMcpStdioScript()]);
  assert.equal(memda.enabled, true);
  // Its region is exact and starts at the block header, so an in-place rewrite
  // never touches a neighbour byte.
  const region = doc.entryRegion(['mcp_servers', 'memda']);
  assert.ok(region, 'a contiguous owned table has an exact region');
  assert.equal(region.start, text.indexOf('[mcp_servers."memda"]'), 'the region starts at the block header');
  assert.ok(text.slice(region.start, region.end).endsWith('enabled = true'), 'and spans the whole block body');
  assert.ok(text.slice(0, region.start).includes('[hooks.state."/x/config.toml:session_start:1:0"]'));
});

S.test('the toml.io arrays-of-tables example parses; `fruits` lists as ONE opaque array-table', () => {
  // https://toml.io/en/v1.0.0#array-of-tables (the spec's own fruits example).
  const text = [
    '[[fruits]]',
    'name = "apple"',
    '',
    '[fruits.physical]',
    'color = "red"',
    'shape = "round"',
    '',
    '[[fruits.varieties]]',
    'name = "red delicious"',
    '',
    '[[fruits.varieties]]',
    'name = "granny smith"',
    '',
    '[[fruits]]',
    'name = "banana"',
    '',
    '[[fruits.varieties]]',
    'name = "plantain"',
    '',
  ].join('\n');
  const doc = S.parseClientConfig(text, { format: 'toml' });
  const fruitsEntries = doc.leaves().filter((leaf) => leaf.path.length === 1 && leaf.path[0] === 'fruits');
  assert.equal(fruitsEntries.length, 1, 'exactly one entry for the `fruits` array-table');
  assert.equal(fruitsEntries[0].opaque, true, 'and it is opaque (never decoded)');
  assert.equal(fruitsEntries[0].value, null);
  // A sub-array of tables nested in the latest element is absorbed too: no
  // separate `fruits.varieties` listing entry ever appears.
  assert.equal(doc.leaves().some((leaf) => leaf.path.includes('varieties')), false);
});

S.test('an invalid reference to an array of tables still refuses CLIENT_CONFIG_PARSE_REFUSED', () => {
  // A standard `[a]` header naming exactly an existing array-of-tables path is
  // invalid TOML 1.0 (the native parser rejects it) — it must still refuse.
  const standardAfterArray = ptmpHome.parseFails('[[a]]\nx = 1\n[a]\ny = 2\n', 'toml');
  assert.ok(standardAfterArray, '`[a]` after `[[a]]` refuses');
  assert.equal(standardAfterArray.code, 'CLIENT_CONFIG_PARSE_REFUSED');

  // A root dotted key that names an existing array of tables is likewise
  // invalid — the refusal may come from the native parser or the semantic pass,
  // so only the code is asserted.
  const dottedAfterArray = ptmpHome.parseFails('a.b = 1\n[[a]]\nx = 1\n', 'toml');
  assert.ok(dottedAfterArray, 'a root dotted key through an array of tables refuses');
  assert.equal(dottedAfterArray.code, 'CLIENT_CONFIG_PARSE_REFUSED');

  // The REVERSE spelling (`a.b = 1` after `[[a]]`) is not a top-level node at
  // all: the native parser folds it into the array-table's own body, so it is
  // absorbed (opaque) rather than refused — and must never be indexed/decoded.
  const absorbed = S.parseClientConfig('[[a]]\nx = 1\na.b = 1\n', { format: 'toml' });
  assert.equal(absorbed.exists(['a', 'b']), false, 'nothing under an array of tables is indexed');
  assert.equal(absorbed.exists(['a']), true);
  assert.equal(absorbed.leaves().find((leaf) => leaf.path[0] === 'a').opaque, true);
});
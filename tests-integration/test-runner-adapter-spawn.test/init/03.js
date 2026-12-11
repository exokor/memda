'use strict';
const S = require('../state');
const killedBundle = require('../parts/01-killed-bundle');
const pwaitFor = require('../parts/03-wait-for');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const crypto = require('node:crypto');
const CODE_GUARD_CLEANUP = 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_CLEANUP';
const CODE_DELEGATION_PROTOCOL = 'TEST_RESOURCE_ADMISSION_DELEGATION_PROTOCOL';
const CODE_OWNER_CLOSED = 'TEST_RESOURCE_ADMISSION_BORROW_OWNER_CLOSED';





test('CLI: a private --slot-dir ignores an ambient parent reservation descriptor', () => {
  const tmpRoot = killedBundle.makeTmpDir();
  try {
    const result = S.spawnSync(process.execPath, [
      S.BIN, '--slot-dir', path.join(tmpRoot, 'slots'), '--phase', 'private-slot-dir', '--max', '1',
      '--', process.execPath, '-e', 'process.exit(0);',
    ], {
      encoding: 'utf8', cwd: tmpRoot,
      env: { ...process.env, CTM_TEST_SLOT_RESERVATION: '{"version":999}' },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.doesNotMatch(result.stderr, /nested slot reservation/);
  } finally { fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});



// A real outer wrapper holds the only physical slot in a private broker world;
// its child invokes a second wrapper without --slot-dir, so that second wrapper
// must borrow the inherited descriptor rather than wait for a new host claim.
test('CLI: a nested wrapper borrows one held parent slot, runs its child, and releases every claim', () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const slotDir = path.join(tmpRoot, 'slots');
  const marker = path.join(tmpRoot, 'nested-ran');
  try {
    const nestedScript = [
      "const { spawnSync } = require('node:child_process');",
      `const result = spawnSync(process.execPath, [${JSON.stringify(S.BIN)}, '--phase', 'nested-child', '--max', '1', '--', process.execPath, '-e', ${JSON.stringify(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');`)}], { stdio: 'pipe', env: process.env });`,
      'process.stdout.write(result.stdout); process.stderr.write(result.stderr); process.exit(result.status ?? 1);',
    ].join('\n');
    const result = S.spawnSync(process.execPath, [
      S.BIN, '--slot-dir', slotDir, '--phase', 'nested-parent', '--max', '1',
      '--', process.execPath, '-e', nestedScript,
    ], { encoding: 'utf8', cwd: tmpRoot });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'ran');
    assert.equal(S.HostSlotBroker.inspect(slotDir).filter((row) => row.alive).length, 0, 'outer physical reservation released');
    const delegationRoot = path.join(slotDir, 'delegations');
    const issuerDirs = fs.existsSync(delegationRoot) ? fs.readdirSync(delegationRoot) : [];
    for (const issuerDir of issuerDirs) {
      assert.deepEqual(fs.readdirSync(path.join(delegationRoot, issuerDir)).filter((entry) => /^\d+$/.test(entry)), [], 'inner logical reservation released');
    }
  } finally { fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});



// The wrapper links itself to the controller registry, but the command it
// wraps must NOT receive the raw controller variable (it links through the broker
// descriptor), or hermetic test worlds enrol as delegates of the live registry.
test('CLI: the wrapper links to the controller registry but does not forward the controller variable to its child', () => {
  const { processStart } = require('../../../tools/test-broker-context.js');
  const { descendantState } = require('../../../tools/test-process-registry.js');
  const tmpRoot = killedBundle.makeTmpDir();
  try {
    const slotDir = path.join(tmpRoot, 'slots');
    const file = path.join(tmpRoot, 'controller', 'children.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const generation = crypto.randomUUID();
    const ownerStart = processStart(process.pid);
    fs.writeFileSync(file, JSON.stringify({ generation, ownerPid: process.pid, ownerStart, children: [] }));
    const descriptor = { path: fs.realpathSync(file), generation, ownerPid: process.pid, ownerStart };
    const result = S.spawnSync(process.execPath, [
      S.BIN, '--slot-dir', slotDir, '--max', '1', '--phase', 'wp9ao', '--',
      process.execPath, '-e', "process.stdout.write(String(Object.prototype.hasOwnProperty.call(process.env, 'CTM_TEST_PARENT_PROCESS_REGISTRY')))",
    ], { encoding: 'utf8', cwd: tmpRoot, env: { ...process.env, CTM_TEST_PARENT_PROCESS_REGISTRY: JSON.stringify(descriptor) } });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /false/);
    const links = fs.readdirSync(`${file}.delegates`).filter((n) => n.endsWith('.json'));
    assert.equal(links.length, 1, `delegate links: ${links}`);
    const link = JSON.parse(fs.readFileSync(path.join(`${file}.delegates`, links[0]), 'utf8'));
    assert.ok(String(link.path).startsWith(slotDir) || fs.realpathSync(path.dirname(link.path)).startsWith(fs.realpathSync(slotDir)), `link path ${link.path}`);
    assert.equal(descendantState(descriptor, { ownerPid: process.pid }), 'DEAD');
  } finally { fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});


// The gate's phases run an explicit `node --test <files>` list, which goes
// through the adapter; the test files must not see the raw controller variable.
test('CLI: an explicit node --test file list does not forward the controller variable to the test files', () => {
  const { processStart } = require('../../../tools/test-broker-context.js');
  const { descendantState } = require('../../../tools/test-process-registry.js');
  const tmpRoot = killedBundle.makeTmpDir();
  try {
    const slotDir = path.join(tmpRoot, 'slots');
    const file = path.join(tmpRoot, 'controller', 'children.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const generation = crypto.randomUUID();
    const ownerStart = processStart(process.pid);
    fs.writeFileSync(file, JSON.stringify({ generation, ownerPid: process.pid, ownerStart, children: [] }));
    const descriptor = { path: fs.realpathSync(file), generation, ownerPid: process.pid, ownerStart };
    // Two files: a single file is not an explicit list (explicitRootTestFiles needs >= 2).
    const outFile = path.join(tmpRoot, 'probe.out');
    const world = path.join(tmpRoot, 'world');
    fs.mkdirSync(world, { recursive: true });
    const probes = ['probe-a.test.js', 'probe-b.test.js'].map((n) => path.join(world, n));
    for (const probe of probes) fs.writeFileSync(probe, [
      "'use strict';",
      "const test = require('node:test');",
      "test('probe', () => {",
      `  require('node:fs').writeFileSync(${JSON.stringify(outFile)}, String(Object.prototype.hasOwnProperty.call(process.env, 'CTM_TEST_PARENT_PROCESS_REGISTRY')));`,
      '});',
      '',
    ].join('\n'));
    killedBundle.initializeGitRoot(world); // the adapter resolves a source tree for its receipt
    // A private TMPDIR for this STANDALONE spawn, created before it, so the
    // wrapper's artifact root never lands in the host $TMPDIR (the leak this
    // case measures).
    const childTmp = path.join(world, 'tmp');
    fs.mkdirSync(childTmp, { recursive: true });
    const result = S.spawnSync(process.execPath, [
      S.BIN, '--slot-dir', slotDir, '--max', '1', '--phase', 'controller-probe', '--',
      process.execPath, '--test', ...probes,
    ], { encoding: 'utf8', cwd: world, env: { ...process.env, TMPDIR: childTmp, PROBE_OUT: outFile, CTM_TEST_PARENT_PROCESS_REGISTRY: JSON.stringify(descriptor) } });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(fs.readFileSync(outFile, 'utf8'), 'false');
    for (const n of fs.readdirSync(`${file}.delegates`).filter((x) => x.endsWith('.json'))) {
      const link = JSON.parse(fs.readFileSync(path.join(`${file}.delegates`, n), 'utf8'));
      assert.ok(fs.existsSync(link.path), `dangling link ${link.path}`);
    }
    assert.equal(descendantState(descriptor, { ownerPid: process.pid }), 'DEAD');
    // The standalone root landed in the private tmp, not the host one.
    killedBundle.assertPrivateWrapperRoots(childTmp, 'controller-probe');
  } finally { fs.rmSync(tmpRoot, { recursive: true, force: true }); }
});








S.L1_ARGV = ['--phase', 'l1-wrapper', '--max', '1', '--', process.execPath, '-e', '0'];


// An unusable inherited authority refuses BEFORE the factory is invoked, and it never
// degrades into a root/serial host claim.
test('L1 wrapper: an unusable inherited authority refuses before the delegated factory and claims no root slot', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const runs = [];
  try {
    for (const [label, reservation] of [
      ['malformed JSON', 'not json'],
      ['an unsupported declared version', JSON.stringify({ version: 99, dir: '/tmp/l1-unsupported', root: { issuer: { pid: 1, ppid: 0, delegationNonce: 'a'.repeat(32), since: new Date().toISOString() }, slots: [{ slot: 0, owner: { pid: 1, ppid: 0, delegationNonce: 'a'.repeat(32), since: new Date().toISOString() } }] }, chain: [] })],
    ]) {
      const caseRoot = path.join(tmpRoot, label.replace(/\W+/g, '-'));
      const world = killedBundle.wrapperWorld(path.join(caseRoot, 'world'));
      const factoryCalls = [];
      const run = killedBundle.startWrapper({
        root: caseRoot,
        reservation,
        createDelegatedBroker: (options) => { factoryCalls.push(options); throw new Error('the delegated factory must not run for an unusable inheritance'); },
      });
      runs.push(run);
      const started = await run.waitForChildOrTerminal();
      const outcome = await run.finish();
      assert.equal(started, false, `${label}: no child may be spawned`);
      assert.ok(outcome.error, `${label}: main must refuse (observed no error)`);
      assert.equal(outcome.error.code, CODE_DELEGATION_PROTOCOL, `${label}: the fixed typed protocol refusal (observed ${outcome.error.code})`);
      assert.equal(factoryCalls.length, 0, `${label}: the factory is never invoked`);
      // No root/serial fallback: a fallback would have published a numbered physical claim.
      const brokerDir = path.join(caseRoot, 'broker');
      const claims = fs.existsSync(brokerDir) ? fs.readdirSync(brokerDir).filter((entry) => /^\d+$/.test(entry)) : [];
      assert.deepEqual(claims, [], `${label}: an unusable inheritance never falls back to a root claim`);
      assert.equal(fs.existsSync(path.join(world.dir, '0')), true, `${label}: the private world is untouched (control)`);
      run.assertExitListenersRestored({ expectedBackstops: 0 });
    }
  } finally {
    for (const run of runs) { try { await run.finish(); } catch { /* already settled */ } run.drainExitListeners(); }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


// Exactly ONE ACTUAL delegated owner is created, retained for the whole child
// lifetime, and the child receives EXACTLY the raw grant descriptor the owner returned -- the
// ancestor ROOT is preserved and the borrowed slots are added as a CHAIN stage, never by
// shrinking root to the borrowed count.
test('L1 wrapper: exactly one actual inherited owner is retained across the child and closed after it', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  let owner = null;
  let run = null;
  let originRelease = null;
  try {
    const world = killedBundle.wrapperWorld(tmpRoot, { slots: [0, 1], memoryBytes: 4096 });
    const markerDir = S.markerPath(world.dir, world.record, 0);
    const poolDir = path.dirname(markerDir);
    // The rm counter is exact-path based, so the canonical own-claim path is named here even
    // though this case injects no refusal (armed: false).
    const { shim, calls } = killedBundle.claimCountingFs(poolDir, { path: markerDir, armed: false });
    const state = killedBundle.proofState();
    const factoryCalls = [];
    const borrowCalls = [];
    const grants = [];
    const releases = [];
    const retriesWhileHeld = [];
    const closes = [];
    // The post-child boundary order, recorded from the REAL
    // owner methods the wrapper calls. Nothing here is inferred from a count: the array is the
    // observed sequence, and `releaseAllCalls` proves no implicit releaseAll ever ran.
    const order = [];
    const releaseResults = [];
    let releaseAllCalls = 0;
    run = killedBundle.startWrapper({
      root: tmpRoot,
      reservation: JSON.stringify(world.descriptor),
      createDelegatedBroker: (options) => {
        factoryCalls.push(options);
        owner = new S.DelegatedSlotBroker({ ...options, fsImpl: shim, kill: () => {}, mutationGuardFactory: ({ poolDir: resolved }) => killedBundle.proofGuard({ poolDir: resolved, state }) });
        const realReleaseAll = owner.releaseAll.bind(owner);
        owner.releaseAll = (...args) => { releaseAllCalls += 1; return realReleaseAll(...args); };
        // Instrument the REAL methods for call order/counts only: every wrapper call below still
        // reaches the actual implementation, and the original release handle is kept for cleanup.
        const realBorrow = owner.borrowUpTo.bind(owner);
        owner.borrowUpTo = (borrowOptions) => {
          borrowCalls.push(borrowOptions);
          order.push('borrow');
          const grant = realBorrow(borrowOptions);
          originRelease = grant.release.bind(grant);
          grants.push(grant);
          // The grant's OWN public handle is completed -- never a fabricated `() => true` status --
          // and the result is recorded separately so the positive path is proved by the real value.
          grant.release = () => {
            releases.push(owner.held());
            order.push('release');
            const result = originRelease();
            releaseResults.push(result);
            return result;
          };
          return grant;
        };
        const realClose = owner.close.bind(owner);
        owner.close = (...args) => { order.push('close'); closes.push(owner.held()); return realClose(...args); };
        const realRetry = owner.retryFailedBorrows.bind(owner);
        owner.retryFailedBorrows = (...args) => { order.push('retry'); retriesWhileHeld.push(owner.held()); return realRetry(...args); };
        const realSnapshot = owner.snapshotRecovery.bind(owner);
        owner.snapshotRecovery = (...args) => { order.push('snapshot'); return realSnapshot(...args); };
        return owner;
      },
    });
    const started = await run.waitForChildOrTerminal();
    assert.equal(started, true, `the wrapper must reach its child seam (main ${run.facts.error ? `rejected: ${run.facts.error.message}` : 'settled without spawning a child'})`);

    assert.equal(factoryCalls.length, 1, 'exactly ONE inherited owner is constructed');
    assert.equal(factoryCalls[0].owner.pid, process.pid, 'the owner is bound to this wrapper process');
    assert.equal(borrowCalls.length, 1, 'the retained owner borrows exactly once, synchronously');
    assert.equal(borrowCalls[0].max, 1, 'the effective max reaches the owner');
    assert.equal(owner.held(), 1, 'the real loan is held while the child runs');
    assert.deepEqual(releases, [], 'no release may happen while the native child is still running');
    assert.deepEqual(retriesWhileHeld, [], 'no failed-only retry may happen while the native child is still running');
    assert.deepEqual(closes, [], 'no close may happen while the native child is still running');
    // L2-C: the boundary order is observed from the REAL owner methods, so "nothing happens while the
    // child is alive" is not just a count of releases -- no release, retry, close or live proof has
    // been observed at all, and the wrapper never reaches for a releaseAll.
    assert.deepEqual(order, ['borrow'], 'only the borrow has happened while the child is still running');
    assert.equal(releaseAllCalls, 0, 'and no implicit releaseAll is ever called');
    assert.equal(calls.removals, 0, 'the canonical own claim is still published while the child runs');
    assert.equal(fs.existsSync(path.join(poolDir, '0')), true, 'and it really is on disk');

    const childRaw = run.facts.spawn.options.env[S.DESCRIPTOR_ENV];
    const childReservation = S.decodeDescriptor(childRaw);
    const grant = grants[0];
    assert.deepEqual(JSON.parse(childRaw), grant.descriptor, 'the child descriptor IS the returned raw grant descriptor');
    assert.deepEqual(childReservation.root, world.descriptor.root, 'the raw grant preserves the ancestor ROOT -- it never shrinks root to the borrowed count');
    assert.equal(childReservation.root.slots.length, 2, 'both declared ancestor slots stay in root');
    assert.equal(childReservation.chain.length, 1, 'the borrowed slot is a chain stage');
    assert.equal(childReservation.chain.at(-1).slots.length, 1);
    assert.deepEqual(childReservation.chain.at(-1).slots.map((item) => item.slot), grant.slots);
    assert.deepEqual(childReservation.reservationCoverage, world.descriptor.reservationCoverage, 'declared coverage is passed through unreshaped');
    assert.equal(childReservation.version, S.VERSION);

    run.settleChild({ code: 0, signal: null });
    const outcome = await run.finish();
    assert.equal(outcome.error, null, `no unexpected throw (observed ${outcome.error && outcome.error.message})`);
    assert.equal(killedBundle.mappedExit(outcome), 0, `otherwise-successful work with a positive release/close exits 0 (observed ${killedBundle.mappedExit(outcome)} / exitCode ${outcome.exitCode})`);
    assert.deepEqual(releases, [1], 'the successful grant is released exactly once, while the loan was still held');
    // The positive path owns exactly ONE release through the grant's own handle: the bounded
    // same-handle retry is reached only after a FAILED first attempt, and the finally never releases
    // a second time.
    assert.deepEqual(releaseResults, [true], 'that one release is the REAL handle returning its own literal true');
    // The child already closed before any of this: the release, the failed-only retry and the ONE
    // close all run at the child-joined boundary, and the live proof still has the last word.
    assert.deepEqual(order.filter((step) => step !== 'snapshot'), ['borrow', 'release', 'retry', 'close'],
      `the post-child boundary runs release, then the failed-only retry, then the ONE close (observed ${JSON.stringify(order)})`);
    assert.equal(order.indexOf('release') > order.indexOf('borrow'), true, 'the release ran after the child-joined boundary, never while the child was alive');
    assert.equal(order.filter((step) => step === 'release').length, 1, 'exactly one release attempt on the ordinary positive path');
    assert.equal(order.filter((step) => step === 'retry').length, 1, 'the failed-only retry runs exactly once');
    assert.equal(order.filter((step) => step === 'close').length, 1, 'the owner is closed exactly once, never a double close');
    assert.equal(order.lastIndexOf('snapshot') > order.indexOf('close'), true, 'the live proof is still observed after that close');
    assert.equal(releases.length, 1, 'no second finally release happens on the normal path');
    assert.equal(releaseAllCalls, 0, 'and still no implicit releaseAll');
    assert.equal(calls.removals, 1, 'the canonical marker is removed exactly once');
    assert.equal(owner.held(), 0, 'the loan is released once the child drained');
    assert.equal(closes.length, 1, 'the owner is closed exactly once');
    assert.throws(() => owner.borrowUpTo({ max: 1 }), { code: CODE_OWNER_CLOSED }, 'the SAME actual owner is terminal after the wrapper finally');
    run.assertExitListenersRestored({ expectedBackstops: 1 });
  } finally {
    try { await run?.finish(); } catch { /* already settled */ }
    // Drain the REAL owner with its own handles BEFORE any listener sweep and before the world
    // is removed: dropping the wrapper's backstop first would orphan the owner's state.
    try { originRelease?.(); } catch { /* private-world cleanup only */ }
    try { owner?.retryFailedBorrows(); } catch { /* private-world cleanup only */ }
    try { owner?.close(); } catch { /* private-world cleanup only */ }
    run?.drainExitListeners();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


// A borrow that fails AFTER its claim was published (a REAL post-proof guard failure,
// not a pre-claim throw) retains the REAL claim and throws the REAL typed cleanup error. The
// wrapper's failed-only retry must really drain it, and its finally must close the SAME owner.
test('L1 wrapper: a failed inherited borrow keeps the real typed primary and still closes the retained owner', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  let owner = null;
  let run = null;
  let originRetry = null;
  // Case-scoped so the finally can HEAL this exact fault state before the real retry runs.
  const state = killedBundle.proofState({ arm: true, flags: { transactionPending: true } });
  try {
    const world = killedBundle.wrapperWorld(tmpRoot, { slots: [0] });
    const markerDir = S.markerPath(world.dir, world.record, 0);
    const poolDir = path.dirname(markerDir);
    // Exact-path fault seam (armed: false -- no refusal here) so removals are counted on the
    // canonical own-claim path.
    const { shim, calls } = killedBundle.claimCountingFs(poolDir, { path: markerDir, armed: false });
    // `arm` (set at case scope) makes the FIRST successful guarded callback -- the claim
    // publication -- leave the proof pending, so the real owner retains a REAL published claim
    // and throws its own typed guard-cleanup error before any grant is handed back.
    let captured = null;
    const retryObserved = [];
    run = killedBundle.startWrapper({
      root: tmpRoot,
      reservation: JSON.stringify(world.descriptor),
      createDelegatedBroker: (options) => {
        owner = new S.DelegatedSlotBroker({ ...options, fsImpl: shim, kill: () => {}, mutationGuardFactory: ({ poolDir: resolved }) => killedBundle.proofGuard({ poolDir: resolved, state }) });
        const realBorrow = owner.borrowUpTo.bind(owner);
        owner.borrowUpTo = (borrowOptions) => {
          try { return realBorrow(borrowOptions); }
          catch (error) {
            // Capture the EXACT primary, freeze it, rethrow the SAME object: the wrapper must
            // preserve its identity and must not need to decorate it.
            captured = error;
            Object.freeze(error);
            throw error;
          }
        };
        originRetry = owner.retryFailedBorrows.bind(owner);
        owner.retryFailedBorrows = (...args) => {
          retryObserved.push({
            recovery: owner.snapshotRecovery(),
            markerExists: fs.existsSync(markerDir),
            stamp: (() => { try { return JSON.parse(fs.readFileSync(path.join(markerDir, 'owner.json'), 'utf8')); } catch { return null; } })(),
          });
          // Heal BEFORE the real retry, so a later healed cleanup cannot be mistaken for the
          // reason the outcome is what it is.
          state.healed = true;
          return originRetry(...args);
        };
        return owner;
      },
    });
    const started = await run.waitForChildOrTerminal();
    const outcome = await run.finish();

    assert.equal(started, false, 'no child is spawned without a grant');
    assert.ok(captured, 'the real borrow failure was captured');
    assert.equal(captured.code, CODE_GUARD_CLEANUP, `the REAL typed guard-cleanup error (observed ${captured.code})`);
    assert.equal(outcome.error, captured, 'the EXACT actual error escapes main unchanged');
    assert.equal(Object.isFrozen(captured), true, 'nothing may decorate the primary');
    assert.ok(calls.renames >= 1, `the claim was really published before the proof failed (renames ${calls.renames})`);
    assert.equal(retryObserved.length, 1, 'the wrapper ran its failed-only retry exactly once');
    assert.equal(retryObserved[0].markerExists, true, 'the canonical stamp is really on disk before that retry');
    assert.equal(retryObserved[0].stamp.delegationVersion, S.VERSION, 'and it is this owner\'s V2 stamp');
    assert.deepEqual(killedBundle.recoveryView(retryObserved[0].recovery), { ok: false, pending: 1, guardPending: true },
      'the retained attempt was visible as pending/guard-uncertain before the retry');
    assert.equal(retryObserved[0].recovery.pending[0].claims, 1, 'and it still owned exactly one published claim');
    assert.equal(fs.existsSync(markerDir), false, 'the REAL retry drained the retained claim');
    assert.deepEqual(killedBundle.recoveryView(owner.snapshotRecovery()), { ok: true, pending: 0, guardPending: false }, 'the healed retry left nothing pending');
    assert.throws(() => owner.borrowUpTo({ max: 1 }), { code: CODE_OWNER_CLOSED }, 'the wrapper finally closed the SAME actual owner');
    run.assertExitListenersRestored({ expectedBackstops: 0 });
  } finally {
    try { await run?.finish(); } catch { /* already settled */ }
    // HEAL this case's fault, then drain the REAL owner with its own handle: the real retry must
    // be able to remove the retained claim before the world is deleted, and the listener sweep
    // runs last so nothing is orphaned. No step here may mask the primary-error assertion above.
    state.arm = false;
    state.healed = true;
    try { originRetry?.(); } catch { /* private-world cleanup only */ }
    try { owner?.close(); } catch { /* private-world cleanup only */ }
    run?.drainExitListeners();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


// The exit mapping, driven by an ACTUAL owner and REAL guard proofs, over startWrapper's MODELED
// child seam (a promise this test settles) -- so these cells are PROTOCOL evidence for the outcome
// table, not native-child evidence. The actual-native controls for the same refusal live in
// 'L2 wrapper: a REAL native child outcome survives the same sticky cleanup refusal' below.
// Any unverified logical cleanup of otherwise-successful work -- guard doubt OR an ordinary
// refused/thrown release with a clean proof -- is STICKY and becomes the shared admission exit3;
// genuine child outcomes keep their existing code (native 7 -> 7, signal -> 128+signum, spawn error
// -> 1) and are never overwritten. The release is attempted once in-process, plus ONE bounded
// same-handle retry when that first attempt failed; the exit backstop stays the wrapper's own
// idempotent handle.
test('L2 wrapper: only unverified logical cleanup of otherwise-successful work becomes admission exit 3', async (t) => {
  const tmpRoot = killedBundle.makeTmpDir();
  // G3 finding 3: a scenario whose world could not be positively joined and drained is retained HERE,
  // so the outermost finally below can never delete a world that is still live or unproven.
  const retained = [];
  try {
    const cases = [
      { name: 'successful child with a positive release and close', child: { code: 0, signal: null }, guardOnly: false, markerFault: false, expected: 0, releaseAttempts: 1 },
      { name: 'guard-only uncertainty on otherwise-successful work, sticky after a healed retry', child: { code: 0, signal: null }, guardOnly: true, markerFault: false, expected: 3, releaseAttempts: 2 },
      { name: 'an existing nonzero child code is preserved', child: { code: 7, signal: null }, guardOnly: true, markerFault: false, expected: 7, releaseAttempts: 2 },
      { name: 'a genuine child signal keeps its 128+signum mapping', child: { code: null, signal: 'SIGTERM' }, guardOnly: true, markerFault: false, expected: 143, releaseAttempts: 2 },
      { name: 'a genuine spawn error keeps exit 1', child: { code: null, signal: null, error: new Error('spawn failed') }, guardOnly: true, markerFault: false, expected: 1, releaseAttempts: 2 },
      // An ORDINARY refused release (cleanup was never verified, even if a retry heals)
      // whose guard proof is perfectly clean is no longer the generic exit1 fallback. The refusal is
      // recorded before the bounded same-handle retry, so it stays sticky while a genuine nonzero
      // native outcome is preserved untouched.
      { name: 'an ordinary release refusal with a clean proof is sticky cleanup doubt', child: { code: 0, signal: null }, guardOnly: false, markerFault: true, expected: 3, releaseAttempts: 2 },
      { name: 'an ordinary release refusal never overwrites a nonzero child code', child: { code: 7, signal: null }, guardOnly: false, markerFault: true, expected: 7, releaseAttempts: 2 },
      { name: 'an ordinary release refusal never overwrites a child signal mapping', child: { code: null, signal: 'SIGTERM' }, guardOnly: false, markerFault: true, expected: 143, releaseAttempts: 2 },
      { name: 'a bounded retry that heals the same public handle is still sticky doubt', child: { code: 0, signal: null }, guardOnly: false, markerFault: true, healOnRetry: true, expected: 3, releaseAttempts: 2 },
      // Only a literal `true` counts: `undefined` is an UNKNOWN proof, never a positive close.
      // The ACTUAL original handle really completes (the canonical marker is genuinely removed, the
      // real loan genuinely released, the live proof genuinely clean), but the instrumented PUBLIC
      // handle reports `undefined` on its first call and the actual original boolean on its second.
      // An otherwise-successful run must therefore still be the shared admission exit3, because a
      // `!== false` comparison would accept that `undefined` as a clean close. Nothing else in this
      // matrix covers a withheld POSITIVE proof: false/throw/guard cases all really fail.
      { name: 'an undefined-looking release result is unknown proof, never a positive close', child: { code: 0, signal: null }, guardOnly: false, markerFault: false, undefinedProofFirst: true, expected: 3, releaseAttempts: 2 },
    ];
    for (const scenario of cases) {
      // G6: each scenario is its OWN awaited subtest, so the runner records a failing case while every
      // later case still runs -- never "the matrix stopped at the first bad cell" (the REAL-native cells
      // below use the same pattern). The per-case real owner, its teardown and the retained-world parent
      // guard are unchanged; nothing here is shared between cases except `tmpRoot`/`retained`.
      await t.test(scenario.name, async () => {
      const caseRoot = path.join(tmpRoot, scenario.name.replace(/\W+/g, '-').slice(0, 60));
      const world = killedBundle.wrapperWorld(path.join(caseRoot, 'world'), { slots: [0] });
      const markerDir = S.markerPath(world.dir, world.record, 0);
      const poolDir = path.dirname(markerDir);
      const fault = { armed: scenario.markerFault, path: markerDir, code: 'EACCES' };
      const { shim, calls } = killedBundle.claimCountingFs(poolDir, fault);
      // `arm` is NOT set here: the acquisition itself must stay healthy, so the fault is armed
      // only after the child seam confirms a real grant is held (below). Arming up front would
      // fail the BORROW instead -- no grant, no child -- which is a different contract.
      const state = killedBundle.proofState(scenario.guardOnly ? { flags: { transactionPending: true } } : {});
      let owner = null;
      let originRelease = null;
      // G3 finding 4: the ACTUAL bound methods, saved BEFORE any observation wrapper is installed, so
      // fixture teardown drives the real implementation and never an instrumented wrapper (the retry
      // wrapper above heals the guard, which must never be the cleanup's own evidence).
      let realRetry = null;
      let realClose = null;
      const releaseFacts = [];
      const heals = [];
      const run = killedBundle.startWrapper({
        root: caseRoot,
        reservation: JSON.stringify(world.descriptor),
        createDelegatedBroker: (options) => {
          owner = new S.DelegatedSlotBroker({ ...options, fsImpl: shim, kill: () => {}, mutationGuardFactory: ({ poolDir: resolved }) => killedBundle.proofGuard({ poolDir: resolved, state }) });
          realRetry = owner.retryFailedBorrows.bind(owner);
          realClose = owner.close.bind(owner);
          const realBorrow = owner.borrowUpTo.bind(owner);
          owner.borrowUpTo = (borrowOptions) => {
            const grant = realBorrow(borrowOptions);
            originRelease = grant.release.bind(grant);
            // The grant's OWN public handle is completed -- never a fabricated status -- and every
            // attempt is recorded BEFORE the call, so a THROWN attempt is still counted exactly once.
            grant.release = () => {
              const attempt = { heldBefore: owner.held(), result: null, originalResult: null, returnedProof: null, recovery: null, threw: null };
              releaseFacts.push(attempt);
              try {
                // The REAL completion happens first, so `originalResult` is an actual boolean from the
                // real handle (an actual removal plus an actual release) -- never a fabricated status.
                // `returnedProof` is what the PUBLIC handle hands back to the wrapper, recorded
                // SEPARATELY so an unknown proof is witnessed against the real result it hides.
                attempt.originalResult = originRelease();
                attempt.returnedProof = (scenario.undefinedProofFirst && releaseFacts.length === 1)
                  ? undefined
                  : attempt.originalResult;
                attempt.result = attempt.returnedProof;
                return attempt.returnedProof;
              } catch (error) {
                attempt.threw = error;
                throw error;
              } finally {
                attempt.recovery = killedBundle.recoveryView(owner.snapshotRecovery());
                // A scenario may heal its OWN injected refusal the moment the first attempt was
                // observed, so the wrapper's ONE bounded same-handle retry really completes.
                if (scenario.healOnRetry && releaseFacts.length === 1) fault.armed = false;
              }
            };
            return grant;
          };
          // G5 TDZ fix: the ACTUAL bound retry was ALREADY saved to the enclosing `realRetry` above,
          // before this factory installed any observation wrapper. Re-declaring `const realRetry` here
          // put this whole arrow scope in TDZ, so that earlier save threw before the borrow ever ran.
          owner.retryFailedBorrows = (...args) => {
            // Heal the real guard BEFORE the real failed-only retry, so a STICKY admission exit
            // cannot be explained by lingering uncertainty at the end of the run.
            if (scenario.guardOnly) { state.healed = true; heals.push(true); }
            return realRetry(...args);
          };
          return owner;
        },
      });
      // G2 finding 3 / G3 findings 4-5: the DRAIN proof is the reused `drainOwnersVerified` contract
      // (the same one every C1 native case uses): the SAME public handle, the SAVED REAL failed-only
      // retry and close -- never the observation wrappers, and never "close() was invoked". NOTE: the
      // shared helper treats a record with NO owner as clean by design, so this teardown requires the
      // owner POSITIVELY below instead of relying on the helper to notice a missing one.
      const drainRecord = {
        state,
        dir: caseRoot,
        facts: {
          get owner() { return owner; },
          originReleases: [() => originRelease?.()],
          realRetry: () => realRetry?.(),
          realClose: () => realClose?.(),
        },
      };
      let bodyError = null;
      try {
        const started = await run.waitForChildOrTerminal();
        assert.equal(started, true, `${scenario.name}: the wrapper must reach its child seam (main ${run.facts.error ? `rejected: ${run.facts.error.message}` : 'settled without spawning a child'})`);
        if (scenario.guardOnly) {
          assert.equal(owner.held(), 1, `${scenario.name}: the healthy borrow really holds one loan before the fault is armed`);
          state.arm = true; // NOW the release's guarded callback is the one that loses its proof
        }
        run.settleChild(scenario.child);
        const outcome = await run.finish();
        assert.equal(killedBundle.mappedExit(outcome), scenario.expected,
          `${scenario.name}: observed ${killedBundle.mappedExit(outcome)} / exitCode ${outcome.exitCode} / thrown ${outcome.error && outcome.error.message} (stderr: ${outcome.stderr})`);
        assert.equal(releaseFacts.length, scenario.releaseAttempts,
          `${scenario.name}: the initial in-process release plus ONE bounded same-handle retry once the first attempt failed`);
        assert.equal(releaseFacts[0].heldBefore, 1, `${scenario.name}: the release ran while the loan was still held`);

        if (scenario.guardOnly) {
          assert.equal(releaseFacts[0].result, false, `${scenario.name}: the release is refused`);
          assert.deepEqual(releaseFacts[0].recovery, { ok: false, pending: 0, guardPending: true },
            `${scenario.name}: the ACTUAL owner snapshot reports guard-only uncertainty`);
          assert.equal(calls.removals, 1, `${scenario.name}: the canonical marker really was removed before the proof failed`);
          // The doubtful attempt is recorded BEFORE the bounded retry, and that retry is itself a
          // real failure while the guard is still pending -- never a third attempt, never a fabricated
          // success.
          assert.equal(releaseFacts[1].result, false, `${scenario.name}: the bounded same-handle retry is refused too while the guard is pending`);
          assert.equal(releaseFacts[1].heldBefore, 1, `${scenario.name}: and it also ran while the loan was still held`);
          assert.equal(heals.length, 1, `${scenario.name}: the wrapper ran the failed-only retry`);
          assert.deepEqual(killedBundle.recoveryView(owner.snapshotRecovery()), { ok: true, pending: 0, guardPending: false },
            `${scenario.name}: the retry healed the guard, so the observed exit cannot come from lingering uncertainty`);
          assert.equal(owner.held(), 1, `${scenario.name}: a guard-only refusal never finalizes the successful loan`);
          assert.equal(originRelease(), true, `${scenario.name}: the same public handle completes once the guard is clean`);
          assert.equal(owner.held(), 0);
        } else if (scenario.markerFault) {
          assert.equal(releaseFacts[0].result, false, `${scenario.name}: the refused removal reports false`);
          assert.deepEqual(releaseFacts[0].recovery, { ok: true, pending: 0, guardPending: false },
            `${scenario.name}: a refuted removal with a clean proof is NOT guard uncertainty`);
          assert.ok(calls.refusals >= 1, `${scenario.name}: the injected removal refusal really fired`);
          if (scenario.healOnRetry) {
            assert.equal(releaseFacts[1].result, true, `${scenario.name}: the ONE bounded same-handle retry completes once healed`);
            assert.equal(calls.refusals, 1, `${scenario.name}: exactly one refusal -- the bounded retry is not refused again`);
            assert.equal(fs.existsSync(markerDir), false, `${scenario.name}: the healed retry really removed the canonical marker`);
            assert.equal(calls.removals, 1, `${scenario.name}: removing it exactly once`);
            assert.equal(owner.held(), 0, `${scenario.name}: and released the real loan`);
            assert.deepEqual(killedBundle.recoveryView(owner.snapshotRecovery()), { ok: true, pending: 0, guardPending: false },
              `${scenario.name}: the end state is positively clean, so the observed exit is STICKY doubt -- never lingering state`);
          } else {
            assert.equal(releaseFacts[1].result, false, `${scenario.name}: the bounded retry is refused too while the fault persists`);
            assert.equal(fs.existsSync(markerDir), true, `${scenario.name}: the refused canonical marker is still on disk`);
            fault.armed = false;
            assert.equal(originRelease(), true, `${scenario.name}: the SAME handle completes once the fault is healed`);
            assert.equal(calls.removals >= 1, true, `${scenario.name}: and really removes it`);
            assert.equal(owner.held(), 0);
          }
        } else if (scenario.undefinedProofFirst) {
          // Only a literal `true` counts: the first logical cleanup really SUCCEEDED -- one
          // canonical removal, the real loan released, a positively clean live proof -- but the public
          // handle reported `undefined`, so the positive proof was never OBSERVED. The unknown proof is
          // sticky doubt, not a successful close: `!== false` would have accepted it (this case's RED).
          assert.equal(releaseFacts[0].originalResult, true,
            `${scenario.name}: the ACTUAL original handle completed, so the marked work really is finished`);
          assert.strictEqual(releaseFacts[0].returnedProof, undefined,
            `${scenario.name}: the PUBLIC handle withheld its proof as undefined -- witnessed separately from the real result`
            + ` (observed ${String(releaseFacts[0].returnedProof)})`);
          assert.deepEqual(releaseFacts[0].recovery, { ok: true, pending: 0, guardPending: false },
            `${scenario.name}: a clean live proof accompanies the unknown one, so exit3 cannot come from lingering state`);
          assert.equal(releaseFacts[1].originalResult, true, `${scenario.name}: the bounded same-handle retry re-completes the same loan`);
          assert.strictEqual(releaseFacts[1].returnedProof, true,
            `${scenario.name}: and only THAT second call is the positively observed proof`);
          assert.equal(calls.refusals, 0, `${scenario.name}: nothing on the filesystem was refused -- the doubt is the withheld return alone`);
          assert.equal(calls.removals, 1, `${scenario.name}: the canonical marker was removed exactly once`);
          assert.equal(fs.existsSync(markerDir), false, `${scenario.name}: and it is really gone`);
          assert.equal(owner.held(), 0, `${scenario.name}: the successful loan is released, so held()===0 cannot explain exit3`);
          assert.deepEqual(killedBundle.recoveryView(owner.snapshotRecovery()), { ok: true, pending: 0, guardPending: false },
            `${scenario.name}: the end state is positively clean -- the observed exit is STICKY doubt over an unobserved proof`);
        } else {
          assert.equal(releaseFacts[0].result, true, `${scenario.name}: the release completes`);
          assert.equal(owner.held(), 0, `${scenario.name}: the loan is released`);
        }
        assert.equal(owner.close().ok, true, `${scenario.name}: the owner closes once it holds nothing`);
        run.assertExitListenersRestored({ expectedBackstops: 1 });
      } catch (error) {
        bodyError = error;
      } finally {
        // G3 finding 2 (STOP-BEFORE-HEAL): the join is proved FIRST. `run.finish()` is the cached
        // terminal join, and for this default MODELED seam it also opens the child a body that failed
        // before settleChild left unopened and restores the captured stderr/fs/exitCode globals -- so
        // it is called before anything else, and its outcome is retained immediately. While the join
        // is unproven NOTHING is healed, released, closed or swept: the world is retained and the
        // failure is thrown (the body's own evidence is rethrown afterwards, never replaced).
        const join = run ? pwaitFor.retainSettlement(run.finish()) : null;
        // A setup throw BEFORE startWrapper returned constructed POSITIVELY NOTHING (no run, no owner,
        // no child: the delegated factory only ever runs inside main), so there is no join to wait for
        // and nothing to drain -- only fixture files exist.
        const nothingConstructed = run === null && owner === null;
        let joined = nothingConstructed;
        if (join) {
          try { await S.waitFor(() => join.settled, { label: `${scenario.name}: the run to settle` }); } catch { /* joined stays false */ }
          joined = join.settled === true && run.facts.done === true;
        }
        // G3 finding 5: `drainOwnersVerified` treats an absent owner as clean, so an owner is required
        // POSITIVELY for every run that really was constructed.
        if (!joined || (owner === null && !nothingConstructed)) {
          retained.push(caseRoot);
          throw new Error(`L2 wrapper matrix cleanup: the run/owner was not positively joined, so no cleanup was `
            + `attempted (joined=${joined}, owner=${owner !== null}); world retained: ${caseRoot}`
            + `${bodyError ? `; earlier failure: ${bodyError.message}` : ''}`);
        }
        // The ACTUAL child closed and the run settled: only now heal this scenario's exact faults and
        // drain the SAME real owner through its own handles/SAVED REAL retry/close, requiring a
        // POSITIVE drain (literal close ok + clean live proof + held 0) before the listener sweep.
        fault.armed = false;
        state.arm = false;
        state.pending = false;
        state.healed = true;
        const { unverified } = pwaitFor.drainOwnersVerified([drainRecord]);
        const held = owner ? owner.held() : null;
        if (unverified.length > 0 || (held !== 0 && !nothingConstructed)) {
          // G5: a world that could not be positively drained is RETAINED here so the parent guard
          // below cannot erase it (the join failure above already pushes).
          retained.push(caseRoot);
          throw new Error(`L2 wrapper matrix cleanup: the delegated owner was not positively drained `
            + `(held=${held}, unverified=${unverified.length}); world retained: ${caseRoot}`
            + `${bodyError ? `; earlier failure: ${bodyError.message}` : ''}`);
        }
        // G5: the listener sweep runs LAST, only once the drain proof was positively verified.
        run.drainExitListeners();
        fs.rmSync(caseRoot, { recursive: true, force: true });
      }
      if (bodyError) throw bodyError;
      }).catch(() => { /* the runner records this scenario's failure; keep the remaining outcome-table cases running */ });
    }
  } finally {
    // G3 finding 3: the parent is removed ONLY when every scenario world drained positively; a retained
    // child world must never be erased by this outer path.
    if (retained.length === 0) fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});


// The owner's own recovery SNAPSHOT decides guard uncertainty -- never the text of the release
// error. A guard-looking message on a REAL owner whose proof is clean is still a FAILED cleanup, so
// the old generic exit1 policy is obsolete: the doubt is sticky (the cleanupObservedUnverified doubt) and
// otherwise-successful work is the shared admission exit3. The fixture then completes the SAME real
// handle for cleanup, and the refused diagnostic carries the fixed safe line only.
test('L2 wrapper: a thrown logical release with a clean proof is sticky cleanup doubt, not exit 1', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  let owner = null;
  let run = null;
  let originRelease = null;
  let bodyError = null;
  // G6: declared in the ENCLOSING callback scope -- never inside the `try` below -- so the teardown in
  // the `finally` can always reference them (a `try`-scoped binding made that teardown throw
  // `ReferenceError` instead of reporting the case's real result). The ACTUAL bound methods are still
  // assigned inside the delegated factory, before any observation wrapper exists (G3 finding 4).
  const state = killedBundle.proofState();
  let realRetry = null;
  let realClose = null;
  try {
    const world = killedBundle.wrapperWorld(tmpRoot, { slots: [0] });
    const markerDir = S.markerPath(world.dir, world.record, 0);
    const poolDir = path.dirname(markerDir);
    const { shim, calls } = killedBundle.claimCountingFs(poolDir, { path: markerDir, armed: false });
    const releaseFacts = [];
    let releaseAllCalls = 0;
    run = killedBundle.startWrapper({
      root: tmpRoot,
      reservation: JSON.stringify(world.descriptor),
      createDelegatedBroker: (options) => {
        owner = new S.DelegatedSlotBroker({ ...options, fsImpl: shim, kill: () => {}, mutationGuardFactory: ({ poolDir: resolved }) => killedBundle.proofGuard({ poolDir: resolved, state }) });
        realRetry = owner.retryFailedBorrows.bind(owner);
        realClose = owner.close.bind(owner);
        const realReleaseAll = owner.releaseAll.bind(owner);
        owner.releaseAll = (...args) => { releaseAllCalls += 1; return realReleaseAll(...args); };
        const realBorrow = owner.borrowUpTo.bind(owner);
        owner.borrowUpTo = (borrowOptions) => {
          const grant = realBorrow(borrowOptions);
          originRelease = grant.release.bind(grant);
          // The wrapper sees a guard-LOOKING throw; the owner's own proof stays clean, and the
          // ORIGINAL handle is kept so the fixture can finish the same real loan.
          grant.release = () => {
            releaseFacts.push({ recovery: killedBundle.recoveryView(owner.snapshotRecovery()) });
            throw new Error('logical mutation guard could not prove its rollback');
          };
          return grant;
        };
        return owner;
      },
    });
    const started = await run.waitForChildOrTerminal();
    assert.equal(started, true, `the wrapper must reach its child seam (main ${run.facts.error ? `rejected: ${run.facts.error.message}` : 'settled without spawning a child'})`);
    run.settleChild({ code: 0, signal: null });
    const outcome = await run.finish();

    assert.equal(killedBundle.mappedExit(outcome), 3, `an unverified logical cleanup of otherwise-successful work is admission exit 3 (observed ${killedBundle.mappedExit(outcome)} / exitCode ${outcome.exitCode})`);
    assert.match(outcome.stderr, /\[with-test-slots\] failed to release reservation; retrying at process exit/, 'the existing refusal diagnostic is preserved');
    assert.equal(outcome.stderr.includes('logical mutation guard could not prove its rollback'), false,
      'the raw release error TEXT is never reported: the decision is the observed proof, not the message');
    assert.equal(outcome.stderr.split('\n').filter((line) => line.includes('failed to release reservation')).length, 2,
      'one bounded fixed diagnostic per refused attempt (the initial release plus its one same-handle retry)');
    assert.equal(releaseFacts.length, 2, 'the initial in-process release plus the ONE bounded same-handle retry');
    assert.deepEqual(releaseFacts[0].recovery, { ok: true, pending: 0, guardPending: false }, 'the ACTUAL owner snapshot is clean: the decision is never a fabricated field');
    assert.deepEqual(releaseFacts[1].recovery, { ok: true, pending: 0, guardPending: false }, 'and still clean when the bounded retry threw again');
    assert.equal(owner.held(), 1, 'the real release never ran, so the loan is still held');
    assert.equal(fs.existsSync(markerDir), true, 'and its canonical marker is still published');
    assert.equal(releaseAllCalls, 0, 'no implicit releaseAll was used to fabricate closure');
    assert.equal(originRelease(), true, 'the SAME real handle completes in fixture teardown');
    assert.equal(calls.removals, 1, 'removing the canonical marker exactly once');
    assert.equal(owner.held(), 0);
    assert.equal(owner.close().ok, true, 'the owner closes once it holds nothing');
    run.assertExitListenersRestored({ expectedBackstops: 1 });
  } catch (error) {
    bodyError = error;
  } finally {
    // G3 finding 2 (STOP-BEFORE-HEAL): prove the join FIRST. finish() is the cached terminal join and
    // also opens the modeled child and restores the captured globals when a body assertion failed
    // before settleChild; its outcome is retained immediately. Nothing is healed, released, closed or
    // swept while the join is unknown.
    const join = run ? pwaitFor.retainSettlement(run.finish()) : null;
    // A setup throw BEFORE startWrapper returned constructed POSITIVELY NOTHING (no run, no owner, no
    // child), so there is no join to wait for and nothing to drain -- only fixture files exist.
    const nothingConstructed = run === null && owner === null;
    let joined = nothingConstructed;
    if (join) {
      try { await S.waitFor(() => join.settled, { label: 'the thrown-release control run to settle' }); } catch { /* joined stays false */ }
      joined = join.settled === true && run.facts.done === true;
    }
    // G3 finding 5: the helper treats an absent owner as clean, so an owner is required POSITIVELY for
    // every run that really was constructed.
    if (!joined || (owner === null && !nothingConstructed)) {
      throw new Error('L2 wrapper thrown-release cleanup: the run/owner was not positively joined, so no cleanup '
        + `was attempted (joined=${joined}, owner=${owner !== null}); world retained: ${tmpRoot}`
        + `${bodyError ? `; earlier failure: ${bodyError.message}` : ''}`);
    }
    state.healed = true;
    const { unverified } = pwaitFor.drainOwnersVerified([{
      state,
      dir: tmpRoot,
      facts: {
        get owner() { return owner; },
        originReleases: [() => originRelease?.()],
        realRetry: () => realRetry?.(),
        realClose: () => realClose?.(),
      },
    }]);
    const held = owner ? owner.held() : null;
    if (unverified.length > 0 || (held !== 0 && !nothingConstructed)) {
      throw new Error('L2 wrapper thrown-release cleanup: the delegated owner was not positively drained '
        + `(held=${held}, unverified=${unverified.length}); world retained: ${tmpRoot}`
        + `${bodyError ? `; earlier failure: ${bodyError.message}` : ''}`);
    }
    // G5: the listener sweep runs LAST, only once the drain proof was positively verified.
    run?.drainExitListeners();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  if (bodyError) throw bodyError;
});

// (1) A close-ONLY proof loss: the release is positive-clean and the child succeeded, so the ONLY
// new uncertainty is the owner's finalization proof. Otherwise-successful work must still become
// the shared admission exit3, and the actual retained summary must say so.
test('L1 wrapper: a close-only guard-proof loss on successful work is admission exit 3', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  let owner = null;
  let run = null;
  let originRelease = null;
  let realClose = null;
  let bodyError = null;
  const state = killedBundle.proofState();
  try {
    const world = killedBundle.wrapperWorld(tmpRoot, { slots: [0] });
    const markerDir = S.markerPath(world.dir, world.record, 0);
    const poolDir = path.dirname(markerDir);
    const { shim, calls } = killedBundle.claimCountingFs(poolDir, { path: markerDir, armed: false });
    const releaseFacts = [];
    const closeFacts = [];
    run = killedBundle.startWrapper({
      root: tmpRoot,
      reservation: JSON.stringify(world.descriptor),
      createDelegatedBroker: (options) => {
        owner = new S.DelegatedSlotBroker({ ...options, fsImpl: shim, kill: () => {}, mutationGuardFactory: ({ poolDir: resolved }) => killedBundle.proofGuard({ poolDir: resolved, state }) });
        const realBorrow = owner.borrowUpTo.bind(owner);
        owner.borrowUpTo = (borrowOptions) => {
          const grant = realBorrow(borrowOptions);
          originRelease = grant.release.bind(grant);
          grant.release = () => {
            const result = originRelease();
            releaseFacts.push({ result, recovery: killedBundle.recoveryView(owner.snapshotRecovery()) });
            return result;
          };
          return grant;
        };
        realClose = owner.close.bind(owner);
        owner.close = (...args) => {
          // The proof loss is armed ONLY for this finalization close: the release above is already
          // positive-clean, so the close proof is the only new uncertainty in play.
          state.pending = true;
          state.flags = { transactionPending: true };
          const result = realClose(...args);
          closeFacts.push({ ok: result.ok === true, reason: result.reason, recovery: killedBundle.recoveryView(owner.snapshotRecovery()) });
          return result;
        };
        return owner;
      },
    });
    const started = await run.waitForChildOrTerminal();
    assert.equal(started, true, `the wrapper must reach its child seam (main ${run.facts.error ? `rejected: ${run.facts.error.message}` : 'settled without spawning a child'})`);
    run.settleChild({ code: 0, signal: null });
    const outcome = await run.finish();

    assert.equal(outcome.error, null, `no unexpected throw (observed ${outcome.error && outcome.error.message})`);
    assert.equal(releaseFacts.length, 1, 'the grant is released exactly once');
    assert.equal(releaseFacts[0].result, true, 'and that release itself is positive-clean');
    assert.equal(calls.removals, 1, 'the canonical marker really was removed');
    assert.equal(closeFacts.length, 1, 'the owner is finalized exactly once');
    assert.equal(closeFacts[0].ok, false, 'the real close cannot prove its teardown');
    assert.deepEqual(closeFacts[0].recovery, { ok: false, pending: 0, guardPending: true },
      'the ACTUAL retained summary reports the close-only uncertainty');
    assert.equal(killedBundle.mappedExit(outcome), 3,
      `otherwise-successful work plus a lost finalization proof is admission exit 3 (observed ${killedBundle.mappedExit(outcome)} / exitCode ${outcome.exitCode}, stderr: ${outcome.stderr})`);
  } catch (error) {
    bodyError = error;
    throw error;
  } finally {
    try { await run?.finish(); } catch { /* already settled */ }
    try { originRelease?.(); } catch { /* private-world cleanup only */ }
    // Heal the proof FIRST and then drain through the RETAINED real close: the instrumented
    // `owner.close` above re-arms `pending` on every call, so calling it here could never drain the
    // same owner before the listener sweep and world removal.
    state.pending = false;
    state.healed = true;
    try { owner?.retryFailedBorrows(); } catch { /* private-world cleanup only */ }
    let drained = null;
    try { drained = realClose?.(); } catch { /* never masks the original outcome */ }
    run?.drainExitListeners();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    // A cleanup assertion is only reported when the case body itself passed, so it can never
    // replace the real failure this regression is here to prove.
    if (bodyError === null && drained) {
      assert.equal(drained.ok, true, 'the healed real close drains the SAME actual owner');
      assert.deepEqual(killedBundle.recoveryView(owner.snapshotRecovery()), { ok: true, pending: 0, guardPending: false },
        'and leaves no uncertainty behind');
    }
  }
});

// (2) An EARLY exceptional post-grant setup failure: the throw comes from the initial phase log
// itself -- i.e. BEFORE the frozen source installs its release handle -- so this proves the review's
// early post-grant ownership gap, not just a late in-process unwind. The exact frozen error must
// escape, no child may be created, and the wrapper's OWN public grant release handle must still
// unwind that grant (marker gone, loan released, owner closed) in-process.
test('L1 wrapper: a post-grant setup failure keeps its exact error and unwinds the same grant in-process', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  let owner = null;
  let run = null;
  let originRelease = null;
  const state = killedBundle.proofState();
  const frozenPrimary = Object.freeze(Object.assign(new Error('setup exploded after the granted loan'), { code: 'L1_SETUP_PRIMARY' }));
  const spawnAttempts = [];
  const logs = [];
  // Only the EXACT initial phase line may fault: every other line (a secondary diagnostic, the
  // release/backstop path) is captured harmlessly.
  const initialPhaseLog = /^\[with-test-slots\] l1-post-grant: /;
  try {
    const world = killedBundle.wrapperWorld(tmpRoot, { slots: [0] });
    const markerDir = S.markerPath(world.dir, world.record, 0);
    const poolDir = path.dirname(markerDir);
    const { shim, calls } = killedBundle.claimCountingFs(poolDir, { path: markerDir, armed: false });
    const releaseFacts = [];
    run = killedBundle.startWrapper({
      root: tmpRoot,
      argv: ['--phase', 'l1-post-grant', '--max', '1', '--', process.execPath, '-e', '0'],
      reservation: JSON.stringify(world.descriptor),
      stderrWrite: (chunk) => {
        const text = String(chunk);
        logs.push(text);
        if (initialPhaseLog.test(text)) throw frozenPrimary;
        return true;
      },
      spawnDetached: (command, args, options) => {
        spawnAttempts.push({ command, args, options });
        return Promise.resolve({ code: 0, signal: null });
      },
      createDelegatedBroker: (options) => {
        owner = new S.DelegatedSlotBroker({ ...options, fsImpl: shim, kill: () => {}, mutationGuardFactory: ({ poolDir: resolved }) => killedBundle.proofGuard({ poolDir: resolved, state }) });
        const realBorrow = owner.borrowUpTo.bind(owner);
        owner.borrowUpTo = (borrowOptions) => {
          const grant = realBorrow(borrowOptions);
          originRelease = grant.release.bind(grant);
          grant.release = () => { releaseFacts.push('release'); return originRelease(); };
          return grant;
        };
        return owner;
      },
    });
    await run.waitForChildOrTerminal();
    const outcome = await run.finish();

    assert.equal(run.facts.started, false, 'no fake child was ever created');
    assert.deepEqual(spawnAttempts, [], 'and the spawn seam was never reached at all');
    assert.equal(logs.some((text) => initialPhaseLog.test(text)), true, 'the initial phase log really was the faulting call');
    assert.equal(calls.renames >= 1, true, `the loan really was published before the failure (renames ${calls.renames})`);
    assert.equal(outcome.error, frozenPrimary, 'the EXACT frozen setup error escapes main unchanged');
    assert.equal(Object.isFrozen(frozenPrimary), true, 'and nothing decorated it');
    // These facts are read BEFORE any fixture cleanup, so only the wrapper's own handle can own them.
    assert.deepEqual(releaseFacts, ['release'], 'the wrapper unwound the grant through its own release handle');
    assert.equal(fs.existsSync(markerDir), false, 'the canonical marker is gone');
    assert.equal(owner.held(), 0, 'the owner holds no loan');
    assert.throws(() => owner.borrowUpTo({ max: 1 }), { code: CODE_OWNER_CLOSED }, 'and the wrapper closed the same owner');
  } finally {
    try { await run?.finish(); } catch { /* already settled */ }
    try { originRelease?.(); } catch { /* private-world cleanup only */ }
    state.healed = true;
    try { owner?.retryFailedBorrows(); } catch { /* private-world cleanup only */ }
    try { owner?.close(); } catch { /* private-world cleanup only */ }
    run?.drainExitListeners();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
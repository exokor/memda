'use strict';
const S = require('../state');
const killedBundle = require('../parts/01-killed-bundle');
const gateProducer = require('../parts/04-gate-producer');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const FINALIZATION_REASON = 'suite logical-owner finalization unverified';
const FINALIZATION_CODE = 'TEST_RESOURCE_ADMISSION_LOGICAL_FINALIZATION';




// Qualification and outcome precedence: suite-level uncertainty never rewrites native facts
// and never softens a genuine native FAIL, while a close that refuses because an untouched
// successful loan is still held (`active-loans`) is NO LONGER an accepted closure proof -- it is
// suite uncertainty. Every fault here is an ACTUAL guard/proof observation of the real owner, and
// the retained-loan cell uses the owner's real public borrow/release handles -- never invented state.
test('L1 adapter: final qualification preserves native facts and outcome precedence', async (t) => {
  const tmpRoot = killedBundle.makeTmpDir();
  const worlds = [];
  try {
    const cases = [
      // Positive control: a clean owner that really released every loan still finalizes
      // strictly, so the stricter close proof below cannot be satisfied by over-rejecting everything.
      { name: 'a clean owner with every successful loan released still passes', verdict: 'PASS', exit: 0 },
      { name: 'close-only guard doubt on otherwise-successful work', verdict: 'INCONCLUSIVE', exit: 3, doubt: true },
      { name: 'an unreadable live proof is unknown, never clean', verdict: 'INCONCLUSIVE', exit: 3, unreadable: true },
      { name: 'a genuine native FAIL survives suite uncertainty', verdict: 'FAIL', exit: 1, doubt: true, nativeFail: true },
      // A real successful loan the caller never released makes the owner's close refuse
      // with `active-loans`. That refusal used to be accepted as the ordinary L2 outcome; it is now
      // unverified, so an otherwise-passing native run is INCONCLUSIVE on the shared admission exit.
      { name: 'an untouched successful loan is never an accepted close', verdict: 'INCONCLUSIVE', exit: 3, holdLoan: true },
      // The owner is ACTUALLY clean (no armed guard, no loan, nothing pending) and its close
      // and live proofs really are clean; only the already-recorded REAL failed-only retry summary
      // becomes unreadable. A finalizer that ignores the retry return therefore reports a verified
      // boundary and PASSes -- the discriminating RED for the strict-retry-reader correction.
      { name: 'an unreadable retry proof is unknown, never clean', verdict: 'INCONCLUSIVE', exit: 3, retryOnlyUnreadable: true },
      // Thenable coverage (the LAST adapter proof shape): the adapter's own readers accept a proof
      // BY FIELDS (`readDelegatedSummaryProof`, `readDelegatedCloseProof`), so a REAL, otherwise-perfectly
      // healthy proof that carries its own `then` FUNCTION is not a value this synchronous boundary may
      // accept. Each row is native-controlled PASS (clean TAP, exit 0), so ONLY the proof shape can decide:
      // pre-fix the healthy thenable is accepted and the row passes; the sticky INCONCLUSIVE/exit 3 with the
      // fixed finalization evidence is the causal observation.
      { name: 'a thenable retry summary is unknown, never clean', verdict: 'INCONCLUSIVE', exit: 3, thenable: 'retry' },
      { name: 'a thenable close result is unknown, never clean', verdict: 'INCONCLUSIVE', exit: 3, thenable: 'close' },
      { name: 'a thenable nested close recovery is unknown, never clean', verdict: 'INCONCLUSIVE', exit: 3, thenable: 'recovery' },
    ];
    for (const scenario of cases) {
      // Each row is its own awaited subtest, so the runner records a failing row while every later row
      // still runs -- never "the matrix stopped at the first unverified cell" (the wrapper matrix uses the
      // same shape). The per-row world, its owner fixture and the shared `worlds[]` teardown are unchanged.
      await t.test(scenario.name, async () => {
      const caseRoot = path.join(tmpRoot, scenario.name.replace(/\W+/g, '-').slice(0, 48));
      const files = scenario.nativeFail
        ? { 'pass.test.js': "require('node:test')('a', () => { throw new Error('native failure'); });\n" }
        : { 'pass.test.js': "require('node:test')('passes', () => {});\n" };
      const world = gateProducer.adapterWorld(caseRoot, { files });
      const paths = gateProducer.adapterPaths(caseRoot);
      // A native FAIL cell needs BOTH one `not ok` record AND a controlled nonzero exit.
      const factory = gateProducer.makeControlledChildFactory({
        resultFor: () => (scenario.nativeFail ? { code: 1, tap: S.FAILING_TAP } : { code: 0, tap: S.CLEAN_TAP }),
      });
      const state = { pending: false, healed: false, faultArmed: false };
      // `armAt: 'retry'` arms the guard ONLY AFTER the REAL terminal failed-only retry returned, so
      // every workload release stays positive and the ACTUAL owner's close observes the unknown guard
      // and returns its OWN guard-uncertain proof.
      const fixture = gateProducer.adapterOwnerFixture({
        world, state,
        armAt: scenario.doubt ? 'retry' : null,
        openChildren: () => factory.openLabels().length,
      });
      const restores = [];
      const frozenObserver = Object.freeze(Object.assign(new Error('EIO: reading the logical recovery proof failed'), { code: 'EIO' }));
      let releaseAllCalls = 0;
      const heldLoanCloseFacts = [];
      // Thenable row state: the real proofs this fixture decorated, and every invocation of the
      // decorator (which throws, so a non-zero count is never silently absorbed).
      let thenCalls = 0;
      const thenables = [];
      let own = null;
      const seam = (options) => {
        own = fixture.create(options);
        const releaseAll = own.releaseAll.bind(own);
        own.releaseAll = (...args) => { releaseAllCalls += 1; return releaseAll(...args); };
        if (scenario.unreadable) {
          // The ACTUAL close is still called (and recorded) and its ACTUAL result is returned; only
          // ONE property of that real object becomes unreadable, so the reader must treat it as
          // unknown instead of escaping with the observer error.
          const recordedClose = own.close.bind(own);
          own.close = (...args) => {
            const result = recordedClose(...args);
            restores.push(killedBundle.faultProperty(result, 'recovery', frozenObserver));
            return result;
          };
          const realSnapshot = own.snapshotRecovery.bind(own);
          own.snapshotRecovery = (...args) => {
            const summary = realSnapshot(...args);
            restores.push(killedBundle.faultProperty(summary, 'pending', frozenObserver));
            return summary;
          };
        }
        if (scenario.holdLoan) {
          // Taken INSIDE the actual factory, synchronously, through the REAL public borrow entry: the
          // exact public release handle is what the fixture releases in its own teardown.
          const loan = own.borrowUpTo({ max: 1, memoryBytes: 0 });
          fixture.facts.originReleases.push(loan.release);
          // The owner's OWN close is observed (never replaced): the refusal this cell is about must be
          // the real `active-loans` shape with its own clean recovery, not a fabricated reason.
          const recordedClose = own.close.bind(own);
          own.close = (...args) => {
            const result = recordedClose(...args);
            heldLoanCloseFacts.push({ ok: result.ok === true, reason: result.reason, recovery: killedBundle.recoveryView(result.recovery) });
            return result;
          };
        }
        if (scenario.retryOnlyUnreadable) {
          // The already-recorded REAL retry runs FIRST and keeps its own summary; only ONE property of
          // that real returned object becomes unreadable. No owner state is fabricated and the owner's
          // own close/live proofs stay actually clean, so this cell isolates the retry proof alone.
          const recordedRetry = own.retryFailedBorrows.bind(own);
          own.retryFailedBorrows = (...args) => {
            const summary = recordedRetry(...args);
            restores.push(killedBundle.faultProperty(summary, 'guardPending', frozenObserver));
            return summary;
          };
        }
        if (scenario.thenable) {
          // The ACTUAL owner method is called FIRST and only its returned REAL object is decorated --
          // never a fabricated ok/reason/pending/guardPending, and no owner state is touched. The
          // decorator counts every invocation and throws if this synchronous boundary ever treats a proof
          // as a promise; its restorer joins the EXISTING `restores[]`, so the reviewed `restoreFaults`
          // teardown removes this fixture's own addition before the real drain runs.
          const recordThen = (value) => {
            thenables.push(value);
            value.then = () => { thenCalls += 1; throw new Error('a proof must never be treated as a promise'); };
            restores.push(() => { delete value.then; });
            return value;
          };
          const recordedRetry = own.retryFailedBorrows.bind(own);
          own.retryFailedBorrows = (...args) => {
            const summary = recordedRetry(...args);
            return scenario.thenable === 'retry' ? recordThen(summary) : summary;
          };
          const recordedClose = own.close.bind(own);
          own.close = (...args) => {
            const result = recordedClose(...args);
            if (scenario.thenable === 'close') return recordThen(result);
            // 'recovery': decorate the ACTUAL nested recovery of the REAL close result IN PLACE, so the
            // value the boundary receives is still the owner's own object.
            if (scenario.thenable === 'recovery' && result && typeof result === 'object' && result.recovery && typeof result.recovery === 'object') recordThen(result.recovery);
            return result;
          };
        }
        return own;
      };
      const { runProjectTestFiles, entries: captures } = gateProducer.loadAdapterWithCapturedOwner();
      const started = gateProducer.startAdapterRun(runProjectTestFiles, {
        project: 'ctm',
        projectRoot: world.project,
        repoRoot: world.project,
        files: ['tests/pass.test.js'],
        concurrency: 1,
        attempts: 1,
        noCache: true,
        runRoot: paths.runRoot,
        resultPath: paths.resultPath,
        timingsPath: paths.timingsPath,
        flakyLedgerPath: paths.flakyLedgerPath,
        streaksPath: paths.streaksPath,
        groupConfigPath: paths.groupConfigPath,
        quarantinePath: paths.quarantinePath,
        tree: 'a'.repeat(40),
        quiet: true,
        baseEnv: gateProducer.adapterBaseEnv({ reservation: JSON.stringify(world.descriptor), brokerDir: paths.brokerDir }),
        createDelegatedBroker: seam,
        spawnImpl: factory.spawnImpl,
      });
      worlds.push({
        dir: caseRoot,
        run: started.run,
        factory,
        entries: () => gateProducer.adapterEntryRecords({ entries: fixture.entries, captures }),
        guardState: state,
        restoreFaults: () => { for (const restore of restores.splice(0)) restore(); },
      });

      let error = null;
      let receipt = null;
      try { receipt = await started.run; } catch (caught) { error = caught; }
      assert.equal(fixture.facts.factoryCalls.length, 1, `${scenario.name}: the factory is invoked exactly once`);
      assert.equal(fixture.facts.owners.length, 1, `${scenario.name}: and produces exactly ONE owner`);
      assert.equal(error, null, `${scenario.name}: the run resolves (observed ${error && `${error.code}: ${error.message}`})`);
      const row = receipt.result.tests[0];
      // Native facts are byte-for-byte facts: the attempt really ran, really produced TAP and really
      // exited -- suite uncertainty never rewrites them.
      assert.equal(row.attempts.length, 1, `${scenario.name}: exactly one native attempt`);
      assert.equal(row.attempts[0].cached, undefined, `${scenario.name}: a real (never cached) attempt`);
      assert.equal(row.attempts[0].records.length, 2, `${scenario.name}: both TAP records were parsed`);
      assert.equal(row.attempts[0].failed.length, scenario.nativeFail ? 1 : 0,
        `${scenario.name}: the native failing-record list is preserved`);
      assert.equal(row.attempts[0].exitCode, scenario.nativeFail ? 1 : 0, `${scenario.name}: the native exit code is preserved`);
      if (scenario.retryOnlyUnreadable) {
        // The ACTUAL owner is positively clean BEFORE any row verdict is read: only the observer of the
        // real retry summary was made unreadable, never the owner's own state.
        assert.deepEqual(killedBundle.recoveryView(own.snapshotRecovery()), { ok: true, pending: 0, guardPending: false },
          `${scenario.name}: the ACTUAL owner snapshot is clean (ok true, guardPending false, pending 0)`);
        assert.ok(restores.length >= 1, `${scenario.name}: the unreadable-retry-proof fault really fired`);
      }
      assert.equal(row.verdict, scenario.verdict, `${scenario.name}: row verdict`);
      assert.equal(receipt.result.verdict, scenario.verdict, `${scenario.name}: suite verdict`);
      assert.equal(receipt.exitCode, scenario.exit, `${scenario.name}: CLI exit mapping`);
      if (scenario.verdict !== 'PASS') {
        assert.equal(row.qualification?.ok === false, true,
          `${scenario.name}: unverified execution is not qualified (qualification ${JSON.stringify(row.qualification)})`);
        assert.ok(row.qualification.reasons.includes(FINALIZATION_REASON),
          `${scenario.name}: the fixed suite reason is MERGED into the qualification (observed ${JSON.stringify(row.qualification.reasons)})`);
        assert.equal(row.exitCode, scenario.nativeFail ? 1 : 3,
          `${scenario.name}: a genuine native FAIL keeps exit 1, every other unverified row maps to the shared admission exit`);
        assert.equal(receipt.result.admissionFailure.code, FINALIZATION_CODE, `${scenario.name}: fixed secondary evidence code`);
        assert.equal(receipt.result.admissionFailure.message, 'logical reservation finalization is unverified', `${scenario.name}: fixed message`);
        assert.equal(receipt.result.admissionFailure.details, null, `${scenario.name}: no callback payload is ever serialized`);
      } else {
        assert.equal(row.qualification, undefined, `${scenario.name}: a positively verified run carries no uncertainty object`);
      }
      if (scenario.unreadable) assert.ok(restores.length >= 1, `${scenario.name}: the unreadable-proof fault really fired`);
      if (scenario.holdLoan) {
        // The ONLY doubt is the real close refusal, and its own recovery proof is clean --
        // the caller must never release an untouched successful loan (or releaseAll) to fake closure.
        assert.deepEqual(heldLoanCloseFacts, [{ ok: false, reason: 'active-loans', recovery: { ok: true, pending: 0, guardPending: false } }],
          `${scenario.name}: the real close refuses SOLELY for the retained loan, with a clean recovery`);
        assert.equal(own.held(), 1, `${scenario.name}: production never released the retained successful loan`);
        assert.equal(releaseAllCalls, 0, `${scenario.name}: and never called releaseAll`);
        assert.deepEqual(killedBundle.recoveryView(own.snapshotRecovery()), { ok: true, pending: 0, guardPending: false },
          `${scenario.name}: the owner's live proof is clean, so the verdict comes from the close SHAPE alone`);
      }
      if (scenario.thenable) {
        // Exactly ONE real proof carries the decorator, and it is the ACTUAL object the owner
        // returned -- its own fields are otherwise exactly healthy, which is precisely why a field-only
        // reader cannot tell it apart from a clean proof (the RED this row exists for).
        assert.equal(thenables.length, 1, `${scenario.name}: exactly ONE real proof carries the decorator`);
        assert.equal(typeof thenables[0].then, 'function', `${scenario.name}: the decorator witness is an own then FUNCTION`);
        if (scenario.thenable === 'close') {
          assert.equal(thenables[0].ok, true, `${scenario.name}: the real close result is otherwise healthy (ok true)`);
          assert.equal(thenables[0].reason, null, `${scenario.name}: with its own real reason (a positive close reports none)`);
          assert.deepEqual(killedBundle.recoveryView(thenables[0].recovery), { ok: true, pending: 0, guardPending: false },
            `${scenario.name}: and its own real nested recovery`);
        } else {
          assert.deepEqual({ ok: thenables[0].ok, pending: thenables[0].pending, guardPending: thenables[0].guardPending },
            { ok: true, pending: [], guardPending: false },
            `${scenario.name}: the real proof object is otherwise exactly healthy -- only then is unknown`);
        }
        assert.equal(thenCalls, 0, `${scenario.name}: the boundary never treated a proof as a promise`);
        assert.ok(restores.length >= 1, `${scenario.name}: the thenable restorer is registered for the reviewed teardown`);
      }
      }).catch(() => { /* the runner records this row's failure; keep the remaining adapter rows running */ });
    }
  } finally {
    await gateProducer.cleanupAdapterWorlds(tmpRoot, worlds);
  }
});


// Quarantine-removal credit is qualification-gated: an unverified execution earns no
// streak credit, even when every TAP record it printed was `ok` -- and that includes the newly
// unverified `active-loans` close shape, not just guard/proof faults. A quarantined file cannot
// cache, so `noCache` is on for every world by design.
test('L1 adapter: unqualified execution earns no quarantine-removal streak credit', async () => {
  const tmpRoot = killedBundle.makeTmpDir();
  const worlds = [];
  try {
    // A UNIQUE fixture test name. `quarantineLib.findQuarantineEntry` falls back to a
    // substring match, so the previous single-letter name `a` also matched the sibling entry
    // '(exit-hang)' and granted an extra, unrelated piece of credit. The fixture (file body, ledger
    // entry, first TAP record and streak key) now uses one distinctive name, so the credit observed
    // here can only come from THIS entry; the matching policy itself is untouched.
    const streakTestName = 'l1-adapter-credit-sentinel';
    const streakKey = S.quarantineLib.quarantineKey('tests/quarantined.test.js', streakTestName);
    // The FIRST TAP record carries the unique name; the second stays `b` exactly as before.
    const streakTap = S.CLEAN_TAP.replace('ok 1 - a', `ok 1 - ${streakTestName}`);
    const threshold = S.quarantineLib.REMOVAL_STREAK_THRESHOLD;
    for (const label of ['clean-execution', 'unverified-execution', 'retained-loan-execution']) {
      const unverified = label === 'unverified-execution';
      // A world whose ONLY doubt is the owner's real `active-loans` close refusal (the
      // caller never released its successful loan) must earn no credit either.
      const holdLoan = label === 'retained-loan-execution';
      const caseRoot = path.join(tmpRoot, label);
      const world = gateProducer.adapterWorld(caseRoot, { files: { 'quarantined.test.js': `require('node:test')(${JSON.stringify(streakTestName)}, () => {});\n` } });
      const paths = gateProducer.adapterPaths(caseRoot);
      // A valid PRIVATE synthetic fixture ledger: every REQUIRED_FIELDS entry is present and the
      // expiry is relative to the current date, so this fixture can never start behaving as
      // expired after a fixed calendar date. No real ledger, quarantine file or baseline is touched.
      const createdToday = new Date();
      const expiredInSevenDays = new Date(createdToday.getTime() + 7 * 24 * 60 * 60 * 1000);
      fs.writeFileSync(paths.quarantinePath, JSON.stringify({
        entries: [{
          file: 'tests/quarantined.test.js',
          test: streakTestName,
          evidence: 'tests-integration/test-runner-adapter-spawn.test.js L1 adapter synthetic fixture ledger entry',
          owner: 'l1-adapter-fixture',
          created: createdToday.toISOString().slice(0, 10),
          expires: expiredInSevenDays.toISOString().slice(0, 10),
        }],
      }));
      // Fixture error: the streak seed's private parent directory does not exist yet (only the
      // quarantine fixture lives under proj/tests/). Created here, exactly for this private path;
      // `adapterPaths` stays a path-only helper.
      fs.mkdirSync(path.dirname(paths.streaksPath), { recursive: true });
      fs.writeFileSync(paths.streaksPath, JSON.stringify({ [streakKey]: threshold - 1 }));
      const state = { pending: false, healed: false, faultArmed: false };
      const factory = gateProducer.makeControlledChildFactory({ resultFor: () => ({ code: 0, tap: streakTap }) });
      const fixture = gateProducer.adapterOwnerFixture({ world, state, armAt: unverified ? 'retry' : null });
      const { runProjectTestFiles, entries: captures } = gateProducer.loadAdapterWithCapturedOwner();
      const started = gateProducer.startAdapterRun(runProjectTestFiles, {
        project: 'ctm',
        projectRoot: world.project,
        repoRoot: world.project,
        files: ['tests/quarantined.test.js'],
        concurrency: 1,
        attempts: 1,
        noCache: true,
        runRoot: paths.runRoot,
        resultPath: paths.resultPath,
        timingsPath: paths.timingsPath,
        flakyLedgerPath: paths.flakyLedgerPath,
        streaksPath: paths.streaksPath,
        groupConfigPath: paths.groupConfigPath,
        quarantinePath: paths.quarantinePath,
        tree: 'a'.repeat(40),
        quiet: true,
        baseEnv: gateProducer.adapterBaseEnv({ reservation: JSON.stringify(world.descriptor), brokerDir: paths.brokerDir }),
        createDelegatedBroker: (options) => {
          const owner = fixture.create(options);
          if (holdLoan) {
            // The REAL public borrow entry, taken synchronously inside the actual factory: the exact
            // public release handle is what the fixture releases in its own teardown.
            const loan = owner.borrowUpTo({ max: 1, memoryBytes: 0 });
            fixture.facts.originReleases.push(loan.release);
          }
          return owner;
        },
        spawnImpl: factory.spawnImpl,
      });
      worlds.push({
        dir: caseRoot,
        run: started.run,
        factory,
        entries: () => gateProducer.adapterEntryRecords({ entries: fixture.entries, captures }),
        guardState: state,
      });

      let error = null;
      let receipt = null;
      try { receipt = await started.run; } catch (caught) { error = caught; }
      assert.equal(fixture.facts.factoryCalls.length, 1, `${label}: the factory is invoked exactly once`);
      assert.equal(fixture.facts.owners.length, 1, `${label}: and produces exactly ONE owner`);
      assert.equal(error, null, `${label}: the run resolves`);
      const row = receipt.result.tests[0];
      const streaks = JSON.parse(fs.readFileSync(paths.streaksPath, 'utf8'));
      assert.equal(row.attempts[0].records.length, 2, `${label}: the clean TAP records were parsed`);
      // The parsed FIRST record really is the UNIQUE fixture name, so the credit asserted below can
      // only be attributed to THIS quarantine entry (never to the substring fallback).
      assert.equal(row.attempts[0].records[0].name, streakTestName, `${label}: the first parsed record carries the unique fixture name`);
      assert.equal(row.attempts[0].records[1].name, 'b', `${label}: and the second record is unchanged`);
      // The quarantined entry really is indexed for THIS run -- otherwise neither world would prove
      // anything about credit (the clean control advances the streak below).
      assert.equal(S.quarantineLib.findQuarantineEntry(S.quarantineLib.buildQuarantineIndex(
        JSON.parse(fs.readFileSync(paths.quarantinePath, 'utf8')).entries,
      ), 'tests/quarantined.test.js', streakTestName) !== null, true, `${label}: the fixture entry is indexed (control)`);
      if (unverified || holdLoan) {
        assert.equal(row.qualification?.ok === false, true,
          `${label}: unverified execution is unqualified (qualification ${JSON.stringify(row.qualification)})`);
        assert.ok(row.qualification.reasons.includes(FINALIZATION_REASON), `${label}: the fixed suite reason is present`);
        assert.equal(streaks[streakKey], threshold - 1, `${label}: no quarantine-removal credit is granted`);
        assert.equal(receipt.result.verdict, 'INCONCLUSIVE', `${label}: and the suite reports the uncertainty`);
        assert.equal(receipt.exitCode, 3, `${label}: on the shared admission exit`);
        if (holdLoan) {
          assert.equal(fixture.facts.owner.held(), 1, `${label}: the retained successful loan is still held, never implicitly released`);
        }
      } else {
        assert.equal(row.verdict, 'PASS', `${label}: the control run passes`);
        assert.equal(streaks[streakKey], threshold, `${label}: the control run really advances the streak`);
        assert.equal(receipt.exitCode, 0, `${label}: on the ordinary success exit`);
      }
    }
  } finally {
    await gateProducer.cleanupAdapterWorlds(tmpRoot, worlds);
  }
});


test('L1 adapter: same-candidate cache authority requires verified finalization', async () => {
  const tmpRoot = fs.realpathSync(killedBundle.makeTmpDir());
  // The private world is retained whenever the driver's own drain proof is unproven, so nothing is
  // ever deleted under a live owner.
  let verified = false;
  try {
    // The EXISTING nested-real-Git copy recipe: the candidate runtime is copied BEFORE any git object
    // exists, the real node_modules is linked (never installed), and the reviewed pure guard seam is
    // copied in so the fixture injects a real guard instead of the native sqlite backend.
    const root = tmpRoot;
    const artifacts = path.join(tmpRoot, 'artifacts');
    fs.mkdirSync(artifacts, { recursive: true });
    const { projectDirs } = require('../../../tools/lib-repo-layout');
    const { materializeWorktreeDeps } = require('../../../tools/deps-doctor');
    const { copyFixtureClosure } = require('../../../tests/helpers/fixture-tree');
    const sourceDirs = projectDirs(S.REPO_ROOT);
    const repoSharedDir = sourceDirs['shared-storage'];
    const repoCtmDir = sourceDirs.ctm;
    assert.equal(typeof repoSharedDir, 'string', 'the real source tree owns its shared package');
    assert.equal(typeof repoCtmDir, 'string', 'the real source tree owns its CTM package');
    fs.cpSync(path.join(S.REPO_ROOT, S.REPO_BIN_DIR), path.join(root, S.REPO_BIN_DIR), { recursive: true });
    copyFixtureClosure({ sourceRoot: S.REPO_ROOT, destRoot: root, entries: [
      path.join(S.REPO_BIN_DIR, 'with-test-slots.js'),
      path.join(S.REPO_BIN_DIR, 'test-runner-adapter.js'),
      path.join(repoSharedDir, 'sandbox-cli-env.js'),
      path.join(repoSharedDir, 'network', 'external-network-guard.js'),
      // The runner preloads the live-data shield into every test child (tools/lib-test-env.js);
      // its closure brings live-data-guard.js along.
      path.join(repoSharedDir, 'live-data-shield.cjs'),
    ] });
    fs.mkdirSync(path.join(root, 'tests', 'helpers'), { recursive: true });
    fs.cpSync(path.join(S.REPO_ROOT, 'tests', 'helpers', 'logical-mutation-guard.js'), path.join(root, 'tests', 'helpers', 'logical-mutation-guard.js'));
    fs.mkdirSync(path.join(root, repoCtmDir), { recursive: true });
    fs.copyFileSync(path.join(S.REPO_ROOT, 'package.json'), path.join(root, 'package.json'));
    fs.copyFileSync(path.join(S.REPO_ROOT, repoCtmDir, 'package.json'), path.join(root, repoCtmDir, 'package.json'));
    materializeWorktreeDeps({ source: S.REPO_ROOT, target: root, subs: ['', repoCtmDir] });
    fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules\ncache\nslots\nartifacts\n');
    const project = path.join(root, 'proj');
    fs.mkdirSync(path.join(project, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(project, 'tests', 'cache.test.js'), "require('node:test')('a', () => {});\n");
    fs.writeFileSync(path.join(project, 'tests', 'test-groups.json'), JSON.stringify({ groups: {}, membership: {} }));
    fs.writeFileSync(path.join(project, 'tests', 'quarantine.json'), JSON.stringify({ entries: [] }));

    const env = gateProducer.privateGitEnv(artifacts);
    killedBundle.initializeGitRoot(root, env);
    assert.equal(fs.existsSync(path.join(root, '.git')), true, 'the private world really is its own git root');

    // The same private V2 authority world the other adapter cases use.
    const world = killedBundle.wrapperWorld(path.join(artifacts, 'world'), { slots: [0, 1], memoryBytes: 512 * S.MiB });
    const brokerDir = path.join(artifacts, 'broker');
    const driverPath = path.join(artifacts, 'cache-authority-driver.cjs');
    fs.writeFileSync(driverPath, gateProducer.cacheAuthorityDriverSource({
      root,
      project,
      artifacts,
      adapterPath: path.join(root, S.REPO_BIN_DIR, 'test-runner-adapter.js'),
      delegationPath: path.join(root, S.REPO_BIN_DIR, 'test-slot-delegation.js'),
      guardPath: path.join(root, 'tests', 'helpers', 'logical-mutation-guard.js'),
      reservation: JSON.stringify(world.descriptor),
      brokerDir,
    }));

    const driver = S.spawn(process.execPath, [driverPath], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const joined = S.joinChild(driver);
    const output = [];
    driver.stdout.on('data', (chunk) => output.push(chunk));
    driver.stderr.on('data', (chunk) => output.push(chunk));
    // The driver's own ACTUAL terminal close is the join: no wall-clock wait, no forced exit.
    await joined.close;
    const text = Buffer.concat(output).toString('utf8');
    assert.equal(joined.state.code, 0, `the driver exits cleanly (${text})`);
    const marker = text.indexOf('__CACHE_DRIVER__');
    assert.ok(marker >= 0, `the driver reported its receipts (${text})`);
    const report = JSON.parse(text.slice(marker + '__CACHE_DRIVER__'.length).split('\n')[0]);
    assert.equal(report.fatal, undefined, `the driver completed every run (${report.fatal})`);
    const runs = report.runs;
    assert.equal(runs.length, 5, 'five sequential attempts');
    const [clean, hit, uncertainMiss, newClean, hitAgain] = runs;

    // Safety contract: the DRIVER's own closure facts are proved FIRST, independently of
    // any behavior or factory assertion, so a world is recognized as positively drained before the
    // first cache/verdict assertion can fail -- an expected behavior RED still cleans its proved world,
    // and a malformed or unproved report retains it (verified stays false).
    for (const run of runs) {
      assert.equal(run.entries >= 1, true, `run ${run.index}: at least one owner entry was enumerated after the join`);
      assert.equal(run.drain.length, run.entries, `run ${run.index}: every enumerated entry was drained`);
      for (const proof of run.drain) {
        assert.equal(proof.closed, true, `run ${run.index}: its owner's REAL close reported literal ok true`);
        assert.equal(proof.clean, true, `run ${run.index}: and its REAL live summary was literally clean`);
      }
    }
    verified = true;

    // POSITIVE control first: the clean same-candidate run PUBLISHES, and its own run is a real
    // (never cached) execution. Nothing below is interpretable without this.
    assert.equal(clean.verdict, 'PASS', `run 1 publishes a passing authority (${JSON.stringify(clean.row)})`);
    assert.equal(clean.exitCode, 0, 'run 1 exits 0');
    assert.equal(clean.row.cached, false, 'run 1 really executed');
    assert.equal(clean.row.qualification, null, 'run 1 is qualified');
    assert.equal(clean.cachedCount, 0, 'run 1 is not a cache hit');
    assert.equal(clean.cacheFiles, 1, 'run 1 published exactly one cache authority');

    // Same inputs + unverified finalization: a CACHED row whose source pointer is unchanged, an
    // INCONCLUSIVE suite, and NO new cache authority.
    assert.equal(hit.row.verdict, 'CACHED', `run 2 remains a cache hit (${JSON.stringify(hit.row)})`);
    assert.notEqual(hit.row.source, clean.resultPath, 'run 2 owns its own historical source snapshot');
    assert.equal(hit.row.attempts[0].source, hit.row.source, 'both current pointers name the owned snapshot');
    assert.deepEqual(hit.cacheEvidence, { lane: 'cache-source-file-snapshot', files: 1, file: hit.row.file,
      digest: hit.cacheEvidence.digest, attempt: 1, source: clean.resultPath, consumer: hit.resultPath, valid: true, owned: true });
    assert.match(hit.cacheEvidence.digest, /^[a-f0-9]{64}$/);
    assert.equal(hit.row.qualification, null, 'a CACHED row owns no executed lifetime, so it is left exactly as it is');
    assert.equal(hit.verdict, 'INCONCLUSIVE', 'the suite still reports the unverified finalization');
    assert.equal(hit.exitCode, 3, 'on the shared admission exit');
    assert.equal(hit.admissionFailure.code, FINALIZATION_CODE, 'with the fixed safe secondary evidence');
    assert.equal(hit.cacheFiles, 1, 'a cache hit is not a new cache write');

    // New inputs execute (uncertainty is not an excuse to reuse stale authority) and publish nothing.
    assert.equal(uncertainMiss.row.cached, false, `run 3 executed a real attempt (${JSON.stringify(uncertainMiss.row)})`);
    assert.equal(uncertainMiss.row.attempts.length, 1, 'run 3 owns exactly one native attempt');
    assert.equal(uncertainMiss.row.attempts[0].cached, false, "run 3's attempt is a real execution");
    assert.equal(uncertainMiss.row.verdict, 'INCONCLUSIVE', 'run 3 is unqualified');
    assert.equal(uncertainMiss.row.qualification.ok, false, 'run 3 carries the merged qualification');
    assert.ok(uncertainMiss.row.qualification.reasons.includes(FINALIZATION_REASON), 'with the fixed suite reason');
    assert.equal(uncertainMiss.exitCode, 3, 'run 3 exits 3');
    assert.equal(uncertainMiss.cacheFiles, 1, 'an unverified execution publishes no new cache authority');

    // The clean EXACT new inputs must execute AGAIN, and only that run may publish.
    assert.equal(newClean.row.cached, false, `run 4 must not reuse the unverified attempt (${JSON.stringify(newClean.row)})`);
    assert.equal(newClean.row.attempts[0].cached, false, 'run 4 is a real execution');
    assert.equal(newClean.row.verdict, 'PASS', 'run 4 qualifies');
    assert.equal(newClean.row.qualification, null, 'run 4 carries no uncertainty');
    assert.equal(newClean.exitCode, 0, 'run 4 exits 0');
    assert.equal(newClean.cacheFiles, 2, 'run 4 publishes the new authority');

    // And the following clean same-input run is a hit again.
    assert.equal(hitAgain.row.verdict, 'CACHED', `run 5 is a cache hit (${JSON.stringify(hitAgain.row)})`);
    assert.notEqual(hitAgain.row.source, newClean.resultPath, 'run 5 owns a new historical source snapshot');
    assert.equal(hitAgain.row.attempts[0].source, hitAgain.row.source);
    assert.deepEqual(hitAgain.cacheEvidence, { lane: 'cache-source-file-snapshot', files: 1, file: hitAgain.row.file,
      digest: hitAgain.cacheEvidence.digest, attempt: 1, source: newClean.resultPath, consumer: hitAgain.resultPath, valid: true, owned: true });
    assert.match(hitAgain.cacheEvidence.digest, /^[a-f0-9]{64}$/);
    assert.equal(hitAgain.exitCode, 0, 'run 5 exits 0');
    assert.equal(hitAgain.cacheFiles, 2, 'a hit writes nothing');

    // Every run built exactly ONE owner through the factory seam, no fallback instance was ever
    // constructed, and every run resolved (behavior facts -- the closure proof above already
    // recognized this world as drained).
    for (const run of runs) {
      assert.equal(run.factoryCalls, 1, `run ${run.index}: the factory seam is invoked exactly once`);
      assert.equal(run.captures, 0, `run ${run.index}: no fallback owner was constructed`);
      assert.equal(run.error, null, `run ${run.index}: the run resolved`);
    }
  } finally {
    if (verified) fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('gate invocation evidence reconciles child-produced nonempty and empty records after close join', async (t) => {
  const { prepareGateInvocation, reconcileGateCoverage } = require('../../../tools/test-gate-coverage');
  const root = fs.realpathSync(killedBundle.makeTmpDir());
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, 'repo');
  const gateRoot = path.join(root, 'gate-root');
  const projectFile = 'tests/native-child.test.js';
  const planPath = path.join(root, 'plan.json');
  const receiptPath = path.join(root, 'synthetic-child-receipt.json');
  const nonemptyDir = path.join(gateRoot, 'nonempty');
  const emptyDir = path.join(gateRoot, 'empty');
  const tree = '6'.repeat(40);
  fs.mkdirSync(repoRoot, { recursive: true });
  fs.mkdirSync(gateRoot, { mode: 0o700 });
  fs.mkdirSync(path.dirname(path.join(repoRoot, projectFile)), { recursive: true });
  fs.writeFileSync(path.join(repoRoot, projectFile), "require('node:test').test('fixture source only', () => {});\n");
  fs.writeFileSync(planPath, JSON.stringify({
    version: 1,
    changes: [],
    dispositions: [{ file: projectFile, project: 'root', disposition: 'run' }],
    uncertainty: [],
  }));
  prepareGateInvocation(nonemptyDir, { phase: 'root-tests', repoRoot, tree, planPath });
  prepareGateInvocation(emptyDir, { phase: 'root-tests', repoRoot, tree, planPath });

  const coverageModule = path.resolve(S.REPO_ROOT, S.REPO_BIN_DIR, 'test-gate-coverage.js');
  const schemaModule = path.resolve(S.REPO_ROOT, S.REPO_BIN_DIR, 'test-result-schema.js');
  const childScript = path.join(root, 'native-evidence-child.js');
  fs.writeFileSync(childScript, [
    "'use strict';",
    `const evidence = require(${JSON.stringify(coverageModule)});`,
    `const schema = require(${JSON.stringify(schemaModule)});`,
    `const repoRoot = ${JSON.stringify(repoRoot)};`,
    `const planPath = ${JSON.stringify(planPath)};`,
    `const tree = ${JSON.stringify(tree)};`,
    `const projectFile = ${JSON.stringify(projectFile)};`,
    `const receiptPath = ${JSON.stringify(receiptPath)};`,
    `const nonemptyDir = ${JSON.stringify(nonemptyDir)};`,
    `const emptyDir = ${JSON.stringify(emptyDir)};`,
    'const handle = evidence.startGateInvocation(nonemptyDir, { repoRoot, projectRoot: repoRoot, tree, planPath, files: [projectFile] });',
    "const result = schema.createTestResult({ tree, artifactDigest: 'c'.repeat(64), lane: 'synthetic-child-fixture', phases: [], tests: [{ file: projectFile, verdict: 'PASS', attempts: [{ verdict: 'PASS' }] }], skips: [], flaky: [], quarantined: [], resources: { leases: [] }, startedAt: '2026-10-17T00:00:00.000Z', finishedAt: '2026-10-17T00:00:01.000Z', verdict: 'PASS', planPath });",
    'schema.writeTestResultAtomic(result, receiptPath);',
    'evidence.completeGateInvocation(handle, { receiptPath });',
    'evidence.completeEmptyGateInvocation(emptyDir, { repoRoot, projectRoot: repoRoot, tree, planPath });',
    '',
  ].join('\n'));

  const joined = S.joinChild(S.spawn(process.execPath, [childScript], { cwd: repoRoot, stdio: 'ignore' }));
  const close = await joined.close;
  assert.equal(close.code, 0, 'the real evidence child exited successfully');
  assert.equal(close.signal, null);
  assert.equal(joined.state.error, null);
  const started = JSON.parse(fs.readFileSync(path.join(nonemptyDir, 'started.json'), 'utf8'));
  const completed = JSON.parse(fs.readFileSync(path.join(nonemptyDir, 'completed.json'), 'utf8'));
  assert.equal(started.producerPid, joined.child.pid, 'the start claim records the native child, not this parent');
  assert.equal(completed.producerPid, joined.child.pid, 'the completion record preserves the child producer identity');
  assert.notEqual(started.producerPid, process.pid, 'parent reconciliation is a distinct process identity');

  // This fixture receipt is synthetic protocol data; the native child is not running a test suite.
  const coverage = reconcileGateCoverage({ invocationDirs: [nonemptyDir, emptyDir], repoRoot, tree, planPath });
  assert.deepEqual(coverage.requiredFiles, [projectFile]);
  assert.deepEqual(new Set(coverage.coveredFiles), new Set([projectFile]));
  assert.deepEqual(coverage.missingFiles, []);
});

test('gate producer transport: the real adapter claims, writes, and completes its validated final receipt', async (t) => {
  const file = 'tests/adapter-pass.test.js';
  let counterPath;
  const world = gateProducer.makeGateProducerWorld(t, ({ root }) => {
    counterPath = path.join(root, 'adapter-pass-count.txt');
    return { [file]: gateProducer.gateProducerTestSource(counterPath) };
  });
  const invocation = gateProducer.gateProducerInvocation(world, 'adapter-pass');
  const options = gateProducer.gateProducerAdapterOptions(world, { file, invocation, label: 'adapter-pass' });
  const { runProjectTestFiles } = require('../../../tools/test-runner-adapter');
  const receipt = await runProjectTestFiles(options);
  assert.equal(receipt.exitCode, 0);
  assert.equal(receipt.result.verdict, 'PASS');
  assert.equal(receipt.result.planPath, fs.realpathSync(world.planPath), 'gate-bound adapter receipts use the canonical plan identity');
  assert.equal(fs.readFileSync(counterPath, 'utf8'), '1', 'the real native test body ran exactly once');
  const saved = JSON.parse(fs.readFileSync(options.resultPath, 'utf8'));
  assert.equal(require('../../../tools/test-result-schema').validateTestResult(saved).ok, true);
  assert.equal(saved.verdict, 'PASS');
  const completion = JSON.parse(fs.readFileSync(path.join(invocation, 'completed.json'), 'utf8'));
  assert.equal(completion.receiptPath, fs.realpathSync(options.resultPath));
  const { reconcileGateCoverage } = require('../../../tools/test-gate-coverage');
  const coverage = reconcileGateCoverage({ invocationDirs: [invocation], repoRoot: world.repoRoot, tree: world.tree, planPath: world.planAlias });
  assert.deepEqual(coverage.requiredFiles, [file]);
  assert.deepEqual(new Set(coverage.coveredFiles), new Set([file]));
});

test('gate producer transport: real metadata-bearing CTM bundle records both native member bodies', async (t) => {
  const root = fs.realpathSync(killedBundle.makeTmpDir());
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, 'repo');
  const ctmProjectDir = require('../../../tools/lib-repo-layout').projectDirs(S.REPO_ROOT).ctm;
  const projectRoot = path.join(repoRoot, ctmProjectDir);
  const files = ['tests/producer-bundle-a.test.js', 'tests/producer-bundle-b.test.js'];
  const counters = files.map((_, index) => path.join(root, `bundle-member-${index}.count`));
  fs.mkdirSync(projectRoot, { recursive: true });
  killedBundle.writeBundleFixtureProject(projectRoot);
  files.forEach((file, index) => fs.writeFileSync(path.join(projectRoot, file), gateProducer.gateProducerTestSource(counters[index])));
  const planPath = path.join(root, 'bundle-plan.json');
  fs.writeFileSync(planPath, JSON.stringify({
    version: 1,
    changes: [],
    dispositions: files.map((file) => ({ file: path.posix.join(ctmProjectDir, file), project: 'ctm', disposition: 'run' })),
    uncertainty: [],
  }));
  const planAlias = path.join(root, 'bundle-plan-alias.json');
  fs.symlinkSync(planPath, planAlias);
  killedBundle.initializeGitRoot(repoRoot);
  const treeResult = S.spawnSync('git', ['rev-parse', 'HEAD^{tree}'], {
    cwd: repoRoot, encoding: 'utf8', env: S.sanitizedGitEnv(),
  });
  assert.equal(treeResult.status, 0, treeResult.stderr);
  const tree = treeResult.stdout.trim();
  const { buildUnitBundleEntries, runProjectTestFiles } = require('../../../tools/test-runner-adapter');
  const entries = buildUnitBundleEntries(files, {
    bundleCount: 1,
    groupsConfig: { groups: {}, membership: {} },
    quarantinedFiles: new Set(),
    projectDir: ctmProjectDir,
    planPath: planAlias,
  });
  assert.equal(entries.length, 1, 'the real CTM constructor emits one bundled executor entry');
  assert.deepEqual(new Set(entries[0].bundle.files), new Set(files));
  assert.deepEqual(entries[0].resources, ['pure']);
  assert.equal(typeof entries[0].resource, 'object');
  assert.equal(Number.isInteger(entries[0].fileTimeoutMs), true);

  const gateRoot = path.join(root, 'bundle-gate');
  fs.mkdirSync(gateRoot, { mode: 0o700 });
  const invocation = path.join(gateRoot, 'actual-ctm-bundle');
  const { prepareGateInvocation, reconcileGateCoverage } = require('../../../tools/test-gate-coverage');
  prepareGateInvocation(invocation, { phase: 'ctm-unit', repoRoot, tree, planPath: planAlias });
  const resultPath = path.join(root, 'bundle-receipt.json');
  const receipt = await runProjectTestFiles({
    project: 'ctm', projectRoot, repoRoot, files: entries, concurrency: 1, attempts: 1,
    noBroker: true, noCache: true,
    runRoot: path.join(root, 'bundle-run'), resultPath, timingsPath: path.join(root, 'bundle-timings.json'),
    groupConfigPath: path.join(projectRoot, 'tests', 'test-groups.json'),
    quarantinePath: path.join(projectRoot, 'tests', 'quarantine.json'),
    streaksPath: path.join(root, 'bundle-streaks.json'), flakyLedgerPath: path.join(root, 'bundle-flaky.jsonl'),
    tree, planPath: planAlias, gateInvocation: invocation,
    baseEnv: { PATH: process.env.PATH }, quiet: true,
  });
  assert.equal(receipt.exitCode, 0);
  assert.equal(receipt.result.verdict, 'PASS');
  assert.deepEqual(counters.map((counter) => fs.readFileSync(counter, 'utf8')), ['1', '1'], 'both real bundle member bodies ran once');
  const saved = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
  assert.equal(require('../../../tools/test-result-schema').validateTestResult(saved).ok, true);
  assert.deepEqual(new Set(saved.tests.map((row) => row.file)), new Set(files));
  const coverage = reconcileGateCoverage({ invocationDirs: [invocation], repoRoot, tree, planPath: planAlias });
  assert.deepEqual(new Set(coverage.coveredFiles), new Set(files.map((file) => path.posix.join(ctmProjectDir, file))));
});

test('gate producer transport: wrong prepared or injected tree refuses before the test body', async (t) => {
  const firstFile = 'tests/wrong-prepared-tree.test.js';
  const secondFile = 'tests/conflicting-injected-tree.test.js';
  let firstCounter;
  let secondCounter;
  const world = gateProducer.makeGateProducerWorld(t, ({ root }) => {
    firstCounter = path.join(root, 'wrong-prepared-count.txt');
    secondCounter = path.join(root, 'conflicting-injected-count.txt');
    return {
      [firstFile]: gateProducer.gateProducerTestSource(firstCounter),
      [secondFile]: gateProducer.gateProducerTestSource(secondCounter),
    };
  });
  const { runProjectTestFiles } = require('../../../tools/test-runner-adapter');
  const { isGateEvidenceError } = require('../../../tools/test-gate-coverage');

  const wrongPreparedTree = 'b'.repeat(40);
  assert.notEqual(wrongPreparedTree, world.tree);
  const wrongInvocation = gateProducer.gateProducerInvocation(world, 'wrong-prepared-tree', wrongPreparedTree);
  await assert.rejects(
    runProjectTestFiles(gateProducer.gateProducerAdapterOptions(world, { file: firstFile, invocation: wrongInvocation, label: 'wrong-prepared', tree: world.tree })),
    isGateEvidenceError,
  );
  assert.equal(fs.existsSync(firstCounter), false, 'prepared tree mismatch is checked before native test launch');
  assert.equal(fs.existsSync(path.join(wrongInvocation, 'started.json')), false);

  const conflictingInvocation = gateProducer.gateProducerInvocation(world, 'conflicting-injected-tree');
  const conflictingTree = world.tree === 'f'.repeat(40) ? 'e'.repeat(40) : 'f'.repeat(40);
  await assert.rejects(
    runProjectTestFiles(gateProducer.gateProducerAdapterOptions(world, { file: secondFile, invocation: conflictingInvocation, label: 'conflicting-injected', tree: conflictingTree })),
    isGateEvidenceError,
  );
  assert.equal(fs.existsSync(secondCounter), false, 'a caller-supplied conflicting tree is rejected before native test launch');
  assert.equal(fs.existsSync(path.join(conflictingInvocation, 'started.json')), false);
});

test('gate producer transport: malformed gate-bound plan and repository preflight are tagged before launch', async (t) => {
  const file = 'tests/preflight-must-not-run.test.js';
  let counterPath;
  const world = gateProducer.makeGateProducerWorld(t, ({ root }) => {
    counterPath = path.join(root, 'preflight-counter.txt');
    return { [file]: gateProducer.gateProducerTestSource(counterPath) };
  });
  const { runProjectTestFiles } = require('../../../tools/test-runner-adapter');
  const { isGateEvidenceError } = require('../../../tools/test-gate-coverage');

  const missingPlanInvocation = gateProducer.gateProducerInvocation(world, 'missing-plan-preflight');
  await assert.rejects(
    runProjectTestFiles(gateProducer.gateProducerAdapterOptions(world, {
      file, invocation: missingPlanInvocation, label: 'missing-plan-preflight',
      planPath: path.join(world.root, 'absent-plan.json'),
    })),
    isGateEvidenceError,
  );
  assert.equal(fs.existsSync(counterPath), false, 'missing gate-bound plan is rejected before the test body');
  assert.equal(fs.existsSync(path.join(missingPlanInvocation, 'started.json')), false);

  const malformedRootInvocation = gateProducer.gateProducerInvocation(world, 'malformed-root-preflight');
  const malformedRoot = path.join(world.root, 'not-a-repository');
  await assert.rejects(
    runProjectTestFiles({
      ...gateProducer.gateProducerAdapterOptions(world, { file, invocation: malformedRootInvocation, label: 'malformed-root-preflight' }),
      repoRoot: malformedRoot,
    }),
    isGateEvidenceError,
  );
  assert.equal(fs.existsSync(counterPath), false, 'unresolvable gate-bound repository is rejected before the test body');
  assert.equal(fs.existsSync(path.join(malformedRootInvocation, 'started.json')), false);

  for (const [index, malformedGateInvocation] of ['', false, 0].entries()) {
    const invocation = gateProducer.gateProducerInvocation(world, `malformed-gate-value-${index}`);
    await assert.rejects(
      runProjectTestFiles({
        ...gateProducer.gateProducerAdapterOptions(world, { file, invocation, label: `malformed-gate-value-${index}` }),
        gateInvocation: malformedGateInvocation,
      }),
      isGateEvidenceError,
    );
    assert.equal(fs.existsSync(counterPath), false, `malformed explicit gate value ${index} cannot downgrade to standalone execution`);
    assert.equal(fs.existsSync(path.join(invocation, 'started.json')), false);
  }
});

test('gate producer transport: completion publication failure preserves native FAIL and makes PASS uncertain', async (t) => {
  const failFile = 'tests/publication-failure-native-fail.test.js';
  const passFile = 'tests/publication-failure-native-pass.test.js';
  let failCounter;
  let passCounter;
  const world = gateProducer.makeGateProducerWorld(t, ({ root }) => {
    failCounter = path.join(root, 'native-fail-count.txt');
    passCounter = path.join(root, 'native-pass-count.txt');
    return {
      [failFile]: gateProducer.gateProducerTestSource(failCounter, true),
      [passFile]: gateProducer.gateProducerTestSource(passCounter),
    };
  });
  const { runProjectTestFiles } = require('../../../tools/test-runner-adapter');
  const { isGateEvidenceError } = require('../../../tools/test-gate-coverage');
  const { validateTestResult } = require('../../../tools/test-result-schema');

  const runWithCompletionFault = async (file, label) => {
    const invocation = gateProducer.gateProducerInvocation(world, label);
    const options = gateProducer.gateProducerAdapterOptions(world, { file, invocation, label });
    const completedPath = path.join(invocation, 'completed.json');
    const realLink = fs.linkSync;
    let faultCount = 0;
    let receiptExistedAtFault = false;
    fs.linkSync = function (from, to) {
      if (to === completedPath && from.startsWith(path.join(invocation, 'completed.')) && from.endsWith('.tmp')) {
        faultCount += 1;
        receiptExistedAtFault = fs.existsSync(options.resultPath);
        throw new Error('SYNTHETIC_COMPLETION_LINK_SECRET');
      }
      return realLink.call(fs, from, to);
    };
    try {
      let value;
      let error;
      try { value = await runProjectTestFiles(options); } catch (caught) { error = caught; }
      return { value, error, faultCount, receiptExistedAtFault, options, invocation };
    } finally {
      fs.linkSync = realLink;
    }
  };

  const failed = await runWithCompletionFault(failFile, 'completion-fault-native-fail');
  assert.equal(failed.faultCount, 1, 'the injected fault ran only at this invocation completion link');
  assert.equal(failed.receiptExistedAtFault, true, 'the final real adapter receipt was written before completion publication');
  assert.equal(failed.error, undefined, 'metadata failure cannot replace a known native FAIL');
  assert.equal(failed.value.exitCode, 1);
  assert.equal(failed.value.result.verdict, 'FAIL');
  assert.ok(failed.value.result.tests.some((row) => row.file === failFile && row.verdict === 'FAIL'));
  assert.equal(fs.readFileSync(failCounter, 'utf8'), '1');
  assert.equal(fs.existsSync(path.join(failed.invocation, 'completed.json')), false);
  const failedReceipt = JSON.parse(fs.readFileSync(failed.options.resultPath, 'utf8'));
  assert.equal(validateTestResult(failedReceipt).ok, true);
  assert.equal(failedReceipt.verdict, 'FAIL');

  const passed = await runWithCompletionFault(passFile, 'completion-fault-native-pass');
  assert.equal(passed.faultCount, 1);
  assert.equal(passed.receiptExistedAtFault, true);
  assert.equal(passed.value, undefined);
  assert.equal(isGateEvidenceError(passed.error), true);
  assert.equal(passed.error.message.includes('SYNTHETIC_COMPLETION_LINK_SECRET'), false);
  assert.equal(passed.error.stack.includes('SYNTHETIC_COMPLETION_LINK_SECRET'), false);
  assert.equal(fs.readFileSync(passCounter, 'utf8'), '1');
  assert.equal(fs.existsSync(path.join(passed.invocation, 'completed.json')), false);
  const passedReceipt = JSON.parse(fs.readFileSync(passed.options.resultPath, 'utf8'));
  assert.equal(validateTestResult(passedReceipt).ok, true);
  assert.equal(passedReceipt.verdict, 'PASS', 'the helper never rewrites an otherwise valid native PASS receipt');
});

test('gate producer transport: root wrapper forwards one-file plan and gate authority and refuses opaque paths', async (t) => {
  const file = 'tests/wrapper-one-file.test.js';
  let counterPath;
  const world = gateProducer.makeGateProducerWorld(t, ({ root }) => {
    counterPath = path.join(root, 'wrapper-pass-count.txt');
    return { [file]: gateProducer.gateProducerTestSource(counterPath) };
  });
  const gateAlias = path.join(world.root, 'gate-parent-alias');
  fs.symlinkSync(world.gateRoot, gateAlias, 'dir');
  const { prepareGateInvocation, collectGateCoverage } = require('../../../tools/test-gate-coverage');
  const env = S.sanitizedGitEnv();
  const invoke = async (args) => {
    const child = S.spawn(process.execPath, [S.BIN, ...args], {
      cwd: world.repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { if (stdout.length < 32_768) stdout += chunk.slice(0, 32_768 - stdout.length); });
    child.stderr.on('data', (chunk) => { if (stderr.length < 32_768) stderr += chunk.slice(0, 32_768 - stderr.length); });
    const joined = S.joinChild(child);
    const close = await joined.close;
    return { joined, close, stdout, stderr };
  };

  const goodDir = path.join(gateAlias, 'wrapper-pass');
  prepareGateInvocation(goodDir, { phase: 'root-tests', repoRoot: world.repoRoot, tree: world.tree, planPath: world.planAlias });
  const goodRun = await invoke([
    '--plan', world.planAlias, '--gate-invocation', goodDir, '--no-cache',
    '--', process.execPath, '--test', file,
  ]);
  assert.equal(goodRun.close.code, 0, `the real wrapper/adapter pipeline completed\nstdout: ${goodRun.stdout}\nstderr: ${goodRun.stderr}`);
  assert.equal(goodRun.close.signal, null);
  assert.equal(goodRun.joined.state.error, null);
  assert.equal(fs.readFileSync(counterPath, 'utf8'), '1', 'the real one-file test body ran exactly once');
  const completed = JSON.parse(fs.readFileSync(path.join(world.gateRoot, 'wrapper-pass', 'completed.json'), 'utf8'));
  const receipt = JSON.parse(fs.readFileSync(completed.receiptPath, 'utf8'));
  assert.equal(require('../../../tools/test-result-schema').validateTestResult(receipt).ok, true);
  assert.equal(receipt.verdict, 'PASS');
  assert.equal(receipt.planPath, fs.realpathSync(world.planPath));
  assert.deepEqual(collectGateCoverage({ invocationDirs: [goodDir], repoRoot: world.repoRoot, tree: world.tree, planPath: world.planAlias }), {
    coveredFiles: [file],
  });

  const relativeDir = path.join(world.gateRoot, 'wrapper-pass-relative');
  prepareGateInvocation(relativeDir, { phase: 'root-tests', repoRoot: world.repoRoot, tree: world.tree, planPath: world.planAlias });
  const relativeRun = await invoke([
    '--plan', path.relative(world.repoRoot, world.planAlias),
    '--gate-invocation', path.relative(world.repoRoot, path.join(gateAlias, 'wrapper-pass-relative')), '--no-cache',
    '--', process.execPath, '--test', file,
  ]);
  assert.equal(relativeRun.close.code, 0, `caller-relative authority reaches the same real wrapper/adapter pipeline\nstdout: ${relativeRun.stdout}\nstderr: ${relativeRun.stderr}`);
  assert.equal(relativeRun.close.signal, null);
  assert.equal(relativeRun.joined.state.error, null);
  assert.equal(fs.readFileSync(counterPath, 'utf8'), '2', 'the operator repeat ran the actual body exactly once more');
  const relativeCompletion = JSON.parse(fs.readFileSync(path.join(relativeDir, 'completed.json'), 'utf8'));
  const relativeReceipt = JSON.parse(fs.readFileSync(relativeCompletion.receiptPath, 'utf8'));
  assert.equal(require('../../../tools/test-result-schema').validateTestResult(relativeReceipt).ok, true);
  assert.equal(relativeReceipt.planPath, fs.realpathSync(world.planPath));
  assert.deepEqual(collectGateCoverage({ invocationDirs: [relativeDir], repoRoot: world.repoRoot, tree: world.tree, planPath: world.planAlias }), {
    coveredFiles: [file],
  });

  const opaqueDir = path.join(gateAlias, 'wrapper-opaque');
  prepareGateInvocation(opaqueDir, { phase: 'root-tests', repoRoot: world.repoRoot, tree: world.tree, planPath: world.planAlias });
  const opaqueRun = await invoke([
    '--plan', world.planAlias, '--gate-invocation', opaqueDir, '--no-cache',
    '--', process.execPath, '--test', '--test-name-pattern=fixture', file,
  ]);
  assert.equal(opaqueRun.close.code, 3, `a gate-bound opaque flagged command is refused as evidence-uncertain\nstdout: ${opaqueRun.stdout}\nstderr: ${opaqueRun.stderr}`);
  assert.equal(opaqueRun.close.signal, null);
  assert.equal(fs.readFileSync(counterPath, 'utf8'), '2', 'opaque refusal leaves the two successful body runs unchanged');
  assert.equal(fs.existsSync(path.join(world.gateRoot, 'wrapper-opaque', 'started.json')), false);
  assert.equal(fs.existsSync(path.join(world.gateRoot, 'wrapper-opaque', 'completed.json')), false);

  const exclusiveCounter = path.join(world.root, 'exclusive-must-not-run.txt');
  const exclusiveDir = path.join(gateAlias, 'wrapper-exclusive');
  prepareGateInvocation(exclusiveDir, { phase: 'root-tests', repoRoot: world.repoRoot, tree: world.tree, planPath: world.planAlias });
  const exclusiveRun = await invoke([
    '--plan', world.planAlias, '--gate-invocation', exclusiveDir, '--exclusive', 'browser', '--no-cache',
    '--', process.execPath, '-e', `require('node:fs').writeFileSync(${JSON.stringify(exclusiveCounter)}, 'ran')`,
  ]);
  assert.equal(exclusiveRun.close.code, 3, `gate authority cannot be combined with an opaque exclusive command\nstdout: ${exclusiveRun.stdout}\nstderr: ${exclusiveRun.stderr}`);
  assert.equal(exclusiveRun.close.signal, null);
  assert.equal(fs.existsSync(exclusiveCounter), false, 'exclusive opaque command was never launched');
  assert.equal(fs.existsSync(path.join(world.gateRoot, 'wrapper-exclusive', 'started.json')), false);
  assert.equal(fs.existsSync(path.join(world.gateRoot, 'wrapper-exclusive', 'completed.json')), false);
});
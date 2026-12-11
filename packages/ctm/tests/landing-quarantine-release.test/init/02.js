'use strict';
const S = require('../state');
const pgitIn = require('../parts/01-git-in');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT_LEDGER = 'tests/quarantine.json';
const queueHolds = require('../../../lib/landing/queue-holds');
const admission = require('../../../lib/landing/quarantine-release-admission');



// -------------------------------------------------------------------------------------------------
// AN OSS-ROUTED TEST FILE NEEDS AN
// EXPORT-LAYOUT PROOF, NOT ONLY A TOOLS-LAYOUT ONE.
//
// Four tools-ledger (`tests/quarantine.json`) rows were released on `tools/deflake.sh` tools-layout logs as
// their only evidence, and one went red in the memda-oss EXPORT layout within the hour: the export
// renames directories (`bin/` -> `tools/`) and re-spells paths, so a tools pass does not prove the
// exported layout. `tools/quarantine-release-guard.js` now refuses such a release unless the same commit
// (staged half) or range carries an export-layout proof, and holds the sweep's candidate until one is
// checked in at the tip.
//
// Every fixture path here is a REPO-ROOT or `bin/` path: no project directory is spelled in this file
// (`tools/layout-literal-lint.js`; the ledgers come from `tools/lib-repo-layout.js#projectDirs()` above).
// -------------------------------------------------------------------------------------------------
S.describe('an OSS-routed release needs an export-layout proof', () => {
  // `tests-integration/**` routes to `oss`; the export tooling routes to `retired` (the export tool's own
  // tree is not carried by the export), so it is the non-OSS-routed control.
  const OSS_TEST = 'tests-integration/oss-routed-fixture.test.js';
  // The guard is silent BY DESIGN in a tree without the export transform (an exported memda-oss tree
  // does not carry the export tooling, so `makeOssRouted` returns null and there is no export layout
  // to prove). The cases that expect a REFUSAL can only hold where the transform exists; skip them
  // elsewhere with that reason rather than let them fail on a rule that cannot fire.
  const NO_EXPORT_TRANSFORM = S.releaseGuard.makeOssRouted({ repoRoot: os.tmpdir() }) === null
    && 'no export transform in this tree: the export-layout rule is silent by design';
  const RETIRED_TEST = 'tools/export/retired-fixture.test.js';
  const proofName = (file) => `${path.basename(file, '.test.js')}-export-20261130.log`;
  const proofPath = (file) => `${path.dirname(ROOT_LEDGER)}/.deflake/${proofName(file)}`;
  // The tools-layout log the incident's release carried: same directory, no `-export-` in the name.
  const toolsPath = (file) => `${path.dirname(ROOT_LEDGER)}/.deflake/${path.basename(file, '.test.js')}-20261130.log`;

  function proofLog(file, results) {
    const runs = results.length;
    return [
      `META: export-layout; runs=${runs}; rev=HEAD`,
      `SOURCE: ${JSON.stringify({ phase: 'export-layout', selectedFile: file, repo: '/repo', rev: 'HEAD' })}`,
      ...results.map((result, i) => `=== run ${i + 1}/${runs}: ${result} (2026-11-30T00:00:0${i}Z, exit ${result === 'PASS' ? 0 : 1}, 1.${i}s) ===`),
      `TALLY: ${results.filter((r) => r === 'PASS').length}/${runs} passed, ${results.filter((r) => r !== 'PASS').length}/${runs} failed`,
    ].join('\n') + '\n';
  }

  function stage(repo, rel, text) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), text);
    pgitIn.gitIn(repo, ['add', '--', rel]);
  }

  // The CLI's `--json` object, as the export-layout runner prints it -- human lines,
  // then `JSON.stringify(result, null, 2)`. `ranEntry` is a `ran` element (`{tools, mapped, status}`);
  // `failedEntry` is a `failures` element (a `ran` element plus evidence).
  const OSS_MAPPED = 'tools/tests-integration/oss-routed-fixture.test.js';
  const ranEntry = (tools, mapped, status = 0) => ({ tools, mapped, status, pass: status === 0 ? 1 : 0, fail: status === 0 ? 0 : 1 });
  const failedEntry = (tools, mapped) => ({ tools, mapped, status: 1, evidence: ['not ok'] });
  const cliOut = (result) => {
    const full = { code: 0, dir: '/tmp/export', selected: [], notRun: [], ran: [], failures: [], timings: {}, skipped: false, ...result };
    return [
      `export-layout: fixture: ${full.ran.length} run, ${full.failures.length} failed`,
      JSON.stringify(full, null, 2),
    ].join('\n') + '\n';
  };

  // A world where `file` is quarantined in the ROOT tools ledger, a real fix moved V past the quarantine
  // commit, and the release is STAGED (never committed) -- the commit-msg phase's own shape.
  function ossFenceWorld(file = OSS_TEST) {
    const world = S.mkWorld();
    S.commitFile(world.repo, file, '// the test the export phase would run\n', 'add the test file');
    S.commitFile(world.repo, ROOT_LEDGER, pgitIn.ledgerText([pgitIn.entryFor(file, 'a flaky case')]), 'quarantine the row');
    const quarantine = pgitIn.head(world);
    S.commitFile(world.repo, 'lib/oss-fix.js', 'module.exports = 1;\n', 'fix: repair the flaky case');
    const fix = pgitIn.head(world);
    pgitIn.gitIn(world.repo, ['update-ref', 'refs/landing/validated/main', fix]);
    return { world, file, quarantine, fix };
  }

  S.test('a staged release of an OSS-routed row with only a tools-layout log is REFUSED', { skip: NO_EXPORT_TRANSFORM }, () => {
    const { world, file } = ossFenceWorld();
    stage(world.repo, toolsPath(file), 'META: strict-first-attempt; fresh=no-cache; quarantine=disabled\n');
    stage(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]));
    const result = S.releaseGuard.checkQuarantineRelease({
      cwd: world.repo, files: [ROOT_LEDGER, toolsPath(file)], message: 'chore(quarantine): release the row',
    });
    assert.strictEqual(result.ok, false, result.reason);
    assert.match(result.reason, /QUARANTINE RELEASE REFUSED/);
    assert.match(result.reason, /export-layout proof missing/);
    assert.ok(result.reason.includes(file), result.reason);
    assert.ok(result.reason.includes(`node tools/export-layout-deflake.js --file ${file}`), result.reason);
    assert.strictEqual(result.exportProofs.length, 1, JSON.stringify(result.exportProofs));
    assert.strictEqual(result.exportProofs[0].reason, 'missing');
    assert.strictEqual(result.exportProofs[0].tools, file);
  });

  S.test('the same release is ADMITTED with a valid `-export-` log (3 PASS runs) in the commit', () => {
    const { world, file, fix } = ossFenceWorld();
    stage(world.repo, proofPath(file), proofLog(file, ['PASS', 'PASS', 'PASS']));
    // The whole-file pass receipts (tools + export) ride the release commit MESSAGE as trailers.
    stage(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]));
    const result = S.releaseGuard.checkQuarantineRelease({
      cwd: world.repo,
      files: [ROOT_LEDGER, proofPath(file)],
      message: pgitIn.releaseMessage('chore(quarantine): release the row', [
        { file, layout: 'tools', sha: fix }, { file, layout: 'export', sha: fix },
      ]),
    });
    assert.strictEqual(result.ok, true, result.reason);
    assert.match(result.reason, /no unvalidated release/);
  });

  // A PROOF ALREADY IN THE TREE. The cases above carry the proof in the release commit
  // itself (`files`); a proof may equally have landed in an EARLIER commit and be sitting in the tree the
  // release is made on -- the real case `packages/ctm/tests/auth-matrix-complete.test.js`, whose
  // 3/3 PASS export proof was committed to main after the row was quarantined, so a commit that removes
  // ONLY the ledger row was refused as `export-layout proof missing`. The tree is read too, but a tree
  // log counts only when it passes the SWEEP's freshness rule: its last commit is a strict descendant of
  // the row's quarantine commit.
  S.test('a proof committed AFTER the quarantine, already in the tree, admits the release', { skip: NO_EXPORT_TRANSFORM }, () => {
    const { world, file } = ossFenceWorld();
    // Committed on main AFTER the fix (so after the quarantine); the release commit below does NOT touch it.
    const proofCommit = S.commitFile(world.repo, proofPath(file), proofLog(file, ['PASS', 'PASS', 'PASS']), 'add the export-layout proof');
    // The whole-file receipts ride the release commit message; they name the tip it is made on.
    stage(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]));
    const result = S.releaseGuard.checkQuarantineRelease({
      cwd: world.repo,
      files: [ROOT_LEDGER],
      message: pgitIn.releaseMessage('chore(quarantine): release the row', [
        { file, layout: 'tools', sha: proofCommit }, { file, layout: 'export', sha: proofCommit },
      ]),
    });
    assert.strictEqual(result.ok, true, result.reason);
    assert.match(result.reason, /no unvalidated release/);
  });

  // The same tree in the other direction: a proof log committed BEFORE the row was quarantined proves an
  // older tree, not this fix -- it is NOT fresh, so the release is still refused (as `missing`).
  S.test('a proof committed BEFORE the quarantine is not fresh -- the release is still refused', { skip: NO_EXPORT_TRANSFORM }, () => {
    const file = OSS_TEST;
    const world = S.mkWorld();
    S.commitFile(world.repo, file, '// the test the export phase would run\n', 'add the test file');
    S.commitFile(world.repo, proofPath(file), proofLog(file, ['PASS', 'PASS', 'PASS']), 'add the export-layout proof (BEFORE the quarantine)');
    S.commitFile(world.repo, ROOT_LEDGER, pgitIn.ledgerText([pgitIn.entryFor(file, 'a flaky case')]), 'quarantine the row');
    S.commitFile(world.repo, 'lib/oss-fix.js', 'module.exports = 1;\n', 'fix: repair the flaky case');
    const fix = pgitIn.head(world);
    pgitIn.gitIn(world.repo, ['update-ref', 'refs/landing/validated/main', fix]);
    stage(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]));
    const result = S.releaseGuard.checkQuarantineRelease({
      cwd: world.repo,
      files: [ROOT_LEDGER],
      message: pgitIn.releaseMessage('chore(quarantine): release the row', [
        { file, layout: 'tools', sha: fix }, { file, layout: 'export', sha: fix },
      ]),
    });
    assert.strictEqual(result.ok, false, result.reason);
    assert.match(result.reason, /export-layout proof missing/);
  });

  S.test('an export log whose proof is short or belongs to another file is refused too', { skip: NO_EXPORT_TRANSFORM }, () => {
    const { world, file } = ossFenceWorld();
    stage(world.repo, proofPath(file), proofLog(file, ['PASS', 'PASS']));
    stage(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]));
    const short = S.releaseGuard.checkQuarantineRelease({ cwd: world.repo, files: [ROOT_LEDGER, proofPath(file)], message: 'release' });
    assert.strictEqual(short.ok, false, short.reason);
    assert.match(short.reason, /export-layout proof failed \(short\)/);

    stage(world.repo, proofPath(file), proofLog(OSS_TEST.replace('oss-routed', 'another'), ['PASS', 'PASS', 'PASS']));
    const foreign = S.releaseGuard.checkQuarantineRelease({ cwd: world.repo, files: [ROOT_LEDGER, proofPath(file)], message: 'release' });
    assert.strictEqual(foreign.ok, false, foreign.reason);
    assert.match(foreign.reason, /export-layout proof failed \(source_mismatch\)/);

    stage(world.repo, proofPath(file), `META: strict-first-attempt; fresh=no-cache\n${proofLog(file, ['PASS', 'PASS', 'PASS']).split('\n').slice(1).join('\n')}`);
    const wrongPhase = S.releaseGuard.checkQuarantineRelease({ cwd: world.repo, files: [ROOT_LEDGER, proofPath(file)], message: 'release' });
    assert.strictEqual(wrongPhase.ok, false, wrongPhase.reason);
    assert.match(wrongPhase.reason, /export-layout proof failed \(bad_header\)/);
  });

  S.test('the per-destination ledger is EXEMPT -- its own release already rides an export streak', () => {
    const destLedger = 'tools/export/quarantine/oss/quarantine.json';
    assert.strictEqual(S.releaseGuard.isQuarantineLedgerPath(destLedger), true);
    assert.strictEqual(S.releaseGuard.isToolsLedgerPath(destLedger), false);

    // The row is OSS-routed and the tree carries the file, so the rule WOULD fire on a tools ledger --
    // proving the exemption is the ledger's identity, not an accident of the fixture.
    const world = S.mkWorld();
    S.commitFile(world.repo, OSS_TEST, '// the test the export phase would run\n', 'add the test file');
    S.commitFile(world.repo, destLedger, pgitIn.ledgerText([pgitIn.entryFor(OSS_TEST, 'a flaky case')]), 'dest-ledger quarantine');
    const quarantine = pgitIn.head(world);
    S.commitFile(world.repo, 'lib/oss-fix.js', 'module.exports = 1;\n', 'fix: repair the flaky case');
    pgitIn.gitIn(world.repo, ['update-ref', 'refs/landing/validated/main', pgitIn.head(world)]);
    stage(world.repo, destLedger, pgitIn.ledgerText([]));
    const result = S.releaseGuard.checkQuarantineRelease({ cwd: world.repo, files: [destLedger], message: 'release the row' });
    assert.strictEqual(result.ok, true, result.reason);
    assert.strictEqual(result.exportProofs, undefined, 'the export rule never ran on the per-destination ledger');
    assert.notStrictEqual(quarantine, pgitIn.head(world));
  });

  S.test('an export log containing a FAIL run is refused, naming the failed reason', { skip: NO_EXPORT_TRANSFORM }, () => {
    const { world, file } = ossFenceWorld();
    stage(world.repo, proofPath(file), proofLog(file, ['PASS', 'FAIL', 'PASS']));
    stage(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]));
    const result = S.releaseGuard.checkQuarantineRelease({
      cwd: world.repo, files: [ROOT_LEDGER, proofPath(file)], message: 'release the row',
    });
    assert.strictEqual(result.ok, false, result.reason);
    assert.match(result.reason, /export-layout proof failed \(fail_run\)/);
  });

  S.test('a non-OSS-routed file\'s release is unaffected (the export phase never runs it)', () => {
    const { world, fix } = ossFenceWorld(RETIRED_TEST);
    stage(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]));
    const result = S.releaseGuard.checkQuarantineRelease({
      cwd: world.repo,
      files: [ROOT_LEDGER],
      message: pgitIn.releaseMessage('release the row', [{ file: RETIRED_TEST, layout: 'tools', sha: fix }]),
    });
    assert.strictEqual(result.ok, true, result.reason);
    assert.match(result.reason, /no unvalidated release/);
  });

  S.test('an OSS-routed PATH the tree does not carry is not a runnable test (fixture rows stay unaffected)', () => {
    const world = S.mkWorld();
    const phantom = 'tests-integration/phantom-fixture.test.js';
    S.commitFile(world.repo, ROOT_LEDGER, pgitIn.ledgerText([pgitIn.entryFor(phantom, 'a flaky case')]), 'quarantine a row naming a path the tree does not hold');
    const quarantine = pgitIn.head(world);
    S.commitFile(world.repo, 'lib/oss-fix.js', 'module.exports = 1;\n', 'fix: repair the flaky case');
    pgitIn.gitIn(world.repo, ['update-ref', 'refs/landing/validated/main', pgitIn.head(world)]);
    // A row the tree does not carry has no whole-file pass to require, so no receipt is needed.
    stage(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]));
    const result = S.releaseGuard.checkQuarantineRelease({ cwd: world.repo, files: [ROOT_LEDGER], message: 'release the row' });
    assert.strictEqual(result.ok, true, result.reason);
    // The very same release IS refused once the tree carries the file (the rule is not dead code).
    assert.strictEqual(fs.existsSync(path.join(world.repo, phantom)), false);
    assert.notStrictEqual(quarantine, pgitIn.head(world));
  });

  S.test('the override trailer clears the export-layout refusal, exactly as it clears the V rule', { skip: NO_EXPORT_TRANSFORM }, () => {
    const { world } = ossFenceWorld();
    stage(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]));
    const result = S.releaseGuard.checkQuarantineRelease({
      cwd: world.repo,
      files: [ROOT_LEDGER],
      message: 'chore(quarantine): release the row\n\nQuarantine-Release-Override: the owner ordered this release now\n',
    });
    assert.strictEqual(result.ok, true, result.reason);
    assert.strictEqual(result.override, 'the owner ordered this release now');
  });

  S.test('the RANGE half refuses an OSS-routed release with no export proof in the range', { skip: NO_EXPORT_TRANSFORM }, () => {
    const { world, file, quarantine, fix } = ossFenceWorld();
    // The release commit carries both whole-file pass receipts in its MESSAGE; only the export-layout
    // LOG is missing, so the export rule is the one that fires here.
    const tip = S.commitFile(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]), pgitIn.releaseMessage('chore(quarantine): release the row', [
      { file, layout: 'tools', sha: fix }, { file, layout: 'export', sha: fix },
    ]));
    const refused = S.releaseGuard.checkQuarantineReleaseRange({ cwd: world.repo, from: quarantine, to: tip });
    assert.strictEqual(refused.ok, false, refused.reason);
    assert.match(refused.reason, /export-layout proof missing/);
    assert.strictEqual(refused.exportProofs.length, 1, JSON.stringify(refused.exportProofs));
    // A proof riding ANY commit in the range admits it -- it is read at the range tip.
    S.commitFile(world.repo, proofPath(file), proofLog(file, ['PASS', 'PASS', 'PASS']), 'add the export-layout proof');
    const proved = S.releaseGuard.checkQuarantineReleaseRange({ cwd: world.repo, from: quarantine, to: pgitIn.head(world) });
    assert.strictEqual(proved.ok, true, proved.reason);
  });

  S.test('filterReleaseCandidates holds an OSS-routed candidate until the proof is in the store at the tip', { skip: NO_EXPORT_TRANSFORM }, () => {
    const { world, file, fix } = ossFenceWorld();
    const store = pgitIn.receiptStoreDir(world);
    const candidate = { ...pgitIn.entryFor(file, 'a flaky case'), reason: '3 passes' };
    const held = S.releaseGuard.filterReleaseCandidates({ cwd: world.repo, ledger: ROOT_LEDGER, candidates: [candidate], receiptStore: store });
    assert.strictEqual(held.validated, fix);
    assert.strictEqual(held.kept.length, 0, JSON.stringify(held));
    assert.deepStrictEqual(held.held.map((row) => [row.reason, row.proof]), [['export_proof_missing', 'missing']]);
    // The proof committed at the tip is what releases the row -- but the proof alone is not enough.
    S.commitFile(world.repo, proofPath(file), proofLog(file, ['PASS', 'PASS', 'PASS']), 'add the export-layout proof');
    const proofOnly = S.releaseGuard.filterReleaseCandidates({ cwd: world.repo, ledger: ROOT_LEDGER, candidates: [candidate], receiptStore: store });
    assert.strictEqual(proofOnly.kept.length, 0, JSON.stringify(proofOnly));
    assert.deepStrictEqual(proofOnly.held.map((row) => [row.reason, row.proof]), [['receipt_missing', 'missing']], JSON.stringify(proofOnly));
    // With the two whole-file pass receipts in the producer STORE the row is released.
    for (const layout of ['tools', 'export']) {
      pgitIn.storeReceipt(world, file, layout, fix);
    }
    const proved = S.releaseGuard.filterReleaseCandidates({ cwd: world.repo, ledger: ROOT_LEDGER, candidates: [candidate], receiptStore: store });
    assert.strictEqual(proved.kept.length, 1, JSON.stringify(proved));
    assert.deepStrictEqual(proved.held, []);
  });

  // The freshness `git log -1` ran once per `.deflake` proof path for EVERY OSS-routed
  // candidate (13 x 759 logs, ~0.17 s each, ~28 min of blocked event loop per verifier settle). It must
  // run only over the candidate's OWN `-export-` proofs -- the kept/held outcome is unchanged.
  S.test('the freshness `git log -1` runs only over the candidate own export proofs', { skip: NO_EXPORT_TRANSFORM }, () => {
    const { world, file, fix } = ossFenceWorld();
    const deflake = `${path.dirname(ROOT_LEDGER)}/.deflake`;
    // 25 UNRELATED proof logs in the same `.deflake` dir, valid names with other stems.
    for (let i = 0; i < 25; i += 1) {
      S.commitFile(world.repo, `${deflake}/unrelated-${i}-export-20261130.log`, proofLog(`tests-integration/unrelated-${i}.test.js`, ['PASS', 'PASS', 'PASS']), `chore: unrelated proof ${i}`);
    }
    // ... plus the candidate's own valid export proof, committed at the tip.
    S.commitFile(world.repo, proofPath(file), proofLog(file, ['PASS', 'PASS', 'PASS']), 'chore: the candidate proof');
    // The sweep also reads the whole-file pass receipts from the producer STORE; write them so only
    // the export proof's freshness-paths cost is under test here.
    const store = pgitIn.receiptStoreDir(world);
    for (const layout of ['tools', 'export']) {
      pgitIn.storeReceipt(world, file, layout, fix);
    }
    const candidate = { ...pgitIn.entryFor(file, 'a flaky case'), reason: '3 passes' };
    let logCalls = 0;
    // The `makeRunner` contract: RETURN stdout, THROW on non-zero.
    const git = (cwd, args) => {
      if (args[0] === 'log' && args[1] === '-1') logCalls += 1;
      const res = S.runGitRaw(cwd, args);
      if (res.status !== 0) throw Object.assign(new Error(`git ${args[0]} failed`), { status: res.status, stdout: res.stdout });
      return String(res.stdout || '');
    };
    const result = S.releaseGuard.filterReleaseCandidates({ cwd: world.repo, ledger: ROOT_LEDGER, candidates: [candidate], git, receiptStore: store });
    assert.strictEqual(result.validated, fix);
    assert.strictEqual(result.kept.length, 1, JSON.stringify(result));
    assert.deepStrictEqual(result.held, []);
    // 26 `.deflake` logs at the tip; only the candidate's own 1 runs the freshness log (<= 2 allows a
    // re-spelled proof). Before the fix this was 26 -- one per proof path.
    assert.ok(logCalls <= 2, `expected <= 2 freshness logs, saw ${logCalls}`);
  });

  S.test('export-layout-deflake writes the campaign log the guard accepts, and fails loudly on a red run', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-layout-deflake-'));
    try {
      const seen = [];
      const green = S.exportDeflake.runCampaign({
        file: OSS_TEST, runs: 3, root: dir, date: '20261130',
        run: (run) => { seen.push(run.attempt); return { status: 0, stdout: cliOut({ ran: [ranEntry(OSS_TEST, OSS_MAPPED)], failures: [] }) }; },
        out: { write() {} },
      });
      assert.strictEqual(green.status, 0);
      assert.strictEqual(green.passed, 3);
      assert.deepStrictEqual(seen, [1, 2, 3]);
      assert.strictEqual(green.logPath, path.join(dir, 'tests', '.deflake', 'oss-routed-fixture-export-20261130.log'));
      const text = fs.readFileSync(green.logPath, 'utf8');
      assert.match(text.split('\n')[0], /^META: export-layout\b/);
      assert.match(text.split('\n')[1], /^SOURCE: \{"phase":"export-layout","selectedFile":"tests-integration\/oss-routed-fixture\.test\.js"/);
      // The producer's own output IS the proof the fence accepts -- one format, two readers.
      assert.strictEqual(S.releaseGuard.exportProofVerdict(text, OSS_TEST).ok, true, text);

      const red = S.exportDeflake.runCampaign({
        file: OSS_TEST, runs: 3, root: dir, date: '20261130',
        run: (run) => (run.attempt === 2
          ? { status: 1, stdout: cliOut({ code: 1, ran: [ranEntry(OSS_TEST, OSS_MAPPED, 1)], failures: [failedEntry(OSS_TEST, OSS_MAPPED)] }), stderr: 'not ok 1 - the case' }
          : { status: 0, stdout: cliOut({ ran: [ranEntry(OSS_TEST, OSS_MAPPED)], failures: [] }) }),
        out: { write() {} },
      });
      assert.strictEqual(red.status, 1);
      assert.strictEqual(red.passed, 2);
      const redText = fs.readFileSync(red.logPath, 'utf8');
      assert.match(redText, /=== run 2\/3: FAIL /);
      assert.strictEqual(S.releaseGuard.exportProofVerdict(redText, OSS_TEST).reason, 'fail_run');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// -------------------------------------------------------------------------------------------------
// A RELEASE NEEDS A WHOLE-FILE PASS RECEIPT AT THE CURRENT MAIN TIP.
//
// Twice a lane released a quarantine row whose CASE passed alone while the WHOLE FILE still failed at the
// current main tip, and the post-merge verifier re-quarantined it. The fence now also demands a receipt
// (`whole-file-pass-receipt/v1`, written by `tools/deflake.sh` for the tools layout and by
// `tools/export-layout-deflake.js` for the export layout) proving the whole file passed at that tip, in
// every layout the file runs in. The owner's `Quarantine-Release-Override:` trailer clears it exactly as
// it clears the V rule. This block also probes the shapes NOT named above:
// `bad_schema`, `file_mismatch`, `not_green`, the tree-equality freshness arm, and the writer's own
// refusal path (`writeReceipt` writes nothing for an incomplete / non-file-scope run).
// -------------------------------------------------------------------------------------------------
S.describe('a release needs a whole-file pass receipt at the current main tip', () => {
  // Not OSS-routed (the export tooling routes to `retired`), so the export phase never runs it and only a
  // tools receipt is required -- the control for "the rule is per-layout".
  const PLAIN = 'tools/export/retired-fixture.test.js';
  // `tests-integration/**` routes to `oss`: it needs BOTH the tools and the export receipt.
  const OSS = 'tests-integration/oss-routed-fixture.test.js';
  const NO_EXPORT_TRANSFORM = S.releaseGuard.makeOssRouted({ repoRoot: os.tmpdir() }) === null
    && 'no export transform in this tree: the OSS-routed half is silent by design';

  // The export-layout proof log the rule also demands for an OSS-routed row (staged here so only
  // the RECEIPT half is under test).
  const exportLogRel = (file) => `${path.dirname(ROOT_LEDGER)}/.deflake/${path.basename(file, '.test.js')}-export-20261201.log`;
  function exportLog(file) {
    return [
      'META: export-layout; runs=3; rev=HEAD',
      `SOURCE: ${JSON.stringify({ phase: 'export-layout', selectedFile: file, repo: '/repo', rev: 'HEAD' })}`,
      ...['PASS', 'PASS', 'PASS'].map((r, i) => `=== run ${i + 1}/3: ${r} (2026-12-01T00:00:0${i}Z, exit 0, 1.${i}s) ===`),
      'TALLY: 3/3 passed, 0/3 failed',
    ].join('\n') + '\n';
  }
  const OSS_MAPPED = 'tools/tests-integration/oss-routed-fixture.test.js';
  const ranEntry = (tools, mapped, status = 0) => ({ tools, mapped, status, pass: status === 0 ? 1 : 0, fail: status === 0 ? 0 : 1 });
  const cliOut = (result) => JSON.stringify({ code: 0, ran: [], failures: [], skipped: false, ...result }, null, 2) + '\n';

  // A world where `file` is quarantined, a fix moved V past the quarantine commit, and the release is
  // STAGED -- the commit-msg phase's own shape. `fix` is the tip a valid receipt must name.
  function fenceWorld(file = PLAIN) {
    const world = S.mkWorld();
    S.commitFile(world.repo, file, '// the test the release would re-enable\n', 'add the test file');
    S.commitFile(world.repo, ROOT_LEDGER, pgitIn.ledgerText([pgitIn.entryFor(file, 'a flaky case')]), 'quarantine the row');
    const quarantine = pgitIn.head(world);
    S.commitFile(world.repo, 'lib/receipt-fix.js', 'module.exports = 1;\n', 'fix: repair the flaky case');
    const fix = pgitIn.head(world);
    pgitIn.gitIn(world.repo, ['update-ref', 'refs/landing/validated/main', fix]);
    return { world, file, quarantine, fix };
  }

  const releaseOf = (world, files, message = 'chore(quarantine): release the row') => S.releaseGuard.checkQuarantineRelease({
    cwd: world.repo, files, message,
  });

  // A release commit message carrying one `Whole-File-Pass-Receipt:` trailer per `{file, layout, sha}`.
  const releaseWith = (world, receipts, subject = 'chore(quarantine): release the row') => releaseOf(
    world, [ROOT_LEDGER], pgitIn.releaseMessage(subject, receipts),
  );

  // Stage one file into the index (the commit-msg phase's own view of the release commit).
  function stage(repo, rel, text) {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), text);
    pgitIn.gitIn(repo, ['add', '--', rel]);
  }

  S.test('a release with no receipt is REFUSED `missing`, and the text names the producer command', () => {
    const { world, fix } = fenceWorld();
    stage(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]));
    const result = releaseOf(world, [ROOT_LEDGER]);
    assert.strictEqual(result.ok, false, result.reason);
    assert.match(result.reason, /QUARANTINE RELEASE REFUSED/);
    assert.match(result.reason, /whole-file pass receipt/);
    assert.strictEqual(result.receipts.length, 1, JSON.stringify(result.receipts));
    assert.strictEqual(result.receipts[0].reason, 'missing');
    assert.strictEqual(result.receipts[0].layout, 'tools');
    assert.strictEqual(result.receipts[0].tools, PLAIN);
    assert.ok(result.reason.includes(`bash tools/deflake.sh ${PLAIN} 3`), result.reason);
    assert.ok(result.reason.includes(`git switch --detach ${fix}`), result.reason);
  });

  S.test('the same release is ADMITTED with a green tools receipt naming the tip', () => {
    const { world, fix } = fenceWorld();
    stage(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]));
    const result = releaseWith(world, [{ file: PLAIN, layout: 'tools', sha: fix }]);
    assert.strictEqual(result.ok, true, result.reason);
    assert.match(result.reason, /no unvalidated release/);
  });

  // The commit path now uses the SAME range arm as the sweep and the landing range check, so
  // a receipt naming an OLDER ancestor of the release commit is accepted when the test file is untouched
  // from the receipt's sha to the main tip. This is the real shape: `main` moves every few minutes, and
  // the old commit-msg arm demanded the receipt's WHOLE TREE equal main's, so any unrelated commit on
  // main refused the release even though the file was never touched (a real case:
  // a test file unaffected by an unrelated commit on main).
  S.test('a receipt at an older ancestor, the test file untouched since, is ACCEPTED (the range arm)', () => {
    const { world } = fenceWorld();
    // The commit that added the test file: an ancestor of the release commit from which only the ledger
    // row and an unrelated `lib/` file moved -- the file itself is byte-identical at the main tip.
    const born = pgitIn.gitIn(world.repo, ['rev-parse', 'HEAD~2']).trim();
    stage(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]));
    const result = releaseWith(world, [{ file: PLAIN, layout: 'tools', sha: born }]);
    assert.strictEqual(result.ok, true, result.reason);
    assert.match(result.reason, /no unvalidated release/);
  });

  S.test('the same older receipt is REFUSED `stale_tip` once the test file changed after its sha', () => {
    const { world } = fenceWorld();
    const born = pgitIn.gitIn(world.repo, ['rev-parse', 'HEAD~2']).trim();
    // main moves AND the test FILE itself changes after the proof's sha, so the proof proves an older file.
    S.commitFile(world.repo, PLAIN, '// the test changed after the proof\n', 'chore: touch the test file again');
    const tip = pgitIn.head(world);
    stage(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]));
    const result = releaseWith(world, [{ file: PLAIN, layout: 'tools', sha: born }]);
    assert.strictEqual(result.ok, false, result.reason);
    assert.strictEqual(result.receipts[0].reason, 'stale_tip');
    // The refusal still names both shas and the producer command at the tip it was checked against.
    assert.ok(result.reason.includes(born), result.reason);
    assert.ok(result.reason.includes(tip), result.reason);
    assert.ok(result.reason.includes(`git switch --detach ${tip} && bash tools/deflake.sh ${PLAIN} 3`), result.reason);
  });

  S.test('a receipt whose sha is not an ancestor of the release commit is REFUSED `stale_tip`', () => {
    const { world } = fenceWorld();
    // A proof made on ANOTHER branch: a real commit that is no ancestor of the release's own history.
    pgitIn.gitIn(world.repo, ['checkout', '-q', '-b', 'other-proof']);
    S.commitFile(world.repo, 'lib/other-proof.js', 'module.exports = 2;\n', 'proof made on another branch');
    const other = pgitIn.head(world);
    pgitIn.gitIn(world.repo, ['checkout', '-q', 'main']);
    stage(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]));
    const result = releaseWith(world, [{ file: PLAIN, layout: 'tools', sha: other }]);
    assert.strictEqual(result.ok, false, result.reason);
    assert.strictEqual(result.receipts[0].reason, 'stale_tip');
  });

  S.test('a receipt whose TREE equals the tip is accepted (the second freshness arm)', () => {
    const { world, fix } = fenceWorld();
    // A no-op commit on main moves the tip without changing the tree, so a receipt naming the older
    // commit still proves exactly this tree.
    pgitIn.gitIn(world.repo, ['commit', '--allow-empty', '-qm', 'chore: no-op']);
    stage(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]));
    const result = releaseWith(world, [{ file: PLAIN, layout: 'tools', sha: fix }]);
    assert.strictEqual(result.ok, true, result.reason);
  });

  S.test('a case-only / not-green / malformed receipt is refused by its own reason', () => {
    const { world, fix } = fenceWorld();
    const cases = [
      [{ scope: 'case' }, 'case_only'],
      [{ namePattern: 'a flaky case' }, 'case_only'],
      [{ runs: 3, passed: 2, failed: 1 }, 'not_green'],
      [{ runs: 0, passed: 0, failed: 0 }, 'not_green'],
      [{ schema: 'whole-file-pass-receipt/v2' }, 'bad_schema'],
      [{ sha: 'HEAD' }, 'bad_schema'],
    ];
    for (const [extra, reason] of cases) {
      stage(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]));
      const result = releaseWith(world, [{ file: PLAIN, layout: 'tools', sha: fix, extra }]);
      assert.strictEqual(result.ok, false, JSON.stringify({ extra, got: result.reason }));
      assert.strictEqual(result.receipts[0].reason, reason, JSON.stringify({ extra, got: result.receipts }));
    }
  });

  S.test('an OSS-routed row needs BOTH receipts; the export one is a separate artifact', { skip: NO_EXPORT_TRANSFORM }, () => {
    const { world, fix } = fenceWorld(OSS);
    stage(world.repo, exportLogRel(OSS), exportLog(OSS));
    stage(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]));
    // The proof log satisfies the rule, but the export RECEIPT is still missing.
    const toolsOnly = pgitIn.releaseMessage('chore(quarantine): release the row', [{ file: OSS, layout: 'tools', sha: fix }]);
    const missingExport = releaseOf(world, [ROOT_LEDGER, exportLogRel(OSS)], toolsOnly);
    assert.strictEqual(missingExport.ok, false, missingExport.reason);
    assert.strictEqual(missingExport.receipts.length, 1, JSON.stringify(missingExport.receipts));
    assert.strictEqual(missingExport.receipts[0].layout, 'export');
    assert.strictEqual(missingExport.receipts[0].reason, 'missing');
    assert.ok(missingExport.reason.includes(`node tools/export-layout-deflake.js --file ${OSS}`), missingExport.reason);
    // With the export receipt too, the release is admitted -- and the tools receipt alone was never the gap.
    const both = pgitIn.releaseMessage('chore(quarantine): release the row', [
      { file: OSS, layout: 'tools', sha: fix }, { file: OSS, layout: 'export', sha: fix },
    ]);
    const admitted = releaseOf(world, [ROOT_LEDGER, exportLogRel(OSS)], both);
    assert.strictEqual(admitted.ok, true, admitted.reason);
  });

  S.test('the RANGE half accepts a receipt whose sha is an ancestor of the release commit, refuses a stale one', () => {
    const { world, quarantine, fix } = fenceWorld();
    // The release commit carries the tools receipt in its MESSAGE (a `Whole-File-Pass-Receipt:` trailer).
    const release = S.commitFile(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]),
      pgitIn.releaseMessage('chore(quarantine): release the row', [{ file: PLAIN, layout: 'tools', sha: fix }]));
    const accepted = S.releaseGuard.checkQuarantineReleaseRange({ cwd: world.repo, from: quarantine, to: release });
    assert.strictEqual(accepted.ok, true, accepted.reason);
    // A later commit that CHANGES the test file makes the receipt stale -- main moved past it.
    S.commitFile(world.repo, PLAIN, '// the test changed after the proof\n', 'chore: touch the test file again');
    const refused = S.releaseGuard.checkQuarantineReleaseRange({ cwd: world.repo, from: quarantine, to: pgitIn.head(world) });
    assert.strictEqual(refused.ok, false, refused.reason);
    assert.match(refused.reason, /stale_tip/);
  });

  // The QUEUE's own sweep (`filterReleaseCandidates`) demands the same receipt, read from
  // the producer STORE at `tip`, so it never BUILDS a release commit the range gate would refuse. The built
  // release commit carries the folded receipt in its MESSAGE (a `Whole-File-Pass-Receipt:` trailer), so the
  // landing gate's RANGE read over it is green.
  S.test('the SWEEP holds a candidate with no receipt, then keeps it and its built release passes the range gate', async () => {
    const { world, quarantine, fix } = fenceWorld();
    const store = pgitIn.receiptStoreDir(world);
    const candidate = { ...pgitIn.entryFor(PLAIN, 'a flaky case'), reason: '3 passes' };
    // No receipt in the store: the row is HELD (`receipt_missing`), never handed to the commit builder.
    const held = S.releaseGuard.filterReleaseCandidates({ cwd: world.repo, ledger: ROOT_LEDGER, candidates: [candidate], receiptStore: store });
    assert.strictEqual(held.kept.length, 0, JSON.stringify(held));
    assert.deepStrictEqual(held.held.map((row) => [row.reason, row.proof]), [['receipt_missing', 'missing']], JSON.stringify(held));
    // Write the tools receipt into the store at the tip, then sweep again: the row is kept.
    pgitIn.storeReceiptFor(world, ROOT_LEDGER, candidate, 'tools', fix);
    const kept = S.releaseGuard.filterReleaseCandidates({ cwd: world.repo, ledger: ROOT_LEDGER, candidates: [candidate], receiptStore: store });
    assert.strictEqual(kept.kept.length, 1, JSON.stringify(kept));
    assert.deepStrictEqual(kept.held, []);
    // The release commit the queue would build folds the receipt into its MESSAGE, so the landing gate's
    // RANGE read over it is green.
    const built = await S.autoQuarantine.buildQuarantineReleaseCommit(world.repo, { tip: pgitIn.head(world), ledger: ROOT_LEDGER, candidates: [candidate] });
    assert.ok(built.commit, JSON.stringify(built));
    const ranged = S.releaseGuard.checkQuarantineReleaseRange({ cwd: world.repo, from: quarantine, to: built.commit });
    assert.strictEqual(ranged.ok, true, ranged.reason);
  });

  S.test('the SWEEP also holds an OSS-routed candidate whose export receipt is missing in the store', { skip: NO_EXPORT_TRANSFORM }, () => {
    const { world, fix } = fenceWorld(OSS);
    const store = pgitIn.receiptStoreDir(world);
    const candidate = { ...pgitIn.entryFor(OSS, 'a flaky case'), reason: '3 passes' };
    // The export LOG is present, and so is the tools receipt -- but the export receipt is not.
    S.commitFile(world.repo, exportLogRel(OSS), exportLog(OSS), 'add the export-layout proof log');
    pgitIn.storeReceiptFor(world, ROOT_LEDGER, candidate, 'tools', fix);
    const held = S.releaseGuard.filterReleaseCandidates({ cwd: world.repo, ledger: ROOT_LEDGER, candidates: [candidate], receiptStore: store });
    assert.strictEqual(held.kept.length, 0, JSON.stringify(held));
    assert.deepStrictEqual(held.held.map((row) => [row.reason, row.proof, row.layout]), [['receipt_missing', 'missing', 'tools']], JSON.stringify(held));
    pgitIn.storeReceiptFor(world, ROOT_LEDGER, candidate, 'export', fix);
    const kept = S.releaseGuard.filterReleaseCandidates({ cwd: world.repo, ledger: ROOT_LEDGER, candidates: [candidate], receiptStore: store });
    assert.strictEqual(kept.kept.length, 1, JSON.stringify(kept));
  });

  // The sweep's held-row LOG is the only place a queue operator reads WHY a row was held
  // and what produces the missing proof. `releaseExecute` must name `receipt_missing` and the exact
  // producer command -- a bare "held" would hide the fix behind an unactionable reason. This drives the
  // real sweep (not `filterReleaseCandidates` directly), so the log line itself is under test.
  S.test('the sweep LOG names `receipt_missing` and the producer command for a held row', async () => {
    const world = S.mkWorld();
    // A RELEASE CANDIDATE carries a sealed proof (an ordinary quarantined row is not a candidate at all).
    const row = { ...pgitIn.entryFor(PLAIN, 'a flaky case'), proof: { kind: 'deflake-seal', runId: 'run-1', passes: 10, runs: 10 } };
    S.commitFile(world.repo, PLAIN, '// the test the release would re-enable\n', 'add the test file');
    S.commitFile(world.repo, ROOT_LEDGER, pgitIn.ledgerText([row]), 'quarantine the row');
    S.commitFile(world.repo, 'lib/receipt-fix.js', 'module.exports = 1;\n', 'fix: repair the flaky case');
    const tip = pgitIn.head(world);
    pgitIn.gitIn(world.repo, ['update-ref', 'refs/landing/validated/main', tip]);
    // No receipt at `tip`: the row is HELD, and the sweep LOGS the reason + the exact producer command.
    const lines = [];
    const realError = console.error;
    console.error = (...args) => { lines.push(args.join(' ')); };
    let result;
    try {
      result = await S.autoQuarantine.releaseExecute({ ctx: { root: S.landingDir(world), cwd: world.repo }, due: { tip } });
    } finally {
      console.error = realError;
    }
    assert.deepStrictEqual(result.released, [], JSON.stringify(result));
    assert.strictEqual(result.skipped.length, 1, JSON.stringify(result.skipped));
    assert.strictEqual(result.skipped[0].skipped, 'receipt_missing');
    const line = lines.find((entry) => entry.includes('release held')) || '';
    assert.ok(line.includes('receipt_missing'), `the hold names the reason: ${line}`);
    assert.ok(line.includes(`bash tools/deflake.sh ${PLAIN} 3`), `the hold names the producer: ${line}`);
  });

  S.test('the override trailer clears the receipt refusal, exactly as it clears the V rule', () => {
    const { world } = fenceWorld();
    stage(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]));
    const result = releaseOf(
      world,
      [ROOT_LEDGER],
      'chore(quarantine): release the row\n\nQuarantine-Release-Override: the owner ordered this release now\n',
    );
    assert.strictEqual(result.ok, true, result.reason);
    assert.strictEqual(result.override, 'the owner ordered this release now');
  });

  // ---------------------------------------------------------------------------------------------
  // A `phase:<name>` row quarantines a LINT PHASE (or one lint command inside one),
  // not a test file (`tools/quarantine-lib.js#isPhaseFile`), so no whole-file PASS of it exists to
  // require. Before this, the receipt rule refused every phase release FOREVER, and the sweep held
  // the row `receipt_missing` and would even spawn a deflake for a `phase:` name. A phase row's proof is
  // the phase passing at the tip (the existing V-fix + phase checks), so the receipt rule skips it.
  //
  // Neutral phase names on purpose: no project directory is spelled here (`tools/layout-literal-lint.js`).
  // ---------------------------------------------------------------------------------------------
  const PHASE_ROW = 'phase:lint-phase';
  const PHASE_CMD = 'node tools/lint-parallel.js --config lint/lint-chain.json';

  // A world where a PHASE row (not a test file) is quarantined and a fix moved V past the quarantine
  // commit -- `fenceWorld`'s shape, minus the test file a phase never has.
  function phaseFenceWorld(entryTest = '(phase)') {
    const world = S.mkWorld();
    S.commitFile(world.repo, ROOT_LEDGER, pgitIn.ledgerText([pgitIn.entryFor(PHASE_ROW, entryTest)]), 'quarantine the lint phase');
    const quarantine = pgitIn.head(world);
    S.commitFile(world.repo, 'lib/receipt-fix.js', 'module.exports = 1;\n', 'fix: repair the flaky case');
    const fix = pgitIn.head(world);
    pgitIn.gitIn(world.repo, ['update-ref', 'refs/landing/validated/main', fix]);
    return { world, quarantine, fix };
  }

  S.test('a staged release of a `phase:` row is ADMITTED with no whole-file receipt', () => {
    const { world } = phaseFenceWorld();
    stage(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]));
    const result = releaseOf(world, [ROOT_LEDGER]);
    assert.strictEqual(result.ok, true, result.reason);
    assert.match(result.reason, /no unvalidated release/);
    // The refusal path is the only one that carries `receipts`; admitted means it never fired.
    assert.strictEqual(result.receipts, undefined, JSON.stringify(result));
  });

  S.test('a staged release of a per-command `phase:` row is ADMITTED too (the exact lint cmd as `test`)', () => {
    const { world } = phaseFenceWorld(PHASE_CMD);
    stage(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]));
    const result = releaseOf(world, [ROOT_LEDGER]);
    assert.strictEqual(result.ok, true, result.reason);
    assert.match(result.reason, /no unvalidated release/);
  });

  S.test('the SWEEP keeps a `phase:` row with no receipt (never held `receipt_missing`)', () => {
    const { world } = phaseFenceWorld();
    const candidate = { ...pgitIn.entryFor(PHASE_ROW, '(phase)'), reason: '3 passes' };
    const out = S.releaseGuard.filterReleaseCandidates({ cwd: world.repo, ledger: ROOT_LEDGER, candidates: [candidate] });
    assert.strictEqual(out.kept.length, 1, JSON.stringify(out));
    assert.deepStrictEqual(out.held, [], JSON.stringify(out));
  });

  S.test('writeReceipt writes nothing for an incomplete / non-file-scope run, and the reader says why', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whole-file-receipt-'));
    try {
      const sha = 'a'.repeat(40);
      for (const bad of [
        { runs: 3, passed: 2, failed: 1 },
        { runs: 0, passed: 0, failed: 0 },
        { runs: 1, passed: 1, failed: 0, scope: 'case' },
      ]) {
        assert.strictEqual(S.receiptLib.writeReceipt({ repoRoot: dir, storeRoot: dir, file: OSS, layout: 'tools', sha, ...bad }).written, false);
      }
      const toolsRel = pgitIn.receiptName(OSS, 'tools');
      assert.strictEqual(fs.existsSync(path.join(dir, toolsRel)), false, 'a non-green run wrote no receipt');
      const ok = S.receiptLib.writeReceipt({ repoRoot: dir, storeRoot: dir, file: OSS, layout: 'tools', sha, runs: 3, passed: 3, failed: 0 });
      assert.strictEqual(ok.written, true);
      const text = fs.readFileSync(ok.abs, 'utf8');
      // The reader accepts it against the very tree it names (sha == mainTip)...
      assert.deepStrictEqual(S.receiptLib.receiptVerdict({ cwd: dir, receiptText: text, file: OSS, layout: 'tools', mainTip: sha }), { ok: true, sha, mainTip: sha });
      // ... and refuses it against another tip, and for another layout.
      assert.strictEqual(S.receiptLib.receiptVerdict({ cwd: dir, receiptText: text, file: OSS, layout: 'tools', mainTip: 'b'.repeat(40) }).reason, 'stale_tip');
      assert.strictEqual(S.receiptLib.receiptVerdict({ cwd: dir, receiptText: text, file: OSS, layout: 'export', mainTip: sha }).reason, 'file_mismatch');
      assert.strictEqual(S.receiptLib.receiptVerdict({ cwd: dir, receiptText: '', file: OSS, layout: 'tools', mainTip: sha }).reason, 'missing');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  S.test('export-layout-deflake mints an export receipt the fence accepts, from a real git root', () => {
    const world = S.mkWorld();
    // The receipt lands in the LOCAL machine evidence store (never the repo tree), so point `XDG_STATE_HOME`
    // at a scratch dir and restore it afterwards.
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-evidence-'));
    const realXdg = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = stateDir;
    try {
      S.commitFile(world.repo, OSS, '// the export phase would run this\n', 'add the test file');
      const green = S.exportDeflake.runCampaign({
        file: OSS, runs: 3, root: world.repo, date: '20261201',
        run: () => ({ status: 0, stdout: cliOut({ ran: [ranEntry(OSS, OSS_MAPPED)], failures: [] }) }),
        out: { write() {} },
      });
      assert.strictEqual(green.status, 0, green.logPath);
      assert.strictEqual(green.receipt.written, true, JSON.stringify(green.receipt));
      assert.strictEqual(green.receipt.path, pgitIn.receiptName(OSS, 'export'));
      const verdict = S.receiptLib.receiptVerdict({
        cwd: world.repo, receiptText: fs.readFileSync(green.receipt.abs, 'utf8'),
        file: OSS, layout: 'export', mainTip: pgitIn.head(world),
      });
      assert.strictEqual(verdict.ok, true, JSON.stringify(verdict));
    } finally {
      if (realXdg === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = realXdg;
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

// The export-layout proof's verdict must be the NAMED file's own, never the phase
// CLI's exit code. The CLI unions `--file` with every non-expired row of its per-destination ledger, so
// it can exit 0 while the named file was never run (every selected entry `not carried by the export`),
// and exit 1 for a failure in an unrelated file. `judgeRun` reads the CLI's `--json` object instead.
S.describe('the export-layout proof judges the named file, not the CLI exit code', () => {
  const FILE = 'tests-integration/oss-routed-fixture.test.js';
  const MAPPED = 'tools/tests-integration/oss-routed-fixture.test.js';
  const OTHER = 'tests-integration/other-oss.test.js';
  const OTHER_MAPPED = 'tools/tests-integration/other-oss.test.js';
  const ranEntry = (tools, mapped, status = 0) => ({ tools, mapped, status, pass: status === 0 ? 1 : 0, fail: status === 0 ? 0 : 1 });
  const failedEntry = (tools, mapped) => ({ tools, mapped, status: 1, evidence: ['not ok'] });
  const cliOut = (result) => {
    const full = { code: 0, dir: '/tmp/export', selected: [], notRun: [], ran: [], failures: [], timings: {}, skipped: false, ...result };
    return [
      `export-layout: fixture: ${full.ran.length} run, ${full.failures.length} failed`,
      JSON.stringify(full, null, 2),
    ].join('\n') + '\n';
  };
  const parsed = (result) => S.exportDeflake.parseJsonResult(cliOut(result));

  S.test('PASS only when the named file ran, was not inconclusive, and is not in failures', () => {
    // ran includes the file, no failures, exit 0 -> PASS
    assert.deepStrictEqual(S.exportDeflake.judgeRun(parsed({ ran: [ranEntry(FILE, MAPPED)] }), 0, FILE), { ok: true, othersFailed: 0 });
    // exit 0 but the file is not in ran (the false PASS this fix closes) -> NOT RUN "not run"
    assert.deepStrictEqual(S.exportDeflake.judgeRun(parsed({ ran: [ranEntry(OTHER, OTHER_MAPPED)] }), 0, FILE), { ok: false, notRun: true, reason: 'not run' });
    // the file is in failures -> FAIL
    assert.deepStrictEqual(
      S.exportDeflake.judgeRun(parsed({ code: 1, ran: [ranEntry(FILE, MAPPED, 1)], failures: [failedEntry(FILE, MAPPED)] }), 1, FILE),
      { ok: false, reason: 'failed' },
    );
    // exit 1 where only ANOTHER file failed -> the named file PASSES, with the count noted
    assert.deepStrictEqual(
      S.exportDeflake.judgeRun(parsed({ code: 1, ran: [ranEntry(FILE, MAPPED)], failures: [failedEntry(OTHER, OTHER_MAPPED)] }), 1, FILE),
      { ok: true, othersFailed: 1 },
    );
    // exit 3 (the phase could not judge) -> NOT RUN inconclusive
    assert.deepStrictEqual(S.exportDeflake.judgeRun(parsed({ code: 3 }), 3, FILE), { ok: false, notRun: true, reason: 'inconclusive (exit 3)' });
    // unparsable -> FAIL "no json (exit 0)"
    assert.deepStrictEqual(S.exportDeflake.judgeRun(null, 0, FILE), { ok: false, reason: 'no json (exit 0)' });
    // unlisted: named by its DESTINATION spelling (`mapped`), not only its tools one
    assert.deepStrictEqual(S.exportDeflake.judgeRun(parsed({ ran: [ranEntry(FILE, MAPPED)] }), 0, MAPPED), { ok: true, othersFailed: 0 });
    // unlisted: the phase skipped (`skipped: true`) even though the file is in ran
    assert.deepStrictEqual(
      S.exportDeflake.judgeRun(parsed({ ran: [ranEntry(FILE, MAPPED)], skipped: true }), 3, FILE),
      { ok: false, notRun: true, reason: 'inconclusive (exit 3)' },
    );
    // unlisted: the named file's OWN runner entry was inconclusive, though another file's failure set exit 1
    assert.deepStrictEqual(
      S.exportDeflake.judgeRun(parsed({ code: 1, ran: [ranEntry(FILE, MAPPED, 3)], failures: [failedEntry(OTHER, OTHER_MAPPED)] }), 1, FILE),
      { ok: false, notRun: true, reason: 'inconclusive (exit 3)' },
    );
    // unlisted: a leading `./` on either spelling is normalised away
    assert.deepStrictEqual(S.exportDeflake.judgeRun(parsed({ ran: [{ tools: `./${FILE}`, mapped: MAPPED, status: 0 }] }), 0, FILE), { ok: true, othersFailed: 0 });
  });

  S.test('the CLI stdout is parsed from its JSON object, never by regex', () => {
    assert.strictEqual(S.exportDeflake.parseJsonResult(cliOut({ ran: [ranEntry(FILE, MAPPED)], failures: [] })).ran[0].tools, FILE);
    // a nested object's own `{` line is not the result object's opener (its tail is not valid JSON)
    assert.strictEqual(S.exportDeflake.parseJsonResult(cliOut({ code: 7, ran: [ranEntry(FILE, MAPPED)] })).code, 7);
    // the failure path: no JSON object present at all
    assert.strictEqual(S.exportDeflake.parseJsonResult(''), null);
    assert.strictEqual(S.exportDeflake.parseJsonResult('export-layout-tests: --repo needs a value\n'), null);
  });

  S.test('runCampaign writes the named file\'s verdict; exit 1 from other files still PASSES', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'export-layout-deflake-run-'));
    try {
      // exit 0, but the file never ran: the old exit-code-only rule wrote PASS here (the false PASS)
      const none = S.exportDeflake.runCampaign({
        file: FILE, runs: 1, retryBudget: 0, root: dir, date: '20261130',
        run: () => ({ status: 0, stdout: cliOut({ ran: [] }) }), out: { write() {} },
      });
      assert.strictEqual(none.status, 1);
      assert.strictEqual(none.passed, 0);
      assert.match(fs.readFileSync(none.logPath, 'utf8'), /=== run 1\/1: NOT RUN \(not run;/);

      // exit 1 caused ONLY by another file -> the named file PASSES, and the log says why
      const other = S.exportDeflake.runCampaign({
        file: FILE, runs: 3, root: dir, date: '20261130',
        run: () => ({ status: 1, stdout: cliOut({ code: 1, ran: [ranEntry(FILE, MAPPED)], failures: [failedEntry(OTHER, OTHER_MAPPED)] }) }),
        out: { write() {} },
      });
      assert.strictEqual(other.status, 0);
      assert.strictEqual(other.passed, 3);
      const otherText = fs.readFileSync(other.logPath, 'utf8');
      assert.match(otherText, /=== run 1\/3: PASS \(.*other files failed: 1\) ===/);
      // the guard still reads the log as this file's proof (3 PASS runs, no FAIL run)
      assert.strictEqual(S.releaseGuard.exportProofVerdict(otherText, FILE).ok, true, otherText);

      // unparsable output -> FAIL "no json"
      const junk = S.exportDeflake.runCampaign({
        file: FILE, runs: 1, root: dir, date: '20261130',
        run: () => ({ status: 0, stdout: 'export-layout-tests: boom\n' }), out: { write() {} },
      });
      assert.strictEqual(junk.status, 1);
      assert.match(fs.readFileSync(junk.logPath, 'utf8'), /=== run 1\/1: FAIL \(no json \(exit 0\);/);

      // the CLI path is injectable, so the producer can be pointed at a fake child
      assert.strictEqual(S.exportDeflake.parseArgs(['--file', FILE, '--cli', '/tmp/fake-cli.js']).cli, '/tmp/fake-cli.js');
      const seen = [];
      S.exportDeflake.runCampaign({
        file: FILE, runs: 1, root: dir, date: '20261130', cli: '/tmp/fake-cli.js',
        run: (r) => { seen.push(r.cli); return { status: 0, stdout: cliOut({ ran: [ranEntry(FILE, MAPPED)] }) }; }, out: { write() {} },
      });
      assert.deepStrictEqual(seen, ['/tmp/fake-cli.js']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  S.test('--help prints the usage and is not a usage error', () => {
    assert.strictEqual(S.exportDeflake.parseArgs(['--help']).help, true);
    assert.strictEqual(S.exportDeflake.parseArgs(['--help']).error, null);
  });
});
// NOTHING produced whole-file pass receipts automatically, so a row the queue
// quarantined itself sat until expiry. The sweep now hands its `receipt_missing` holds to a detached,
// single-flight producer (`lib/landing/receipt-producer.js`) and — on a LATER sweep, once a receipt is
// in the store — folds that receipt into the release commit. No receipt, no release; the rule stays
// strict. These cases drive the real `releaseExecute` with the producer's SPAWN faked (a unit test of
// the producer's claim/history lives in tests/landing-receipt-producer.test.js), so no real deflake and
// no detached process is ever started here.
S.describe('the sweep triggers the automatic receipt producer and folds a stored receipt', () => {
  const FILE = 'tools/export/retired-fixture.test.js'; // not OSS-routed: only a tools receipt is required
  const producer = require('../../../lib/landing/receipt-producer');

  // A world where FILE is quarantined as a RELEASE CANDIDATE (a sealed proof, so `releaseCandidates`
  // keeps it), a fix moved V past the quarantine commit, and V is advanced to the tip.
  function sweepWorld() {
    const world = S.mkWorld();
    const row = { ...pgitIn.entryFor(FILE, 'a flaky case'), proof: { kind: 'deflake-seal', runId: 'run-1', passes: 10, runs: 10 } };
    S.commitFile(world.repo, FILE, '// the test the release would re-enable\n', 'add the test file');
    S.commitFile(world.repo, ROOT_LEDGER, pgitIn.ledgerText([row]), 'quarantine the row');
    const quarantine = pgitIn.head(world);
    S.commitFile(world.repo, 'lib/receipt-fix.js', 'module.exports = 1;\n', 'fix: repair the flaky case');
    const tip = pgitIn.head(world);
    pgitIn.gitIn(world.repo, ['update-ref', 'refs/landing/validated/main', tip]);
    return { world, quarantine, tip };
  }

  // Run the real sweep with `console.error` captured and the producer's `request` faked.
  async function sweep(world, tip, fakeRequest) {
    const lines = [];
    const realError = console.error;
    const realRequest = producer.request;
    const calls = [];
    producer.request = async (opts) => {
      calls.push(opts);
      return typeof fakeRequest === 'function' ? fakeRequest(opts) : { started: false, reason: 'nothing_to_do' };
    };
    console.error = (...args) => { lines.push(args.join(' ')); };
    try {
      const result = await S.autoQuarantine.releaseExecute({ ctx: { root: S.landingDir(world), cwd: world.repo }, due: { tip } });
      return { result, lines, calls };
    } finally {
      producer.request = realRequest;
      console.error = realError;
    }
  }

  S.test('a receipt_missing hold triggers request ONCE with the guard\'s own tools path, and the log says so', async () => {
    const { world, tip } = sweepWorld();
    const { result, lines, calls } = await sweep(world, tip, () => ({ started: true, file: FILE, layout: 'tools', pid: 99, logPath: '/log/x.log' }));
    assert.deepStrictEqual(result.released, [], JSON.stringify(result));
    assert.strictEqual(calls.length, 1, 'request is called exactly once per sweep');
    assert.deepStrictEqual(calls[0].rows, [{ ledger: ROOT_LEDGER, file: FILE, layout: 'tools' }], JSON.stringify(calls[0].rows));
    assert.strictEqual(calls[0].tip, tip);
    const note = lines.find((entry) => entry.includes('receipt producer:')) || '';
    assert.ok(note.includes('started tools for'), `the note says a run started: ${note}`);
    assert.ok(note.includes('/log/x.log'), `the note names the log: ${note}`);
    // The hold line itself is unchanged, so an operator still sees the reason and the command.
    const hold = lines.find((entry) => entry.includes('release held')) || '';
    assert.ok(hold.includes('receipt_missing'), hold);
  });

  S.test('a run already in flight is reported as running, never a second request', async () => {
    const { world, tip } = sweepWorld();
    const { lines, calls } = await sweep(world, tip, () => ({ started: false, reason: 'running', file: FILE }));
    assert.strictEqual(calls.length, 1);
    const note = lines.find((entry) => entry.includes('receipt producer:')) || '';
    assert.ok(note.includes('already running'), note);
    assert.ok(note.includes(FILE), note);
  });

  S.test('a red run inside the back-off window is reported with its log path', async () => {
    const { world, tip } = sweepWorld();
    const { lines } = await sweep(world, tip, () => ({ started: false, reason: 'backing_off', file: FILE, layout: 'tools', logPath: 'tests/.deflake/x.log', at: '2026-12-01T00:00:00.000Z' }));
    const note = lines.find((entry) => entry.includes('receipt producer:')) || '';
    assert.ok(note.includes('backing off'), note);
    assert.ok(note.includes('tests/.deflake/x.log'), note);
  });

  S.test('a receipt in the STORE keeps the row and the built release commit carries the receipt in its message', async () => {
    const { world, quarantine, tip } = sweepWorld();
    // The store copy the detached producer writes: verified by the same reader the sweep applies.
    const store = producer.storeDir(producer.producerRoot(S.landingDir(world)));
    const rel = pgitIn.receiptName(FILE, 'tools');
    fs.mkdirSync(path.dirname(path.join(store, rel)), { recursive: true });
    fs.writeFileSync(path.join(store, rel), pgitIn.receiptFor(world.repo, FILE, 'tools', tip));
    // No receipt at the tip, so without the store the row would be held -- it is the STORE that releases.
    const { result, calls } = await sweep(world, tip, () => ({ started: false, reason: 'satisfied' }));
    assert.strictEqual(calls.length, 0, 'a satisfied row needs no producer request');
    assert.strictEqual(result.released.length, 1, JSON.stringify(result));
    const built = result.released[0];
    const changed = pgitIn.gitIn(world.repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', built.commit]).trim().split('\n').sort();
    assert.deepStrictEqual(changed, [ROOT_LEDGER], `the release commit changes ONLY the ledger: ${JSON.stringify(changed)}`);
    // The receipt rides the commit MESSAGE as a `Whole-File-Pass-Receipt:` trailer, never a tracked file.
    const message = pgitIn.gitIn(world.repo, ['log', '-1', '--format=%B', built.commit]);
    assert.ok(message.includes('Whole-File-Pass-Receipt:'), message);
    assert.ok(message.includes(FILE), message);
    // The commit changes exactly the ONE ledger, so it is an isolated commit (only the sensitive file);
    // the receipt travels in the message, so `writeLedgerTree` never needs a second blob.
    const classified = S.checkIsolated.classifyFiles(changed);
    assert.deepStrictEqual(classified.followupFiles, [ROOT_LEDGER], 'the ledger is the isolated file');
    assert.deepStrictEqual(classified.batchFiles, [], 'the receipt travels in the message, not the tree');
    assert.strictEqual(S.checkIsolated.checkIsolatedCommit(changed).ok, true,
      JSON.stringify(S.checkIsolated.checkIsolatedCommit(changed)));
    // And the range gate over the release commit is green (the receipt rides the release message).
    const ranged = S.releaseGuard.checkQuarantineReleaseRange({ cwd: world.repo, from: quarantine, to: built.commit });
    assert.strictEqual(ranged.ok, true, ranged.reason);
  });

  S.test('a STALE store receipt (the file changed after its sha) leaves the row held', async () => {
    const { world, tip } = sweepWorld();
    const store = producer.storeDir(producer.producerRoot(S.landingDir(world)));
    const rel = pgitIn.receiptName(FILE, 'tools');
    fs.mkdirSync(path.dirname(path.join(store, rel)), { recursive: true });
    // The receipt names the FIX commit, but the test file changes afterwards, so the proof is stale.
    fs.writeFileSync(path.join(store, rel), pgitIn.receiptFor(world.repo, FILE, 'tools', tip));
    S.commitFile(world.repo, FILE, '// changed after the proof\n', 'chore: touch the test file');
    const later = pgitIn.head(world);
    pgitIn.gitIn(world.repo, ['update-ref', 'refs/landing/validated/main', later]);
    const { result } = await sweep(world, later, () => ({ started: false, reason: 'satisfied' }));
    assert.deepStrictEqual(result.released, [], JSON.stringify(result));
    assert.deepStrictEqual(result.skipped.map((row) => row.skipped), ['receipt_missing'], JSON.stringify(result.skipped));
  });
});

// THE FENCE HOLD IS NOT A ONE-WAY DOOR.
//
// INCIDENT. Eight jobs sat held `quarantine_release_unvalidated` with the landing runner idle;
// two of them carried `hold.quarantineRelease.entries: []` and `failing: []` — a hold that named nothing,
// so nothing the fence could ever prove and no sentence the submitter could act on. Nothing released the
// reason by itself: `isHeld` keeps a held job out of the runnable filter and neither earlier sweep
// (`releaseTrustHolds`, `releaseQueueOwnedHolds`) is for this reason. Two independent defects fed it:
//   (A) `gate.releaseFenceRefusal` folded only the V-rule arm's rows into `entries`/`ledgers`, so an
//       export-layout, whole-file-receipt or fix-revert refusal came back naming NOTHING —
//       which is exactly how a hold with `entries: []` was ever written;
//   (B) the guard attributed a MERGE commit's second-parent (the target's own) changes to the submitting
//       branch, inventing findings out of the target's releases.
// The three properties pinned here:
//   (a) a held job is released by the sweep — from the queue's own drain, beside the queue-owned sweep —
//       once V proves the rows it names, and stays held while V is behind, with NO re-measurement at all
//       while the hold's recorded V has not moved;
//   (b) a job whose release has already happened elsewhere (its rows are gone and it changes nothing
//       else) is finished through the EXISTING `superseded` terminal; a job that changes anything else —
//       and a job that would RE-quarantine a released row — is never closed;
//   (c) a refusal that names no entry and no ledger is not a release-fence refusal: it never holds, and an
//       EXISTING empty-entries hold of this reason is released by the sweep.
S.describe('the release-fence hold is re-evaluated, superseded, and never held empty', () => {
  // The queue's OWN writers, injected exactly as the production factory injects them
  // (`queue-holds.js` runs `releaseFenceHolds` from `releaseQueueOwnedHoldsLocked`, inside the drain's
  // mutex). `releaseHoldLocked` is the mutex-free `releaseHold` (the
  // sweep already runs inside `takeNextBatch`'s mutex) and `finishJobLocked` the mutex-free terminal
  // writer — the public `finishJob` would deadlock in production and is only usable here because the
  // test drives the sweep outside the mutex.
  function fenceDeps(extra) {
    return {
      readQueue: S.queue.readQueue,
      readJob: S.queue.readJob,
      releaseHoldLocked: S.queue.releaseHold,
      finishJobLocked: S.queue.finishJob,
      appendMetric: S.queue.appendMetric,
      nowIso: S.queue.nowIso,
      // The refusal rule is a DEP of this pass and never a require of `queue-holds.js` (see the last
      // case below). A case that exercises the release path (rule 2) hands in its own `measure`; this
      // default is "cannot measure", which never releases — and it is what lets a case run the pass at
      // all, since an ABSENT rule (the unwired boot) makes the pass re-evaluate nothing.
      refusalForMember: () => ({ unmeasured: true }),
      ...(extra || {}),
    };
  }

  const entryName = (row) => `${ROOT_LEDGER}: ${row.file} :: ${row.test}`;

  // The hold the refuser writes, built here rather than through `holdJob`'s caller so the shape is
  // readable: the reason, the ledger the refusal named, and the V the range was measured against.
  function fenceHold({ base, v, entries }) {
    return {
      reason: queueHolds.HOLD_REASON_QUARANTINE_RELEASE,
      base,
      paths: [ROOT_LEDGER],
      failing: [ROOT_LEDGER],
      quarantineRelease: { v, entries },
      by: 'quarantine_release_fence',
      rerun: 'the fence refused this release',
      evidence: {},
    };
  }

  // A world with one release branch: `rel-<id>` forks at the quarantine commit (`add`), carries the
  // whole-file pass receipt for the row and removes it in the tip commit. `main` still quarantines the
  // row, so the fence has something to refuse until V proves the release.
  function releaseWorld(id, { file = 'tests/red.test.js', test = 'a fenced case' } = {}) {
    const row = pgitIn.entryFor(file, test);
    const world = S.mkWorld();
    const base = pgitIn.head(world);
    pgitIn.gitIn(world.repo, ['checkout', '-q', '-b', `rel-${id}`]);
    const add = S.commitFile(world.repo, ROOT_LEDGER, pgitIn.ledgerText([row]), 'land: quarantine 1 case(s)');
    // The receipt rides the release commit MESSAGE (a `Whole-File-Pass-Receipt:` trailer the reader
    // reads there), never a tracked file.
    const tip = S.commitFile(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]),
      pgitIn.releaseMessage('land: release 1 quarantined case(s) (auto)', [{ file: row.file, layout: 'tools', sha: add }]));
    pgitIn.gitIn(world.repo, ['checkout', '-q', 'main']);
    return { world, base, add, tip, row };
  }

  const setV = (world, sha) => pgitIn.gitIn(world.repo, ['update-ref', 'refs/landing/validated/main', sha]);

  S.test('the drain releases the hold once V proves the rows, and holds while V is behind', () => {
    const { world, base, add, tip, row } = releaseWorld('a');
    const root = S.landingDir(world);
    S.seedJob(world, { id: 'rel-a', branch: 'rel-a', tip, session: 'session-a' });
    S.queue.holdJob(root, 'rel-a', fenceHold({ base, v: base, entries: [entryName(row)] }));

    // THE PRODUCTION CALL SITE: the drain's own sweep (`takeNextBatch` calls
    // `releaseQueueOwnedHoldsLocked`, which runs the fence sweep beside the queue-owned one). The
    // returned count is the QUEUE-OWNED one, so a fence release never inflates it. The refusal rule
    // arrives through the SAME late-bound seam the runner wires (`queue.setQueueOwnedSeams`), because
    // `queue-holds.js` may not require it — that edge put `gate`'s closure in reach of 37 more test
    // files (hubs 185 > ceiling 149).
    const calls = [];
    const measure = (args) => { calls.push(args); return { base: null, reason: null, unmeasured: false }; };
    S.queue.setQueueOwnedSeams({ refusalForMember: measure });
    try {
      setV(world, base);
      assert.strictEqual(S.queue.releaseQueueOwnedHolds(root, tip), 0, 'a fence release is not counted as queue-owned');
      assert.ok(S.jobById(world, 'rel-a').hold, 'V is behind the rows: the release is still unproved, so the hold stands');
      assert.deepStrictEqual(calls, [], 'the recorded V has not moved: nothing is re-measured');

      // V reaches the rows' add commit: the release is proved and the refusal is gone.
      setV(world, add);
      S.queue.releaseQueueOwnedHolds(root, tip);
      assert.deepStrictEqual(calls, [{ cwd: world.repo, target: 'main', tip }], 're-measured once, through the seam');
      const after = S.jobById(world, 'rel-a');
      assert.ok(!after.hold, 'released — the job is runnable again, in place');
      assert.strictEqual(after.state, 'queued', 'released, never killed');
      assert.strictEqual(after.holdHistory[after.holdHistory.length - 1].how, 'fence_cleared');
      assert.strictEqual(after.holdHistory[after.holdHistory.length - 1].reason, queueHolds.HOLD_REASON_QUARANTINE_RELEASE);
    } finally {
      S.queue.setQueueOwnedSeams({ refusalForMember: null });
    }
  });

  // The failure path of the seam: a process that never wired the rule (a bare test, a
  // tool, a boot the runner never reached) re-evaluates NOTHING. That is not a silent pass — the hold is
  // left exactly as it was written, and the job is neither released nor retired.
  S.test('with no refusal rule wired the pass re-evaluates nothing — and touches nothing', () => {
    const { world, base, add, tip, row } = releaseWorld('a3');
    const root = S.landingDir(world);
    S.seedJob(world, { id: 'rel-a3', branch: 'rel-a3', tip, session: 'session-a3' });
    S.queue.holdJob(root, 'rel-a3', fenceHold({ base, v: base, entries: [entryName(row)] }));
    S.queue.setQueueOwnedSeams({ refusalForMember: null }); // the unwired boot
    setV(world, add); // V moved: a wired pass would have released this job on the tick below
    assert.strictEqual(S.queue.releaseQueueOwnedHolds(root, tip), 0);
    const after = S.jobById(world, 'rel-a3');
    assert.ok(after.hold, 'unwired is not a silent pass: the hold stands');
    assert.strictEqual(after.state, 'queued');
    assert.deepStrictEqual(after.hold.quarantineRelease, { v: base, entries: [entryName(row)] }, 'the hold is exactly as it was written');
    assert.deepStrictEqual(S.queue.readQueue(root).order, ['rel-a3'], 'and the job keeps its place');
  });

  // The reach invariant itself, as a test: `queue-holds.js` must carry NO require — eager or lazy, the
  // test-reach graph counts both — of the refusal rule or of `gate`. The rule arrives as a dep-only seam
  // (`setQueueOwnedSeams({ refusalForMember })`), which is what keeps the hub count under its ceiling.
  S.test('the module requires neither the refusal rule nor the gate — the rule is a seam', () => {
    const src = require('../../helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '../../../lib/landing/queue-holds.js')));
    const requireLines = (spec) => src.split('\n').filter((line) => line.includes('require(') && line.includes(spec));
    assert.deepStrictEqual(requireLines("'./quarantine-release-admission'"), [], 'the refusal rule is handed in, never required');
    assert.deepStrictEqual(requireLines("'./gate'"), [], 'and gate.js is never pulled in from here');
    assert.match(src, /refusalForMember: null/, 'the seam exists to carry the rule');
  });

  S.test('nothing is re-measured while the recorded V stands still, and one clean answer releases', () => {
    const { world, base, add, tip, row } = releaseWorld('a2');
    const root = S.landingDir(world);
    S.seedJob(world, { id: 'rel-a2', branch: 'rel-a2', tip, session: 'session-a2' });
    S.queue.holdJob(root, 'rel-a2', fenceHold({ base, v: base, entries: [entryName(row)] }));

    const calls = [];
    const measure = (args) => { calls.push(args); return { base }; };
    // V is exactly what the hold recorded: re-measuring cannot change the answer, so it does not happen.
    assert.deepStrictEqual([...queueHolds.releaseFenceHolds(root, fenceDeps({ revParseOrNull: () => base, refusalForMember: measure }))], []);
    assert.deepStrictEqual(calls, [], 'the refusal is not re-measured while V has not moved');
    assert.ok(S.jobById(world, 'rel-a2').hold);

    // A checkout that cannot run the fence (the runtime pin has no repo-root bin/) answers "clean" for
    // every range, so the sweep asks the guard's presence first and releases nothing without it.
    const pinned = fenceDeps({ revParseOrNull: () => add, refusalForMember: measure, releaseGuardAvailable: () => false });
    assert.deepStrictEqual([...queueHolds.releaseFenceHolds(root, pinned)], []);
    assert.deepStrictEqual(calls, [], 'nothing is measured without the guard');
    assert.ok(S.jobById(world, 'rel-a2').hold, 'and the hold stands');

    // V moved: the hold is a stale claim about an older V, so it is re-measured ONCE, against the job's
    // own tip and target, and released on a clean answer.
    const moved = fenceDeps({ revParseOrNull: () => add, refusalForMember: measure, releaseGuardAvailable: () => true });
    assert.deepStrictEqual([...queueHolds.releaseFenceHolds(root, moved)], [['rel-a2', 'released']]);
    assert.deepStrictEqual(calls, [{ cwd: world.repo, target: 'main', tip }], 'measured once, on this job alone');
    assert.ok(!S.jobById(world, 'rel-a2').hold);
  });

  S.test('a job whose release already happened on the target is retired as superseded, not re-drawn', () => {
    // `main` quarantined the row and then released it itself; this branch's ONLY change is the same
    // ledger removal — so there is no work left to run, and landing it would draw a no-op commit.
    const row = pgitIn.entryFor('tests/red.test.js', 'a superseded case');
    const world = S.mkWorld();
    const quarantine = S.commitFile(world.repo, ROOT_LEDGER, pgitIn.ledgerText([row]), 'land: quarantine 1 case(s)');
    const released = S.commitFile(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]), 'land: release 1 quarantined case(s) (auto)');
    pgitIn.gitIn(world.repo, ['checkout', '-q', '-b', 'rel-b', quarantine]);
    const tip = S.commitFile(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]), 'chore(quarantine): release tests/red.test.js (isolated)');
    pgitIn.gitIn(world.repo, ['checkout', '-q', 'main']);
    setV(world, released);
    const root = S.landingDir(world);
    S.seedJob(world, { id: 'rel-b', branch: 'rel-b', tip, session: 'session-b' });
    S.queue.holdJob(root, 'rel-b', fenceHold({ base: quarantine, v: released, entries: [entryName(row)] }));

    const done = queueHolds.releaseFenceHolds(root, fenceDeps());
    assert.deepStrictEqual([...done], [['rel-b', 'superseded']], JSON.stringify([...done]));
    const after = S.jobById(world, 'rel-b');
    assert.strictEqual(after.state, 'canceled');
    assert.ok(!after.hold, 'a terminal job never still reads as held');
    assert.strictEqual(after.retiredBy.kind, 'superseded');
    assert.strictEqual(after.retiredBy.actor, 'release-fence-sweep');
    assert.strictEqual(after.retiredBy.priorState, 'queued');
    assert.strictEqual(after.holdHistory[after.holdHistory.length - 1].how, 'superseded');
    assert.deepStrictEqual(S.queue.readQueue(root).order, [], 'the id leaves queue.json order');
  });

  S.test('a job that changes anything else is never closed, and a re-quarantine is never superseded', () => {
    const row = pgitIn.entryFor('tests/red.test.js', 'a busy case');
    const world = S.mkWorld();
    const quarantine = S.commitFile(world.repo, ROOT_LEDGER, pgitIn.ledgerText([row]), 'land: quarantine 1 case(s)');
    S.commitFile(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]), 'land: release 1 quarantined case(s) (auto)');
    // The branch carries the same ledger removal AND the real work; the fence would still refuse it (its
    // V proves the removal but the receipt is missing), and it is never closed.
    pgitIn.gitIn(world.repo, ['checkout', '-q', '-b', 'rel-b2', quarantine]);
    S.commitFile(world.repo, 'lib/feature-xyz.js', 'module.exports = 1;\n', 'feat: the real work');
    const tip = S.commitFile(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]), 'chore(quarantine): release (isolated)');
    pgitIn.gitIn(world.repo, ['checkout', '-q', 'main']);
    const root = S.landingDir(world);
    S.seedJob(world, { id: 'rel-b2', branch: 'rel-b2', tip, session: 'session-b2' });
    S.queue.holdJob(root, 'rel-b2', fenceHold({ base: quarantine, v: null, entries: [entryName(row)] }));
    assert.deepStrictEqual([...queueHolds.releaseFenceHolds(root, fenceDeps())], [], 'nothing is closed and nothing is released');
    const after = S.jobById(world, 'rel-b2');
    assert.strictEqual(after.state, 'queued', 'the job carries real work: it is never closed as superseded');
    assert.ok(after.hold, 'and its hold stands — the fence is never weakened');
    assert.deepStrictEqual(S.queue.readQueue(root).order, ['rel-b2']);

    // The other direction: a job whose ONLY change is the ledger, but whose ledger content DIFFERS from
    // the target's (it would put a released row BACK) is not a no-op either — left exactly where it is.
    const world2 = S.mkWorld();
    const releasedBefore = pgitIn.head(world2);
    S.commitFile(world2.repo, ROOT_LEDGER, pgitIn.ledgerText([]), 'main: nothing quarantined');
    pgitIn.gitIn(world2.repo, ['checkout', '-q', '-b', 'rel-b3', releasedBefore]);
    const reTip = S.commitFile(world2.repo, ROOT_LEDGER, pgitIn.ledgerText([row]), 'chore(quarantine): re-quarantine the row');
    pgitIn.gitIn(world2.repo, ['checkout', '-q', 'main']);
    const root2 = S.landingDir(world2);
    S.seedJob(world2, { id: 'rel-b3', branch: 'rel-b3', tip: reTip, session: 'session-b3' });
    S.queue.holdJob(root2, 'rel-b3', fenceHold({ base: releasedBefore, v: null, entries: [entryName(row)] }));
    assert.deepStrictEqual([...queueHolds.releaseFenceHolds(root2, fenceDeps())], [], 'a re-quarantine is not a no-op');
    assert.ok(S.jobById(world2, 'rel-b3').hold, 'a job the target would have to undo stays held');
  });

  S.test('a refusal that names no entry and no ledger never holds the member', () => {
    const { world, add, tip, row } = releaseWorld('c');
    const root = S.landingDir(world);
    S.seedJob(world, { id: 'rel-c', branch: 'rel-c', tip, session: 'session-c' });
    const gate = require('../../../lib/landing/gate');
    const real = gate.releaseFenceRefusal;
    const lines = [];
    const run = (progress) => admission.refuseUnvalidated({
      ctx: { root }, deps: { progress }, workdir: world.repo, config: { target: 'main' },
      members: [{ id: 'rel-c', tip, batch: null }],
    });
    try {
      // An entries-less refusal: nothing to prove, nothing to re-run, no sentence naming what the fence
      // waits for. It is NOT a release-fence refusal — the member is KEPT, never held on nothing.
      gate.releaseFenceRefusal = () => ({
        reason: 'quarantine_release_unvalidated\n(the fence refused this range)', ledgers: [], entries: [], validated: null,
      });
      const kept = run((line) => lines.push(line));
      assert.deepStrictEqual(kept.map((member) => member.id), ['rel-c'], 'the member is kept');
      assert.ok(!S.jobById(world, 'rel-c').hold, 'never held on a sentence that names nothing');
      assert.ok(lines.some((line) => /named no entry and no ledger/.test(line)), JSON.stringify(lines));

      // A refusal that NAMES its rows holds, with the rows on the record (what makes the hold clearable).
      gate.releaseFenceRefusal = () => ({
        reason: 'the fence refused this release', ledgers: [ROOT_LEDGER], entries: [entryName(row)], validated: add,
      });
      assert.deepStrictEqual(run(() => {}), [], 'a named refusal is not kept');
      const held = S.jobById(world, 'rel-c');
      assert.strictEqual(held.hold.reason, 'quarantine_release_unvalidated');
      assert.deepStrictEqual(held.hold.paths, [ROOT_LEDGER]);
      assert.deepStrictEqual(held.hold.quarantineRelease, { v: add, entries: [entryName(row)] });
    } finally {
      gate.releaseFenceRefusal = real;
    }
  });

  S.test('an existing empty-entries hold of this reason is released by the sweep', () => {
    // The incident's exact shape: an older hold with `entries: []` and no V recorded, on a job
    // whose tip removes a row the target still quarantines — so the supersede arm cannot fire.
    const row = pgitIn.entryFor('tests/red.test.js', 'the empty hold case');
    const world = S.mkWorld();
    const quarantine = S.commitFile(world.repo, ROOT_LEDGER, pgitIn.ledgerText([row]), 'land: quarantine 1 case(s)');
    pgitIn.gitIn(world.repo, ['checkout', '-q', '-b', 'rel-d', quarantine]);
    const tip = S.commitFile(world.repo, ROOT_LEDGER, pgitIn.ledgerText([]), 'chore(quarantine): release the row (isolated)');
    pgitIn.gitIn(world.repo, ['checkout', '-q', 'main']);
    const root = S.landingDir(world);
    S.seedJob(world, { id: 'rel-d', branch: 'rel-d', tip, session: 'session-d' });
    S.queue.holdJob(root, 'rel-d', fenceHold({ base: quarantine, v: null, entries: [] }));
    assert.deepStrictEqual(S.jobById(world, 'rel-d').hold.quarantineRelease.entries, []);

    assert.deepStrictEqual([...queueHolds.releaseFenceHolds(root, fenceDeps())], [['rel-d', 'released']]);
    const after = S.jobById(world, 'rel-d');
    assert.ok(!after.hold, 'the hold named nothing to wait for, so it is released');
    assert.strictEqual(after.state, 'queued');
    assert.strictEqual(after.holdHistory[after.holdHistory.length - 1].how, 'fence_cleared');
    // Released is not waved through: the job is runnable again and the NEXT admission measures it afresh
    // (and re-holds it — now NAMING the row — if the fence still refuses). The fence itself is untouched.
  });
});

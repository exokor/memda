'use strict';

// Pre-push gate admission truth and the inconclusive verdict; exit-status
// convention unified at the hook boundary: tools/pre-commit-hook.sh must
// print an INCONCLUSIVE-specific "no test failed" message AND exit 3 when the gate's own
// exit status is 3 (host admission abort) -- one convention at the hook boundary,
// matching the fast branches and the program pre-check. A genuine gate
// failure keeps exit 1 and its existing FAIL-path text; success stays 0. NOTE:
// this is the HOOK's own status, driven directly here. `git commit` collapses ANY non-zero
// hook status to exit 1, so a test that went through `git commit` would have to assert 1.
//
// pre-commit-hook.sh materializes the STAGED INDEX via `git write-tree` +
// `git commit-tree` + `git worktree add`, and gates that snapshot through
// tools/test-broker-protocol.js's manifest check -- so its fixture is a REAL git
// repo with a full copy of tools/ (all files the manifest pins) plus the two
// external files the manifest also pins
// (packages/ctm/bin/run-test-suite.js, packages/agent/tests/run-hermetic.js),
// our own tools/test-gate.sh replaced by a stub, and the manifest regenerated
// with `--write-manifest` so its hashes match the fixture's own files before
// everything is committed.
//
// The pre-push hook, its controller and the shared pre-push hook fixture
// were deleted with the pre-push gate, so this file keeps only the pre-commit,
// nightly, real-planner, deps-truth and fixture-git contracts.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { binScript, binDirName, resolveBinDir, projectBinDirName } = require('../packages/shared/repo-root');
const { projectDirs, NAME_TO_PROJECT } = require('../tools/lib-repo-layout');
// The nightly scripts this fixture copies may name their core through a tree-local helper the export
// does not carry; the export's nightly cases skip (NO_NIGHTLY_RECEIPT). Loaded by computed path so
// this test keeps no static require of a file the export does not carry.
function carryCorePathHelperIfPresent(root) {
  const helper = path.join(REPO_ROOT, 'tooling', 'core-path', 'fixture.js');
  if (fs.existsSync(helper)) require(helper).carryCorePathHelper(root);
}
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
const REPO_BIN_DIR = binDirName(__dirname);
const test = require('node:test');
const { execFileSync, spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
// The CTM, agent, shared-storage and installer directories come from this tree's layout table,
// never spelled here: one expression names each project's directory in either layout. The ids that
// the export renames are reached through their package names instead of being written down.
const PROJECT_DIRS = projectDirs(REPO_ROOT);
const CTM_DIR = PROJECT_DIRS.ctm;
const AGENT_DIR = PROJECT_DIRS[NAME_TO_PROJECT.get('@memda/agent')];
const SHARED_DIR = PROJECT_DIRS['shared-storage'];
const INSTALLER_DIR = PROJECT_DIRS[NAME_TO_PROJECT.get('@memda/installer')];

// An A4 split entry writes its sections to a LINKER that sits OUTSIDE the bin directory, so a
// fixture that copies only that directory carries the entry but not the module it loads. Copy the
// linker to the same relative place, DERIVED from this tree's layout table (never spelled); a tree
// without the split has no such file and needs none.
function copySplitLinker(fixtureRoot) {
  const linker = path.join(REPO_ROOT, SHARED_DIR, 'module-link.js');
  if (!fs.existsSync(linker)) return;
  const target = path.join(fixtureRoot, SHARED_DIR, 'module-link.js');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(linker, target);
}
// tools/ is copied wholesale, so every module a copied bin script requires at LOAD time must be
// carried to the same relative place -- the rule copySplitLinker above already states for the
// linker. A change made tools/test-browser-release.js require the owner-only file mode and the
// private-root primitive
// from packages/shared/platform/secure-fs.js at module scope. tools/nightly-gate.sh runs that module through
// its own HELPER_FILES before it can write the receipt these nightly contracts grade
// (`node "$RECEIPT_HELPER" prepare --repo-root "$WT_DIR"`), so a fixture without the seam dies in
// receipt preparation with MODULE_NOT_FOUND, no last-run.json is ever written, and the two nightly
// cases below fail with ENOENT instead of reaching their assertions. The load-time closure is the
// seam plus the module it requires (packages/shared/platform/fs-path.js) and the rename primitive the copied
// tools/test-slot-delegation/parts/02-release-loan.js requires at LOAD time
// (packages/shared/platform/fs-replace.js, which itself reaches secure-fs.js); copy them, DERIVED from this
// tree's layout table (never spelled).
const PLATFORM_SEAM_FILES = ['platform/secure-fs.js', 'platform/fs-path.js', 'platform/fs-replace.js'];
function copyPlatformSeam(fixtureRoot) {
  for (const relative of PLATFORM_SEAM_FILES) {
    const source = path.join(REPO_ROOT, SHARED_DIR, relative);
    if (!fs.existsSync(source)) continue; // a tree without the seam carries no such file and needs none
    const target = path.join(fixtureRoot, SHARED_DIR, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  }
}
// The hook's real-life step runs the copied tools/real-life-lint.js, whose approvals module
// requires the shared hashing key through the workspace name (@memda/shared/real-life-approval-key)
// at LOAD time. npm ci links that name into node_modules; a fixture has no install, so without the
// module and the link the step dies with MODULE_NOT_FOUND and the hook exits 1 before any verdict
// these tests pin. Carry the module (its only other require is under the copied tools/), the
// platform seam the lint's term list loads, and link
// the workspace name to the fixture's own shared directory, DERIVED from the layout table.
function carryRealLifeApprovalKey(fixtureRoot) {
  const source = path.join(REPO_ROOT, SHARED_DIR, 'real-life-approval-key.js');
  if (!fs.existsSync(source)) return; // a tree without the real-life lint needs neither
  // tools/real-life-terms.js (loaded by the lint) also requires the platform seam at LOAD time.
  copyPlatformSeam(fixtureRoot);
  const target = path.join(fixtureRoot, SHARED_DIR, 'real-life-approval-key.js');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
  const scope = path.join(fixtureRoot, 'node_modules', '@memda');
  fs.mkdirSync(scope, { recursive: true });
  const link = path.join(scope, 'shared');
  if (!fs.existsSync(link)) fs.symlinkSync(path.relative(scope, path.join(fixtureRoot, SHARED_DIR)), link, 'dir');
}
// Fixture commits must never inherit machine/user Git configuration: a host-level
// core.hooksPath used to drive every fixture commit. GIT_* is stripped from the
// child environment and the mask is re-applied here; repository-local hooks stay
// active. Autonomous Git housekeeping is disabled so every writer finishes before
// fixture teardown.
function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_') || key.startsWith('CTM_TEST_BROKER_') || key === 'CTM_TEST_SLOT_RESERVATION' || key === 'CTM_TEST_PARENT_PROCESS_REGISTRY') delete env[key];
  }
  return { ...env, ...extra };
}
function git(root, args) {
  return execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], {
    cwd: root,
    encoding: 'utf8',
    env: cleanEnv({ GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull }),
  });
}
// tools/nightly-receipt.js is tools-only (routing rule removed-1), so it is an optional require:
// absent (memda-oss), the two nightly-evidence cases are skipped by their own `skip:` option.
const resolveNightlyPaths = (() => {
  try { return require('../tools/nightly-receipt').resolveNightlyPaths; } // export: optional (nightly-receipt is tools-only)
  catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; return null; }
})();
const NO_NIGHTLY_RECEIPT = 'tools/nightly-receipt.js is not in this tree (tools-only)';

const PRE_COMMIT_HOOK = binScript('pre-commit-hook.sh', __dirname, { root: REPO_ROOT });

// Summary: one INCONCLUSIVE phase, VERDICT: INCONCLUSIVE.
const INCONCLUSIVE_STUB = `#!/bin/bash
# MODE_COMMIT (test stub -- gate-hooks-inconclusive.test.js)
echo "[test-gate] >>> release-contracts"
echo "[test-gate] INCONCLUSIVE  release-contracts (no test failed: admission expired, infrastructure failed, or run budget exhausted, 5s wall, cpu-s ?, cores ?, idle@start ?, foreign-test-procs ?)"
echo ""
echo "[test-gate] --- summary ---"
echo "[test-gate] host: ? cores, idle@start ? -> idle@end ?, foreign-test-procs@start ?, load1@start ? -> ?"
echo "[test-gate] total: 5s"
echo "[test-gate] VERDICT: INCONCLUSIVE (release-contracts)"
exit 3
`;

// An infrastructure INCONCLUSIVE -- the runner prints one
// `[test-infra] INCONCLUSIVE ...` line naming the spawn error code and the missing root.
const INFRA_STUB = `#!/bin/bash
# MODE_COMMIT (test stub -- gate-hooks-inconclusive.test.js)
echo "[test-gate] >>> ctm-unit"
echo "[test-infra] INCONCLUSIVE ctm: infrastructure failure, no test verdict: spawnErrorCode=ENOENT rootExists=false path=/gone/root file=tests/a.test.js neverStarted=35"
echo "[test-gate] VERDICT: INCONCLUSIVE (ctm-unit)"
exit 3
`;

// A plain FAIL-shaped summary: rc 1, one failing phase, VERDICT: FAIL.
const FAIL_STUB = `#!/bin/bash
# MODE_COMMIT (test stub -- gate-hooks-inconclusive.test.js)
echo "[test-gate] >>> release-contracts"
echo "[test-gate] FAIL  release-contracts (exit 1, 5s wall, cpu-s ?, cores ?, idle@start ?, foreign-test-procs ?)"
echo ""
echo "[test-gate] --- summary ---"
echo "[test-gate] host: ? cores, idle@start ? -> idle@end ?, foreign-test-procs@start ?, load1@start ? -> ?"
echo "[test-gate] total: 5s"
echo "[test-gate] VERDICT: FAIL (release-contracts)"
exit 1
`;

// The SUCCESS shape -- rc 0, VERDICT: PASS. The third outcome of the one convention.
const PASS_STUB = `#!/bin/bash
# MODE_COMMIT (test stub -- gate-hooks-inconclusive.test.js)
echo "[test-gate] >>> release-contracts"
echo "[test-gate] PASS  release-contracts (5s wall, cpu-s ?, cores ?, idle@start ?, foreign-test-procs ?)"
echo ""
echo "[test-gate] --- summary ---"
echo "[test-gate] host: ? cores, idle@start ? -> idle@end ?, foreign-test-procs@start ?, load1@start ? -> ?"
echo "[test-gate] total: 5s"
echo "[test-gate] VERDICT: PASS"
exit 0
`;

// A stand-in for packages/ctm/bin/land.js, the file tools/pre-commit-hook.sh#resolve_record_proof_land
// looks for by name+grep before it will call record_gate_proof. `record-proof` writes a real proof
// file and prints its path, so the hook's success receipt ("[pre-commit] proof recorded: <path>") and
// the file itself are both observable.
//
// The fix: this stub is installed in EVERY fixture below -- the FAIL and INCONCLUSIVE
// ones too -- not only the success one. Without it `resolve_record_proof_land` prints
// "record-proof SKIPPED ... land.js not found" ONCE at hook startup (tools/pre-commit-hook.sh:779/782)
// and `record_gate_proof` early-returns on an empty PROOF_LAND (:821), so a fixture without the stub
// could never write a proof regardless of the hook's control flow: "no .fixture-proofs dir" would pass
// for a reason unrelated to the run's outcome and would survive moving record_gate_proof above the
// outcome check. With the stub present, land.js RESOLVES, so a missing proof genuinely means the run
// stopped before the record step -- the contract this pins.
const PROOF_LAND_STUB = `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] !== 'record-proof') process.exit(2);
const tree = args[args.indexOf('--tree') + 1];
const dir = path.join(process.cwd(), '.fixture-proofs');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, \`\${tree}.json\`);
fs.writeFileSync(file, \`\${JSON.stringify({ tree, verdict: 'PASS' })}\\n\`);
process.stdout.write(\`\${file}\\n\`);
`;

function installProofLandStub(root) {
  // The CTM package's `tools/` is package-INTERNAL -- the export moves the package directory, never
  // its subdirectories -- so it is spelled from parts and carries no layout literal of its own
  // (tools/layout-literal-lint.js's join-segment rule cannot see that this `tools/` is a package's). The
  // same spelling the export gate-hook layout test uses for the identical path.
  const landRel = ['bin', 'land.js'].join('/');
  const file = path.join(root, CTM_DIR, landRel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, PROOF_LAND_STUB);
}

// The success receipt, and the two "the record step ran but said no" lines, are all on STDOUT
// (tools/pre-commit-hook.sh:846/848 `echo`); only the startup resolve miss ("record-proof SKIPPED") is
// on STDERR (:779 `>&2`). Each negative below checks the stream its line actually goes to -- the
// earlier draft checked stdout for the stderr SKIPPED line, which was trivially true.
function assertNoGateProof(run, label) {
  assert.doesNotMatch(run.stdout, /\[pre-commit\] ok\b/, `a ${label} run never reaches the success tail`);
  assert.doesNotMatch(run.stdout, /\[pre-commit\] proof recorded:/, `a ${label} run writes no success receipt (stdout)`);
  assert.doesNotMatch(run.stdout, /\[pre-commit\] proof not recorded/, `a ${label} run reaches no record-proof result at all`);
  assert.doesNotMatch(run.stderr, /record-proof SKIPPED/, `the ${label} fixture resolved land.js, so its no-proof result is control flow, not a missing stub`);
  assert.equal(fs.existsSync(path.join(run.root, '.fixture-proofs')), false, `a ${label} run writes no proof file`);
}

// Capture BOTH streams plus the hook's own exit status for every outcome (runPreCommitHook
// above only keeps stderr on a failure, which is enough for its own contracts but not for a
// three-way comparison of stdout+stderr+status).
function capturePreCommitHook(root) {
  const result = spawnSync('bash', [path.join(root, REPO_BIN_DIR, 'pre-commit-hook.sh')], {
    cwd: root,
    encoding: 'utf8',
    env: cleanEnv({
      LAND_FIRST: '0',
      MEMDA_CORE_DIR: REPO_ROOT,
      XDG_CONFIG_HOME: path.join(root, '.fixture-config-home'),
    }),
  });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

// --- pre-commit-hook.sh: real git repo, staged-index materialization, broker
// protocol manifest must verify against the fixture's own files. ---

test('real planner dev-server repair ownership retains mixed production and direct spec reach',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'dev-server-policy-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const {DEV_SERVER_OWNER}=require('../tools/curated-browser-membership');const helper=DEV_SERVER_OWNER.input;
  const other='packages/ctm/tests/rendering/scenarios/other.spec.js';const production='packages/ctm/public/app.js';
  const files={
    [helper]:'module.exports={};\n',[production]:'module.exports={};\n',
    [other]:"require('../helpers/dev-server'); require('../../../public/app');\n",
    'tests/test-contracts.json':JSON.stringify({version:1,contracts:[{id:'served-shell',component:'browser',inputs:[production],tests:['packages/ctm/tests/rendering/scenarios/*.spec.js'],lane:'browser',command:'controlled'}]}),
    'tools/check-release-ready.js':'// trusted checker placeholder fixture\n','tools/nightly-gate.sh':'# fixture producer\n','tools/test-browser-release.js':'// fixture complete operator\n',
  };
  for(const file of DEV_SERVER_OWNER.tests)files[file]='// discovered explicit owner fixture\n';
  for(const [file,source] of Object.entries(files)){fs.mkdirSync(path.dirname(path.join(root,file)),{recursive:true});fs.writeFileSync(path.join(root,file),source);}
  git(root,['init','--quiet']);git(root,['config','user.email','fixture@example.invalid']);git(root,['config','user.name','fixture']);git(root,['add','.']);git(root,['commit','--quiet','-m','policy base']);
  const {buildPlan}=require('../tools/test-plan');
  fs.appendFileSync(path.join(root,helper),'// changed\n');
  let plan=buildPlan({root,base:'HEAD'});let row=plan.dispositions.find(d=>d.file===other);
  assert.equal(row.disposition,'deferred-full-release');assert.equal(row.obligation,'complete-non-soak-browser-release');
  assert.ok(DEV_SERVER_OWNER.tests.every(file=>plan.dispositions.find(d=>d.file===file).disposition==='run'));
  fs.appendFileSync(path.join(root,production),'// production changed\n');
  plan=buildPlan({root,base:'HEAD'});row=plan.dispositions.find(d=>d.file===other);assert.equal(row.disposition,'run');assert.ok(row.reasons.some(r=>r.manifest==='served-shell'));assert.ok(row.reasons.some(r=>r.via===helper));
  git(root,['checkout','--',production]);fs.appendFileSync(path.join(root,other),'// direct spec changed\n');assert.equal(buildPlan({root,base:'HEAD'}).dispositions.find(d=>d.file===other).disposition,'run');
  git(root,['checkout','--',other]);fs.unlinkSync(path.join(root,DEV_SERVER_OWNER.tests[0]));assert.throws(()=>buildPlan({root,base:'HEAD'}),/owner/);
  git(root,['checkout','--',DEV_SERVER_OWNER.tests[0]]);fs.unlinkSync(path.join(root,REPO_BIN_DIR, 'check-release-ready.js'));assert.throws(()=>buildPlan({root,base:'HEAD'}),/release/);
  git(root,['checkout','--','tools/check-release-ready.js']);fs.unlinkSync(path.join(root,REPO_BIN_DIR, 'nightly-gate.sh'));assert.throws(()=>buildPlan({root,base:'HEAD'}),/release/);
});

// --- Dependency truth is the first
// thing every gate checks, and it stops the gate. The fixture is a real copy of
// tools/ (so the REAL tools/test-gate.sh and tools/deps-doctor.js run) over a tree whose
// package.json declares a dependency its install lacks. ---

const MISSING_DEP = 'ctm-fixture-absent-dep';
function depsFixture(t, { declareMissing = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-deps-truth-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(resolveBinDir(__dirname, { root: REPO_ROOT }), path.join(root, REPO_BIN_DIR), { recursive: true });
  copySplitLinker(root);
  fs.mkdirSync(path.join(root, 'tests'));
  fs.copyFileSync(path.join(REPO_ROOT, 'tests', 'test-contracts.json'), path.join(root, 'tests', 'test-contracts.json'));
  fs.writeFileSync(path.join(root, '.gitignore'), '.worktrees/\n**/node_modules\ntests/.results/\n');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'fx', dependencies: declareMissing ? { [MISSING_DEP]: '^2.1.0' } : {} }));
  fs.mkdirSync(path.join(root, 'node_modules'));
  // The planner loads acorn from the CTM package's own node_modules; an unchanged tree never parses with it.
  fs.mkdirSync(path.join(root, CTM_DIR, 'node_modules', 'acorn'), { recursive: true });
  fs.writeFileSync(path.join(root, CTM_DIR, 'node_modules', 'acorn', 'index.js'), 'module.exports = { parse() { return { type: "Program", body: [] }; } };\n');
  git(root, ['init', '--quiet']); git(root, ['config', 'user.email', 'fixture@example.invalid']); git(root, ['config', 'user.name', 'fixture']);
  return root;
}
function runRealGate(root, args) {
  const started = Date.now();
  try {
    const out = execFileSync('bash', [path.join(root, REPO_BIN_DIR, 'test-gate.sh'), ...args], { cwd: root, encoding: 'utf8', env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    return { status: 0, output: out, ms: Date.now() - started };
  } catch (err) {
    return { status: err.status ?? 1, output: `${err.stdout || ''}${err.stderr || ''}`, ms: Date.now() - started };
  }
}

function assertGateVerdict(output, expected) {
  assert.ok(output.endsWith('\n'), 'the gate output ends with a complete line');
  const lines = output.slice(0, -1).split('\n');
  const verdict = `[test-gate] VERDICT: ${expected}`;
  assert.deepEqual(lines.filter(line => line.startsWith('[test-gate] VERDICT:')), [verdict]);
  const trailing = lines.slice(lines.indexOf(verdict) + 1);
  assert.ok(trailing.length <= 1, 'at most one scratch-sweep diagnostic follows the verdict');
  if (trailing.length) {
    assert.match(trailing[0], /^\[test-gate\] swept [1-9]\d* retained scratch dir\(s\) older than [1-9]\d*d under [^\r\n]+$/);
  }
}

test('a gate result has one exact verdict and only the optional scratch-sweep diagnostic after it', () => {
  const sweep = '[test-gate] swept 4 retained scratch dir(s) older than 2d under /tmp\n';
  for (const expected of ['PASS', 'FAIL (deps)']) {
    const verdict = `[test-gate] VERDICT: ${expected}\n`;
    assertGateVerdict(verdict, expected);
    assertGateVerdict(verdict + sweep, expected);
    for (const invalid of [verdict + verdict, verdict + '[test-gate] VERDICT: INCONCLUSIVE (deps)\n',
      verdict + 'unexpected output\n', verdict + sweep + sweep, verdict.slice(0, -1),
      verdict + sweep.replace('swept 4', 'swept 0')]) {
      assert.throws(() => assertGateVerdict(invalid, expected), assert.AssertionError);
    }
    assert.throws(() => assertGateVerdict('[test-gate] VERDICT: FAIL (other)\n', expected), assert.AssertionError);
  }
});

test('a real gate over an install lacking a declared dependency fails in the deps phase and starts nothing else', (t) => {
  const root = depsFixture(t);
  for (const args of [['--fast'], ['--full']]) {
    const result = runRealGate(root, args);
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /\[test-gate\] >>> deps\n/);
    assert.match(result.output, /\[test-gate\] FAIL {2}deps \(/);
    assert.match(result.output, /deps: \. FAIL missing ctm-fixture-absent-dep \(wanted \^2\.1\.0\); remedy: npm --prefix .+ install --no-save/);
    assertGateVerdict(result.output, 'FAIL (deps)');
    assert.doesNotMatch(result.output, /\[test-gate\] >>> (?!deps\n)/, 'no other phase starts');
    assert.doesNotMatch(result.output, /\[test-gate\] >>> doc-lint/);
    // The "wall time < 5 s" clause is retired here as a wall-clock VERDICT: it was a
    // load verdict, not a correctness verdict. A slow run can trip the budget with no phase
    // started. A budget can only ever re-report host load, the class the
    // clock-and-load-independent-tests work removes (a clause of the form "upper bound on a measured real
    // duration or rate ... load effect: false red"), so it is NOT replaced by a larger number --
    // that is the "widened blindly" failure mode the follow-ups warn against. What the clause actually
    // claims -- the gate STOPS in deps -- is proven by ORDER below and cannot be load-dependent; a
    // genuine hang is the runner's own file hang guard's business, not this test's.
    const phaseLines = result.output.split('\n').filter((line) => line.startsWith('[test-gate] >>> '));
    assert.deepEqual(phaseLines, ['[test-gate] >>> deps'], `deps is the first and only phase the run starts (took ${result.ms} ms)\n${result.output}`);
  }
});

test('on a healthy tree the gate prints PASS deps and proceeds to its own work', (t) => {
  const root = depsFixture(t, { declareMissing: false });
  git(root, ['add', '-A']); git(root, ['commit', '--quiet', '-m', 'base']);
  const result = runRealGate(root, ['--commit']);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /\[test-gate\] deps OK \(\d+ package dirs, \d+ ms\)/);
  assert.doesNotMatch(result.output, /PASS {2}deps|>>> deps/, 'a passing deps check is a preflight line, not a phase');
  assertGateVerdict(result.output, 'PASS');
});

function makePreCommitFixture(t, stubSource) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-pre-commit-hook-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(resolveBinDir(__dirname, { root: REPO_ROOT }), path.join(root, REPO_BIN_DIR), { recursive: true });
  // tools/pre-commit-hook.sh runs the privacy scan itself, and the copied
  // the export routing registry is the tools policy -- whose `privacy.canaries` name THIS repo's
  // private roots and their .privacy-canary markers. A fixture repo carries neither, so the engine
  // raises `PolicyError: canary ... is not in its root's .privacy-canary marker` (exit 2, "a check
  // could not run") before any hook verdict is reached. This fixture is about the hook's staged-index
  // materialization, not about canaries, so -- exactly as tests/privacy-hooks.test.js's makeRepo does
  // -- it declares none; every other check the hook asks for still runs for real.
  const copiedRouting = path.join(root, REPO_BIN_DIR, 'export', 'routing.json');
  if (fs.existsSync(copiedRouting)) {
    const routing = JSON.parse(fs.readFileSync(copiedRouting, 'utf8'));
    if (routing.privacy) routing.privacy.canaries = [];
    fs.writeFileSync(copiedRouting, `${JSON.stringify(routing, null, 2)}\n`);
  }
  // The hook's privacy step now runs a
  // session-id sub-check over the same staged index, and this fixture's wholesale tools/ copy brings
  // that check along with it -- so the hook runs it. The check resolves its core files through a
  // tree-local helper tools/ never carried, and a fixture without it crashes with MODULE_NOT_FOUND,
  // which the hook reports as an unmeasured check and refuses the commit over: the gate verdicts
  // these tests pin are never reached. Carry the helper into the fixture the way this file's nightly
  // fixture already does (a sibling fixture does the same for the same check), and let
  // runPreCommitHook's env name the core checkout it loads from.
  carryCorePathHelperIfPresent(root);
  carryRealLifeApprovalKey(root);
  fs.mkdirSync(path.join(root, CTM_DIR, 'bin'), { recursive: true });
  fs.copyFileSync(
    path.join(REPO_ROOT, CTM_DIR, 'bin', 'run-test-suite.js'),
    path.join(root, CTM_DIR, 'bin', 'run-test-suite.js'),
  );
  // run-test-suite.js requires ./run-first-file at LOAD time: this narrow tree copies the
  // runner alone, so its load-time sibling must ride along or any run dies with MODULE_NOT_FOUND.
  const ctmBin = projectBinDirName(path.join(REPO_ROOT, CTM_DIR));
  fs.copyFileSync(
    path.join(REPO_ROOT, CTM_DIR, ctmBin, 'run-first-file.js'),
    path.join(root, CTM_DIR, ctmBin, 'run-first-file.js'),
  );
  fs.mkdirSync(path.join(root, AGENT_DIR, 'tests'), { recursive: true });
  fs.copyFileSync(
    path.join(REPO_ROOT, AGENT_DIR, 'tests', 'run-hermetic.js'),
    path.join(root, AGENT_DIR, 'tests', 'run-hermetic.js'),
  );

  // Our own edited pre-commit-hook.sh is already the one copied in via tools/ above.
  fs.writeFileSync(path.join(root, REPO_BIN_DIR, 'test-gate.sh'), stubSource);
  fs.chmodSync(path.join(root, REPO_BIN_DIR, 'test-gate.sh'), 0o755);

  git(root, ['init', '--quiet']);
  git(root, ['config', 'user.email', 'gate-hooks-test@example.invalid']);
  git(root, ['config', 'user.name', 'gate-hooks-test']);

  // Company gate on staged files: the hook's privacy step now runs
  // `company-gate --staged` in tools mode, and this fixture's wholesale tools/ copy brings
  // the export routing registry along -- which IS the guard that enables that step. The gate's two
  // machine-local inputs live under $XDG_CONFIG_HOME/ctm-memda/company-gate/, and this fixture's
  // config home is private and empty, so a missing people file or session index is UNMEASURED
  // (exit 2) and the hook refuses the commit for a check that could not run -- which is the right
  // rule but not what these tests are about. The fixture therefore carries its own: an EMPTY people
  // file and a schema-valid, hash-free session index (the same shape tests/privacy-hooks.test.js
  // seeds). It is excluded from the fixture repo so it never joins the staged set these tests pin.
  const fixtureConfigHome = path.join(root, '.fixture-config-home');
  fs.mkdirSync(path.join(fixtureConfigHome, 'ctm-memda', 'company-gate'), { recursive: true });
  fs.writeFileSync(path.join(fixtureConfigHome, 'ctm-memda', 'company-gate', 'people.txt'), '');
  fs.writeFileSync(
    path.join(fixtureConfigHome, 'ctm-memda', 'company-gate', 'session-index.json'),
    `${JSON.stringify({ schema: 'private-session-index/1', prefixLength: 8, hashes: [], fullHashes: [] })}\n`,
  );
  fs.writeFileSync(path.join(root, '.git', 'info', 'exclude'), '.fixture-config-home/\n');

  // Regenerate the broker protocol manifest against THIS fixture's own files
  // (including our stub test-gate.sh) before anything is committed -- the
  // pre-commit hook's VERIFIER checks the staged snapshot's manifest against
  // its own tools/ contents by sha256, so a stale (real-repo) manifest would
  // fail CLIENT_PROTOCOL_OLD regardless of what this test is trying to prove.
  execFileSync(process.execPath, [path.join(root, REPO_BIN_DIR, 'test-broker-protocol.js'), '--write-manifest'], {
    cwd: root,
    env: cleanEnv(),
  });

  git(root, ['add', '-A']);
  git(root, ['commit', '--quiet', '-m', 'gate-hooks-inconclusive fixture root']);
  return root;
}

function runPreCommitHook(root) {
  try {
    // Drive the HOOK DIRECTLY, exactly as this fixture does -- never through `git commit`.
    // When a pre-commit hook exits non-zero, `git commit` exits 1 regardless of the hook's own
    // status, so `git commit` can only ever report 1 here; the INCONCLUSIVE case would be
    // indistinguishable from a genuine failure. The three-way convention (0/1/3) is a property of
    // tools/pre-commit-hook.sh's own exit status and is only observable by invoking it directly.
    // Under land-first the hook runs tools/fast-precommit.js by DEFAULT and
    // never reaches tools/test-gate.sh -- a fast PASS exits 0 with "[pre-commit] ok (fast mode)", and a fast
    // FAILURE reports its own fixed line, so neither mode can produce the gate-verdict text this fixture
    // asserts. These four contracts are about the GATE's verdict mapping (exit 3 -> INCONCLUSIVE, exit 1 ->
    // "test-gate failed above") and the snapshot's dependency materialization, which land-first reaches
    // only through its documented kill switch; pin it here the way the AC in tests/fast-precommit.test.js
    // overrides it, so the fixture keeps driving the path it names instead of the fast subset.
    // ... and one this fixture needs for a second reason: the hook's privacy step runs the
    // session-id sub-check, whose two machine-local inputs are named here -- MEMDA_CORE_DIR resolves the
    // core files its copied helper loads (this checkout's), and XDG_CONFIG_HOME points at a path with
    // no private session index, so the check reports "not run" instead of reading this machine's own
    // index. Both are the fixture's own business, not part of the hook contract under test.
    const out = execFileSync('bash', [path.join(root, REPO_BIN_DIR, 'pre-commit-hook.sh')], {
      cwd: root,
      encoding: 'utf8',
      env: cleanEnv({
        LAND_FIRST: '0',
        MEMDA_CORE_DIR: REPO_ROOT,
        XDG_CONFIG_HOME: path.join(root, '.fixture-config-home'),
      }),
    });
    return { status: 0, stdout: out, stderr: '' };
  } catch (err) {
    return { status: err.status ?? 1, stdout: err.stdout || '', stderr: err.stderr || '' };
  }
}

test('pre-commit snapshot resolves the installer dependency tree from its own package root', (t) => {
  const stub = `#!/bin/bash
# MODE_COMMIT MODE_STAGED_SNAPSHOT
node - "$0" <<'NODE'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(process.argv[2], '..', '..');
const installer = path.join(root, '${INSTALLER_DIR}');
assert.equal(require(path.join(installer, 'package.json')).dependencies['fixture-parser'], '1.0.0');
assert.equal(fs.lstatSync(path.join(installer, 'node_modules')).isSymbolicLink(), true);
assert.deepEqual(require(path.join(installer, 'node_modules/fixture-parser')), { marker: 'installer-own-dependency' });
assert.equal(require(path.join(root, 'tools/deps-doctor.js')).checkDeps(installer).ok, true);
console.log('[test-gate] VERDICT: PASS');
NODE
`;
  const root = makePreCommitFixture(t, stub);
  const installer = path.join(root, INSTALLER_DIR);
  const dependency = path.join(installer, 'node_modules', 'fixture-parser');
  fs.mkdirSync(dependency, { recursive: true });
  fs.writeFileSync(path.join(root, '.gitignore'), '**/node_modules\n.worktrees/\n');
  fs.writeFileSync(path.join(installer, 'package.json'), JSON.stringify({
    name: 'fixture-installer', dependencies: { 'fixture-parser': '1.0.0' },
  }));
  fs.writeFileSync(path.join(dependency, 'index.js'), "module.exports = { marker: 'installer-own-dependency' };\n");
  fs.writeFileSync(path.join(dependency, 'package.json'), JSON.stringify({
    name: 'fixture-parser', version: '1.0.0', main: 'index.js',
  }));
  git(root, ['add', '.gitignore', `${INSTALLER_DIR}/package.json`]);
  const result = runPreCommitHook(root);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /\[test-gate\] VERDICT: PASS/);
  assert.equal(fs.lstatSync(path.join(installer, 'node_modules')).isDirectory(), true,
    'snapshot cleanup preserves the source dependency tree');
});

test('gate exit 3 -> "blocked: INCONCLUSIVE" / "no test failed", hook exit 3', (t) => {
  const root = makePreCommitFixture(t, INCONCLUSIVE_STUB);
  installProofLandStub(root);
  const result = runPreCommitHook(root);
  assert.equal(result.status, 3, `the hook propagates the gate's INCONCLUSIVE verdict: stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.match(result.stderr, /blocked: INCONCLUSIVE/);
  assert.match(result.stderr, /no test failed/);
  // No success tail and no gate-proof receipt after an INCONCLUSIVE run. The stub above is
  // installed so this is the hook stopping before the record step, not an unresolvable land.js.
  assertNoGateProof({ root, ...result }, 'INCONCLUSIVE');
});

test('an infra INCONCLUSIVE names spawnErrorCode and the missing path on stderr', (t) => {
  const root = makePreCommitFixture(t, INFRA_STUB);
  installProofLandStub(root);
  const result = runPreCommitHook(root);
  assert.equal(result.status, 3, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.match(result.stderr, /blocked: INCONCLUSIVE/);
  assert.match(result.stderr, /spawnErrorCode=ENOENT rootExists=false path=\/gone\/root/);
  assertNoGateProof({ root, ...result }, 'INCONCLUSIVE');
});

test('gate exit 1 keeps the existing "test-gate failed above" text unchanged', (t) => {
  const root = makePreCommitFixture(t, FAIL_STUB);
  installProofLandStub(root);
  const result = runPreCommitHook(root);
  assert.equal(result.status, 1, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  assert.match(result.stderr, /blocked: test-gate failed above/);
  assert.doesNotMatch(result.stderr, /INCONCLUSIVE/);
  // A genuine failure keeps exit 1 (never collapsed into 3), writes no success receipt, and
  // never reaches the proof step -- with the stub installed, so the record step was reachable.
  assertNoGateProof({ root, ...result }, 'FAIL');
});

// ONE convention at the hook boundary. All three
// outcomes are exercised DIRECTLY (never through `git commit`, which collapses any non-zero hook
// status to 1): success -> 0, genuine failure -> 1, INCONCLUSIVE -> 3 -- and the success receipt
// (the gate proof) is written ONLY after a success. The three stderr lines printed as diagnostics
// below are the verbatim hook output this contract is graded on.
test('the hook speaks one convention -- PASS 0 / FAIL 1 / INCONCLUSIVE 3 -- with a receipt only on success', (t) => {
  // The SAME proof-land stub goes into all three fixtures, so "no proof after
  // FAIL/INCONCLUSIVE" tests the hook's control flow, not a fixture that could never write one.
  const mkRun = (stub) => {
    const root = makePreCommitFixture(t, stub);
    installProofLandStub(root);
    return { root, ...capturePreCommitHook(root) };
  };
  const runs = {
    PASS: mkRun(PASS_STUB),
    FAIL: mkRun(FAIL_STUB),
    INCONCLUSIVE: mkRun(INCONCLUSIVE_STUB),
  };

  // The three exit statuses of the one convention.
  assert.equal(runs.PASS.status, 0, `success is 0: ${runs.PASS.stdout}`);
  assert.equal(runs.FAIL.status, 1, `a genuine failure is 1: ${runs.FAIL.stdout}`);
  assert.equal(runs.INCONCLUSIVE.status, 3, `INCONCLUSIVE is 3: ${runs.INCONCLUSIVE.stdout}`);

  // Verbatim stderr lines, from THIS one test that exercises all three outcomes (not three separate
  // green runs). A clean success prints no refusal line, which is itself the expected stderr.
  t.diagnostic(`PASS (exit 0) stderr: ${runs.PASS.stderr.trim() || '(none -- a clean success prints no refusal)'}`);
  t.diagnostic(`FAIL (exit 1) stderr: ${runs.FAIL.stderr.trim()}`);
  t.diagnostic(`INCONCLUSIVE (exit 3) stderr: ${runs.INCONCLUSIVE.stderr.trim()}`);

  // Receipts: only the success run reaches the success tail AND records a gate proof, and the proof
  // FILE exists in the success fixture's own root.
  assert.match(runs.PASS.stdout, /\[pre-commit\] ok\b/, 'the success run reaches the success tail');
  assert.match(runs.PASS.stdout, /\[pre-commit\] proof recorded: .*\.fixture-proofs\/[0-9a-f]{40}\.json/, 'the success run records a gate proof');
  const proofRel = runs.PASS.stdout.match(/proof recorded: (\S*\.fixture-proofs\/[0-9a-f]{40}\.json)/)[1];
  assert.equal(fs.existsSync(proofRel), true, `the proof file the success run named exists: ${proofRel}`);
  assert.ok(proofRel.startsWith(path.join(runs.PASS.root, '.fixture-proofs')), 'the proof is written inside the success fixture');

  assertNoGateProof(runs.FAIL, 'FAIL');
  assertNoGateProof(runs.INCONCLUSIVE, 'INCONCLUSIVE');
});

// --- nightly-gate.sh: a real git repo with `main`, ROOT/bin resolved
// relative to $(dirname "$0")/.. so the script needs no hardcoded path; the
// dedicated worktree it creates checks out the committed stub test-gate.sh. ---

const NIGHTLY_GATE = binScript('nightly-gate.sh', __dirname, { root: REPO_ROOT });

function makeNightlyFixture(t, stubSource) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-nightly-gate-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(resolveBinDir(__dirname, { root: REPO_ROOT }), path.join(root, REPO_BIN_DIR), { recursive: true });
  // A COPIED tree that does not carry the runtime resolver: the fixture copies tools/ but not the
  // metadata the resolver reads (`<root>/package.json`'s `memdaRuntime` role plus
  // `<root>/shared/managed-runtime.js`), so tools/node-bin.sh cannot establish this root's role here.
  // nightly-gate.sh's own contract for exactly this shape is "a copied tree that does not carry the
  // resolver keeps whatever node it was started with, loudly" -- so drop the resolver from the
  // fixture and let the gate take that documented fallback instead of failing before it writes the
  // receipt this test grades.
  fs.rmSync(path.join(root, REPO_BIN_DIR, 'node-bin.sh'), { force: true });
  fs.rmSync(path.join(root, REPO_BIN_DIR, 'managed-node-bin.js'), { force: true });
  carryCorePathHelperIfPresent(root);
  copyPlatformSeam(root);
  // The nightly receipt owner loads tools/test-process-launcher.js, whose A4 split linker
  // (`../packages/shared/module-link`) sits OUTSIDE the copied tools/ directory; without it the
  // gate dies in receipt preparation with MODULE_NOT_FOUND and writes no last-run.json. Same rule
  // copySplitLinker already applies to the pre-commit fixture above.
  copySplitLinker(root);
  // Dependencies are intentionally untracked and symlinked by the producer.
  // Include an explicit rule rather than depending on the outer HOME's Git ignore configuration.
  fs.writeFileSync(path.join(root, '.gitignore'), '**/node_modules\n.worktrees/\nhome/\n');
  const project = path.join(root, CTM_DIR);
  const pkg = path.join(project, 'node_modules', 'playwright');
  fs.mkdirSync(path.join(project, 'tests', 'rendering'), { recursive: true });
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(project, 'tests', 'rendering', 'playwright.config.js'), 'module.exports = {};\n');
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'playwright', version: '1.0.0', bin: 'cli.js' }));
  fs.writeFileSync(path.join(pkg, 'cli.js'), '// controlled metadata\n');
  fs.mkdirSync(path.join(root, 'home'), { mode: 0o700 });
  git(root, ['init', '--quiet', '-b', 'main']);
  git(root, ['config', 'user.email', 'gate-hooks-test@example.invalid']);
  git(root, ['config', 'user.name', 'gate-hooks-test']);
  fs.mkdirSync(path.join(root, REPO_BIN_DIR), { recursive: true });
  fs.writeFileSync(path.join(root, REPO_BIN_DIR, 'test-gate.sh'), stubSource);
  fs.chmodSync(path.join(root, REPO_BIN_DIR, 'test-gate.sh'), 0o755);
  git(root, ['add', '-A']);
  git(root, ['commit', '--quiet', '-m', 'nightly-gate fixture root']);
  fs.copyFileSync(NIGHTLY_GATE, path.join(root, REPO_BIN_DIR, 'nightly-gate.sh'));
  fs.chmodSync(path.join(root, REPO_BIN_DIR, 'nightly-gate.sh'), 0o755);
  return root;
}

function runNightlyGate(root) {
  try {
    const out = execFileSync('bash', [path.join(root, REPO_BIN_DIR, 'nightly-gate.sh')], {
      cwd: root,
      encoding: 'utf8',
      env: cleanEnv({ HOME: path.join(root, 'home'), CTM_NIGHTLY_TIER: 'fast' }),
    });
    return { status: 0, stdout: out };
  } catch (err) {
    return { status: err.status ?? 1, stdout: `${err.stdout || ''}${err.stderr || ''}` };
  }
}

function readNightlyReceipt(root) {
  const paths = resolveNightlyPaths({ repoRoot: root, env: { HOME: path.join(root, 'home') } });
  const pointer = JSON.parse(fs.readFileSync(paths.lastRunPath, 'utf8'));
  const bytes = fs.readFileSync(path.join(paths.receiptsDir, pointer.receipt));
  assert.equal(require('node:crypto').createHash('sha256').update(bytes).digest('hex'), pointer.receiptSha256);
  return JSON.parse(bytes);
}

test('GATE_STATUS 3 writes external INCONCLUSIVE evidence and exits 1', { skip: !resolveNightlyPaths && NO_NIGHTLY_RECEIPT }, (t) => {
  const root = makeNightlyFixture(t, INCONCLUSIVE_STUB);
  const result = runNightlyGate(root);
  assert.equal(result.status, 1, result.stdout);
  const lastRun = readNightlyReceipt(root);
  assert.equal(lastRun.verdict, 'INCONCLUSIVE', JSON.stringify(lastRun));
});

test('GATE_STATUS 1 keeps external FAIL evidence and exits 1', { skip: !resolveNightlyPaths && NO_NIGHTLY_RECEIPT }, (t) => {
  const root = makeNightlyFixture(t, FAIL_STUB);
  const result = runNightlyGate(root);
  assert.equal(result.status, 1, result.stdout);
  const lastRun = readNightlyReceipt(root);
  assert.equal(lastRun.verdict, 'FAIL', JSON.stringify(lastRun));
});

// --- Fixture Git isolation.
//
// Pre-fix, the shared fixture helper's `git(root, args)` ran git with cleanEnv(), which
// strips GIT_* but left HOME (and therefore $HOME/.gitconfig + $XDG_CONFIG_HOME/git/config) in the
// child environment, so this host's system-level core.hooksPath drove every fixture commit and a
// fixture commit could hang inside the host's own hook chain, far outside the test's control.
//
// Deleted the shared fixture helper, so this file's own `git(root, args)` (above) now carries
// the mask; the two contracts below drive it inside a Node child whose HOME/XDG_CONFIG_HOME point at
// a throwaway dir plus a controlled hostile foreign hook chain:
//   1. host/machine config must never reach a fixture commit;
//   2. repository-local hooks must still run -- the repair can therefore never be a blanket
//      `-c core.hooksPath=/dev/null`.
// The fix masks the global files (GIT_CONFIG_NOSYSTEM / GIT_CONFIG_GLOBAL in the helper's git()),
// so these contracts go green only when repository-local hooks stay enabled.
// Only the child process environment is synthetic: the parent process.env and any real
// user/system Git configuration are never mutated. No pushes, no network.

const FIXTURE_GIT_CHILD = `
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
// Same isolation boundary as this file's own git(): GIT_* is stripped and the global/system
// config files are masked, while repository-local hooks stay active.
function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  return { ...env, ...extra };
}
function git(root, args) {
  return execFileSync('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], {
    cwd: root,
    encoding: 'utf8',
    env: cleanEnv({ GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull }),
  });
}
const root = process.argv[1];
const localMarker = process.env.FIXTURE_LOCAL_HOOK_MARKER || '';
const report = { committed: false, head: '', localHookPath: '', error: '' };
try {
  git(root, ['init', '--quiet']);
  git(root, ['config', 'user.email', 'fixture@example.invalid']);
  git(root, ['config', 'user.name', 'fixture']);
  if (localMarker) {
    report.localHookPath = path.join(root, '.git', 'hooks', 'pre-commit');
    // Fixed literal script; the marker arrives through the inherited child environment.
    fs.writeFileSync(report.localHookPath, '#!/bin/bash\\nprintf local > "$FIXTURE_LOCAL_HOOK_MARKER"\\nexit 0\\n');
    fs.chmodSync(report.localHookPath, 0o755);
  }
  fs.writeFileSync(path.join(root, 'fixture-file'), 'fixture content');
  git(root, ['add', '.']);
  git(root, ['commit', '--quiet', '-m', 'fixture commit']);
  report.committed = true;
  report.head = git(root, ['rev-parse', 'HEAD']).trim();
} catch (error) {
  report.error = String((error && (error.stderr || error.message)) || error);
}
process.stdout.write(JSON.stringify(report));
`;

// Throwaway HOME/XDG whose Git configuration points core.hooksPath at a controlled foreign hook
// chain: an executable pre-commit that writes a marker then exits 31. Everything lives under
// os.tmpdir()/mkdtempSync and is cleaned up through the test context.
function fixtureGitIsolationCase(t, { installLocalHook = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixture-git-isolation-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const foreignHooks = path.join(home, 'foreign-hooks');
  fs.mkdirSync(foreignHooks, { recursive: true });
  const foreignMarker = path.join(dir, 'foreign-hook-ran');
  // Fixed literal script again: the marker path travels in the child env, never interpolated
  // into shell text.
  const foreignHook = path.join(foreignHooks, 'pre-commit');
  fs.writeFileSync(foreignHook, '#!/bin/bash\nprintf foreign > "$FIXTURE_FOREIGN_HOOK_MARKER"\nexit 31\n');
  fs.chmodSync(foreignHook, 0o755);
  // JSON.stringify is the quoting for the gitconfig VALUE (a quoted gitconfig string), not shell.
  fs.writeFileSync(path.join(home, '.gitconfig'), `[core]\n\thooksPath = ${JSON.stringify(foreignHooks)}\n`);
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  const localMarker = path.join(dir, 'local-hook-ran');
  const env = cleanEnv({ HOME: home, XDG_CONFIG_HOME: home, FIXTURE_FOREIGN_HOOK_MARKER: foreignMarker });
  if (installLocalHook) env.FIXTURE_LOCAL_HOOK_MARKER = localMarker;
  const result = spawnSync(
    process.execPath,
    ['-e', FIXTURE_GIT_CHILD, repo],
    { cwd: repo, encoding: 'utf8', env },
  );
  return { dir, home, repo, foreignMarker, localMarker, result };
}

test('fixture Git ignores host config: a machine-level core.hooksPath never reaches a fixture commit', (t) => {
  const { foreignMarker, result } = fixtureGitIsolationCase(t);
  assert.equal(result.status, 0, `fixture git child did not run: ${result.stderr || result.stdout}`);
  const report = JSON.parse(result.stdout);
  assert.equal(
    fs.existsSync(foreignMarker), false,
    `the machine-level core.hooksPath hook ran during a fixture commit; foreign marker ${foreignMarker} exists (child report: ${result.stdout})`,
  );
  assert.equal(report.committed, true, `fixture commit must succeed under a hostile machine config: ${report.error}`);
  assert.match(report.head, /^[0-9a-f]{40}$/, 'the fixture repo must carry its own commit');
});

test('fixture Git honors repository hooks: a repository-local pre-commit still runs under hostile host config', (t) => {
  const { repo, foreignMarker, localMarker, result } = fixtureGitIsolationCase(t, { installLocalHook: true });
  assert.equal(result.status, 0, `fixture git child did not run: ${result.stderr || result.stdout}`);
  const report = JSON.parse(result.stdout);
  assert.equal(
    fs.existsSync(foreignMarker), false,
    `the machine-level core.hooksPath hook ran instead of the repository-local hook; foreign marker ${foreignMarker} exists (child report: ${result.stdout})`,
  );
  assert.equal(report.committed, true, `fixture commit must succeed under a hostile machine config: ${report.error}`);
  assert.equal(report.localHookPath, path.join(repo, '.git', 'hooks', 'pre-commit'));
  assert.equal(fs.existsSync(localMarker), true, 'the repository-local pre-commit hook must still run');
});

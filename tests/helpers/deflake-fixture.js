'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { copyBinClosure } = require('./bin-closure');
const { execFileSync } = require('node:child_process');
const { sanitizedGitEnv } = require('../../tools/git-test-env');
const { binDirName } = require('../../packages/shared/repo-root');
const { projectDirs, NAME_TO_PROJECT } = require('../../tools/lib-repo-layout');
const REPO_ROOT = path.resolve(__dirname, '../..');
// The repository's script directory as THIS tree spells it (`bin` here, `tools` in the OSS export):
// deflake.sh finds its helpers beside itself under `$ROOT/<that dir>`, so the fixture must lay its
// copies out under the same name -- a bare one-segment directory literal is a spelling the export cannot move.
const BIN_DIR = binDirName(__dirname);
// The two PROJECT directories, from THIS tree's own layout table (lib-repo-layout.js), for the same
// reason: the export moves a project to another directory name and depth under a brand rename, and a
// bare one-segment join argument (the fixture's own `path.join(root, <dir>)`) is a spelling the
// export transform cannot see. The fixture DIRECTORY, the deflake.sh FILE ARGUMENT, the .gitignore
// line, the borrowed node_modules link and every asserted `selectedFile`/campaign path therefore all
// come from these two values, so they always agree in either tree -- without asking which tree runs.
const CTM_DIR = projectDirs(REPO_ROOT).ctm;
// The agent project's ID is spelled tree-specifically too (`memda` here, `memda` in the export),
// so it is looked up through NAME_TO_PROJECT rather than written as a bare key.
const AGENT_DIR = projectDirs(REPO_ROOT)[NAME_TO_PROJECT.get('@memda/agent')];
// A runner the fixture writes runs from `<CTM_DIR>/bin/`; this is its walk to the repository's script
// dir (`../../tools` here, `../../../tools` in the export, where the project sits one level deeper). An
// embedded `require('../../<script dir>/x')` literal would be re-spelled by the export without the extra
// level, so runner sources build the specifier from this instead.
const RUNNER_TO_SCRIPTS = path.posix.relative(path.posix.join(CTM_DIR, 'bin'), BIN_DIR);
const DEFLAKE = path.join(REPO_ROOT, BIN_DIR, 'deflake.sh');

function sh(cmd, args, cwd, env) {
  return execFileSync(cmd, args, { cwd, env: { ...sanitizedGitEnv(), ...env }, encoding: 'utf8' });
}

function gitEnvFor(fixtureRoot) {
  return {
    GIT_CONFIG_NOSYSTEM: '1',
    CTM_TEST_BROKER_CONTEXT: undefined,
    CTM_TEST_BROKER_DIR: undefined,
    CTM_TEST_BROKER_PROTOCOL_VERSION: undefined,
    GIT_CONFIG_GLOBAL: '/dev/null',
    HOME: fixtureRoot,
  };
}

function makeDeflakeFixture(t, runnerSource) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-write-fixture-'));
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-owned-output-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const project = path.join(root, CTM_DIR);
  const scripts = path.join(root, BIN_DIR);
  const shimDir = path.join(tmpRoot, 'date-shim');
  const runner = path.join(project, 'bin', 'run-test-suite.js');
  const testFile = path.join(project, 'tests', 'sample.test.js');
  fs.mkdirSync(scripts, { recursive: true });
  fs.mkdirSync(path.dirname(runner), { recursive: true });
  fs.mkdirSync(path.dirname(testFile), { recursive: true });
  fs.copyFileSync(DEFLAKE, path.join(scripts, 'deflake.sh'));
  fs.copyFileSync(path.join(REPO_ROOT, BIN_DIR, 'deflake-log-sanitize.js'), path.join(scripts, 'deflake-log-sanitize.js'));
  fs.chmodSync(path.join(scripts, 'deflake.sh'), 0o755);
  fs.mkdirSync(shimDir);
  fs.writeFileSync(path.join(shimDir, 'date'), '#!/bin/bash\nif [ "$1" = "+%Y%m%d" ]; then echo 20991231; else /bin/date "$@"; fi\n');
  fs.chmodSync(path.join(shimDir, 'date'), 0o755);
 // The completed-history archive resolves an ABSOLUTE XDG_STATE_HOME first, so
 // it is presented through the same private one BEFORE anything imports or
 // every fixture hands its children their own private one BEFORE anything imports or
 // runs. Without it a campaign would fall back to os.homedir()/.local/state -- the
 // developer's real state root. It deliberately sits BESIDE the fixture checkout, never
 // inside it: an in-repo state root would be captured by the campaign's own source tree
 // and would then read as origin drift at the next check.
  const stateHomePath = path.join(tmpRoot, 'xdg-state');
  fs.mkdirSync(stateHomePath, { mode: 0o700 });
  fs.chmodSync(stateHomePath, 0o700);
 // Canonicalized, because the archive owner canonicalizes the resolved state BASE: on
 // macOS os.tmpdir() is /var/folders/... whose realpath is /private/var/folders/..., so an
 // uncanonicalized fixture value would make the expected campaign root disagree with the
 // identity the owner publishes. Same directory, same privacy, same placement -- only the
 // spelling is canonical, so `deflakeCampaignRoot` and the owner always agree.
  const stateHome = fs.realpathSync(stateHomePath);
  fs.writeFileSync(testFile, '// fixture\n');
  fs.writeFileSync(runner, runnerSource);
  installDeflakeSnapshotFixture(root);
  return {
    root,
    tmpRoot,
    stateHome,
    project,
    scripts,
    args: [path.join(scripts, 'deflake.sh'), path.join(CTM_DIR, 'tests', 'sample.test.js'), '1'],
    env: { ...sanitizedGitEnv(), ...gitEnvFor(root), TMPDIR: tmpRoot, XDG_STATE_HOME: stateHome, PATH: `${shimDir}:${process.env.PATH}` },
    stamp: '20991231',
  };
}

function installDeflakeSnapshotFixture(root) {
  const scripts = path.join(root, BIN_DIR);
 // Static helper ownership plus its actual launcher dependencies: copied bytes
 // stay within the campaign snapshot, rather than symlinking mutable source.
  fs.copyFileSync(path.join(REPO_ROOT, BIN_DIR, 'deflake-source-snapshot.js'), path.join(scripts, 'deflake-source-snapshot.js'));
 // The layout table deflake.sh resolves a file's project through (dependency-free: node:fs and
 // node:path only). Without it the script takes its no-table branch, which knows only the tools
 // directory names -- so a fixture written in the export's layout (packages/ctm/...) was refused
 // with "cannot determine project" on every case, while the tools fixture passed by coincidence.
  fs.copyFileSync(path.join(REPO_ROOT, BIN_DIR, 'lib-repo-layout.js'), path.join(scripts, 'lib-repo-layout.js'));
  fs.copyFileSync(path.join(REPO_ROOT, BIN_DIR, 'source-link-boundary.js'), path.join(scripts, 'source-link-boundary.js'));
 // The portable exclusive pin-claim session is a STATIC dependency of
 // tools/deflake-source-snapshot.js, so the frozen seal verb reports the same failure on every
 // host Git. It has no test-tier helper dependency of its own -- its one hang guard is a
 // fixed constant in the module -- so nothing further needs copying for it.
  fs.copyFileSync(path.join(REPO_ROOT, BIN_DIR, 'deflake-source-pin.js'), path.join(scripts, 'deflake-source-pin.js'));
 // `strict-node-attempt-evidence.js` is the strict verifier the frozen owner's
 // `verify-node-attempt` verb composes; it is a STATIC dependency of
 // tools/deflake-source-snapshot.js's copy closure (loaded at the verb, not at boot).
 // The completed-history owner is a STATIC dependency of the frozen source
 // owner's new capture/seal/cleanup verbs, so it belongs in the copied closure like any
 // other one, unconditionally now that the module exists. Nothing here is ever a dummy:
 // these are the production bytes.
  copyBinClosure(['git-test-env.js', 'test-process-launcher.js', 'test-process-supervision.js', 'test-process-registry.js', 'test-broker-context.js', 'quarantine-lib.js', 'test-fixture.js', 'test-slot-delegation.js', 'test-host-sample.js', 'test-resource-scheduler.js', 'test-result-schema.js', 'strict-node-attempt-evidence.js', 'task-verdict.js', 'lib-test-env.js', 'test-slot-broker.js', 'test-logical-slot-mutation.js', 'test-admission-queue.js', 'test-admission-policy.js', 'wait-for.js', 'deflake-campaign-history.js'], scripts, path.join(REPO_ROOT, BIN_DIR));
 // tools/test-slot-delegation/parts/02-release-loan.js requires ../../../shared/platform/fs-replace.js,
 // which escapes tools/ and so is skipped by the bin-rooted walk above; copy its closure from the
 // repository root to the same relative place beside the fixture's bin dir.
  copyBinClosure(['packages/shared/platform/fs-replace.js'], root, REPO_ROOT);
 // These borrowed installations are symlinks, so directory-only trailing-slash
 // rules do not keep them out of the fixture's tracked source tree.
  fs.writeFileSync(path.join(root, '.gitignore'), `.worktrees/\n/node_modules\n/${CTM_DIR}/node_modules\n`);
  if (fs.existsSync(path.join(REPO_ROOT, 'node_modules'))) fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(root, 'node_modules'));
  const projectModules = path.join(root, CTM_DIR, 'node_modules');
 // Only when the source tree has one: an npm-workspace tree (the export) hoists everything to the root
 // node_modules linked above, and a dangling link here fails the snapshot's stat (ENOENT).
  const sourceModules = path.join(REPO_ROOT, CTM_DIR, 'node_modules');
  if (!fs.existsSync(projectModules) && fs.existsSync(sourceModules)) fs.symlinkSync(sourceModules, projectModules);
  sh('git', ['init', '-q'], root, gitEnvFor(root));
  sh('git', ['config', 'user.email', 'fixture@example.com'], root, gitEnvFor(root));
  sh('git', ['config', 'user.name', 'Fixture'], root, gitEnvFor(root));
  sh('git', ['add', '-A'], root, gitEnvFor(root));
  sh('git', ['commit', '-qm', 'owned deflake fixture'], root, gitEnvFor(root));
}

function runDeflake(fixture, env = {}) {
  try {
    return {
      status: 0,
      out: execFileSync('bash', fixture.args, {
        cwd: fixture.root,
        env: { ...fixture.env, ...env },
        encoding: 'utf8',
      }),
    };
  } catch (error) {
    return { status: error.status ?? 1, out: `${error.stdout || ''}${error.stderr || ''}` };
  }
}

// One reusable, self-contained producer IIFE, concatenated by every fixture runner
// that must emit strict-pass evidence: the shared PASSING_DEFLAKE_RUNNER below, the
// lifecycle held callback and standalone passing runner, and the load STUB_RUNNER.
// There is exactly one receipt builder here, and it cannot collide with its host
// runner's variables -- everything it declares lives in its own function scope.
//
// It is an explicitly SYNTHETIC producer: a green receipt from it never proves that a
// real application test body ran. Every fact it records is nonetheless real: the
// frozen checkout's own `git rev-parse HEAD^{tree}`, the selected test file's real
// absolute path and bytes (through the production digestFiles), retained TAP bytes in
// a private owned directory under TMPDIR with their real SHA-256 and length, a private
// fixture root actually created (0700) and actually removed with an lstat ENOENT
// proof, and real ISO timestamps. Its cleanup/lease fields are facts about the
// synthetic fixture's OWN directory: no host broker record is read or written, and
// none of them claims native physical process closure.
const SYNTHETIC_DEFLAKE_RUNNER = `(() => {
  'use strict';
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const crypto = require('node:crypto');
  const { execFileSync } = require('node:child_process');
  const { createTestResult, writeTestResultAtomic } = require('${RUNNER_TO_SCRIPTS}/test-result-schema');
  const { computeTaskVerdict } = require('${RUNNER_TO_SCRIPTS}/task-verdict');
  const { digestFiles, hasCompleteTapSummary, parseTapRecords } = require('${RUNNER_TO_SCRIPTS}/test-process-launcher');

  const selectedFile = process.argv[2];
  const selected = path.resolve(selectedFile);
  const startedAt = new Date().toISOString();
 // The lane the runner executes in is the materialized snapshot project, so this is
 // the frozen checkout's own HEAD tree, exactly as the production producers resolve it.
  const tree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: process.cwd(), encoding: 'utf8' }).trim();
  if (!/^[a-f0-9]{40}$/.test(tree)) throw new Error('synthetic producer: cwd is not a frozen checkout with a HEAD tree');
  const selectedStat = fs.statSync(selected);
  const selectedRelative = path.relative(fs.realpathSync(process.cwd()), fs.realpathSync(selected));
  if (!selectedStat.isFile() || !selectedRelative || path.isAbsolute(selectedRelative)
    || selectedRelative === '..' || selectedRelative.startsWith('..' + path.sep)) {
    throw new Error('synthetic producer: selected test escapes its materialized project');
  }

 // The private fixture root this synthetic attempt owns: created 0700 under TMPDIR,
 // used, then REMOVED before the receipt is written, with the removal proven by lstat.
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-synthetic-fixture-'));
  fs.chmodSync(fixtureRoot, 0o700);
  const fixtureMode = fs.statSync(fixtureRoot).mode & 0o777;
  if (fixtureMode !== 0o700) throw new Error('synthetic producer: fixture root is not private');
  fs.writeFileSync(path.join(fixtureRoot, 'case.js'), '// synthetic fixture case\\n', { mode: 0o600 });
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
  let fixtureRemoved = false;
  try { fs.lstatSync(fixtureRoot); } catch (error) { fixtureRemoved = error.code === 'ENOENT'; }
  if (!fixtureRemoved) throw new Error('synthetic producer: fixture root was not removed');

  const finishedAt = new Date().toISOString();
  const durationMs = Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt));
  const tap = [
    'TAP version 13',
    '# Subtest: synthetic fixture case',
    'ok 1 - synthetic fixture case',
    '1..1',
    '# tests 1',
    '# suites 0',
    '# pass 1',
    '# fail 0',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
    '# duration_ms ' + durationMs,
    '',
  ].join('\\n');
  if (!hasCompleteTapSummary(tap)) throw new Error('synthetic producer: TAP summary is incomplete');

 // Retained raw output: real bytes in a private owned directory under TMPDIR, so the
 // receipt's outputPath/outputDigest/outputBytes can be re-verified after the run.
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deflake-synthetic-output-'));
  const outputPath = path.join(outputDir, 'attempt-1.tap');
  fs.writeFileSync(outputPath, tap, { mode: 0o600, flag: 'wx' });
  const outputBytes = fs.readFileSync(outputPath);
  const outputDigest = crypto.createHash('sha256').update(outputBytes).digest('hex');
  process.stdout.write(tap);

  const records = parseTapRecords(tap);
  if (!records.length || records.some((record) => !record.ok)) throw new Error('synthetic producer: TAP records are not healthy');

  const attempt = {
    attempt: 1,
    verdict: 'PASS',
    startedAt,
    finishedAt,
    durationMs,
    exitCode: 0,
    signal: null,
    timedOut: false,
    cancelled: false,
    terminalExitStall: false,
    postTestStall: false,
    exitHang: false,
    outputTruncated: false,
    terminalSummaryComplete: true,
    outputBytes: outputBytes.length,
    outputPath,
    outputDigest,
    stdout: tap,
    stderr: '',
    records,
    failed: [],
    quarantined: [],
    skips: [],
 // Synthetic fixture bookkeeping only: this fixture's own private directory, and a
 // lease that was never acquired. No host broker record is read or written here.
    cleanup: {
      ok: true,
      terminal: true,
      fixture: { ok: true, removed: fixtureRemoved, root: fixtureRoot, mode: fixtureMode },
      lease: { ok: true, leaseId: null },
    },
    resources: { leaseId: null, resources: [], ports: [], reservation: null, queueWaitMs: null },
  };
  const native = computeTaskVerdict({ mode: 'development', attempts: [attempt], quarantined: [], skips: [], expectedSkips: [] });
  if (native.verdict !== 'PASS' || native.exitCode !== 0) throw new Error('synthetic producer: the native first attempt is not a pass');
  const row = { file: selectedFile, verdict: native.verdict, exitCode: native.exitCode, reasons: native.reasons, attempts: [attempt], skips: [], quarantined: [] };
  const receipt = createTestResult({
    tree,
 // The real digest of the real selected file at its executed absolute path -- never
 // a hardcoded digest and never a cache identity (this run is --no-cache, so rows
 // stay digest-less).
    artifactDigest: digestFiles([selected]),
    lane: 'SYNTHETIC-deflake-fixture',
    phases: [{ id: selectedFile, startedAt, finishedAt, durationMs, verdict: row.verdict }],
    tests: [row],
    skips: [],
    flaky: [],
    quarantined: [],
    resources: {
 // Unknown metrics stay null, never zero: no owned process tree was sampled and no
 // broker lease was acquired by this synthetic fixture.
      usage: { rootPid: null, intervalMs: null, samples: 0, missingSamples: 0, peakRssBytes: null, peakProcesses: null, accounting: 'synthetic fixture: no owned process tree was sampled' },
      leases: [{ file: selectedFile, leaseId: null, resources: [], ports: [], reservation: null, queueWaitMs: null }],
      scheduler: null,
    },
    startedAt,
    finishedAt,
    verdict: 'PASS',
    planPath: null,
    cachedCount: 0,
  });
  writeTestResultAtomic(receipt, process.env.CTM_TEST_RESULT_PATH);
})();`;

// `fs` stays lexically declared here: existing callers append their own statements
// after this source and expect the runner's own fs binding to be in scope.
const PASSING_DEFLAKE_RUNNER = `
  const fs = require('node:fs');
  console.log('owned runner diagnostic');
  ${SYNTHETIC_DEFLAKE_RUNNER}
`;

// The ONE place tests spell the archive layout
// (`<XDG_STATE_HOME>/ctm-memda/deflake-campaigns/<runId>`).
function deflakeCampaignRoot(fixture, runId) {
  return path.join(fixture.stateHome, 'ctm-memda', 'deflake-campaigns', runId);
}

// The offline historical reader, required AFTER an existence assertion and never
// at module load, so a tests-only tree reports the ABSENT behavior instead of failing to
// boot. The specifier is a literal, so the impact planner still sees one static edge.
function requireCampaignHistory() {
  const owner = path.join(REPO_ROOT, BIN_DIR, 'deflake-campaign-history.js');
  if (!fs.existsSync(owner)) throw new Error('tools/deflake-campaign-history.js does not exist yet (offline historical reader)');
  return require('../../tools/deflake-campaign-history');
}

// Every file (never a directory) under a state root, relative to it. Used to
// state "this campaign published no archive" without asserting an eager-directory policy.
function listDeflakeArchiveLeaves(stateHome) {
  const leaves = [];
  const walk = (directory) => {
    let entries;
    try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const entry of entries) {
      const next = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(next); else leaves.push(path.relative(stateHome, next));
    }
  };
  walk(stateHome);
  return leaves.sort();
}

// The ONE producer that rewrites the shared producer's real receipt, in the fixture
//
// runner's own process, AFTER that receipt was published. Shared verbatim by the shell
// mutation loop and the lifecycle "failed/incomplete/interrupted campaigns publish no archive"
// case, so neither suite has to import the other (a test file that imported a test file would
// register its cases twice).
function makeMutatingRunner(mutation) {
  return `
    const fs = require('node:fs');
    const crypto = require('node:crypto');
    ${SYNTHETIC_DEFLAKE_RUNNER}
    const target = process.env.CTM_TEST_RESULT_PATH;
    const receipt = JSON.parse(fs.readFileSync(target, 'utf8'));
    (${mutation})(receipt, fs);
    fs.writeFileSync(target, JSON.stringify(receipt, null, 2));
  `;
}

module.exports = {
  sh, gitEnvFor, makeDeflakeFixture, installDeflakeSnapshotFixture, runDeflake, PASSING_DEFLAKE_RUNNER, SYNTHETIC_DEFLAKE_RUNNER, makeMutatingRunner,
  deflakeCampaignRoot, requireCampaignHistory, listDeflakeArchiveLeaves, BIN_DIR, CTM_DIR, AGENT_DIR, RUNNER_TO_SCRIPTS,
};

'use strict';
const S = require('../state');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');



function copySyntheticSupport(fixtureRoot) {
  for (const source of S.SYNTHETIC_SUPPORT_FILES) {
    const destination = path.join(fixtureRoot, source);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(path.join(S.REPO_ROOT, source), destination);
  }
  const source = path.join(S.REPO_ROOT, 'tests/helpers/gate-synthetic-producer-fixture.js');
  const destination = path.join(fixtureRoot, 'tests/helpers/gate-synthetic-producer-fixture.js');
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(source, destination);
}

function writeFixtureGitignore(fixtureRoot) {
  const target = path.join(fixtureRoot, '.gitignore');
  const existing = fs.existsSync(target) ? fs.readFileSync(target, 'utf8').split(/\r?\n/).filter(Boolean) : [];
  const common = [
    '/node_modules', '/**/node_modules',
    '/tests/.results/', '/**/tests/.results/',
    '/tests/.artifacts/', '/**/tests/.artifacts/',
    '/tests/.timings.json', '/**/tests/.timings.json',
    '/tests/.quarantine-streaks.json', '/**/tests/.quarantine-streaks.json',
    '/phases.local.sh', '/.git/gate-synthetic-scopes/',
  ];
  fs.writeFileSync(target, `${[...new Set([...existing, ...common])].join('\n')}\n`);
}

function runSummary(script, extraEnv = {}) {
  return S.execFileSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, ...extraEnv } });
}

// ---------------------------------------------------------------------------
// The DAG executor -- run_phase_group in
// tools/test-gate.sh. These drive the REAL gate (--fast, so planner selection is
// not needed: phase_selected() is a no-op pass whenever MODE_COMMIT=0) with
// --phases-file stubs replacing every phase's real command with a fast,
// deterministic one. No lock exists any more, so no lock-dir cleanup is
// needed between tests.
// ---------------------------------------------------------------------------

function makeDagFixture() {
  const fixtureRoot = fs.realpathSync(require('../../../tests/helpers/stable-temp-root').acquireStableTempRoot('ctm-test-gate-dag-fixture', { maxSlots: 256 }).root);
  fs.mkdirSync(path.join(fixtureRoot, S.REPO_BIN_DIR), { recursive: true });
  fs.copyFileSync(S.GATE, path.join(fixtureRoot, S.REPO_BIN_DIR, 'test-gate.sh'));
  fs.copyFileSync(path.join(S.REPO_ROOT, S.REPO_BIN_DIR, 'test-gate-progress.js'), path.join(fixtureRoot, S.REPO_BIN_DIR, 'test-gate-progress.js'));
  fs.copyFileSync(path.join(S.REPO_ROOT, S.REPO_BIN_DIR, 'signal-witness.pl'), path.join(fixtureRoot, S.REPO_BIN_DIR, 'signal-witness.pl'));
  fs.copyFileSync(S.LIB, path.join(fixtureRoot, S.REPO_BIN_DIR, 'lib-test-gate-summary.sh'));
  fs.copyFileSync(S.LIB_CLASSES, path.join(fixtureRoot, S.REPO_BIN_DIR, 'lib-test-gate-classes.sh'));
  // lib-test-gate-classes.sh asks tools/landing-derived-paths.js for the derived-file set.
  fs.copyFileSync(path.join(S.REPO_ROOT, S.REPO_BIN_DIR, 'landing-derived-paths.js'), path.join(fixtureRoot, S.REPO_BIN_DIR, 'landing-derived-paths.js'));
  // landing-derived-paths.js requires its own sibling snapshotIndex helper (`./lib-git-index-snapshot`);
  // the fixture only copied the entry, so the copy throws MODULE_NOT_FOUND in a layout where the two
  // files are not already siblings on disk outside this fixture (the export's own `tools/` directory).
  fs.copyFileSync(path.join(S.REPO_ROOT, S.REPO_BIN_DIR, 'lib-git-index-snapshot.js'), path.join(fixtureRoot, S.REPO_BIN_DIR, 'lib-git-index-snapshot.js'));
  fs.copyFileSync(S.TEST_PLAN, path.join(fixtureRoot, S.REPO_BIN_DIR, 'test-plan.js'));
  // main's v15 graph loads its logical-read sibling on its first call expression: the fixture carries both (as main's own copy did).
  // v19 carries BOTH cache modules too: tools/test-impact-graph-cache.js (the bounded sweep + namespace)
  // and tools/impact-cache-prune.js (the throttled CAP256 policy the cache helper delegates to), so a
  // copied-world cache write resolves its whole lazy dependency set.
  for (const source of [S.TEST_IMPACT_GRAPH, path.join(path.dirname(S.TEST_IMPACT_GRAPH), 'test-impact-graph-logical.js'), path.join(path.dirname(S.TEST_IMPACT_GRAPH), 'test-impact-graph-children.js'), path.join(path.dirname(S.TEST_IMPACT_GRAPH), 'test-impact-graph-cache.js'), path.join(path.dirname(S.TEST_IMPACT_GRAPH), 'test-impact-graph-exec.js'), path.join(path.dirname(S.TEST_IMPACT_GRAPH), 'impact-cache-prune.js'), path.join(path.dirname(S.TEST_IMPACT_GRAPH), 'test-impact-graph-core-path.js')]) fs.copyFileSync(source, path.join(fixtureRoot, S.REPO_BIN_DIR, path.basename(source)));
  fs.copyFileSync(path.join(S.REPO_ROOT, S.REPO_BIN_DIR, 'wait-for.js'), path.join(fixtureRoot, S.REPO_BIN_DIR, 'wait-for.js'));
  fs.copyFileSync(path.join(S.REPO_ROOT, S.REPO_BIN_DIR, 'test-broker-context.js'), path.join(fixtureRoot, S.REPO_BIN_DIR, 'test-broker-context.js'));
  fs.copyFileSync(path.join(S.REPO_ROOT, S.REPO_BIN_DIR, 'deps-doctor.js'), path.join(fixtureRoot, S.REPO_BIN_DIR, 'deps-doctor.js'));
  // The copied graph resolves its SPLIT-ENTRY runtime at LOAD time: tools/test-impact-graph.js requires
  // `<shared>/module-link`, reached through tools/test-plan.js (and the synthetic producer helper). A
  // world without it dies with MODULE_NOT_FOUND before any plan is built, so every stubbed phase turns
  // INCONCLUSIVE. The directory comes from the ONE layout table ('packages/shared' here, 'shared' in the
  // tools checkout), never from a literal; module-link.js itself needs only node builtins.
  const sharedDir = require('../../../tools/lib-repo-layout').projectDirs(S.REPO_ROOT)['shared-storage'];
  fs.mkdirSync(path.join(fixtureRoot, sharedDir), { recursive: true });
  fs.copyFileSync(path.join(S.REPO_ROOT, sharedDir, 'module-link.js'), path.join(fixtureRoot, sharedDir, 'module-link.js'));
  // tools/test-impact-graph.js is a SPLIT ENTRY (tools/split-section.js): its generated prologue does
  // `srv.$define('test-impact-graph/part-01', require('./test-impact-graph/part-01'))` at LOAD time, so the
  // fixture must carry the parts directory as well -- the flat sibling copies above stop at the entry. The
  // part's own `require` is `srv.$require` (rooted at the entry file), so only the directory needs copying.
  const impactPartsSrc = path.join(S.REPO_ROOT, S.REPO_BIN_DIR, 'test-impact-graph');
  const impactPartsDest = path.join(fixtureRoot, S.REPO_BIN_DIR, 'test-impact-graph');
  fs.mkdirSync(impactPartsDest, { recursive: true });
  for (const part of fs.readdirSync(impactPartsSrc)) fs.copyFileSync(path.join(impactPartsSrc, part), path.join(impactPartsDest, part));
  copySyntheticSupport(fixtureRoot);
  // Dependencies, through the layout table: the copied graph resolves its parser both from the CTM
  // workspace and from the install ROOT (`require.resolve('acorn', { paths: [...] })` walks up from
  // the CTM package), and the OSS export hoists a workspace's dependencies to the root, so both
  // directories are linked -- exactly as a normal install provides them. No package is fetched.
  fs.mkdirSync(path.join(fixtureRoot, S.CTM_DIR), { recursive: true });
  fs.symlinkSync(path.join(S.REPO_ROOT, S.CTM_DIR, 'node_modules'), path.join(fixtureRoot, S.CTM_DIR, 'node_modules'));
  fs.symlinkSync(path.join(S.REPO_ROOT, 'node_modules'), path.join(fixtureRoot, 'node_modules'));
  fs.chmodSync(path.join(fixtureRoot, S.REPO_BIN_DIR, 'test-gate.sh'), 0o755);
  writeFixtureGitignore(fixtureRoot);
  const gitEnv = S.gitEnvFor(fixtureRoot);
  S.sh('git', ['init', '-q', '-b', 'main'], fixtureRoot, gitEnv);
  S.sh('git', ['config', 'user.name', 'Synthetic Gate Fixture'], fixtureRoot, gitEnv);
  S.sh('git', ['config', 'user.email', 'synthetic-gate@example.test'], fixtureRoot, gitEnv);
  S.sh('git', ['config', 'commit.gpgsign', 'false'], fixtureRoot, gitEnv);
  S.sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  S.sh('git', ['commit', '-q', '-m', 'synthetic gate fixture baseline'], fixtureRoot, gitEnv);
  return fixtureRoot;
}

// A stub's own command text is sourced by the gate
// (`source "$PHASES_FILE"`, `tools/test-gate.sh`) into a plain assignment. A
// DOUBLE-quoted assignment expands shell metacharacters (`$$`, `$VAR`, `` ` ``)
// AT SOURCE TIME, in the GATE's own shell -- e.g. `PHASE_CMD_x="echo $$"`
// bakes the gate's own pid into the stored string, never the eventual
// member's. Single-quoting the value defers all expansion to when the value
// is later run via the member's own `bash -c "$cmd"`, which is what every
// stub that embeds `$$`, `$!`, or similar needs.
function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function writeDagPhasesFile(fixtureRoot, overrides) {
  const p = path.join(fixtureRoot, 'phases.local.sh');
  const { scopePaths } = S.writeSyntheticScopes(fixtureRoot);
  const lines = Object.entries(overrides).map(([k, v]) => {
    if (!S.isNodePhase(k)) return `PHASE_CMD_${k.replace(/-/g, '_')}=${shQuote(v)}`;
    const prefix = S.syntheticOverridePrefix({ repoRoot: fixtureRoot, phase: k, scopeFilePath: scopePaths[k] });
    return `PHASE_CMD_${k.replace(/-/g, '_')}=${shQuote(prefix + v)}`;
  });
  fs.writeFileSync(p, lines.join('\n') + '\n');
  return p;
}

// This only changes the disposable copy made by makeDagFixture. A failing
// phase_cmd models a malformed per-phase transport override: construction must
// be recorded as uncertain rather than appending an empty command for a parent
// group to dispatch.
function injectPhaseCommandConstructionFailure(fixtureRoot, phase) {
  const gatePath = path.join(fixtureRoot, S.REPO_BIN_DIR, 'test-gate.sh');
  const source = fs.readFileSync(gatePath, 'utf8');
  const signature = 'phase_cmd() {\n';
  assert.equal(source.split(signature).length - 1, 1, 'fixture gate has exactly one phase_cmd signature');
  const guard = `  if [ "$1" = ${shQuote(phase)} ]; then return 1; fi\n`;
  fs.writeFileSync(gatePath, source.replace(signature, `${signature}${guard}`));
}

function assertPhaseCommandConstructionWasNotDispatched(result, phase, marker) {
  assert.equal(result.status, 3, result.out);
  const escapedPhase = phase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  assert.match(
    result.out,
    new RegExp(`\\[test-gate\\] INCONCLUSIVE\\s+${escapedPhase}\\s+\\(test verdict UNKNOWN: (?=[^)]*not run)(?=[^)]*(?:command.*(?:construct|build)|(?:construct|build).*command))[^)]*\\)`),
    `expected an explicit construction UNKNOWN/not-run record for ${phase}:\n${result.out}`,
  );
  assert.doesNotMatch(result.out, new RegExp(`\\[test-gate\\] >>> ${escapedPhase}(?:\\s|$)`), result.out);
  assert.doesNotMatch(result.out, new RegExp(marker), result.out);
}

// A fixture gate is NEVER the nightly, so it must not inherit the nightly's
// render-ownership declaration. tools/nightly-gate.sh exports CTM_NIGHTLY_RENDER_OWNED=1
// into its whole environment -- the export-layout phase's own child test process
// included -- and tools/test-gate.sh's --full code path skips its Playwright
// `ctm-render-smoke` phase whenever the value is '1'. A fixture gate built from this
// process's own env therefore has to DROP an inherited value, or a case that asserts the
// smoke phase ran fails for an environment reason, never a code one. A caller that
// WANTS the owned path passes it explicitly; the caller's value wins over the drop.
const GATE_FIXTURE_ENV_DROPS = Object.freeze(['CTM_NIGHTLY_RENDER_OWNED']);

function gateFixtureEnv(env = {}) {
  const inherited = { ...process.env };
  for (const key of GATE_FIXTURE_ENV_DROPS) delete inherited[key];
  return { ...inherited, ...env };
}

function runDagGate(fixtureRoot, args, env = {}, maxBuffer = 1024 * 1024) {
  try {
    const out = S.execFileSync('bash', [path.join(fixtureRoot, S.REPO_BIN_DIR, 'test-gate.sh'), ...args], {
      cwd: fixtureRoot,
      encoding: 'utf8',
      env: gateFixtureEnv(env),
      maxBuffer,
    });
    return { status: 0, out };
  } catch (err) {
    return { status: err.status ?? 1, out: `${err.stdout || ''}${err.stderr || ''}` };
  }
}


function waitForPaths(paths, { watch = fs.watch, setTimeoutFn = setTimeout } = {}) {
  const isReady = () => paths.every((file) => fs.existsSync(file));
  if (isReady()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let finished = false;
    const finish = (error) => {
      if (finished) return;
      finished = true;
      watcher.close();
      if (error) reject(error); else resolve();
    };
    const watcher = watch(path.dirname(paths[0]), () => { if (isReady()) finish(); });
    // Close the check/watch race and tolerate dropped filesystem notifications.
    if (isReady()) finish();
    else S.waitFor(isReady, { label: 'gate readiness files', setTimeoutFn })
      .then(() => finish(), finish);
  });
}

function spawnDagGate(fixtureRoot, args, env = {}) {
  const child = S.spawn('bash', [path.join(fixtureRoot, S.REPO_BIN_DIR, 'test-gate.sh'), ...args], { cwd: fixtureRoot, env: gateFixtureEnv(env) });
  let out = '';
  child.stdout.on('data', (d) => { out += d.toString(); });
  child.stderr.on('data', (d) => { out += d.toString(); });
  return { child, output: () => out, done: new Promise((resolve) => child.on('close', (status) => resolve({ status, out }))) };
}

// (g) SIGTERM to the gate kills background members (stub member waits on a child;
// send TERM; assert it is gone within 2s).
// isAlive/waitUntilDead -- `ps -p <pid>` (not
// process.kill(pid, 0), which is only reliable for a process this Node process
// can signal and doesn't distinguish "dead" from "not ours to signal" the same
// way across platforms) so the proof matches the required behaviour.
function isAlive(pid) {
  try {
    S.execFileSync('ps', ['-p', String(pid)], { stdio: ['ignore', 'ignore', 'ignore'] });
    return true;
  } catch {
    return false;
  }
}

// Ends when the pid is gone; tools/wait-for.js's hang guard (just under the file budget) is the only
// deadline, so a loaded host waits longer instead of reporting a live pid (clock-and-load-independent-tests).
async function waitUntilDead(pid) {
  await S.waitFor(() => !isAlive(pid), { intervalMs: 25, label: `pid ${pid} exited` });
  return true;
}

// --- Deterministic fixture teardown -----------------------------------------
// (g) spawns a REAL gate with pipes and lets it cancel its own subtree.
// When that cancellation misses a backgrounded `tail -f /dev/null` -- or the gate
// itself is still winding down -- the survivor is reparented to init and keeps the
// write end of the gate's stdout/stderr pipe open. `child.on('close')` then never
// fires (probe: `spawn('bash', ['-c', 'tail -f /dev/null & exit 0'], {stdio:[...pipe]})`
// emits `exit` and never `close`), so the file ends with every TAP record passed and
// no plan: EXIT-HANG. The node evidence for that run names exactly this shape -- live
// `process` and `pipe` handles in the test-file process plus a `tail -f /dev/null`
// child alive 150 s. Teardown below never trusts the gate's own cleanup.

// SIGKILL every pid a fixture recorded in one of `pidFiles`. A file the fixture never
// reached (its child died before the write) and a pid already gone are both no-ops.
function killRecordedPids(pidFiles) {
  for (const file of pidFiles) {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; /* expected: the fixture child never recorded its pid */ }
    const pid = Number.parseInt(String(raw).trim(), 10);
    if (!Number.isInteger(pid) || pid <= 1) continue;
    try { process.kill(pid, 'SIGKILL'); } catch { /* expected: the recorded pid already exited */ }
  }
}

// Reap a fixture-spawned child and release its stdio: SIGKILL the child (its subtree
// is killed separately, by recorded pid) and destroy the stdout/stderr pipes, so a
// grandchild that inherited them cannot hold the runner's event loop open.
function reapFixtureChild(child) {
  if (!child) return;
  try { child.kill('SIGKILL'); } catch { /* expected: the child already exited */ }
  if (child.stdout) child.stdout.destroy();
  if (child.stderr) child.stderr.destroy();
}

// Resolve with the child's exit code (or signal) on its `close`, but never wait
// longer than `timeoutMs`: `close` also requires the child's stdio to end, and a
// surviving orphan that inherited stdout defers it forever (see above). A normal run
// resolves on `close` in milliseconds and keeps the full transcript. A child that has
// already exited settles on the next turn rather than burning the whole bound.
function awaitChildClose(child, timeoutMs = 15000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return new Promise((resolve) => setImmediate(() => resolve(child.exitCode ?? child.signalCode ?? null)));
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    function finish() {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener('close', finish);
      child.removeListener('exit', onExit);
      resolve(child.exitCode ?? child.signalCode ?? null);
    }
    function onExit() {
      // `exit` can precede `close`; let the stdio readers drain, then settle, so a late
      // `close` can never make this wait the whole bound. A normal run's `close` arrives
      // first (and cancels this grace), so the transcript stays complete.
      clearTimeout(timer);
      timer = setTimeout(finish, 1000);
    }
    timer = setTimeout(finish, timeoutMs);
    child.once('close', finish);
    child.once('exit', onExit);
  });
}

// A temp HOME and a temp git repo, both realpath-canonicalised: resolveNightlyPaths
// rejects a HOME whose realpath differs (on macOS /var is a symlink to /private/var)
// and derives the store key from the repo's git common dir.
function makeNightlyStoreFixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gate-owner-home-')));
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-gate-owner-repo-')));
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });
  S.sh('git', ['init', '-q', '-b', 'main'], repo, S.gitEnvFor(repo));
  return { home, repo };
}

function summaryScript({ status = 0, rc = 0 } = {}) {
  return `
    set -uo pipefail
    source '${S.LIB}'
    PHASE_NAMES=(only-phase)
    PHASE_STATUSES=(${rc})
    PHASE_SECONDS=(1)
    PHASE_DETAILS=("1.0 cpu-s, 1.00 cores, idle@start 1.0, foreign-test-procs 0")
    TOTAL_SECONDS=1
    OVERALL_STATUS=${status}
    HOST_PAGEOUTS_START=0
    print_gate_summary
    echo "OVERALL_STATUS=$OVERALL_STATUS"
    exit "$OVERALL_STATUS"
  `;
}

function runSummaryResult(script, extraEnv) {
  const result = S.spawnSync('bash', ['-c', script], { encoding: 'utf8', env: { ...process.env, ...extraEnv } });
  const out = `${result.stdout || ''}${result.stderr || ''}`;
  return { status: result.status, out, verdict: (out.match(/^\[test-gate\] VERDICT:.*$/m) || [null])[0] };
}

// In --fast --changed mode the planned selected-browser
// lane is a LAST member of G2, so it starts with the node lanes instead of after G3.
// Needs a real git fixture (the planner reads git); every phase command is a stub.
function makeRenderInG2Fixture({ broad = true } = {}) {
  const fixtureRoot = makeDagFixture();
  const gitEnv = S.gitEnvFor(fixtureRoot);
  for (const name of ['curated-browser-membership.js', 'lint-model-facts.js']) {
    fs.copyFileSync(path.join(S.REPO_ROOT, S.REPO_BIN_DIR, name), path.join(fixtureRoot, S.REPO_BIN_DIR, name));
  }
  // The shared mask, at its own repo-relative home: the copied lint-model-facts.js requires the mask
  // through a relative require of its OWN directory (`./lib/lint-mask` from the bin directory), so the
  // fixture has to carry it where that walk lands -- `tools/lib/` here, the tools tree's lib directory in
  // the OSS export. S.LINT_MASK_REL is that repository path in either tree.
  fs.mkdirSync(path.dirname(path.join(fixtureRoot, S.LINT_MASK_REL)), { recursive: true });
  fs.copyFileSync(path.join(S.REPO_ROOT, S.LINT_MASK_REL), path.join(fixtureRoot, S.LINT_MASK_REL));
  fs.writeFileSync(path.join(fixtureRoot, S.REPO_BIN_DIR, 'lint-model-roles.js'), 'process.exit(0);\n');
  fs.mkdirSync(path.join(fixtureRoot, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(fixtureRoot, 'tests', 'test-contracts.json'), JSON.stringify({ version: 1, contracts: [] }));
  fs.writeFileSync(path.join(fixtureRoot, 'README.md'), 'baseline\n');
  writeFixtureGitignore(fixtureRoot);
  S.sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  S.sh('git', ['commit', '-q', '-m', 'render fixture preparation'], fixtureRoot, gitEnv);
  S.sh('git', ['branch', '-M', 'main'], fixtureRoot, gitEnv);
  S.sh('git', ['checkout', '-qb', 'subject'], fixtureRoot, gitEnv);
  // The fixture's CTM workspace under THIS tree's own name for it (S.CTM_DIR). The copied
  // scope writer classifies with the layout table of the tree it was copied FROM, so a
  // fixture file spelled with the other layout's directory name (a literal here, `packages/ctm`
  // in the OSS export) would be routed to a phase the gate never dispatches and its required
  // Node file would stay uncovered.
  const spec = path.join(fixtureRoot, S.CTM_DIR, 'tests', 'rendering', 'shell.spec.js');
  fs.mkdirSync(path.dirname(spec), { recursive: true });
  fs.writeFileSync(spec, "// browser spec\n");
  // A tools/*.js change keeps the broad route, so the second phase group holds ctm-unit ∥ memda-unit (the node lanes).
  if (broad) fs.writeFileSync(path.join(fixtureRoot, S.REPO_BIN_DIR, 'test-local-policy.js'), 'module.exports = 1;\n');
  else fs.writeFileSync(path.join(fixtureRoot, S.CTM_DIR, 'tests', 'pure.test.js'), "require('node:test')('pure', () => {});\n");
  S.sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  S.sh('git', ['commit', '-q', '-m', 'change'], fixtureRoot, gitEnv);
  return { fixtureRoot, gitEnv };
}

function gateReleaseBarrier(ready, release, done, suffix = '') {
  // The stub runs with the FIXTURE root as its cwd, so the wait-for module it requires is the
  // fixture's own copy of this tree's bin directory (S.REPO_BIN_DIR: 'bin' here, 'tools' in the OSS
  // export) -- never a literal, which names a directory the other tree does not carry.
  return `touch ${shQuote(ready)}; node -e 'const fs=require("node:fs"),{waitFor}=require("./${S.REPO_BIN_DIR}/wait-for");waitFor(()=>fs.existsSync(process.argv[1]),{timeoutMs:60000,label:"fixture release"}).then(()=>process.exit(0),error=>{console.error(error);process.exit(2)})' ${shQuote(release)} || exit $?; touch ${shQuote(done)}; ${suffix}`;
}

// A --fast --changed run whose plan has ZERO direct-impact rows
// but a nonzero canonical required Node obligation (an unknown component-widening
// metadata input). This is the zero-run path the commit-mode zero-contract guard must
// NOT fire on, and the banner must still separate the two counts and drop the retired
// pre-push ownership label.
function makePlannerBannerFixture() {
  const fixtureRoot = makeDagFixture();
  const gitEnv = S.gitEnvFor(fixtureRoot);
  for (const name of ['curated-browser-membership.js', 'lint-model-facts.js']) {
    fs.copyFileSync(path.join(S.REPO_ROOT, S.REPO_BIN_DIR, name), path.join(fixtureRoot, S.REPO_BIN_DIR, name));
  }
  // The shared mask, at its own repo-relative home: the copied lint-model-facts.js requires the mask
  // through a relative require of its OWN directory (`./lib/lint-mask` from the bin directory), so the
  // fixture has to carry it where that walk lands -- `tools/lib/` here, the tools tree's lib directory in
  // the OSS export. S.LINT_MASK_REL is that repository path in either tree.
  fs.mkdirSync(path.dirname(path.join(fixtureRoot, S.LINT_MASK_REL)), { recursive: true });
  fs.copyFileSync(path.join(S.REPO_ROOT, S.LINT_MASK_REL), path.join(fixtureRoot, S.LINT_MASK_REL));
  fs.writeFileSync(path.join(fixtureRoot, S.REPO_BIN_DIR, 'lint-model-roles.js'), 'process.exit(0);\n');
  fs.mkdirSync(path.join(fixtureRoot, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(fixtureRoot, 'tests', 'test-contracts.json'), JSON.stringify({ version: 1, contracts: [] }));
  fs.mkdirSync(path.join(fixtureRoot, S.CTM_DIR, 'tests-integration'), { recursive: true });
  fs.writeFileSync(path.join(fixtureRoot, S.CTM_DIR, 'tests-integration', 'server.test.js'), "require('node:test')('server', () => {});\n");
  fs.writeFileSync(path.join(fixtureRoot, 'README.md'), 'baseline\n');
  writeFixtureGitignore(fixtureRoot);
  S.sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  S.sh('git', ['commit', '-q', '-m', 'banner fixture preparation'], fixtureRoot, gitEnv);
  S.sh('git', ['branch', '-M', 'main'], fixtureRoot, gitEnv);
  S.sh('git', ['checkout', '-qb', 'subject'], fixtureRoot, gitEnv);
  const unknown = path.join(fixtureRoot, S.CTM_DIR, 'tests', 'unknown-metadata.json');
  fs.mkdirSync(path.dirname(unknown), { recursive: true });
  fs.writeFileSync(unknown, '{}\n');
  S.sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  S.sh('git', ['commit', '-q', '-m', 'unknown metadata'], fixtureRoot, gitEnv);
  return { fixtureRoot, gitEnv };
}

// ---------------------------------------------------------------------------
// Explicit evidence root (--evidence-root <absolute-directory>): the gate's own
// node evidence root (per-phase invocation dirs, their completed.json receipts
// and coverage.json) moves to a caller-named, canonical, private directory while
// source execution stays in the checkout under ROOT. These pin the CLI surface
// only -- exit status, the printed report path, the report's own reconciliation
// verdict, containment of every referenced receipt, and refusal of a destination
// the private-directory contract cannot accept. The phase bodies stay the
// existing declared synthetic producer stubs (QUICK_STUBS through
// writeDagPhasesFile); nothing here certifies a browser or native test body.
// ---------------------------------------------------------------------------

function pathWithin(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function walkFiles(root) {
  const files = [];
  const directories = [root];
  while (directories.length > 0) {
    const directory = directories.pop();
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) directories.push(full); else files.push(full);
    }
  }
  return files;
}

// A canonical (realpath) private (0700) directory whose OWN path carries both a
// space and an apostrophe, so any unquoted path handling in the gate fails here
// rather than silently in production.
function makeExternalEvidenceRoot(t) {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), "ctm evidence-root's "));
  const canonical = fs.realpathSync(raw);
  fs.chmodSync(canonical, 0o700);
  t.after(() => fs.rmSync(raw, { recursive: true, force: true }));
  return canonical;
}

// A destination the new API cannot accept is INCONCLUSIVE (exit 3), names the
// evidence root, and never reaches a phase.
function assertEvidenceRootRefusal(result, label) {
  assert.equal(result.status, 3, `${label}: an unusable --evidence-root destination is INCONCLUSIVE (exit 3); output:\n${result.out}`);
  assert.match(result.out, /INCONCLUSIVE/, `${label}: ${result.out}`);
  assert.match(result.out, /evidence-root/, `${label}: the refusal must name the evidence root:\n${result.out}`);
  assert.match(result.out, /VERDICT: INCONCLUSIVE/, `${label}: ${result.out}`);
  assert.doesNotMatch(result.out, /MARK_/, `${label}: a refused evidence root must not start a phase:\n${result.out}`);
}

// ---------------------------------------------------------------------------
// Explicit evidence root: the created-destination, persisted-plan and
// per-producer-routing contracts. Same name
// prefix so one --test-name-pattern selects the whole family.
// ---------------------------------------------------------------------------

// Extract a real gate shell primitive by name, exactly as the reaper/summary
// cases above do, so the mechanism under test is production source rather than
// a reimplementation.
function readGateFunction(source, name) {
  const start = source.indexOf(`\n${name}() {`);
  assert.ok(start >= 0, `extract the real ${name} primitive`);
  const end = source.indexOf('\n}\n', start) + 3;
  assert.ok(end > start + 40, `extract the real ${name} primitive`);
  return source.slice(start, end);
}
exports.copySyntheticSupport = copySyntheticSupport;
exports.writeFixtureGitignore = writeFixtureGitignore;
exports.runSummary = runSummary;
exports.makeDagFixture = makeDagFixture;
exports.shQuote = shQuote;
exports.writeDagPhasesFile = writeDagPhasesFile;
exports.injectPhaseCommandConstructionFailure = injectPhaseCommandConstructionFailure;
exports.assertPhaseCommandConstructionWasNotDispatched = assertPhaseCommandConstructionWasNotDispatched;
exports.gateFixtureEnv = gateFixtureEnv;
exports.runDagGate = runDagGate;
exports.waitForPaths = waitForPaths;
exports.spawnDagGate = spawnDagGate;
exports.isAlive = isAlive;
exports.waitUntilDead = waitUntilDead;
exports.killRecordedPids = killRecordedPids;
exports.reapFixtureChild = reapFixtureChild;
exports.awaitChildClose = awaitChildClose;
exports.makeNightlyStoreFixture = makeNightlyStoreFixture;
exports.summaryScript = summaryScript;
exports.runSummaryResult = runSummaryResult;
exports.makeRenderInG2Fixture = makeRenderInG2Fixture;
exports.gateReleaseBarrier = gateReleaseBarrier;
exports.makePlannerBannerFixture = makePlannerBannerFixture;
exports.pathWithin = pathWithin;
exports.walkFiles = walkFiles;
exports.makeExternalEvidenceRoot = makeExternalEvidenceRoot;
exports.assertEvidenceRootRefusal = assertEvidenceRootRefusal;
exports.readGateFunction = readGateFunction;

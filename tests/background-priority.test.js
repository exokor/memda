'use strict';
// @test-inputs: ../tools/background-priority.js ../tools/test-broker-context.js ../tools/test-gate.sh ../tools/pre-commit-hook.sh ../tools/bounded.js ../tools/durable-job.js ../tools/lint-parallel.js ../tools/with-test-slots.js ../tools/test-render-lane.js ../tools/test-browser-release.js ../packages/ctm/bin/run-test-suite.js ../packages/agent/tests/run-hermetic.js
// The nice priority
// helper and the source contract that every gate/test/lint/landing/background-job ROOT calls it.
//
//   1. behaviour of `lowerOwnPriority` with an INJECTED `os` (getPriority/setPriority
//      stubs): `CTM_BACKGROUND_NICE=0` is a no-op, an explicit value is honoured, a tree already
//      at or below the target is never RAISED, a failing setPriority (EACCES) is reported and
//      never thrown, and win32 is unsupported. No real process is ever reniced by this file.
//   2. the source contract: every root below names `background-priority`, and
//      nothing under ctm `server|lib|workers` does (CTM's own processes are never reniced).
//   3. the target is ROLE-aware: a tree the landing runner puts on main's path
//      (verifier / train / landing / admission-lint, via `landingRoleOf`) keeps the target (10 by
//      default); only a tree with NO landing identity (a session pre-commit gate, a deflake, a
//      lane test, the nightly, an unknown root) yields to `CTM_BACKGROUND_NICE_YIELD` (default
//      15). `CTM_BACKGROUND_NICE=0` still disables both, `CTM_BACKGROUND_NICE_YIELD=10` restores
//      "everyone at 10", a yield below the kept target is clamped up to it, and an already-lower
//      tree is never raised.
//
// This file spawns NOTHING (no child_process): the gate's tier rule reserves process-spawning
// tests for the integration tier, and every case here is a pure function call or a file read.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  lowerOwnPriority, resolveTarget, main,
  DEFAULT_BACKGROUND_NICE, DEFAULT_BACKGROUND_NICE_YIELD, MAX_NICE,
} = require('../tools/background-priority');
const { binDirName, resolveAgentDir, resolveRepoRoot } = require('../packages/shared/repo-root');
const { projectDirs } = require('../tools/lib-repo-layout');

const REPO_ROOT = resolveRepoRoot(__dirname);
// The repository layout, read from its OWN table (tools/lib-repo-layout.js) and this tree's own bin
// probe (packages/shared/repo-root.js) rather than spelled: the OSS export moves `packages/ctm/` to
// `packages/ctm/`, `packages/agent/` to `packages/agent/` and `tools/` to `tools/`, and a literal here would
// pass tools/layout-literal-lint.js in one tree and name a directory the other does not carry.
const BIN_DIR = binDirName(__dirname);
const DIRS = projectDirs(REPO_ROOT);

function projectPath(projectId, ...segments) {
  return path.join(REPO_ROOT, ...DIRS[projectId].split('/'), ...segments);
}

function binPath(...segments) {
  return path.join(REPO_ROOT, BIN_DIR, ...segments);
}

// A PROJECT's own nested bin dir (e.g. `packages/ctm/bin/`) is a different directory from
// the repo ROOT's bin dir (`BIN_DIR` above): the export renames the root `tools/`+`tools/` to
// `tools/` (the export routing registry) but never touches a project's own `<project>/bin/`, so the
// two happen to share the name 'bin' in this tree but diverge in the export. Found by reading the
// project root's own entries for the one that actually carries `name`, so neither spelling is
// written as a literal.
function projectBinScript(projectId, name) {
  const root = path.join(REPO_ROOT, ...DIRS[projectId].split('/'));
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory() && fs.existsSync(path.join(root, entry.name, name))) return path.join(root, entry.name, name);
  }
  throw new Error(`projectBinScript: no directory under ${root} carries ${name}`);
}

// A `node:os` stand-in: `platform()` is read through the injected object (see the module's own
// doc), so the win32 branch is reachable here without a Windows host, and every setPriority call is
// recorded instead of performed.
function fakeOs({ platform = 'linux', current = 0, getPriorityError = null, setPriorityError = null } = {}) {
  const calls = [];
  return {
    calls,
    platform: () => platform,
    getPriority(pid) {
      calls.push(['getPriority', pid]);
      if (getPriorityError) throw getPriorityError;
      return current;
    },
    setPriority(pid, priority) {
      calls.push(['setPriority', pid, priority]);
      if (setPriorityError) throw setPriorityError;
    },
  };
}

function setCalls(os) {
  return os.calls.filter((call) => call[0] === 'setPriority');
}

// ── resolveTarget (the ONE resolver both the JS roots and `-p Nice=` read) ───

// The role comes from the SAME classifier the broker uses (tools/test-broker-context.js
// `landingRoleOf`): `LAND_JOB_KIND='verifier'` is the post-merge verifier, `LAND_JOB_KIND='train'`
// the train gate, `LAND_JOB` any other landing child and `LAND_TRIAGE` the admission/base lint --
// all of them main's path.
const VERIFIER_ENV = { LAND_JOB_KIND: 'verifier' };
const LANDING_FAMILY_ENVS = [
  { LAND_JOB_KIND: 'verifier' },   // the post-merge verify job
  { LAND_JOB_KIND: 'train' },      // the landing TRAIN gate (gate.js)
  { LAND_JOB: '1' },               // any other landing child (-> role 'landing')
  { LAND_TRIAGE: 'base' },         // the admission / base lint (-> role 'admission-lint')
];

test('resolveTarget defaults to 10 (the verifier target) and honours an explicit positive integer', () => {
  assert.equal(DEFAULT_BACKGROUND_NICE, 10);
  assert.equal(DEFAULT_BACKGROUND_NICE_YIELD, 15);
  // The VERIFIER target is the CTM_BACKGROUND_NICE resolver: unset/empty reads 10; a positive
  // integer is honoured and clamped to the POSIX maximum. Read through the verifier role so the
  // non-verifier yield (15) cannot mask the verifier-target default.
  assert.equal(resolveTarget(VERIFIER_ENV), 10);
  assert.equal(resolveTarget({ ...VERIFIER_ENV, CTM_BACKGROUND_NICE: '' }), 10);
  assert.equal(resolveTarget({ ...VERIFIER_ENV, CTM_BACKGROUND_NICE: '15' }), 15);
  assert.equal(resolveTarget({ ...VERIFIER_ENV, CTM_BACKGROUND_NICE: '25' }), MAX_NICE);
  // A ROLE-LESS tree is a non-verifier: its unset default is the yield target (15), not 10.
  assert.equal(resolveTarget({}), DEFAULT_BACKGROUND_NICE_YIELD);
});

test('resolveTarget reads 0, a negative value or a non-integer as disabled', () => {
  assert.equal(resolveTarget({ CTM_BACKGROUND_NICE: '0' }), 0);
  assert.equal(resolveTarget({ CTM_BACKGROUND_NICE: '-1' }), 0);
  assert.equal(resolveTarget({ CTM_BACKGROUND_NICE: 'abc' }), 0);
  assert.equal(resolveTarget({ CTM_BACKGROUND_NICE: '1.5' }), 0);
});

// ── The target is ROLE-aware ────────────────────────────────────────────────────────

test('every landing role on main\'s path keeps the target (verifier 10 by default)', () => {
  // The verifier, the train gate, any other landing child and the admission lint are all on main's
  // path: each keeps the target (10 unset), and none is masked by the yield.
  for (const env of LANDING_FAMILY_ENVS) {
    assert.equal(resolveTarget(env), DEFAULT_BACKGROUND_NICE, JSON.stringify(env));
    assert.equal(resolveTarget({ ...env, CTM_BACKGROUND_NICE: '12' }), 12, JSON.stringify(env));
    assert.equal(resolveTarget({ ...env, CTM_BACKGROUND_NICE_YIELD: '18' }), 10, JSON.stringify(env));
  }
  // Only a tree with NO landing identity yields: a session pre-commit gate, a deflake, a lane test,
  // the nightly and an unknown root all read the yield target (15).
  for (const env of [
    {},
    { CTM_BACKGROUND_NICE: '' },     // unset/empty -- still no landing identity
    { CTM_TEST_BROKER_CONTEXT: 'x' },// a foreign/unrelated var is not a landing identity
  ]) assert.equal(resolveTarget(env), DEFAULT_BACKGROUND_NICE_YIELD, JSON.stringify(env));
});

test('CTM_BACKGROUND_NICE_YIELD overrides the non-verifier target; =10 restores today', () => {
  assert.equal(resolveTarget({ CTM_BACKGROUND_NICE_YIELD: '10' }), 10);
  assert.equal(resolveTarget({ CTM_BACKGROUND_NICE_YIELD: '18' }), 18);
  assert.equal(resolveTarget({ CTM_BACKGROUND_NICE_YIELD: '25' }), MAX_NICE);
  // The yield never touches the verifier.
  assert.equal(resolveTarget({ ...VERIFIER_ENV, CTM_BACKGROUND_NICE_YIELD: '18' }), 10);
});

test('a yield below the verifier target is clamped UP to it (never outranks the verifier)', () => {
  // Default verifier target is 10: a yield of 5 (or a malformed/0 yield) must not make non-verifier
  // work more important than the verifier.
  assert.equal(resolveTarget({ CTM_BACKGROUND_NICE_YIELD: '5' }), 10);
  assert.equal(resolveTarget({ CTM_BACKGROUND_NICE_YIELD: '0' }), 10);
  assert.equal(resolveTarget({ CTM_BACKGROUND_NICE_YIELD: '-3' }), 10);
  assert.equal(resolveTarget({ CTM_BACKGROUND_NICE_YIELD: 'abc' }), 10);
  // With an explicit, higher verifier target the clamp follows it.
  assert.equal(resolveTarget({ CTM_BACKGROUND_NICE: '12', CTM_BACKGROUND_NICE_YIELD: '12' }), 12);
  assert.equal(resolveTarget({ CTM_BACKGROUND_NICE: '12', CTM_BACKGROUND_NICE_YIELD: '9' }), 12);
  // A yield above a raised verifier target still yields above it.
  assert.equal(resolveTarget({ CTM_BACKGROUND_NICE: '12', CTM_BACKGROUND_NICE_YIELD: '17' }), 17);
});

test('CTM_BACKGROUND_NICE=0 disables BOTH roles', () => {
  for (const role of [{}, VERIFIER_ENV]) {
    assert.equal(resolveTarget({ ...role, CTM_BACKGROUND_NICE: '0' }), 0);
    assert.equal(resolveTarget({ ...role, CTM_BACKGROUND_NICE: '-1' }), 0);
    assert.equal(resolveTarget({ ...role, CTM_BACKGROUND_NICE: 'abc' }), 0);
    // Even with an explicit yield set, a disabled verifier target disables everything.
    assert.equal(resolveTarget({ ...role, CTM_BACKGROUND_NICE: '0', CTM_BACKGROUND_NICE_YIELD: '15' }), 0);
  }
});

// ── lowerOwnPriority behaviour ──────────────────────────────────────────────────────────

test('with the env unset a nice-0 non-verifier process is lowered to 15', () => {
  const os = fakeOs({ current: 0 });
  const result = lowerOwnPriority({ env: {}, os });
  assert.deepEqual(result, { applied: true, from: 0, to: 15, reason: 'lowered' });
  assert.deepEqual(setCalls(os), [['setPriority', 0, 15]]);
});

test('with the env unset a nice-0 VERIFIER process is lowered to 10', () => {
  const os = fakeOs({ current: 0 });
  const result = lowerOwnPriority({ env: VERIFIER_ENV, os });
  assert.deepEqual(result, { applied: true, from: 0, to: 10, reason: 'lowered' });
  assert.deepEqual(setCalls(os), [['setPriority', 0, 10]]);
});

test('CTM_BACKGROUND_NICE=0 does nothing at all', () => {
  const os = fakeOs({ current: 0 });
  const result = lowerOwnPriority({ env: { CTM_BACKGROUND_NICE: '0' }, os });
  assert.equal(result.applied, false);
  assert.equal(result.reason, 'disabled');
  assert.deepEqual(setCalls(os), []);
  assert.deepEqual(os.calls, [], 'even getPriority is never consulted when disabled');
});

test('an explicit 15 is applied, and is clamped to 19 when larger', () => {
  const fifteen = fakeOs({ current: 0 });
  assert.deepEqual(lowerOwnPriority({ env: { CTM_BACKGROUND_NICE: '15' }, os: fifteen }), {
    applied: true, from: 0, to: 15, reason: 'lowered',
  });
  assert.deepEqual(setCalls(fifteen), [['setPriority', 0, 15]]);

  const clamped = fakeOs({ current: 0 });
  assert.equal(lowerOwnPriority({ env: { CTM_BACKGROUND_NICE: '42' }, os: clamped }).to, MAX_NICE);
  assert.deepEqual(setCalls(clamped), [['setPriority', 0, MAX_NICE]]);
});

test('a tree already at a LOWER priority (nice 15) is never raised to 10', () => {
  const os = fakeOs({ current: 15 });
  assert.deepEqual(lowerOwnPriority({ env: {}, os }), { applied: false, from: 15, to: 15, reason: 'already-lower' });
  assert.deepEqual(setCalls(os), []);
});

test('already at exactly the target is also left alone', () => {
  const os = fakeOs({ current: 10 });
  assert.equal(lowerOwnPriority({ env: { CTM_BACKGROUND_NICE_YIELD: '10' }, os }).reason, 'already-lower');
  assert.deepEqual(setCalls(os), []);
});

test('a non-verifier tree already at the yield target (15) is never lowered further', () => {
  const os = fakeOs({ current: 15 });
  assert.deepEqual(lowerOwnPriority({ env: {}, os }), { applied: false, from: 15, to: 15, reason: 'already-lower' });
  assert.deepEqual(setCalls(os), []);

  // Even a no-role tree already runner-up at nice 18 is left as it is (never raised).
  const higher = fakeOs({ current: 18 });
  assert.deepEqual(lowerOwnPriority({ env: {}, os: higher }), { applied: false, from: 18, to: 18, reason: 'already-lower' });
  assert.deepEqual(setCalls(higher), []);
});

test('a setPriority EACCES is reported, never thrown', () => {
  const denied = Object.assign(new Error('operation not permitted'), { code: 'EACCES' });
  const os = fakeOs({ current: 0, setPriorityError: denied });
  assert.deepEqual(lowerOwnPriority({ env: {}, os }), { applied: false, from: null, to: null, reason: 'error:EACCES' });
});

test('a getPriority failure (ESRCH -- the process exited) is reported, never thrown', () => {
  const gone = Object.assign(new Error('no such process'), { code: 'ESRCH' });
  const os = fakeOs({ getPriorityError: gone });
  assert.deepEqual(lowerOwnPriority({ env: {}, os }), { applied: false, from: null, to: null, reason: 'error:ESRCH' });
});

test('a failure with no code reports error:unknown rather than throwing', () => {
  const os = fakeOs({ current: 0, setPriorityError: 'not an Error' });
  assert.deepEqual(lowerOwnPriority({ env: {}, os }), { applied: false, from: null, to: null, reason: 'error:unknown' });
});

test('win32 is reported unsupported and touches nothing', () => {
  const os = fakeOs({ platform: 'win32' });
  assert.deepEqual(lowerOwnPriority({ env: {}, os }), { applied: false, from: null, to: null, reason: 'unsupported-platform' });
  assert.deepEqual(os.calls, []);
});

test('an explicit pid is what is lowered (the bash roots pass the shell pid)', () => {
  const os = fakeOs({ current: 0 });
  assert.equal(lowerOwnPriority({ pid: 4242, env: {}, os }).applied, true);
  assert.deepEqual(setCalls(os), [['setPriority', 4242, 15]]);
});

// ── the CLI (`--pid $$`), driven in-process so no process is spawned ────────────────────────────

test('CLI: --pid <n> lowers that pid; no --pid lowers the parent shell', () => {
  const named = fakeOs({ current: 0 });
  assert.equal(main(['--pid', '4242'], { env: {}, os: named }), 0, 'the CLI always exits 0');
  assert.deepEqual(setCalls(named), [['setPriority', 4242, 15]]);

  const parent = fakeOs({ current: 0 });
  assert.equal(main([], { env: {}, os: parent }), 0);
  assert.deepEqual(setCalls(parent), [['setPriority', process.ppid, 15]]);

  // A malformed --pid falls back to the parent rather than to pid 0/-N.
  const malformed = fakeOs({ current: 0 });
  main(['--pid', 'not-a-pid'], { env: {}, os: malformed });
  assert.deepEqual(setCalls(malformed), [['setPriority', process.ppid, 15]]);

  // A verifier CLI root lowers to 10, its yield target untouched.
  const verifier = fakeOs({ current: 0 });
  assert.equal(main(['--pid', '4242'], { env: { ...VERIFIER_ENV, CTM_BACKGROUND_NICE_YIELD: '18' }, os: verifier }), 0);
  assert.deepEqual(setCalls(verifier), [['setPriority', 4242, 10]]);
});

test('CLI: CTM_BACKGROUND_NICE=0 makes the CLI a no-op that still exits 0', () => {
  const os = fakeOs({ current: 0 });
  assert.equal(main(['--pid', '4242'], { env: { CTM_BACKGROUND_NICE: '0' }, os }), 0);
  assert.deepEqual(os.calls, []);
});

// ── The source contract ────────────────────────────────────────────────

// The labels name the surface and the script only: a label spelling a project directory would be
// a layout literal (tools/layout-literal-lint.js), and the absolute path is already in the message.
const CALL_SITES = [
  ['gate root', binPath('test-gate.sh')],
  ['hook root', binPath('pre-commit-hook.sh')],
  ['bounded wrapper', binPath('bounded.js')],
  ['durable job', binPath('durable-job.js')],
  ['ctm test runner', projectBinScript('ctm', 'run-test-suite.js')],
  ['lint pool', binPath('lint-parallel.js')],
  ['hermetic test runner', path.join(resolveAgentDir(__dirname, { root: REPO_ROOT }), 'tests', 'run-hermetic.js')],
  // The gaps the census named, closed -- the broker every brokered `node --test`
  // goes through, the direct export, and the two launchers that spawn Playwright DIRECTLY
  // (never through the broker), so a non-gate run of either lowers its own tree.
  ['test broker', binPath('with-test-slots.js')],
  ['oss export', binPath('export.js')],
  ['render lane', binPath('test-render-lane.js')],
  ['browser release', binPath('test-browser-release.js')],
];

// The tools -> oss export transformer (the export tool, and the whole export tree it
// fronts) is export-only machinery: the exported tree does not ship a counterpart, so this one
// source contract cannot be met here. It is skipped by name -- and says so -- rather than silently
// dropped; every other gate/test/lint/landing root below still runs.
const OSS_EXPORT_ONLY = new Set(['oss export']);

test('every gate/test/lint/landing/background-job root calls the priority helper', (t) => {
  for (const [label, file] of CALL_SITES) {
    if (OSS_EXPORT_ONLY.has(label) && !fs.existsSync(file)) {
      t.diagnostic(`${label}: skipped -- ${file} is not shipped in this export (tools/export/ is export-only machinery)`);
      // eslint-disable-next-line no-continue
      continue;
    }
    assert.ok(fs.existsSync(file), `${label}: ${file} is missing`);
    assert.match(fs.readFileSync(file, 'utf8'), /background-priority/, `${label} (${file}) does not call tools/background-priority.js`);
  }
});

test('the two bash roots pass their own pid unconditionally and cannot fail the run', () => {
  for (const file of [binPath('test-gate.sh'), binPath('pre-commit-hook.sh')]) {
    const source = fs.readFileSync(file, 'utf8');
    assert.match(source, /background-priority\.js" --pid \$\$/, `${file} must lower its own pid`);
    assert.match(source, /background-priority\.js" --pid \$\$ >\/dev\/null 2>&1 \|\| true/, `${file} must never let the priority hint fail the run`);
  }
});

// CTM's own processes (server, lib/session-host*, workers) are the interactive work this
// exists to protect, so nothing under them may lower its priority.
function sourceFilesUnder(root) {
  const found = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      /* expected: a directory this layout does not carry (the export moves and renames projects) */
      continue;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && /\.(js|cjs|mjs|ts|sh)$/.test(entry.name)) found.push(full);
    }
  }
  return found;
}

// It is a SOURCE contract about a call, so the detector names the call: `require('...background-priority')`
// or a quoted `'.../background-priority.js'` (the CLI spelling). Prose that merely says "a
// background-priority import" is not a call -- `packages/ctm/server/api-prompts/part-03.js` documents
// the import budget in exactly those words -- and a bare substring match reports it as an offender.
const PRIORITY_CALL_RE = /require\(\s*['"][^'"]*background-priority(?:\.js)?['"]\s*\)|['"`][^'"`]*background-priority\.js['"`]/;

test('nothing under ctm server/, tools/lib/ or workers/ calls the priority helper', () => {
  for (const sub of ['server', 'lib', 'workers']) {
    const dir = projectPath('ctm', sub);
    const offenders = sourceFilesUnder(dir)
      .filter((file) => PRIORITY_CALL_RE.test(fs.readFileSync(file, 'utf8')));
    assert.deepEqual(offenders, [], `CTM's own processes are never reniced (${sub}/)`);
  }
});

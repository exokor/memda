'use strict';
// meta-test for tools/pre-commit-hook.sh's staged-index
// materialization. Uses the repo's established hook-fixture pattern (copy the real
// script into a throwaway fixture repo, stub out everything the script shells out to
// with a recorder/marker-reader) so this test NEVER runs the real test-gate.sh (which
// would spin up both projects' full unit tiers from inside a test) and NEVER touches
// this checkout's own git state.
//
// Fixture layout (fixtureRoot):
//   tools/pre-commit-hook.sh        <- byte-for-byte COPY of the real hook
//   tools/check-isolated-commit.js  <- stub, always exits 0 (the isolated-commit stub isn't what this test covers)
//   tools/test-gate.sh              <- stub: reads ./marker.txt (relative to ITS OWN
//                                    resolved $ROOT, exactly like the real test-gate.sh
//                                    resolves ROOT from $0) and exits 0 if "GREEN", 1 if "RED"
//   marker.txt                    <- the file whose STAGED vs WORKING-TREE content
//                                    the two scenarios below manipulate independently
//
// Because the hook materializes `git write-tree` of the CURRENT INDEX via `git
// archive` before invoking the (copied-in) test-gate.sh stub, the stub only ever
// sees the STAGED content of marker.txt, never whatever sits unstaged on disk.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { binScript, resolveBinDir, binDirName } = require('../packages/shared/repo-root');
const { projectDirs } = require('../tools/lib-repo-layout');
const { copyBinClosure } = require('../tests/helpers/bin-closure');
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
const REPO_BIN_DIR = binDirName(__dirname);
const { execFileSync, spawn, spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
// The CTM package directory, resolved through this tree's layout table, never spelled.
const CTM_DIR = projectDirs(REPO_ROOT).ctm;
const REAL_HOOK_PATH = binScript('pre-commit-hook.sh', __dirname, { root: REPO_ROOT });
// A synthetic candidate hook must name the privacy step, or tools/test-broker-hook-bootstrap.sh refuses
// it ("has no privacy step") before the protocol pins these tests assert are reached. A comment: the
// stand-in never runs a scan.
const PRIVACY_STEP_STAND_IN = '# stands in for: node "$ROOT/bin/privacy/cli.js" scan --staged';
const REAL_BIN = resolveBinDir(__dirname, { root: REPO_ROOT });
const { PROTOCOL_VERSION, REQUIRED_CAPABILITIES, REQUIRED_FILES, sha256 } = require('../tools/test-broker-protocol');
const { sanitizedGitEnv } = require('../tools/git-test-env');
const { hangGuardMsFor } = require('../tools/wait-for');
const { hookHelperFiles } = require('../tests/helpers/hook-helper-files');
// The hook's runtime helpers (the libraries it sources, plus what those name), derived, never pinned.
const HOOK_HELPERS = hookHelperFiles({ hookPath: REAL_HOOK_PATH, binDirName: REPO_BIN_DIR });

function sh(cmd, args, cwd, env) {
  return execFileSync(cmd, args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8' });
}

/**
 * The fixture's stand-in for `tools/privacy/cli.js`: `commit-base` is answered by the REAL
 * helper, copied in beside it, so the base the hook hands its staged scan is production code; the scan
 * itself is what this fixture does not run, so every other invocation records its argv in
 * `privacy-scan.marker` and exits clean. A stub that answered the new verb with a canned value (or
 * refused it) would make the hook's own base selection untestable, which is why `commitBaseFails`
 * is the ONE deliberate exception: it models a helper that cannot resolve the base at all.
 */
function writePrivacyCliStub(fixtureRoot, { commitBaseFails = false } = {}) {
  const privacyDir = path.join(fixtureRoot, REPO_BIN_DIR, 'privacy');
  fs.mkdirSync(privacyDir, { recursive: true });
  for (const file of ['commit-base.js', 'git-plumbing.js']) {
    fs.copyFileSync(path.join(REAL_BIN, 'privacy', file), path.join(privacyDir, file));
  }
  const scanMarker = path.join(fixtureRoot, 'privacy-scan.marker');
  const commitBase = commitBaseFails
    // The CLI's own exit-2 shape: a fixed, value-free message on stderr and no base on stdout.
    ? [
      "if (argv[0] === 'commit-base') {",
      "  process.stderr.write('[privacy] ScanError: the commit base could not be resolved\\n');",
      '  process.exit(2);',
      '}',
    ]
    : [
      "if (argv[0] === 'commit-base') {",
      "  const repo = argv[argv.indexOf('--repo') + 1];",
      "  process.stdout.write(`${resolveCommitBase(repo)}\\n`);",
      '  process.exit(0);',
      '}',
    ];
  fs.writeFileSync(path.join(privacyDir, 'cli.js'), [
    '#!/usr/bin/env node',
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const { resolveCommitBase } = require(path.join(__dirname, 'commit-base.js'));",
    'const argv = process.argv.slice(2);',
    ...commitBase,
    // The scan itself is out of scope here, but WHETHER it ran is not: one marker line per invocation.
    `fs.appendFileSync(${JSON.stringify(scanMarker)}, \`\${argv.join(' ')}\\n\`);`,
    'process.exit(0);',
    '',
  ].join('\n'));
  fs.chmodSync(path.join(privacyDir, 'cli.js'), 0o755);
}

function writeGateStub(fixtureRoot, { commit = true, stagedSnapshot = false, probe = null } = {}) {
  const supportsSnapshot = stagedSnapshot ? '1' : '0';
  const markers = [
    '#!/bin/bash',
    ...(commit ? ['# MODE_COMMIT fixture marker'] : []),
    ...(stagedSnapshot ? ['# MODE_STAGED_SNAPSHOT fixture marker'] : []),
    'set -uo pipefail',
    'for arg in "$@"; do',
    `  if [ "$arg" = "--staged-snapshot" ] && [ "${supportsSnapshot}" != "1" ]; then exit 64; fi`,
    'done',
    'ROOT="$(cd "$(dirname "$0")/.." && pwd)"',
    'content="$(cat "$ROOT/marker.txt" 2>/dev/null || echo MISSING)"',
    'parents="$(git -C "$ROOT" rev-list --parents -n 1 HEAD | cut -d" " -f2-)"',
    'history="$(git -C "$ROOT" log --format=%H HEAD)"',
    'first_parent="$(git -C "$ROOT" rev-parse HEAD^ 2>/dev/null || true)"',
    'first_parent_delta=""',
    'if [ -n "$first_parent" ]; then first_parent_delta="$(git -C "$ROOT" diff --name-only "$first_parent" HEAD | tr "\\n" ",")"; fi',
    `mkdir -p "$ROOT/${CTM_DIR}/tests/.results"`,
    `printf "{\\"verdict\\":\\"PASS\\"}\\n" > "$ROOT/${CTM_DIR}/tests/.results/staged-receipt.json"`,
    'echo "[test-gate-stub] args=$* marker=$content parents=$parents history=$history first-parent-delta=$first_parent_delta"',
    ...(probe ? ['probe="$(cat "$ROOT/' + probe + '" 2>/dev/null || echo PROBE-MISSING)"', 'echo "[test-gate-stub] probe=$probe"'] : []),
    'if [ "$content" = "GREEN" ]; then echo "[test-gate] VERDICT: PASS"; exit 0; fi',
    'if [ "$content" = "SILENT" ]; then echo "[test-gate-stub] silent"; exit 0; fi',
    'if [ "$content" = "KILLED" ]; then echo "[test-gate] VERDICT: FAIL (interrupted by SIGTERM)" >&2; kill -TERM $$; exit 1; fi',
    'exit 1',
    '',
  ];
  const gate = path.join(fixtureRoot, REPO_BIN_DIR, 'test-gate.sh');
  fs.writeFileSync(gate, markers.join('\n'));
  fs.chmodSync(gate, 0o755);
  if (fs.existsSync(path.join(fixtureRoot, REPO_BIN_DIR, 'test-broker-protocol.js'))) sh(process.execPath, ['tools/test-broker-protocol.js', '--write-manifest'], fixtureRoot, {});
}

// Every fixture this file allocates is registered here and removed by the file-level `after()` hook
// below (disk-leak fix): the host TMPDIR has no sweep, and only some cases wrap
// makeFixture() in their own try/finally. The hook removes a dir an earlier finally already removed
// (`force: true`), which is why both paths may coexist.
const FIXTURE_ROOTS = [];

test.after(() => {
  for (const root of FIXTURE_ROOTS) fs.rmSync(root, { recursive: true, force: true });
});

function makeFixture({ commitBaseFails = false } = {}) {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-precommit-fixture-'));
  FIXTURE_ROOTS.push(fixtureRoot);
  const gitEnv = {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    HOME: fixtureRoot, // never let a real global gitconfig/hooksPath leak in
  };
  sh('git', ['init', '-q'], fixtureRoot, gitEnv);
  sh('git', ['config', 'user.email', 'fixture@example.com'], fixtureRoot, gitEnv);
  sh('git', ['config', 'user.name', 'Fixture'], fixtureRoot, gitEnv);

  fs.mkdirSync(path.join(fixtureRoot, REPO_BIN_DIR), { recursive: true });
  fs.mkdirSync(path.join(fixtureRoot, projectDirs(REPO_ROOT).ctm, 'tests'), { recursive: true });

  // Byte-for-byte copy of the real hook -- this test exercises the ACTUAL script,
  // not a reimplementation of its logic.
  fs.copyFileSync(REAL_HOOK_PATH, path.join(fixtureRoot, REPO_BIN_DIR, 'pre-commit-hook.sh'));
  fs.chmodSync(path.join(fixtureRoot, REPO_BIN_DIR, 'pre-commit-hook.sh'), 0o755);
  // The hook links node_modules for every tree the library it sources reads from TREE_SUBS.
  for (const file of HOOK_HELPERS) {
    fs.copyFileSync(path.join(REAL_BIN, file), path.join(fixtureRoot, REPO_BIN_DIR, file));
  }

  fs.writeFileSync(
    path.join(fixtureRoot, REPO_BIN_DIR, 'check-isolated-commit.js'),
    '#!/usr/bin/env node\nprocess.exit(0);\n',
  );
  // The hook refuses a tree without its privacy CLI (fail-closed); the scan is not what this
  // fixture covers, so a clean-scan stub stands in for it (with the real `commit-base` helper,
  // so the base the hook proves for its staged scan is the production selection).
  writePrivacyCliStub(fixtureRoot, { commitBaseFails });

  // Stub test-gate.sh: resolves its OWN $ROOT the same way the real script does, so
  // when the hook runs it from the MATERIALIZED staged-tree copy, this stub reads
  // the STAGED marker.txt, not the fixture's on-disk working-tree marker.txt.
  // The default staged gate intentionally supports --commit but not --staged-snapshot,
  // mirroring an older commit. It rejects the newer flag so the fixture proves the
  // hook feature-detects the staged gate rather than blindly passing an unknown argv.
  for (const file of [...REQUIRED_FILES, ...HOOK_HELPERS]) {
    const target = path.resolve(fixtureRoot, REPO_BIN_DIR, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.resolve(REAL_BIN, file), target);
  }
  // The staged-index tests intentionally exercise this marker-reading gate stub.
  // Copy the coherent runtime first so it cannot overwrite the fixture contract.
  writeGateStub(fixtureRoot, { stagedSnapshot: false });
  sh(process.execPath, ['tools/test-broker-protocol.js', '--write-manifest'], fixtureRoot, gitEnv);

  return { fixtureRoot, gitEnv };
}

function commitMarker(fixtureRoot, gitEnv, content) {
  fs.writeFileSync(path.join(fixtureRoot, 'marker.txt'), content);
  sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  sh('git', ['commit', '-q', '-m', 'seed'], fixtureRoot, gitEnv);
}

function stage(fixtureRoot, gitEnv, content) {
  fs.writeFileSync(path.join(fixtureRoot, 'marker.txt'), content);
  sh('git', ['add', 'marker.txt'], fixtureRoot, gitEnv);
}

function setWorkingTreeOnly(fixtureRoot, content) {
  fs.writeFileSync(path.join(fixtureRoot, 'marker.txt'), content);
}

function runHook(fixtureRoot, gitEnv) {
  try {
    const out = execFileSync('bash', [path.join(fixtureRoot, REPO_BIN_DIR, 'pre-commit-hook.sh')], {
      cwd: fixtureRoot,
      env: { ...process.env, ...gitEnv },
      encoding: 'utf8',
    });
    return { status: 0, out };
  } catch (err) {
    return { status: err.status ?? 1, out: `${err.stdout || ''}${err.stderr || ''}` };
  }
}

// The staged snapshot must EXECUTE the staged bytes of an in-repo `file:`
// dependency. A wholesale node_modules symlink resolves `@fixture/runtime` back into the fixture's
// WORKING TREE, so the gate would resolve bytes the index never contained -- the general failure
// mode this pins. The probe is read from the tree
// the STUB GATE runs in, so this is the real hook's materialization under test, not a reimplementation.
test('the staged snapshot resolves an in-repo file: dependency to the STAGED bytes, not the working tree', () => {
  const { fixtureRoot, gitEnv } = makeFixture();
  // Seed a COHERENT committed fixture first: all of bin (incl. the broker protocol manifest the index
  // is validated against) plus marker.txt, so the snapshot this test builds is never an "old client"
  // index. The probe stub is installed afterwards, then committed with the runtime files.
  commitMarker(fixtureRoot, gitEnv, 'GREEN');
  writeGateStub(fixtureRoot, { stagedSnapshot: true, probe: 'plugins/relay/node_modules/@fixture/runtime/protocol.js' });

  const pluginDir = path.join(fixtureRoot, 'plugins', 'relay');
  const runtimeDir = path.join(fixtureRoot, 'runtime-lib', 'local');
  fs.mkdirSync(path.join(pluginDir, 'src'), { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(
    path.join(pluginDir, 'package.json'),
    JSON.stringify({ name: 'fixture-relay', private: true, dependencies: { '@fixture/runtime': 'file:../../runtime-lib/local' } }),
  );
  fs.writeFileSync(path.join(runtimeDir, 'package.json'), JSON.stringify({ name: '@fixture/runtime', main: 'protocol.js' }));
  fs.writeFileSync(path.join(runtimeDir, 'protocol.js'), 'STAGED\n');
  // npm's own install link, in the working tree only (node_modules is never tracked: staged explicitly).
  fs.mkdirSync(path.join(pluginDir, 'node_modules', '@fixture'), { recursive: true });
  fs.symlinkSync(runtimeDir, path.join(pluginDir, 'node_modules', '@fixture', 'runtime'), 'dir');

  sh(
    'git',
    [
      'add',
      // The probe stub is read from the SNAPSHOT, so it must be in this commit, not only on disk.
      `${REPO_BIN_DIR}/test-gate.sh`,
      // The broker protocol manifest must advance with it, or the staged index reads as an old client.
      `${REPO_BIN_DIR}/test-broker-protocol.manifest.json`,
      'plugins/relay/package.json',
      'plugins/relay/src',
      'runtime-lib/local/package.json',
      'runtime-lib/local/protocol.js',
    ],
    fixtureRoot,
    gitEnv,
  );
  sh('git', ['commit', '-q', '-m', 'staged runtime'], fixtureRoot, gitEnv);
  fs.writeFileSync(path.join(runtimeDir, 'protocol.js'), 'LIVE\n'); // unstaged, working-tree only
  stage(fixtureRoot, gitEnv, 'GREEN'); // the fixture's marker contract: the stub gate reports PASS

  const result = runHook(fixtureRoot, gitEnv);
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /probe=STAGED/, 'the gate must resolve the staged runtime bytes');
  assert.doesNotMatch(result.out, /probe=LIVE/, 'the working-tree bytes must never be resolved');
  assert.doesNotMatch(result.out, /probe=PROBE-MISSING/, 'the staged tree must carry a link for the declared dependency');
});

test('staged RED + working-tree GREEN => the hook is refused (blocks on what is staged)', () => {
  const { fixtureRoot, gitEnv } = makeFixture();
  commitMarker(fixtureRoot, gitEnv, 'GREEN');
  stage(fixtureRoot, gitEnv, 'RED'); // index (staged) = RED
  setWorkingTreeOnly(fixtureRoot, 'GREEN'); // on-disk working tree, unstaged = GREEN

  const result = runHook(fixtureRoot, gitEnv);

  assert.notStrictEqual(result.status, 0, `expected the hook to refuse; output:\n${result.out}`);
  assert.match(result.out, /marker=RED/);
});

test('staged GREEN + working-tree RED => the hook allows the commit (staged content wins)', () => {
  const { fixtureRoot, gitEnv } = makeFixture();
  commitMarker(fixtureRoot, gitEnv, 'RED');
  stage(fixtureRoot, gitEnv, 'GREEN'); // index (staged) = GREEN
  setWorkingTreeOnly(fixtureRoot, 'RED'); // on-disk working tree, unstaged = RED

  const result = runHook(fixtureRoot, gitEnv);

  assert.strictEqual(result.status, 0, `expected the hook to allow; output:\n${result.out}`);
  assert.match(result.out, /args=--commit marker=GREEN/);
  assert.match(result.out, /parents=[0-9a-f]+ history=/, 'a non-merge snapshot has one parent');
  assert.doesNotMatch(result.out, /args=.*--staged-snapshot/);
});

// The hook computes ONE target-side base before it scans or materializes
// anything. The helper is a separate process, so its failure is the hook's own boundary: if
// `commit-base` cannot resolve the base (exit 2), the commit must be REFUSED -- never scanned with a
// widened default, and never admitted to the gate. The fixture's privacy CLI is the one that fails
// here (its scan records `privacy-scan.marker` and only reaches that code when the scan really ran),
// and the gate stub's own marker is the proof that no gate was executed.
test('a commit-base failure refuses the commit BEFORE the scan and the staged snapshot', () => {
  const { fixtureRoot, gitEnv } = makeFixture({ commitBaseFails: true });
  try {
    commitMarker(fixtureRoot, gitEnv, 'GREEN'); // a gate run here would PASS: only the base can block

    const result = runHook(fixtureRoot, gitEnv);

    assert.notStrictEqual(result.status, 0, `expected the hook to refuse; output:\n${result.out}`);
    assert.match(result.out, /\[pre-commit\] blocked: the staged commit base could not be resolved/,
      'the refusal names the base resolution, not a later check');
    assert.match(result.out, /\[privacy\] ScanError: the commit base could not be resolved/,
      'the value-free failure the CLI itself reported is what the author sees');
    assert.equal(fs.existsSync(path.join(fixtureRoot, 'privacy-scan.marker')), false,
      'no privacy scan was invoked: an unmeasured selection is never scanned as a full default');
    assert.doesNotMatch(result.out, /\[test-gate-stub\]/, 'no gate was executed');
    assert.equal(fs.existsSync(path.join(fixtureRoot, '.worktrees')), false,
      'nothing was materialized: the refusal precedes the staged snapshot (and its cleanup)');
  } finally { fs.rmSync(fixtureRoot, { recursive: true, force: true }); }
});

// The CLI-level source rules the hook relies on, called through the REAL production CLI
// in this throwaway fixture (its synthetic marker.txt and copied stubs only). `--generic-only` on a
// tree with no routing.json is a policy that loads, so the run reaches `sourceFrom` and is refused
// THERE -- before any tree, index or working-tree content is read.
test('the real CLI refuses --changed-from on a base-less source, and an empty base, before it scans', () => {
  const { fixtureRoot, gitEnv } = makeFixture();
  const cli = path.join(REAL_BIN, 'privacy', 'cli.js');
  const run = (args) => spawnSync(process.execPath, [cli, ...args], {
    cwd: fixtureRoot, encoding: 'utf8', env: { ...process.env, ...gitEnv },
  });
  try {
    commitMarker(fixtureRoot, gitEnv, 'GREEN');
    for (const source of [['--tree', fixtureRoot], ['--working-tree'], ['--history', fixtureRoot, '--ref', 'HEAD']]) {
      const refused = run(['scan', '--repo', fixtureRoot, '--toolsRoot', fixtureRoot, '--generic-only',
        ...source, '--changed-from', 'HEAD', '--checks', 'names,terms']);
      assert.strictEqual(refused.status, 2, `${source[0]} was not refused: ${refused.stdout}${refused.stderr}`);
      assert.match(refused.stderr, /--changed-from is a --rev\/--staged modifier/);
    }
    const emptyBase = run(['scan', '--repo', fixtureRoot, '--toolsRoot', fixtureRoot, '--generic-only',
      '--staged', '--changed-from', '', '--checks', 'names,terms']);
    assert.strictEqual(emptyBase.status, 2, `${emptyBase.stdout}${emptyBase.stderr}`);
    assert.match(emptyBase.stderr, /--changed-from needs a base revision/);
  } finally { fs.rmSync(fixtureRoot, { recursive: true, force: true }); }
});

test('staged gates with staged-snapshot support receive the flag', () => {
  const { fixtureRoot, gitEnv } = makeFixture();
  commitMarker(fixtureRoot, gitEnv, 'GREEN');
  writeGateStub(fixtureRoot, { stagedSnapshot: true });
  sh('git', ['add', 'tools/test-gate.sh', 'tools/test-broker-protocol.manifest.json'], fixtureRoot, gitEnv);

  const result = runHook(fixtureRoot, gitEnv);

  assert.strictEqual(result.status, 0, result.out);
  assert.match(result.out, /args=--commit --staged-snapshot marker=GREEN/);
});

test('main-gate fallback independently feature-detects staged-snapshot support', () => {
  const { fixtureRoot, gitEnv } = makeFixture();
  writeGateStub(fixtureRoot, { commit: false });
  commitMarker(fixtureRoot, gitEnv, 'GREEN');
  writeGateStub(fixtureRoot, { stagedSnapshot: true });

  const result = runHook(fixtureRoot, gitEnv);

  assert.strictEqual(result.status, 0, result.out);
  assert.match(result.out, /staged gate predates --commit/);
  assert.match(result.out, /args=--commit --staged-snapshot.*marker=GREEN/);
});


test('a gate that exits 0 without the PASS verdict line is blocked', () => {
  const { fixtureRoot, gitEnv } = makeFixture();
  commitMarker(fixtureRoot, gitEnv, 'GREEN');
  stage(fixtureRoot, gitEnv, 'SILENT');

  const result = runHook(fixtureRoot, gitEnv);

  assert.notStrictEqual(result.status, 0, result.out);
  assert.match(result.out, /\[pre-commit\] blocked: test-gate exited 0 without \[test-gate\] VERDICT: PASS/);
});

test('a gate killed by SIGTERM is blocked', () => {
  const { fixtureRoot, gitEnv } = makeFixture();
  commitMarker(fixtureRoot, gitEnv, 'GREEN');
  stage(fixtureRoot, gitEnv, 'KILLED');

  const result = runHook(fixtureRoot, gitEnv);

  assert.notStrictEqual(result.status, 0, result.out);
  assert.match(result.out, /\[pre-commit\] blocked:/);
});

// ---------------------------------------------------------------------------
// The gate-handler fixture below must not outlive its test process.
//
// The fixture runs the real gate's exit-handler block and then spins. It is spawned
// `detached: true` with stdio pipes and reaped by the `finally` group kill, so a test
// process that dies WITHOUT running `finally` (SIGKILL, or the harness reaping it)
// used to leave the fixture behind.
// Worse, when the reader side of those pipes goes away just as SIGINT reaches bash
// blocked in its foreground `sleep 0.2` wait, bash 5.2.21 spins in its C-level
// signal/foreground-wait path (state R, ~100 % CPU, SigBlk 0x10002, SigCgt still
// catching SIGINT so the trap never runs, an unreaped `[sleep] <defunct>`); only
// SIGKILL ends it. Measured 10/10 in practice (~0.3 % of reader-gone
// interrupts, 0/10 with the reader alive).
//
// Linux/`setpriv` fix: `setpriv --pdeathsig KILL bash <script>` asks the kernel to
// SIGKILL the fixture when its parent (this test process) dies, however it dies.
// setpriv execs bash in place, so the pid this test signals is still bash's pid and
// the exit-code assertions are unchanged. Elsewhere (darwin/BSD have no setpriv;
// util-linux before 2.33 has no --pdeathsig) the spawn is EXACTLY what it was before
// and the `finally` group kill remains the only reaper.
function setprivSupportsPdeathsig(run = spawnSync) {
  const probe = run('setpriv', ['--help'], { encoding: 'utf8' });
  return !probe.error && probe.status === 0 && /--pdeathsig\b/.test(probe.stdout || '');
}

function gateHandlerSpawnArgv(script, supportsPdeathsig) {
  return supportsPdeathsig
    ? ['setpriv', ['--pdeathsig', 'KILL', 'bash', script]]
    : ['bash', [script]];
}

// Nothing here may wait forever on the fixture. The hang guard names the failure
// while the fixture is still alive, so the thrown message can carry the /proc fields the
// spin is visible in (State/SigBlk/SigCgt) instead of the file dying anonymously.
function procStatusFields(pid) {
  try {
    const fields = fs.readFileSync(`/proc/${pid}/status`, 'utf8')
      .split('\n')
      .map((line) => /^(State|SigBlk|SigCgt|SigIgn):\s*(.*)$/.exec(line))
      .filter(Boolean)
      .map((match) => `${match[1]}=${match[2].trim()}`);
    return fields.length ? fields.join(' ') : '(no State/SigBlk/SigCgt lines)';
  } catch (error) {
    return `(no /proc/${pid}/status: ${error.code || error.message})`;
  }
}

// Races `exited` against the file's hang guard. The guard timer is unref'd (a guard must
// never be the reason the runner process stays alive) and is always cleared.
function awaitExitOrGuard(child, exited, label) {
  const guardMs = hangGuardMsFor(__filename);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label}: fixture pid ${child.pid} did not exit within ${guardMs}ms; /proc state: ${procStatusFields(child.pid)}`));
    }, guardMs);
    timer.unref();
    exited.then(
      (result) => { clearTimeout(timer); resolve(result); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

test("the real gate's exit handlers exit 143 on SIGTERM and 130 on SIGINT and print the FAIL verdict", async () => {
  const src = fs.readFileSync(binScript('test-gate.sh', __dirname, { root: REPO_ROOT }), 'utf8');
  const begin = '# --- gate exit handlers (begin) ---';
  const end = '# --- gate exit handlers (end) ---';
  const b = src.indexOf(begin);
  const e = src.indexOf(end);
  assert.ok(b >= 0 && e > b, `tools/test-gate.sh is missing the "${begin}" / "${end}" marker lines`);
  const block = src.slice(b + begin.length, e);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-handlers-'));
  const script = path.join(dir, 'handlers.sh');
  fs.writeFileSync(script, [
    '#!/bin/bash', 'set -uo pipefail', 'ROOT=/nonexistent', 'BACKGROUND_PIDS=()', 'kill_tree() { :; }',
    block, 'echo handlers-ready', 'true', 'while :; do sleep 0.2; done', 'echo not-reached', '',
  ].join('\n'));
  const supportsPdeathsig = setprivSupportsPdeathsig();
  try {
    for (const [sig, expected] of [['SIGTERM', 143], ['SIGINT', 130]]) {
      // The block's gate_cleanup rm -rf's $GATE_TMP; the enclosing gate exports its own,
      // so an inherited value would delete the running gate's phase-result directory.
      const env = { ...process.env };
      delete env.GATE_TMP;
      // detached + pdeathsig: the group kill below still reaps a live fixture, and the
      // kernel SIGKILLs it if this test process dies first.
      const [command, args] = gateHandlerSpawnArgv(script, supportsPdeathsig);
      const child = spawn(command, args, { detached: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = ''; let stderr = '';
      let markReady; const ready = new Promise((r) => { markReady = r; });
      child.stdout.on('data', (d) => { stdout += d; if (stdout.includes('handlers-ready')) markReady(); });
      child.stderr.on('data', (d) => { stderr += d; });
      const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
      try {
        await ready;
        child.kill(sig);
        const { code, signal } = await awaitExitOrGuard(child, exited, sig);
        assert.strictEqual(code, expected, `${sig}: expected exit ${expected}, got code=${code} signal=${signal}`);
        assert.ok(stderr.includes(`[test-gate] VERDICT: FAIL (interrupted by ${sig})`), `${sig}: stderr was ${JSON.stringify(stderr)}`);
        assert.ok(!stdout.includes('not-reached'));
      } finally {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* expected: group already gone */ }
      }
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// The spawn/probe decision is a small pure function, so BOTH branches are
// unit-checked here without needing a setpriv-less host.
test('gate-handler fixture spawn falls back to a bare bash when this host has no setpriv --pdeathsig', () => {
  assert.deepEqual(gateHandlerSpawnArgv('/tmp/handlers.sh', true), ['setpriv', ['--pdeathsig', 'KILL', 'bash', '/tmp/handlers.sh']]);
  assert.deepEqual(gateHandlerSpawnArgv('/tmp/handlers.sh', false), ['bash', ['/tmp/handlers.sh']]);
  assert.strictEqual(setprivSupportsPdeathsig(() => ({ error: undefined, status: 0, stdout: 'Usage:\n --pdeathsig keep|clear|<signame>\n' })), true);
  assert.strictEqual(
    setprivSupportsPdeathsig(() => ({ error: Object.assign(new Error('spawnSync setpriv ENOENT'), { code: 'ENOENT' }), status: null, stdout: null })),
    false,
    'no setpriv at all (darwin/BSD) must fall back to the bare bash spawn',
  );
  assert.strictEqual(setprivSupportsPdeathsig(() => ({ error: undefined, status: 1, stdout: 'unknown option' })), false, 'setpriv refusing --help must fall back');
  assert.strictEqual(setprivSupportsPdeathsig(() => ({ error: undefined, status: 0, stdout: 'Usage: setpriv [options] <program>\n' })), false, 'a util-linux without the option must fall back');
});

// ---------------------------------------------------------------------------
// The privacy step's session-id sub-check, driven through the REAL hook -- a merge-first
// commit never reaches the full gate's privacy phase, so the fast hook asks this question itself
// (tools/audit/check-public-session-ids.js --staged).
//
// The fixture carries a TEMP private session index (XDG_CONFIG_HOME points at it: no real index is
// ever read) listing one MADE-UP id, and stages an oss-routed test holding it. tools/audit/** routes
// personal -- the OSS export has no copy -- so the fixture installs the real script and its requires
// by hand, exactly as the other copy-the-production-file fixtures in this repo do.
// ---------------------------------------------------------------------------
const FIXTURE_SESSION_ID = 'cafebabe';
const FIXTURE_SESSION_ID_FILE = `${CTM_DIR}/tests/fixture-session-id.test.js`;
const AUDIT_HARNESS_SKIP = fs.existsSync(path.join(REAL_BIN, 'audit', 'check-public-session-ids.js')) ? false : 'the session-id check is personal-only; this tree has no copy to install into the fixture';

function installSessionIdCheck(fixtureRoot) {
  const runtime = [
    'audit/check-public-session-ids.js', 'audit/scrub-session-ids.js', 'audit/build-session-index.js',
    'audit/session-index-parts.js', 'audit/remap-uuid-shaped.js',
    // The routing the check scopes public files by, and the three modules it compiles.
    'export/routing.json', 'export/lib/routing.js', 'export/lib/glob.js', 'export/lib/term-match.js',
  ];
  for (const file of runtime) {
    const target = path.join(fixtureRoot, REPO_BIN_DIR, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(REAL_BIN, file), target);
  }
  // The script names core files through tooling/core-path; the fixture has no core checkout, so its
  // copy of that helper is installed and MEMDA_CORE_DIR points at this one (see sessionIdEnv below).
  const corePathDir = path.join(fixtureRoot, 'tooling', 'core-path');
  fs.mkdirSync(corePathDir, { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'tooling', 'core-path', 'index.js'), path.join(corePathDir, 'index.js'));
}

/** The fixture env for the sub-check's own inputs: a temp index (never the real one) and this core. */
function sessionIdEnv(gitEnv) {
  const config = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-precommit-config-'));
  FIXTURE_ROOTS.push(config);
  const at = path.join(config, 'ctm-memda', 'company-gate');
  fs.mkdirSync(at, { recursive: true });
  fs.writeFileSync(path.join(at, 'session-index.json'), JSON.stringify({
    schema: 'private-session-index/1',
    prefixLength: 8,
    hashes: [crypto.createHash('sha256').update(FIXTURE_SESSION_ID.toLowerCase()).digest('hex')],
    fullHashes: [],
  }));
  return { ...gitEnv, XDG_CONFIG_HOME: config, MEMDA_CORE_DIR: REPO_ROOT };
}

test('the privacy step blocks a commit staging a public-bound file that holds an indexed session id', { skip: AUDIT_HARNESS_SKIP }, () => {
  const { fixtureRoot, gitEnv } = makeFixture();
  try {
    commitMarker(fixtureRoot, gitEnv, 'GREEN'); // a gate run here would PASS: only the id can block
    installSessionIdCheck(fixtureRoot);
    const env = sessionIdEnv(gitEnv);
    fs.writeFileSync(path.join(fixtureRoot, FIXTURE_SESSION_ID_FILE), `const a = '${FIXTURE_SESSION_ID}';\n`);
    sh('git', ['add', '-A'], fixtureRoot, env);

    const blocked = runHook(fixtureRoot, env);

    assert.notStrictEqual(blocked.status, 0, `expected the hook to refuse; output:\n${blocked.out}`);
    assert.match(blocked.out, /\[pre-commit\] blocked: session-id check reports a real session id/);
    assert.match(blocked.out, /FAIL: 1 real session-id token\(s\) in 1 public-bound file/);
    assert.ok(!blocked.out.includes(FIXTURE_SESSION_ID), 'the report is value-free');
    assert.doesNotMatch(blocked.out, /\[test-gate-stub\]/, 'the refusal precedes the gate');

    // The same fixture with the id replaced by made-up text is admitted: the block above is the id.
    fs.writeFileSync(path.join(fixtureRoot, FIXTURE_SESSION_ID_FILE), "const a = 'deadbeef';\n");
    sh('git', ['add', FIXTURE_SESSION_ID_FILE], fixtureRoot, env);

    const allowed = runHook(fixtureRoot, env);

    assert.strictEqual(allowed.status, 0, `expected the clean index to be admitted; output:\n${allowed.out}`);
    assert.match(allowed.out, /\[pre-commit\] privacy: session-ids \d+s/);
  } finally { fs.rmSync(fixtureRoot, { recursive: true, force: true }); }
});

// The privacy step's second sub-check -- an UNKNOWN UUID-shaped string staged into a
// public-bound file. The token is ASSEMBLED FROM PARTS: a literal one HERE would be a finding.
const FIXTURE_UNKNOWN_UUID = ['0f3a9c71', '5b2e', '4d86', '9a1f', '7c4e2b8d6a35'].join('-');
const FIXTURE_UUID_FILE = `${CTM_DIR}/tests/fixture-staged-uuid.test.js`;
// The real script, its closure, the registry it scopes by, and what that closure reaches outside tools.
function installStagedUuidCheck(fixtureRoot) {
  copyBinClosure(['export/check-staged-uuids.js'], path.join(fixtureRoot, REPO_BIN_DIR), REAL_BIN);
  const routing = path.join(fixtureRoot, REPO_BIN_DIR, 'export', 'routing.json');
  fs.mkdirSync(path.dirname(routing), { recursive: true });
  fs.copyFileSync(path.join(REAL_BIN, 'export', 'routing.json'), routing);
  const mask = path.relative(REPO_ROOT, require.resolve('../tools/lib/lint-mask.js'));
  fs.mkdirSync(path.join(fixtureRoot, path.dirname(mask)), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, mask), path.join(fixtureRoot, mask));
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(fixtureRoot, 'node_modules'), 'dir');
}
test('the privacy step blocks a commit staging an unknown uuid-shaped string into a public-bound file', { skip: fs.existsSync(path.join(REAL_BIN, 'export', 'check-staged-uuids.js')) ? false : 'the staged-uuid check is tools-only; this tree has no copy to install into the fixture' }, () => {
  const { fixtureRoot, gitEnv } = makeFixture();
  try {
    commitMarker(fixtureRoot, gitEnv, 'GREEN'); // a gate run here would PASS: only the token can block
    installStagedUuidCheck(fixtureRoot);
    fs.writeFileSync(path.join(fixtureRoot, FIXTURE_UUID_FILE), `const a = '${FIXTURE_UNKNOWN_UUID}';\n`);
    sh('git', ['add', '-A'], fixtureRoot, gitEnv);
    const blocked = runHook(fixtureRoot, gitEnv);
    assert.notStrictEqual(blocked.status, 0, `expected the hook to refuse; output:\n${blocked.out}`);
    assert.match(blocked.out, /\[pre-commit\] blocked: unknown uuid-shaped string in a public-bound staged file/);
    assert.match(blocked.out, /fix it: replace it with an obviously synthetic placeholder/);
    assert.ok(blocked.out.includes(`${FIXTURE_UUID_FILE}\t1`), `a path and a count:\n${blocked.out}`);
    assert.equal(blocked.out.includes(FIXTURE_UNKNOWN_UUID) || blocked.out.includes(FIXTURE_UNKNOWN_UUID.slice(0, 8)), false, 'never the token, nor a prefix');
    assert.doesNotMatch(blocked.out, /\[test-gate-stub\]/, 'the refusal precedes the gate');
    fs.writeFileSync(path.join(fixtureRoot, FIXTURE_UUID_FILE), "const a = 'cafebabe-0000-4000-8000-000000000001';\n");
    sh('git', ['add', FIXTURE_UUID_FILE], fixtureRoot, gitEnv);
    const allowed = runHook(fixtureRoot, gitEnv);
    assert.strictEqual(allowed.status, 0, `the clean index must be admitted; output:\n${allowed.out}`);
    assert.match(allowed.out, /\[pre-commit\] privacy: staged-uuids \d+s/);
  } finally { fs.rmSync(fixtureRoot, { recursive: true, force: true }); }
});
test('an unmeasured session-id check blocks with the check\'s own error, never as a finding', { skip: AUDIT_HARNESS_SKIP }, () => {
  const { fixtureRoot, gitEnv } = makeFixture();
  try {
    commitMarker(fixtureRoot, gitEnv, 'GREEN');
    installSessionIdCheck(fixtureRoot);
    const env = sessionIdEnv(gitEnv);
    // A present but unreadable index: the scan cannot run, so it fails closed (exit 2).
    fs.writeFileSync(path.join(env.XDG_CONFIG_HOME, 'ctm-memda', 'company-gate', 'session-index.json'), '{not json');
    fs.writeFileSync(path.join(fixtureRoot, FIXTURE_SESSION_ID_FILE), "const a = 'deadbeef';\n");
    sh('git', ['add', '-A'], fixtureRoot, env);

    const blocked = runHook(fixtureRoot, env);

    assert.notStrictEqual(blocked.status, 0, `expected the hook to refuse; output:\n${blocked.out}`);
    assert.match(blocked.out, /\[pre-commit\] blocked: session-id check unmeasured \(exit 2\): .*error: .*is not readable JSON/);
    assert.match(blocked.out, /rebuild it with tools\/audit\/build-session-index\.js/);
    assert.doesNotMatch(blocked.out, /reports a real session id/, 'an input error is never reported as a finding');

    // A crash (node's uncaught exit 1, no FAIL line) is unmeasured too: its message is quoted.
    const check = path.join(fixtureRoot, REPO_BIN_DIR, 'audit', 'check-public-session-ids.js');
    fs.writeFileSync(check, "throw new Error('planted crash for the hook test');\n");

    const crashed = runHook(fixtureRoot, env);

    assert.notStrictEqual(crashed.status, 0, `expected the hook to refuse; output:\n${crashed.out}`);
    assert.match(crashed.out, /\[pre-commit\] blocked: session-id check unmeasured \(exit 1\): .*planted crash for the hook test/);
    assert.doesNotMatch(crashed.out, /reports a real session id/);
  } finally { fs.rmSync(fixtureRoot, { recursive: true, force: true }); }
});

test('staged project receipts survive disposable worktree cleanup through the untracked results link', () => {
  const { fixtureRoot, gitEnv } = makeFixture();
  commitMarker(fixtureRoot, gitEnv, 'GREEN');
  stage(fixtureRoot, gitEnv, 'GREEN');

  const result = runHook(fixtureRoot, gitEnv);

  const receipt = path.join(fixtureRoot, projectDirs(REPO_ROOT).ctm, 'tests', '.results', 'staged-receipt.json');
  assert.strictEqual(result.status, 0, result.out);
  assert.deepEqual(JSON.parse(fs.readFileSync(receipt, 'utf8')), { verdict: 'PASS' });
  assert.deepEqual(fs.readdirSync(path.join(fixtureRoot, '.worktrees')), [], 'the disposable staged worktree is removed after the hook returns');
});

// Fair-admission context regressions: persisted identity is authoritative; a
// caller cannot retag a run, retain a dead owner, or reuse a pid with a new start.
test('broker context rejects tampering, dead roots, and PID reuse', () => {
  const contextLib = require('../tools/test-broker-context');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-broker-context-'));
  try {
    const owner = { pid: process.pid, ppid: process.ppid };
    const startOf = () => 'fixture-start-a';
    const context = contextLib.registerBrokerContext({ cwd: REPO_ROOT, brokerDir: dir, owner, env: {}, processStart: startOf });
    const baseEnv = { ...contextLib.contextEnv(context) };
    const inherited = contextLib.resolveBrokerContext({ cwd: REPO_ROOT, brokerDir: dir, owner, env: baseEnv, processStart: startOf, isDescendantOf: () => true });
    assert.equal(inherited.tenantId, context.tenantId);
    const tampered = { ...context, tenantId: 'f'.repeat(64) };
    assert.throws(() => contextLib.resolveBrokerContext({ cwd: REPO_ROOT, brokerDir: dir, owner, env: { ...baseEnv, [contextLib.CONTEXT_ENV]: JSON.stringify(tampered) }, processStart: startOf, isDescendantOf: () => true }), /not registered/);
    // The persisted whole-rootOwner comparison is unchanged, so a tampered
    // rootOwner field (same scope) is still refused as "not registered"...
    const nonceTampered = { ...context, rootOwner: { ...context.rootOwner, nonce: 'f'.repeat(32) } };
    assert.throws(() => contextLib.resolveBrokerContext({ cwd: REPO_ROOT, brokerDir: dir, owner, env: { ...baseEnv, [contextLib.CONTEXT_ENV]: JSON.stringify(nonceTampered) }, processStart: startOf, isDescendantOf: () => true }), /not registered/);
    // ...and tampering with the recorded scope itself is refused by the scope check.
    const scopeTampered = { ...context, rootOwner: { ...context.rootOwner, pidScope: `${context.rootOwner.pidScope}-tampered` } };
    assert.throws(() => contextLib.resolveBrokerContext({ cwd: REPO_ROOT, brokerDir: dir, owner, env: { ...baseEnv, [contextLib.CONTEXT_ENV]: JSON.stringify(scopeTampered) }, processStart: startOf, isDescendantOf: () => true }), /PID scope does not match/);
    assert.throws(() => contextLib.resolveBrokerContext({ cwd: REPO_ROOT, brokerDir: dir, owner, env: baseEnv, processStart: () => null, isDescendantOf: () => true }), /root owner is unavailable/);
    assert.throws(() => contextLib.resolveBrokerContext({ cwd: REPO_ROOT, brokerDir: dir, owner, env: baseEnv, processStart: () => 'fixture-start-b', isDescendantOf: () => true }), /root owner is unavailable/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});



test('broker context honors supplied staged worktree, rejects unrelated owner, and prunes only proven-dead roots', () => {
  const contextLib = require('../tools/test-broker-context');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-broker-prune-'));
  try {
    const owner = { pid: process.pid, ppid: process.ppid };
    const startOf = (pid) => pid === process.pid ? 'live' : null;
    const context = contextLib.registerBrokerContext({ cwd: REPO_ROOT, testedWorktree: path.join(REPO_ROOT, 'packages/shared'), brokerDir: dir, owner, env: {}, processStart: startOf, isDescendantOf: () => true });
    const inherited = contextLib.resolveBrokerContext({ cwd: path.join(REPO_ROOT, 'packages/agent'), testedWorktree: path.join(REPO_ROOT, 'packages/shared'), brokerDir: dir, owner, env: contextLib.contextEnv(context), processStart: startOf, isDescendantOf: () => true });
    assert.equal(inherited.testedWorktree, fs.realpathSync(path.join(REPO_ROOT, 'packages/shared')));
    assert.throws(() => contextLib.registerBrokerContext({ cwd: REPO_ROOT, brokerDir: dir, owner: { pid: 999999, ppid: 1 }, env: {}, processStart: () => 'live', isDescendantOf: () => false }), /self-or-ancestor/);
    // PID-scoped reclamation only probes owners stamped with the observer's own
    // scope, so these same-scope fixtures carry the scope the registrar just read.
    const scope = context.rootOwner.pidScope;
    assert.equal(typeof scope, 'string', 'the registrar must stamp an observer PID scope');
    const sameScope = { processStart: startOf, pidScope: () => scope };
    const dead = path.join(dir, 'contexts', 'd'.repeat(32)+'.json');
    fs.writeFileSync(dead, JSON.stringify({ rootOwner: { pid: 999999, ppid: 1, start: 'dead', pidScope: scope } }));
    assert.equal(contextLib.pruneContexts(dir, { ...sameScope, kill: (pid) => { if (pid === 999999) { const error = new Error('gone'); error.code = 'ESRCH'; throw error; } } }), 1);
    const unknown = path.join(dir, 'contexts', 'e'.repeat(32)+'.json');
    fs.writeFileSync(unknown, JSON.stringify({ rootOwner: { pid: process.pid, ppid: process.ppid, start: 'live', pidScope: scope } }));
    assert.equal(contextLib.pruneContexts(dir, { ...sameScope, processStart: () => null, kill: () => { const error = new Error('denied'); error.code = 'EPERM'; throw error; } }), 0, 'ps failure and EPERM must retain contexts');
    assert.ok(fs.existsSync(unknown));
    for (let index = 0; index < 32; index += 1) fs.writeFileSync(path.join(dir, 'contexts', `a${String(index).padStart(30, '0')}.json`), JSON.stringify({ rootOwner: { pid: process.pid, ppid: process.ppid, start: 'live', pidScope: scope } }));
    const tail = path.join(dir, 'contexts', `z${'f'.repeat(31)}.json`);
    fs.writeFileSync(tail, JSON.stringify({ rootOwner: { pid: 777777, ppid: 1, start: 'dead', pidScope: scope } }));
    // Start this scan at the prefix, independent of prior pruning and the random run ID.
    contextLib.pruneContexts(dir, { ...sameScope, cursor: 0, limit: 32, kill: (pid) => { if (pid === 777777) { const error = new Error('gone'); error.code = 'ESRCH'; throw error; } } });
    assert.equal(fs.existsSync(tail), true);
    contextLib.pruneContexts(dir, { ...sameScope, limit: 32, kill: (pid) => { if (pid === 777777) { const error = new Error('gone'); error.code = 'ESRCH'; throw error; } } });
    assert.equal(fs.existsSync(tail), false, 'the next bounded scan advances past a live prefix');
    assert.ok(fs.existsSync(path.join(dir, 'contexts', `${context.runId}.json`)));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// A numeric PID
// is only meaningful inside the PID namespace that produced it, so PID-based
// reclamation is gated on a matching observer scope. Every case below injects its own
// reader/kill and writes only under os.tmpdir(); no host broker record is read, no
// host process is probed, and no probe budget/cursor/limit changes.
// ---------------------------------------------------------------------------
const LINUX_SCOPE = 'linux:11111111-2222-3333-4444-555555555555:pid:[4026533166]';
const FOREIGN_SCOPE = 'linux:00000000-0000-0000-0000-000000000000:pid:[9999]';

function pidScopeWorld() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-broker-scope-'));
  fs.mkdirSync(path.join(dir, 'contexts'), { recursive: true });
  return dir;
}
function writeScopeRow(dir, name, owner) { fs.writeFileSync(path.join(dir, 'contexts', name), JSON.stringify({ rootOwner: owner })); }
function scopeRowNames(dir) { return fs.readdirSync(path.join(dir, 'contexts')).filter((name) => name.endsWith('.json')).sort(); }
function esrchKill(probes, deadPids) {
  return (pid) => { probes.push(pid); if (deadPids.includes(pid)) { const error = new Error('gone'); error.code = 'ESRCH'; throw error; } };
}

test('PID scope: only a same-scope dead owner is reclaimed; foreign, legacy and unknown rows are never probed', () => {
  const contextLib = require('../tools/test-broker-context');
  const dir = pidScopeWorld();
  try {
    writeScopeRow(dir, '10-foreign.json', { pid: 1001, ppid: 1, start: 'foreign', pidScope: FOREIGN_SCOPE });
    writeScopeRow(dir, '11-legacy.json', { pid: 1002, ppid: 1, start: 'legacy' });
    writeScopeRow(dir, '12-null-scope.json', { pid: 1003, ppid: 1, start: 'null-scope', pidScope: null });
    writeScopeRow(dir, '13-mine-dead.json', { pid: 1004, ppid: 1, start: 'mine-dead', pidScope: LINUX_SCOPE });
    // The SAME numeric PID as the reclaimable owner, in another scope: identity is the
    // observer domain, not the number, so this row must survive untouched.
    writeScopeRow(dir, '14-alias.json', { pid: 1004, ppid: 1, start: 'alias', pidScope: FOREIGN_SCOPE });
    writeScopeRow(dir, '15-mine-live.json', { pid: 1005, ppid: 1, start: 'mine-live', pidScope: LINUX_SCOPE });

    const probes = [];
    const kill = (pid) => {
      probes.push(pid);
      if (pid === 1004) { const error = new Error('gone'); error.code = 'ESRCH'; throw error; }
      if (pid === 1005) { const error = new Error('denied'); error.code = 'EPERM'; throw error; }
    };
    const removed = contextLib.pruneContexts(dir, { kill, cursor: 0, limit: 32, pidScope: () => LINUX_SCOPE });

    assert.equal(removed, 1, 'exactly the same-scope dead owner may be reclaimed');
    assert.deepEqual(probes, [1004, 1005], 'only comparable owners reach a kill probe, and an EPERM owner is retained');
    assert.deepEqual(scopeRowNames(dir), ['10-foreign.json', '11-legacy.json', '12-null-scope.json', '14-alias.json', '15-mine-live.json']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('PID scope: an unknown observer scope retains every row byte for byte and refuses registration before mutation', () => {
  const contextLib = require('../tools/test-broker-context');
  const readers = [
    ['null', () => null],
    ['throwing', () => { throw new Error('scope reader unavailable'); }],
    ['non-string', () => 42],
    ['empty', () => ''],
  ];
  for (const [label, reader] of readers) {
    const dir = pidScopeWorld();
    try {
      const row = path.join(dir, 'contexts', '20-mine-dead.json');
      writeScopeRow(dir, '20-mine-dead.json', { pid: 2004, ppid: 1, start: 'mine-dead', pidScope: LINUX_SCOPE });
      const before = fs.readFileSync(row);
      const probes = [];
      assert.equal(contextLib.pruneContexts(dir, { kill: esrchKill(probes, [2004]), cursor: 0, pidScope: reader }), 0, `${label}: an unknown observer scope must reclaim nothing`);
      assert.deepEqual(probes, [], `${label}: an unknown observer scope must probe nothing`);
      assert.deepEqual(fs.readFileSync(row), before, `${label}: the retained record must be byte-for-byte unchanged`);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }

  const refusalDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-broker-scope-refuse-'));
  try {
    assert.throws(() => contextLib.registerBrokerContext({
      cwd: REPO_ROOT, brokerDir: refusalDir, owner: { pid: process.pid, ppid: process.ppid }, env: {}, pidScope: () => null,
    }), /known PID scope/);
    assert.equal(fs.existsSync(path.join(refusalDir, 'contexts')), false, 'the refusal must precede any broker-directory mutation');
  } finally { fs.rmSync(refusalDir, { recursive: true, force: true }); }
});

test('PID scope: on a non-Linux observer a legacy row is comparable while an explicit other scope is not', () => {
  const contextLib = require('../tools/test-broker-context');
  const dir = pidScopeWorld();
  try {
    writeScopeRow(dir, '30-legacy.json', { pid: 3001, ppid: 1, start: 'legacy' });
    writeScopeRow(dir, '31-same-platform.json', { pid: 3002, ppid: 1, start: 'same-platform', pidScope: 'platform:darwin' });
    writeScopeRow(dir, '32-other-platform.json', { pid: 3003, ppid: 1, start: 'other-platform', pidScope: 'platform:freebsd' });
    writeScopeRow(dir, '33-linux-foreign.json', { pid: 3004, ppid: 1, start: 'linux-foreign', pidScope: FOREIGN_SCOPE });
    const probes = [];
    const removed = contextLib.pruneContexts(dir, { kill: esrchKill(probes, [3001, 3002, 3003, 3004]), cursor: 0, limit: 32, pidScope: () => 'platform:darwin' });
    assert.equal(removed, 2, 'only the non-Linux legacy row and the matching platform row are reclaimable');
    assert.deepEqual(probes, [3001, 3002], 'an explicit other scope is never probed');
    assert.deepEqual(scopeRowNames(dir), ['32-other-platform.json', '33-linux-foreign.json']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('pidScope names the observer domain and samePidScope never compares an unknown or foreign scope', () => {
  const { pidScope, samePidScope } = require('../tools/test-broker-context');
  const exploding = { readFileSync() { throw new Error('non-Linux hosts have no /proc'); }, readlinkSync() { throw new Error('non-Linux hosts have no /proc'); } };
  assert.equal(pidScope({ platform: 'darwin', fsImpl: exploding }), 'platform:darwin', 'a non-Linux host must not read /proc at all');
  assert.equal(pidScope({ platform: 'win32', fsImpl: exploding }), 'platform:win32');

  const linuxFs = { readFileSync: () => '0B1E2B4C-0000-4000-8000-00000000000A\n', readlinkSync: () => 'pid:[4026533166]\n' };
  assert.equal(pidScope({ platform: 'linux', fsImpl: linuxFs }), 'linux:0b1e2b4c-0000-4000-8000-00000000000a:pid:[4026533166]');
  assert.equal(pidScope({ platform: 'linux', fsImpl: { ...linuxFs, readFileSync: () => 'not-a-uuid\n' } }), null, 'a malformed boot id is UNKNOWN');
  assert.equal(pidScope({ platform: 'linux', fsImpl: { ...linuxFs, readlinkSync: () => 'mnt:[4026533018]' } }), null, 'a non-PID namespace link is UNKNOWN');
  assert.equal(pidScope({ platform: 'linux', fsImpl: exploding }), null, 'an unreadable /proc is UNKNOWN');
  const hostScope = pidScope();
  assert.ok(hostScope === null || typeof hostScope === 'string', 'the real host read is a scope string or an explicit UNKNOWN');

  assert.equal(samePidScope(null, LINUX_SCOPE), false);
  assert.equal(samePidScope(undefined, undefined), false);
  assert.equal(samePidScope('', ''), false);
  assert.equal(samePidScope(LINUX_SCOPE, LINUX_SCOPE), true);
  assert.equal(samePidScope(LINUX_SCOPE, null), false, 'Linux legacy has no comparable observer domain');
  assert.equal(samePidScope(LINUX_SCOPE, ''), false);
  assert.equal(samePidScope(LINUX_SCOPE, FOREIGN_SCOPE), false);
  assert.equal(samePidScope('platform:darwin', undefined), true, 'non-Linux legacy is comparable');
  assert.equal(samePidScope('platform:darwin', null), true);
  assert.equal(samePidScope('platform:darwin', 'platform:darwin'), true);
  assert.equal(samePidScope('platform:darwin', 'platform:linux'), false);
});

test('broker context stamps the observer PID scope and refuses an inherited mismatch before any liveness probe', () => {
  const contextLib = require('../tools/test-broker-context');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-broker-inherit-scope-'));
  try {
    const owner = { pid: process.pid, ppid: process.ppid };
    const context = contextLib.registerBrokerContext({
      cwd: REPO_ROOT, brokerDir: dir, owner: { ...owner, pidScope: 'caller-supplied-scope' }, env: {},
      processStart: () => 'fixture-start', isDescendantOf: () => true, pidScope: () => LINUX_SCOPE,
    });
    assert.equal(context.rootOwner.pidScope, LINUX_SCOPE, 'the scope comes from the observer reader, never from the caller owner');

    const env = contextLib.contextEnv(context);
    const inheritOptions = { cwd: REPO_ROOT, brokerDir: dir, owner, env };
    const inheritProbes = [];
    const inherited = contextLib.resolveBrokerContext({
      ...inheritOptions, processStart: (pid) => { inheritProbes.push(pid); return 'fixture-start'; }, isDescendantOf: () => true, pidScope: () => LINUX_SCOPE,
    });
    assert.equal(inherited.runId, context.runId, 'a matching scope still inherits');
    assert.deepEqual(inheritProbes, [process.pid]);

    const refusalProbes = [];
    const refusalOptions = {
      ...inheritOptions,
      processStart: (pid) => { refusalProbes.push(pid); return 'fixture-start'; },
      isDescendantOf: () => { throw new Error('ancestry must not be consulted'); },
    };
    assert.throws(() => contextLib.resolveBrokerContext({ ...refusalOptions, pidScope: () => FOREIGN_SCOPE }), /PID scope does not match/);
    assert.throws(() => contextLib.resolveBrokerContext({ ...refusalOptions, pidScope: () => null }), /known PID scope/);

    // A legacy record (no scope at all) is incomparable on Linux even when every other
    // field matches, and the refusal happens before any ancestry/liveness probe.
    const legacyValue = { ...context, rootOwner: { ...context.rootOwner } };
    delete legacyValue.rootOwner.pidScope;
    fs.writeFileSync(path.join(dir, 'contexts', `${context.runId}.json`), JSON.stringify(legacyValue));
    assert.throws(() => contextLib.resolveBrokerContext({
      ...refusalOptions, env: { ...env, [contextLib.CONTEXT_ENV]: JSON.stringify(legacyValue) }, pidScope: () => LINUX_SCOPE,
    }), /PID scope does not match/);
    assert.deepEqual(refusalProbes, [], 'a PID-scope refusal must precede every liveness and ancestry probe');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// The ON-DISK record protocol: a record that only CARRIES scope is still deleted by an
// already-running older reader, so every persisted record is an opaque versioned
// envelope whose top level carries nothing an old reader recognizes. These cases pin
// the codec's exact accept/reject surface and prove the context keeps its logical
// identity while the WIRE value loses the fields an old prune/reap path keys on.
// ---------------------------------------------------------------------------
test('codec: the record envelope round-trips, rejects every unsupported shape, and never unwraps recursively', () => {
  const { encodeBrokerRecord, decodeBrokerRecord, BROKER_RECORD_VERSION, BROKER_RECORD_KINDS } = require('../tools/test-broker-context');
  const record = { version: 1, rootOwner: { pid: 42, ppid: 1 } };
  const wire = encodeBrokerRecord(record, 'context');
  assert.deepEqual(BROKER_RECORD_KINDS, ['context', 'owner', 'queue']);
  assert.equal(BROKER_RECORD_VERSION, 1);
  assert.deepEqual(wire, { brokerRecordVersion: 1, kind: 'context', record }, 'the envelope is exactly {brokerRecordVersion, kind, record}');
  assert.strictEqual(decodeBrokerRecord(wire, 'context'), record, 'the payload IS the logical record');
  assert.strictEqual(decodeBrokerRecord(record, 'context'), record, 'a flat legacy value with no envelope key reads as itself');
  assert.equal(decodeBrokerRecord(wire, 'owner'), null, 'another kind is not this kind');
  assert.equal(decodeBrokerRecord({ brokerRecordVersion: 2, kind: 'context', record }, 'context'), null, 'a future version is unsupported');
  assert.equal(decodeBrokerRecord({ brokerRecordVersion: '1', kind: 'context', record }, 'context'), null, 'the version is compared exactly, never coerced');
  assert.equal(decodeBrokerRecord({ brokerRecordVersion: 1, kind: 'context' }, 'context'), null, 'a missing payload is malformed');
  assert.equal(decodeBrokerRecord({ brokerRecordVersion: 1, kind: 'context', record: 'x' }, 'context'), null, 'the payload must be an object');
  assert.equal(decodeBrokerRecord({ brokerRecordVersion: 1, kind: 'context', record: [record] }, 'context'), null, 'an array payload is malformed');
  for (const malformed of [null, undefined, 7, true, 'x', [record]]) {
    assert.equal(decodeBrokerRecord(malformed, 'context'), null, `${JSON.stringify(malformed)} is not a record`);
  }
  assert.equal(decodeBrokerRecord(wire, 'bogus'), null, 'an unknown decode kind is refused');
  assert.strictEqual(decodeBrokerRecord(encodeBrokerRecord(wire, 'context'), 'context'), wire, 'a nested envelope is NOT recursively unwrapped');
  for (const kind of ['context', 'owner', 'queue']) {
    assert.deepEqual(encodeBrokerRecord({ a: 1 }, kind), { brokerRecordVersion: 1, kind, record: { a: 1 } });
  }
  for (const bad of ['bogus', '', null, undefined, 7, {}]) assert.throws(() => encodeBrokerRecord({ a: 1 }, bad), /unsupported broker record kind/);
  for (const bad of [null, undefined, 'x', 7, true, []]) assert.throws(() => encodeBrokerRecord(bad, 'owner'), /plain objects/);
});

test('context: the persisted record is an envelope with no top-level rootOwner, and the logical context still registers and inherits', () => {
  const contextLib = require('../tools/test-broker-context');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-broker-envelope-'));
  try {
    const owner = { pid: process.pid, ppid: process.ppid };
    const context = contextLib.registerBrokerContext({ cwd: REPO_ROOT, brokerDir: dir, owner, env: {}, processStart: () => 'fixture-start' });
    const persisted = JSON.parse(fs.readFileSync(path.join(dir, 'contexts', `${context.runId}.json`), 'utf8'));
    assert.equal(persisted.rootOwner, undefined, 'an old pruner must find no owner to liveness-probe');
    assert.equal(persisted.pid, undefined);
    assert.equal(persisted.version, undefined, 'the logical version stays INSIDE the payload');
    assert.equal(persisted.brokerRecordVersion, 1);
    assert.equal(persisted.kind, 'context');
    assert.equal(persisted.record.runId, context.runId);
    // A representative earlier reader: pruneContexts took `value?.rootOwner` and required
    // ownerIsValid() (a positive integer pid and a nonnegative integer ppid) plus a start.
    const legacyOwnerIsValid = (candidate) => Number.isInteger(candidate?.pid) && candidate.pid > 0 && Number.isInteger(candidate?.ppid) && candidate.ppid >= 0;
    assert.equal(legacyOwnerIsValid(persisted?.rootOwner), false, 'the old ownerIsValid() must reject the envelope');
    assert.equal(persisted?.rootOwner?.start, undefined, 'so the old prune loop `continue`s before any kill probe');
    // The envelope's payload resolves through the SAME registration record: inheritance is
    // unchanged, including the whole-rootOwner comparison.
    const inherited = contextLib.resolveBrokerContext({ cwd: REPO_ROOT, brokerDir: dir, owner, env: contextLib.contextEnv(context), processStart: () => 'fixture-start', isDescendantOf: () => true });
    assert.equal(inherited.runId, context.runId);
    assert.deepEqual(inherited.rootOwner, context.rootOwner);
    // An unsupported FUTURE envelope is never adopted as this run's record, keeps its bytes,
    // and is never deleted by a prune that cannot classify it.
    const file = path.join(dir, 'contexts', `${context.runId}.json`);
    const future = JSON.stringify({ brokerRecordVersion: 2, kind: 'context', record: context });
    fs.writeFileSync(file, future);
    assert.throws(() => contextLib.resolveBrokerContext({ cwd: REPO_ROOT, brokerDir: dir, owner, env: contextLib.contextEnv(context), processStart: () => 'fixture-start', isDescendantOf: () => true }), /not registered/);
    const probes = [];
    assert.equal(contextLib.pruneContexts(dir, { kill: (pid) => { probes.push(pid); const error = new Error('gone'); error.code = 'ESRCH'; throw error; }, cursor: 0, limit: 8 }), 0, 'an unsupported envelope is never reclaimed');
    assert.deepEqual(probes, [], 'and is never liveness-probed either');
    assert.equal(fs.readFileSync(file, 'utf8'), future, 'its bytes are preserved');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('installed pinned bootstrap survives source shim removal and rejects a copied manifest over changed runtime', () => {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-hook-bootstrap-fixture-'));
  // XDG_CACHE_HOME is the pinned gitleaks cache the installer's fetch reads first; without it the
  // fixture's private HOME would make tools/fetch-gitleaks.js attempt a real download and the installer
  // exit 1 (see PINNED_GITLEAKS_CACHE).
  const env = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', HOME: fixtureRoot, XDG_CACHE_HOME: PINNED_GITLEAKS_CACHE };
  const runtime = [...new Set([
    'install-hooks.sh', 'pre-commit-shim.sh', 'commit-msg-shim.sh', 'fetch-gitleaks.js',
    'test-broker-protocol.manifest.json', ...REQUIRED_FILES, ...HOOK_HELPERS,
  ])];
  try {
    sh('git', ['init', '-q'], fixtureRoot, env);
    sh('git', ['config', 'user.email', 'fixture@example.com'], fixtureRoot, env);
    sh('git', ['config', 'user.name', 'Fixture'], fixtureRoot, env);
    fs.mkdirSync(path.join(fixtureRoot, REPO_BIN_DIR), { recursive: true });
    for (const file of runtime) {
      const target = path.resolve(fixtureRoot, REPO_BIN_DIR, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.resolve(REAL_BIN, file), target);
    }
    // A stand-in hook names the privacy step: the bootstrap refuses a pre-commit hook without it.
    fs.writeFileSync(path.join(fixtureRoot, REPO_BIN_DIR, 'pre-commit-hook.sh'), `#!/bin/bash\n${PRIVACY_STEP_STAND_IN}\nexit 0\n`);
    fs.chmodSync(path.join(fixtureRoot, REPO_BIN_DIR, 'pre-commit-hook.sh'), 0o755);
    sh(process.execPath, ['tools/test-broker-protocol.js', '--write-manifest'], fixtureRoot, env);
    const externalHook = path.join(fixtureRoot, 'external-pre-commit');
    fs.writeFileSync(externalHook, 'external hook stays intact\n');
    fs.symlinkSync(externalHook, path.join(fixtureRoot, '.git', 'hooks', 'pre-commit'));
    sh('bash', ['tools/install-hooks.sh'], fixtureRoot, env);
    assert.equal(fs.readFileSync(externalHook, 'utf8'), 'external hook stays intact\n');
    const common = sh('git', ['rev-parse', '--git-common-dir'], fixtureRoot, env).trim();
    const commonAbs = path.isAbsolute(common) ? common : path.join(fixtureRoot, common);
    assert.ok(fs.existsSync(path.join(commonAbs, 'ctm-test-broker-bootstrap', 'test-broker-protocol.js')));
    fs.renameSync(path.join(fixtureRoot, REPO_BIN_DIR, 'pre-commit-shim.sh'), path.join(fixtureRoot, 'removed-source-shim.sh'));
    fs.writeFileSync(path.join(fixtureRoot, 'proof.txt'), 'ok\n');
    sh('git', ['add', 'proof.txt'], fixtureRoot, env);
    sh('git', ['commit', '-m', 'pinned bootstrap'], fixtureRoot, env);
    fs.appendFileSync(path.join(fixtureRoot, REPO_BIN_DIR, 'lint-parallel.js'), '\n// fixture drift\n');
    assert.throws(() => sh(process.execPath, ['tools/test-broker-protocol.js', '--root', fixtureRoot], fixtureRoot, env), /CLIENT_PROTOCOL_OLD/);
  } finally { fs.rmSync(fixtureRoot, { recursive: true, force: true }); }
});


test('context pruning advances across fresh module instances and bounds directory reads', () => {
  const file = require.resolve('../tools/test-broker-context');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'broker-prune-cursor-'));
  const base = path.join(dir, 'contexts'); fs.mkdirSync(base);
  const kill = (pid) => { if (pid === 8802) { const error = new Error('gone'); error.code = 'ESRCH'; throw error; } };
  try {
    // same-scope fixtures must carry the observer scope explicitly; this test's
    // subject is cursor progress, so the scope is injected rather than host-read.
    const scope = 'linux:fixture-boot:pid:[1]';
    const sameScope = { pidScope: () => scope };
    fs.writeFileSync(path.join(base, '00-live.json'), JSON.stringify({ rootOwner: { pid: 8801, ppid: 1, start: 'live', pidScope: scope } }));
    fs.writeFileSync(path.join(base, '01-dead.json'), JSON.stringify({ rootOwner: { pid: 8802, ppid: 1, start: 'dead', pidScope: scope } }));
    assert.equal(require('../tools/test-broker-context').pruneContexts(dir, { ...sameScope, kill, limit: 1 }), 0);
    delete require.cache[file];
    assert.equal(require('../tools/test-broker-context').pruneContexts(dir, { ...sameScope, kill, limit: 1 }), 1, 'a fresh registrar must not restart at the live prefix');
    let reads = 0; let closed = false;
    const fsImpl = { ...fs, opendirSync() { return { readSync() { reads += 1; return { name: 'ignore', isFile: () => false }; }, closeSync() { closed = true; } }; } };
    require('../tools/test-broker-context').pruneContexts(dir, { fsImpl, maxEntries: 3 });
    assert.equal(reads, 3);
    assert.equal(closed, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('merge snapshot keeps MERGE_HEAD ancestry in a linked worktree', () => {
  const { fixtureRoot, gitEnv } = makeFixture();
  const linkedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-precommit-merge-linked-'));
  try {
    commitMarker(fixtureRoot, gitEnv, 'GREEN');
    fs.writeFileSync(path.join(fixtureRoot, 'common.txt'), 'common\n');
    sh('git', ['add', 'common.txt'], fixtureRoot, gitEnv);
    sh('git', ['commit', '-q', '-m', 'common'], fixtureRoot, gitEnv);
    const base = sh('git', ['rev-parse', 'HEAD'], fixtureRoot, gitEnv).trim();
    const mainBranch = sh('git', ['branch', '--show-current'], fixtureRoot, gitEnv).trim();
    sh('git', ['switch', '-q', '-c', 'side'], fixtureRoot, gitEnv);
    fs.writeFileSync(path.join(fixtureRoot, 'historical-only.txt'), 'historical blob\n');
    sh('git', ['add', 'historical-only.txt'], fixtureRoot, gitEnv);
    sh('git', ['commit', '-q', '-m', 'introduce historical blob'], fixtureRoot, gitEnv);
    const historicalCommit = sh('git', ['rev-parse', 'HEAD'], fixtureRoot, gitEnv).trim();
    fs.rmSync(path.join(fixtureRoot, 'historical-only.txt'));
    fs.writeFileSync(path.join(fixtureRoot, 'side.txt'), 'side\n');
    sh('git', ['add', '-A'], fixtureRoot, gitEnv);
    sh('git', ['commit', '-q', '-m', 'remove old blob and add side file'], fixtureRoot, gitEnv);
    const mergeHead = sh('git', ['rev-parse', 'HEAD'], fixtureRoot, gitEnv).trim();
    sh('git', ['switch', '-q', '-c', 'side-two', base], fixtureRoot, gitEnv);
    fs.writeFileSync(path.join(fixtureRoot, 'second-side.txt'), 'second side\n');
    sh('git', ['add', 'second-side.txt'], fixtureRoot, gitEnv);
    sh('git', ['commit', '-q', '-m', 'second side'], fixtureRoot, gitEnv);
    const secondMergeHead = sh('git', ['rev-parse', 'HEAD'], fixtureRoot, gitEnv).trim();
    sh('git', ['switch', '-q', mainBranch], fixtureRoot, gitEnv);
    fs.writeFileSync(path.join(fixtureRoot, 'main.txt'), 'main\n');
    sh('git', ['add', 'main.txt'], fixtureRoot, gitEnv);
    sh('git', ['commit', '-q', '-m', 'main divergence'], fixtureRoot, gitEnv);
    const firstParent = sh('git', ['rev-parse', 'HEAD'], fixtureRoot, gitEnv).trim();
    sh('git', ['worktree', 'add', '-q', '--detach', linkedRoot, firstParent], fixtureRoot, gitEnv);
    // A linked worktree has a .git file and its own MERGE_HEAD path.
    assert.ok(fs.statSync(path.join(linkedRoot, '.git')).isFile());
    sh('git', ['merge', '--no-commit', '--no-ff', 'side', 'side-two'], linkedRoot, gitEnv);
    const mergeHeadPath = sh('git', ['rev-parse', '--git-path', 'MERGE_HEAD'], linkedRoot, gitEnv).trim();
    assert.deepEqual(fs.readFileSync(path.isAbsolute(mergeHeadPath) ? mergeHeadPath : path.join(linkedRoot, mergeHeadPath), 'utf8').trim().split('\n'), [mergeHead, secondMergeHead]);
    writeGateStub(linkedRoot);
    sh('git', ['add', 'tools/test-gate.sh', 'tools/test-broker-protocol.manifest.json'], linkedRoot, gitEnv);
    fs.copyFileSync(path.join(fixtureRoot, REPO_BIN_DIR, 'check-isolated-commit.js'), path.join(linkedRoot, REPO_BIN_DIR, 'check-isolated-commit.js'));
    fs.mkdirSync(path.join(linkedRoot, REPO_BIN_DIR, 'privacy'), { recursive: true });
    fs.copyFileSync(path.join(fixtureRoot, REPO_BIN_DIR, 'privacy', 'cli.js'), path.join(linkedRoot, REPO_BIN_DIR, 'privacy', 'cli.js'));
    fs.mkdirSync(path.join(linkedRoot, projectDirs(REPO_ROOT).ctm, 'tests'), { recursive: true });
    const result = runHook(linkedRoot, gitEnv);
    assert.equal(result.status, 0, result.out);
    assert.match(result.out, /marker=GREEN/);
    assert.match(result.out, new RegExp(`parents=${firstParent} ${mergeHead} ${secondMergeHead}`));
    assert.match(result.out, new RegExp(`history=[\\s\\S]*${historicalCommit}`));
    assert.match(result.out, new RegExp(`first-parent-delta=.*side\\.txt`));
    assert.match(result.out, new RegExp(`first-parent-delta=.*second-side\\.txt`));
    assert.doesNotMatch(result.out, /first-parent-delta=.*historical-only\.txt/);

    // The same staged-red/unstaged-green contract still applies during a merge.
    fs.writeFileSync(path.join(linkedRoot, 'marker.txt'), 'RED');
    sh('git', ['add', 'marker.txt'], linkedRoot, gitEnv);
    fs.writeFileSync(path.join(linkedRoot, 'marker.txt'), 'GREEN');
    const red = runHook(linkedRoot, gitEnv);
    assert.notEqual(red.status, 0, red.out);
    assert.match(red.out, /marker=RED/);

    const mergeHeadFile = path.isAbsolute(mergeHeadPath) ? mergeHeadPath : path.join(linkedRoot, mergeHeadPath);
    fs.writeFileSync(mergeHeadFile, 'not-a-commit-id\n');
    const invalid = runHook(linkedRoot, gitEnv);
    assert.notEqual(invalid.status, 0, invalid.out);
    assert.match(invalid.out, /MERGE_HEAD contains an invalid commit id/);
    assert.doesNotMatch(invalid.out, /\[test-gate-stub\]/, 'invalid merge state must fail before gate execution');
  } finally {
    try { sh('git', ['worktree', 'remove', '--force', linkedRoot], fixtureRoot, gitEnv); } catch {}
    fs.rmSync(linkedRoot, { recursive: true, force: true });
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Inert-admission pins (logical-reservation recovery):
// the FROZEN, INSTALLED hook bootstrap must refuse a candidate whose
// logical-mutation protocol files are missing or edited, and whose manifest does
// not declare the delegation-mutation-v2 capability, BEFORE any candidate hook
// runs. These registrations exercise the installed bootstrap through its real
// protocol implementation -- there is no mock checker and no copied expected pin
// array here: every pin and every capability name is read back from the manifest
// the copied REAL generator just wrote.
//
// The pinned source manifest stays deliberately stale while caller wiring
// continues, so the stale manifest proves the pin LIST is enforced; it is not a claim of
// current-candidate qualification, cache credit, main landing or release proof.
// ---------------------------------------------------------------------------

// The files a pending source update appends to REQUIRED_FILES
// (the capability array gains
// delegation-mutation-v2). They are copied into every fixture even while the
// current REQUIRED_FILES omits them.
const LOGICAL_PIN_TARGETS = Object.freeze([
  'test-logical-slot-mutation.js',
  'test-browser-selection.js',
  'test-render-lane.js',
  'test-browser-release.js',
]);
const DELEGATION_MUTATION_CAPABILITY = 'delegation-mutation-v2';

// A fixture spawn gets a FULL env replacement, never a merge with process.env: a gate
// run exports CTM_TEST_BROKER_*/CTM_TEST_SLOT_RESERVATION/CTM_TEST_PARENT_PROCESS_REGISTRY
// for this test process, and an inherited broker context would make the fixture's own
// bootstrap registration reject itself -- or enrol the fixture into the real host broker
// directory. sanitizedGitEnv() is the shared helper and strips only the seven
// repository-context keys (GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE/GIT_PREFIX/
// GIT_OBJECT_DIRECTORY/GIT_COMMON_DIR/GIT_ALTERNATE_OBJECT_DIRECTORIES), so this fixture
// additionally drops EVERY inherited GIT_* key locally (see
// below) -- git documents GIT_CONFIG/GIT_CONFIG_PARAMETERS/GIT_CONFIG_COUNT/
// GIT_CONFIG_KEY_n/GIT_CONFIG_VALUE_n as config overrides and GIT_TEMPLATE_DIR as a hook
// template redirection, all of which would escape the fixture's private config. The
// broker/parent-registry keys are deleted for the same reason: the private broker
// directory below must be the only one this fixture can reach.
const PRIVATE_ENV_KEYS = Object.freeze([
  'CTM_TEST_BROKER_CONTEXT',
  'CTM_TEST_BROKER_DIR',
  'CTM_TEST_BROKER_PROTOCOL_VERSION',
  'CTM_TEST_SLOT_RESERVATION',
  'CTM_TEST_PARENT_PROCESS_REGISTRY',
]);

// tools/install-hooks.sh now fetches the pinned gitleaks BEFORE it installs the hooks and exits
// non-zero when the fetch cannot complete, so a fixture that runs the real installer must hand it a
// cache that already holds the pinned 8.30.1 binary. That is the caller's own XDG_CACHE_HOME when it
// set one (a hermetic gate child points it at its per-run cache, where tools/lib-test-env.js links the
// host pin in) and the OS user's own ~/.cache otherwise -- the same two-step
// tests/privacy-hooks.test.js uses. The fixture's private HOME would otherwise make the pin
// unreachable and turn a no-op fetch into a real download inside a unit test.
const PINNED_GITLEAKS_CACHE = process.env.XDG_CACHE_HOME && process.env.XDG_CACHE_HOME.trim() !== ''
  ? process.env.XDG_CACHE_HOME
  : path.join(os.homedir(), '.cache');

function privateFixtureEnv(fixtureRoot, brokerDir, sentinel, baseEnv = process.env) {
  const env = sanitizedGitEnv(baseEnv);
  // Every inherited GIT_* override goes, not just the shared helper's seven repository keys;
  // the fixture's own fixed private controls are re-established in the returned object below.
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  for (const key of PRIVATE_ENV_KEYS) delete env[key];
  return {
    ...env,
    HOME: fixtureRoot, // never let a real global gitconfig / core.hooksPath leak in
    XDG_CONFIG_HOME: path.join(fixtureRoot, '.config'),
    // The installer's gitleaks fetch reads ${XDG_CACHE_HOME:-$HOME/.cache} and nothing else.
    XDG_CACHE_HOME: PINNED_GITLEAKS_CACHE,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    CTM_TEST_BROKER_DIR: brokerDir,
    CTM_LOGICAL_PIN_SENTINEL: sentinel,
  };
}

// Synchronous by design: every fixture child is joined before the caller's cleanup runs.
// sanitizedGitEnv() is re-applied here so no fixture spawn can inherit ambient Git context.
function runFixtureCommand(command, args, cwd, env) {
  try {
    const out = execFileSync(command, args, {
      cwd,
      env: sanitizedGitEnv(env),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, out };
  } catch (error) {
    const detail = `${error.stdout || ''}${error.stderr || ''}`;
    return { status: error.status ?? 1, out: detail || String(error.message || error) };
  }
}

function writeCandidateSentinelHook(fixtureRoot) {
  // The candidate's OWN hook is a harmless private sentinel: it exists only to show
  // whether the frozen bootstrap admitted the candidate. It is never this repo's real
  // tools/pre-commit-hook.sh (which would run the real gate).
  const hook = path.join(fixtureRoot, REPO_BIN_DIR, 'pre-commit-hook.sh');
  fs.writeFileSync(hook, [
    '#!/bin/bash',
    'set -uo pipefail',
    PRIVACY_STEP_STAND_IN,
    'printf "[candidate-hook-sentinel] ran\\n"',
    'printf "candidate pre-commit hook ran\\n" >> "${CTM_LOGICAL_PIN_SENTINEL:?}"',
    'exit 0',
    '',
  ].join('\n'));
  fs.chmodSync(hook, 0o755);
}

// Builds a coherent PRIVATE fixture: every REQUIRED_FILES pin plus the four logical-pin
// targets, a manifest generated by the COPIED REAL generator, the pinned bootstrap
// installed into the fixture's own common Git dir by the real tools/install-hooks.sh, and a
// harmless candidate-hook sentinel. Never touches this checkout's git state, never runs the
// real gate, and never writes outside os.tmpdir()/mkdtempSync().
const PIN_WORLD_PREFIX = 'ctm-logical-pins-';

// The fixture's setup can fail before the caller receives a `fixture` object (and therefore
// before the caller's own finally can run), so the world must be released here. This removes
// ONLY the exact world this fixture allocated: a direct child of os.tmpdir() whose basename
// carries this fixture's allocation prefix. Anything else is left untouched.
function removeOwnedPinWorld(world) {
  const resolved = path.resolve(world);
  if (path.dirname(resolved) !== path.resolve(os.tmpdir())) return;
  const base = path.basename(resolved);
  if (!base.startsWith(PIN_WORLD_PREFIX) || base.length <= PIN_WORLD_PREFIX.length) return;
  fs.rmSync(resolved, { recursive: true, force: true });
}

function makePinnedBootstrapFixture() {
  const world = fs.mkdtempSync(path.join(os.tmpdir(), PIN_WORLD_PREFIX));
  try {
    const fixtureRoot = path.join(world, 'repo');
    const brokerDir = path.join(world, 'broker');
    fs.mkdirSync(fixtureRoot, { recursive: true });
    fs.mkdirSync(brokerDir, { recursive: true });
    const sentinel = path.join(world, 'candidate-hook-sentinel.txt');
    const env = privateFixtureEnv(fixtureRoot, brokerDir, sentinel);
    const manifestFile = path.join(fixtureRoot, REPO_BIN_DIR, 'test-broker-protocol.manifest.json');

    const initialized = runFixtureCommand('git', ['init', '-q'], fixtureRoot, env);
    assert.strictEqual(initialized.status, 0, `fixture git init failed:\n${initialized.out}`);
    const email = runFixtureCommand('git', ['config', 'user.email', 'fixture@example.com'], fixtureRoot, env);
    assert.strictEqual(email.status, 0, `fixture git config user.email failed:\n${email.out}`);
    const userName = runFixtureCommand('git', ['config', 'user.name', 'Fixture'], fixtureRoot, env);
    assert.strictEqual(userName.status, 0, `fixture git config user.name failed:\n${userName.out}`);

    fs.mkdirSync(path.join(fixtureRoot, REPO_BIN_DIR), { recursive: true });
    // install-hooks.sh's own inputs (including tools/fetch-gitleaks.js, which it now runs first and
    // whose absence makes the installer exit 1), every REQUIRED_FILES pin (dynamic: the fixture
    // always mirrors the source pin list) and the four logical-pin targets.
    const runtime = [...new Set([
      'install-hooks.sh', 'pre-commit-shim.sh', 'commit-msg-shim.sh', 'fetch-gitleaks.js',
      ...REQUIRED_FILES, ...LOGICAL_PIN_TARGETS, ...HOOK_HELPERS,
    ])];
    for (const file of runtime) {
      const target = path.resolve(fixtureRoot, REPO_BIN_DIR, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.resolve(REAL_BIN, file), target);
    }
    writeCandidateSentinelHook(fixtureRoot);
    // Produced by the COPIED REAL generator -- never hand-computed digests, never this
    // checkout's (deliberately stale) manifest.
    const generated = runFixtureCommand(process.execPath, ['tools/test-broker-protocol.js', '--write-manifest'], fixtureRoot, env);
    assert.strictEqual(generated.status, 0, generated.out);
    const installed = runFixtureCommand('bash', ['tools/install-hooks.sh'], fixtureRoot, env);
    assert.strictEqual(installed.status, 0, installed.out);
    const commonDir = runFixtureCommand('git', ['rev-parse', '--git-common-dir'], fixtureRoot, env);
    assert.strictEqual(commonDir.status, 0, commonDir.out);
    const common = commonDir.out.trim();
    const commonAbs = path.isAbsolute(common) ? common : path.join(fixtureRoot, common);
    const bootstrapDir = path.join(commonAbs, 'ctm-test-broker-bootstrap');
    const hookPath = path.join(commonAbs, 'hooks', 'pre-commit');

    // Clean positive baseline through the real `git commit` -> installed hook chain.
    const staged = runFixtureCommand('git', ['add', '-A'], fixtureRoot, env);
    assert.strictEqual(staged.status, 0, staged.out);
    const seed = runFixtureCommand('git', ['commit', '-q', '-m', 'logical pin fixture seed'], fixtureRoot, env);
    return { world, fixtureRoot, brokerDir, env, sentinel, manifestFile, bootstrapDir, hookPath, seed };
  } catch (error) {
    // Setup failed: release this exact world as a best effort, then ALWAYS rethrow the ORIGINAL
    // error unchanged so the first real cause (and its stack) still reaches the runner. Cleanup
    // failure never replaces, shadows or adds a secondary cause to that error.
    try { removeOwnedPinWorld(world); } catch { /* best-effort fixture cleanup only */ }
    throw error;
  }
}

// git invokes .git/hooks/pre-commit with the worktree as cwd; running that same INSTALLED
// file the same way keeps the stream/argv boundary deterministic while still exercising the
// real installed shim -> frozen bootstrap -> protocol admission chain (never a candidate or
// mocked checker).
function runInstalledHook(fixture) {
  return runFixtureCommand('bash', [fixture.hookPath], fixture.fixtureRoot, fixture.env);
}

// The candidate must not merely fail one argv form: a real `git commit` has to be refused
// too, because that is how the installed hook actually fires in production.
function commitFixtureProof(fixture, label) {
  const proof = `proof-${label.replace(/[^A-Za-z0-9]+/g, '-')}.txt`;
  fs.writeFileSync(path.join(fixture.fixtureRoot, proof), 'staged proof\n');
  const added = runFixtureCommand('git', ['add', proof], fixture.fixtureRoot, fixture.env);
  // A failed staging step would make the commit below fail for the wrong reason.
  assert.strictEqual(added.status, 0, `${label}: staging the proof file must succeed:\n${added.out}`);
  return runFixtureCommand('git', ['commit', '-q', '-m', `logical pin fixture ${label}`], fixture.fixtureRoot, fixture.env);
}

function assertCleanFixtureReachedSentinel(fixture, label) {
  assert.strictEqual(fixture.seed.status, 0, `${label}: the clean fixture must be admitted through git commit:\n${fixture.seed.out}`);
  assert.equal(fs.existsSync(fixture.sentinel), true, `${label}: the clean fixture must run the candidate hook sentinel`);
  const direct = runInstalledHook(fixture);
  assert.strictEqual(direct.status, 0, `${label}: the clean fixture must be admitted by the installed hook:\n${direct.out}`);
  assert.ok(direct.out.includes('[candidate-hook-sentinel] ran'), `${label}: the candidate sentinel path must be reachable:\n${direct.out}`);
}

function assertRefusedBeforeCandidateHook(fixture, label, attribution) {
  const result = runInstalledHook(fixture);
  assert.notStrictEqual(result.status, 0, `${label} must be refused by the installed bootstrap, but the candidate hook was allowed to run:\n${result.out}`);
  assert.match(result.out, /CLIENT_PROTOCOL_OLD/, `${label}: the refusal must be the protocol error:\n${result.out}`);
  assert.match(result.out, /blocked: candidate worktree is incompatible with fair broker protocol/, `${label}: the installed shim must block the candidate:\n${result.out}`);
  if (attribution) assert.ok(result.out.includes(attribution), `${label}: the refusal must name ${attribution}:\n${result.out}`);
  assert.equal(fs.existsSync(fixture.sentinel), false, `${label}: the candidate hook sentinel must not run`);

  const committed = commitFixtureProof(fixture, label);
  assert.notStrictEqual(committed.status, 0, `${label}: git commit must fail on an incompatible candidate:\n${committed.out}`);
  assert.equal(fs.existsSync(fixture.sentinel), false, `${label}: the candidate hook sentinel must not run for a refused commit`);
  return result;
}

// Finite, independent registrations: each target is tested in both conditions, and each
// registration builds its own fixture, so a later case can never be shadowed by an earlier
// failure.
const LOGICAL_PIN_CASES = Object.freeze(LOGICAL_PIN_TARGETS.flatMap((target) => [
  {
    label: `missing tools/${target}`,
    target,
    mutate: (root) => fs.rmSync(path.join(root, REPO_BIN_DIR, target)),
  },
  {
    label: `changed tools/${target}`,
    target,
    mutate: (root) => fs.appendFileSync(path.join(root, REPO_BIN_DIR, target), '\n// logical protocol pin fixture drift\n'),
  },
]));

for (const logicalCase of LOGICAL_PIN_CASES) {
  test(`logical protocol pins: ${logicalCase.label} is refused by the installed bootstrap before the candidate hook sentinel runs`, () => {
    const fixture = makePinnedBootstrapFixture();
    try {
      assertCleanFixtureReachedSentinel(fixture, logicalCase.label);
      fs.rmSync(fixture.sentinel);
      logicalCase.mutate(fixture.fixtureRoot);
      assertRefusedBeforeCandidateHook(fixture, logicalCase.label, `digest mismatch for ${logicalCase.target}`);
    } finally { fs.rmSync(fixture.world, { recursive: true, force: true }); }
  });
}

test('logical protocol pins: a manifest missing the delegation-mutation-v2 capability is refused before the candidate hook sentinel runs', () => {
  const fixture = makePinnedBootstrapFixture();
  try {
    assertCleanFixtureReachedSentinel(fixture, DELEGATION_MUTATION_CAPABILITY);
    fs.rmSync(fixture.sentinel);

    const generated = JSON.parse(fs.readFileSync(fixture.manifestFile, 'utf8'));
    assert.ok(generated.capabilities.includes(DELEGATION_MUTATION_CAPABILITY), 'the copied real generator must declare delegation-mutation-v2');
    for (const capability of REQUIRED_CAPABILITIES) {
      assert.ok(generated.capabilities.includes(capability), `the generated manifest must retain ${capability}`);
    }
    // Deliberate mutation of THIS private fixture's inert metadata (a negative control) --
    // never a hand-edit of the pinned source manifest or a checked-in golden.
    const digests = JSON.stringify(generated.files);
    const withoutCapability = {
      ...generated,
      capabilities: generated.capabilities.filter((capability) => capability !== DELEGATION_MUTATION_CAPABILITY),
    };
    fs.writeFileSync(fixture.manifestFile, `${JSON.stringify(withoutCapability, null, 2)}\n`);
    assert.strictEqual(
      JSON.stringify(JSON.parse(fs.readFileSync(fixture.manifestFile, 'utf8')).files), digests,
      'removing the capability must leave every source digest intact',
    );

    assertRefusedBeforeCandidateHook(fixture, `missing ${DELEGATION_MUTATION_CAPABILITY}`, DELEGATION_MUTATION_CAPABILITY);
  } finally { fs.rmSync(fixture.world, { recursive: true, force: true }); }
});

test('PID scope capability: old candidates are refused before the installed hook runs', () => {
  const fixture = makePinnedBootstrapFixture();
  try {
    assertCleanFixtureReachedSentinel(fixture, 'pid-scope-v1');
    fs.rmSync(fixture.sentinel);
    const generated = JSON.parse(fs.readFileSync(fixture.manifestFile, 'utf8'));
    assert.ok(generated.capabilities.includes('pid-scope-v1'));
    fs.writeFileSync(fixture.manifestFile, JSON.stringify({
      ...generated, capabilities: generated.capabilities.filter(value => value !== 'pid-scope-v1'),
    }));
    assertRefusedBeforeCandidateHook(fixture, 'missing pid-scope-v1', 'pid-scope-v1');
  } finally { fs.rmSync(fixture.world, { recursive: true, force: true }); }
});

test('logical protocol pins: the clean fixture pins every required file and runs the candidate hook sentinel (positive control)', () => {
  const fixture = makePinnedBootstrapFixture();
  try {
    const manifest = JSON.parse(fs.readFileSync(fixture.manifestFile, 'utf8'));
    assert.strictEqual(manifest.protocolVersion, PROTOCOL_VERSION);
    for (const capability of REQUIRED_CAPABILITIES) {
      assert.ok(manifest.capabilities.includes(capability), `the generated manifest must declare ${capability}`);
    }
    for (const file of REQUIRED_FILES) {
      assert.match(manifest.files[file] || '', /^[a-f0-9]{64}$/, `${file} must be pinned by the copied real generator`);
      assert.strictEqual(manifest.files[file], sha256(path.resolve(fixture.fixtureRoot, REPO_BIN_DIR, file)), `${file} must be pinned to the fixture's own bytes`);
    }
    for (const target of LOGICAL_PIN_TARGETS) {
      assert.ok(fs.existsSync(path.join(fixture.fixtureRoot, REPO_BIN_DIR, target)), `the clean fixture must carry tools/${target} before any mutation`);
    }
    assert.ok(fs.existsSync(fixture.bootstrapDir), 'the pinned bootstrap must be installed in the fixture git dir');
    assert.ok(fs.existsSync(fixture.hookPath), 'the installed pre-commit shim must be the hook this fixture fires');
    // The checker exercised above is the INSTALLED, FROZEN copy of the real protocol
    // implementation, not a candidate-supplied or mocked checker.
    assert.strictEqual(
      fs.readFileSync(path.join(fixture.bootstrapDir, 'test-broker-protocol.js'), 'utf8'),
      fs.readFileSync(path.join(REAL_BIN, 'test-broker-protocol.js'), 'utf8'),
    );

    assertCleanFixtureReachedSentinel(fixture, 'clean fixture');

    const contextsDir = path.join(fixture.brokerDir, 'contexts');
    const records = fs.readdirSync(contextsDir).filter((name) => name.endsWith('.json'));
    assert.ok(records.length >= 1, 'the admitted fixture must register its broker context');
    for (const name of records) {
      // The registered context is persisted as the versioned envelope, so the
      // wire value carries NO top-level rootOwner -- an older already-running pruner sees
      // nothing to liveness-probe and skips the record instead of deleting it.
      const wire = JSON.parse(fs.readFileSync(path.join(contextsDir, name), 'utf8'));
      assert.equal(wire.rootOwner, undefined, 'the on-disk envelope must not expose a top-level rootOwner');
      assert.equal(wire.pid, undefined, 'nor a top-level pid');
      const record = require('../tools/test-broker-context').decodeBrokerRecord(wire, 'context');
      assert.strictEqual(path.resolve(record.brokerDir), path.resolve(fixture.brokerDir), 'the fixture registration must stay inside its private broker directory');
      assert.equal(record.rootOwner.pidScope, require('../tools/test-broker-context').pidScope(), 'the installed registrar stamps its actual observer scope');
    }

    // Pure env manufacture -- no child process, no process.env mutation, no new registration:
    // prove the fixture env drops EVERY inherited Git override git documents (GIT_CONFIG,
    // GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT/GIT_CONFIG_KEY_n/GIT_CONFIG_VALUE_n,
    // GIT_TEMPLATE_DIR, plus the repository-context keys), drops the broker/parent-registry keys,
    // keeps unrelated inherited values and the synthetic PATH, and re-establishes only its own
    // fixed private controls.
    const hostileEnv = {
      PATH: '/synthetic/logical-pin/bin',
      GIT_CONFIG: '/hostile/gitconfig',
      GIT_CONFIG_PARAMETERS: "'core.hooksPath=/hostile/hooks'",
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: '/hostile/hooks',
      GIT_TEMPLATE_DIR: '/hostile/templates',
      GIT_DIR: '/hostile/gitdir',
      GIT_WORK_TREE: '/hostile/worktree',
      GIT_INDEX_FILE: '/hostile/index',
      GIT_PREFIX: 'hostile/',
      GIT_OBJECT_DIRECTORY: '/hostile/objects',
      GIT_COMMON_DIR: '/hostile/common',
      GIT_ALTERNATE_OBJECT_DIRECTORIES: '/hostile/alternates',
      CTM_TEST_BROKER_CONTEXT: '{"hostile":true}',
      CTM_TEST_BROKER_DIR: '/hostile/broker',
      CTM_TEST_BROKER_PROTOCOL_VERSION: '1',
      CTM_TEST_SLOT_RESERVATION: 'hostile-reservation',
      CTM_TEST_PARENT_PROCESS_REGISTRY: '/hostile/parents',
      UNRELATED_INHERITED_KEY: 'must-survive',
    };
    const manufactured = privateFixtureEnv(fixture.fixtureRoot, fixture.brokerDir, fixture.sentinel, hostileEnv);
    assert.strictEqual(manufactured.PATH, '/synthetic/logical-pin/bin', 'the inherited PATH must survive');
    assert.deepEqual(
      Object.keys(manufactured).filter((key) => key.startsWith('GIT_')).sort(),
      ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM'],
      'only the fixture private Git controls may survive a hostile inherited Git environment',
    );
    assert.strictEqual(manufactured.GIT_CONFIG_NOSYSTEM, '1');
    assert.strictEqual(manufactured.GIT_CONFIG_GLOBAL, '/dev/null');
    assert.strictEqual(manufactured.HOME, fixture.fixtureRoot);
    assert.strictEqual(manufactured.XDG_CONFIG_HOME, path.join(fixture.fixtureRoot, '.config'));
    assert.strictEqual(manufactured.CTM_TEST_BROKER_DIR, fixture.brokerDir);
    for (const key of PRIVATE_ENV_KEYS) {
      if (key === 'CTM_TEST_BROKER_DIR') continue;
      assert.ok(!(key in manufactured), `${key} must not survive into the fixture env`);
    }
    assert.strictEqual(manufactured.UNRELATED_INHERITED_KEY, 'must-survive', 'unrelated inherited keys must not be dropped');
  } finally { fs.rmSync(fixture.world, { recursive: true, force: true }); }
});

'use strict';

// The shared FAST pre-commit HOOK FIXTURE, extracted verbatim from tests/fast-precommit.test.js
// so that file keeps real headroom under its 1500-line ratchet (it stood at 1465/1500 after its
// split) and so a second suite can drive the same shell wiring without duplicating it.
//
// It lives in a PLAIN HELPER MODULE, never another *.test.js: a test file cannot be `require`d for its
// helpers without re-registering its tests in the requiring process. Every git spawn
// goes through tools/git-test-env.js; the fixture strips GIT_*
// before it stages anything, so it never touches the real repository.
//
// No project directory is ever spelled here (lint/layout-literal-lint.js): the layout table and the
// package-name map are the only sources of those names.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { sanitizedGitEnv } = require('../../tools/git-test-env');
const { REQUIRED_FILES } = require('../../tools/test-broker-protocol');
const { projectDirs, NAME_TO_PROJECT } = require('../../tools/lib-repo-layout');
const { resolveBinDir } = require('../../packages/shared/repo-root');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const REAL_BIN = resolveBinDir(__dirname, { root: REPO_ROOT });
const REAL_HOOK = path.join(REAL_BIN, 'pre-commit-hook.sh');
const BIN_DIR_NAME = path.basename(REAL_BIN);
const LAYOUT = projectDirs();
const CTM_DIR = LAYOUT.ctm;
const AGENT_ID = NAME_TO_PROJECT.get('@memda/agent');
const AGENT_DIR = LAYOUT[AGENT_ID];
const INSTALLER_ID = NAME_TO_PROJECT.get('@memda/installer');
const INSTALLER_DIR = LAYOUT[INSTALLER_ID];

const MODE_LINE = '[pre-commit] fast mode (land-first): fast checks only; the post-merge verifier runs the full suite. CTM_PRECOMMIT_FULL=1 runs the full gate.';

function sh(cwd, args, env) {
  return execFileSync(args[0], args.slice(1), { cwd, env, encoding: 'utf8' });
}

/** The fixture fast runner: it reports what it was given and reads its verdict from the snapshot. */
function fastRunnerStub() {
  return [
    '#!/usr/bin/env node',
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    'const args = process.argv.slice(2);',
    "console.log('[fast-precommit-stub] args=' + args.join(' '));",
    "const rootArg = args[args.indexOf('--root') + 1];",
    "const mode = fs.existsSync(path.join(rootArg, 'fast-mode'))",
    "  ? fs.readFileSync(path.join(rootArg, 'fast-mode'), 'utf8').trim() : 'GREEN';",
    "if (mode === 'RED') { console.error('[pre-commit] fast: ctm-lint: FAIL (rc=1, 0.1s)'); process.exit(1); }",
 // A mode that exits with the slot broker's ADMISSION_EXIT_CODE (3). tools/fast-precommit.js
 // reads that as INCONCLUSIVE (it judged nothing), so the hook must not call it a failed check.
    "if (mode === 'INCONCLUSIVE') { console.error('[pre-commit] fast: ctm-lint: INCONCLUSIVE (rc=3, broker admission expiry, 0.1s) — the phase judged nothing'); process.exit(3); }",
    "console.log('[pre-commit] fast: ctm-lint: PASS (0.1s)');",
    'process.exit(0);',
    '',
  ].join('\n');
}

/** The fixture commit gate: its verdict is driven by the staged `gate-mode` file. */
function gateStub() {
  return [
    '#!/bin/bash',
    '# MODE_COMMIT MODE_STAGED_SNAPSHOT --plan-base: the hook feature-probes these strings.',
    'set -uo pipefail',
    'ROOT="$(cd "$(dirname "$0")/.." && pwd)"',
    'echo "[test-gate-stub] args=$*"',
    'mode="$(cat "$ROOT/gate-mode" 2>/dev/null || echo GREEN)"',
    'if [ "$mode" = "RED" ]; then echo "[test-gate] VERDICT: FAIL (fixture)" >&2; exit 1; fi',
    'echo "[test-gate] VERDICT: PASS"',
    'exit 0',
    '',
  ].join('\n');
}

function makeHookFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-fast-precommit-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = {
    ...sanitizedGitEnv(),
    GIT_CONFIG_GLOBAL: '/dev/null',
    HOME: root,
    XDG_STATE_HOME: path.join(root, 'state'),
    PATH: `${path.dirname(process.execPath)}:${process.env.PATH}`,
  };
  const binDir = path.join(root, BIN_DIR_NAME);
  sh(root, ['git', 'init', '-q', '-b', 'main'], env);
  sh(root, ['git', 'config', 'user.email', 'fixture@example.com'], env);
  sh(root, ['git', 'config', 'user.name', 'Fixture'], env);
  fs.mkdirSync(binDir, { recursive: true });

 // The broker bootstrap + runner files the hook verifies before it will run anything, copied from
 // the real checkout (the same set tests/program-precheck-mode.test.js copies).
  for (const file of REQUIRED_FILES) {
    const target = path.resolve(root, BIN_DIR_NAME, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.resolve(REAL_BIN, file), target);
  }
  fs.copyFileSync(REAL_HOOK, path.join(binDir, 'pre-commit-hook.sh'));
 // The program-lane decision is a REAL helper the hook shells out to: the fast pre-check path
 // cannot be reached without it.
  fs.copyFileSync(path.join(REAL_BIN, 'program-precheck-mode.js'), path.join(binDir, 'program-precheck-mode.js'));
 // The arm-B checkpoint-receipt check is a REAL script the hook runs early (right after the isolation check),
 // so this fixture copies the file itself, never a stub -- a stub would let a suite pass while the
 // shipped script refuses every arm-B commit, and the hook would otherwise be unable to run it at all.
  fs.copyFileSync(path.join(REAL_BIN, 'checkpoint-receipt-check.js'), path.join(binDir, 'checkpoint-receipt-check.js'));
  for (const file of ['lib-tree-subs.sh', 'deps-doctor.js', 'lib-precommit-sentinel.sh']) {
    fs.copyFileSync(path.join(REAL_BIN, file), path.join(binDir, file));
  }
  fs.writeFileSync(path.join(binDir, 'fast-precommit.js'), fastRunnerStub());
  fs.writeFileSync(path.join(binDir, 'test-gate.sh'), gateStub());
  fs.chmodSync(path.join(binDir, 'test-gate.sh'), 0o755);
 // The isolation check and the privacy scan are not what this fixture covers: stubs, exactly like the sibling suite.
  fs.writeFileSync(path.join(binDir, 'check-isolated-commit.js'), '#!/usr/bin/env node\nprocess.exit(0);\n');
  fs.mkdirSync(path.join(binDir, 'privacy'), { recursive: true });
  fs.writeFileSync(path.join(binDir, 'privacy', 'cli.js'), "#!/usr/bin/env node\nif (process.argv[2] === 'commit-base') process.stdout.write(require('node:child_process').execFileSync('git', ['-C', process.argv[process.argv.indexOf('--repo') + 1], 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim());\nprocess.exit(0);\n");
  sh(root, [process.execPath, path.join(BIN_DIR_NAME, 'test-broker-protocol.js'), '--write-manifest'], env);

  fs.writeFileSync(path.join(root, 'marker.txt'), 'seed\n');
  sh(root, ['git', 'add', '-A'], env);
  sh(root, ['git', 'commit', '-q', '-m', 'seed'], env);
  return { root, env };
}

function runHook(root, env, overrides = {}) {
  try {
    const out = execFileSync('bash', [path.join(root, BIN_DIR_NAME, 'pre-commit-hook.sh')], {
      cwd: root, env: { ...env, ...overrides }, encoding: 'utf8',
    });
    return { status: 0, out };
  } catch (error) {
    return { status: error.status === undefined ? 1 : error.status, out: `${error.stdout || ''}${error.stderr || ''}` };
  }
}

function stage(root, env, files) {
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(root, name), content);
    sh(root, ['git', 'add', name], env);
  }
}

module.exports = {
  REPO_ROOT,
  REAL_BIN,
  REAL_HOOK,
  BIN_DIR_NAME,
  CTM_DIR,
  AGENT_ID,
  AGENT_DIR,
  INSTALLER_ID,
  INSTALLER_DIR,
  MODE_LINE,
  sh,
  fastRunnerStub,
  gateStub,
  makeHookFixture,
  runHook,
  stage,
};

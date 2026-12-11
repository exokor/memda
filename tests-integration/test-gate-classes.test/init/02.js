'use strict';
const S = require('../state');
const writeFixture = require('../parts/01-write-fixture');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { binDirName, resolveBinDir, binScript } = require('../../../packages/shared/repo-root');
// The repo's bin directory NAME ('bin' here, 'tools' in the OSS export) for fixtures that model the repo.
const REPO_BIN_DIR = binDirName(__dirname);
const { projectDirs } = require('../../../tools/lib-repo-layout');
// The CTM project directory is DERIVED from the layout table, never a literal.
const CTM_DIR = projectDirs(S.REPO_ROOT).ctm;
const OLD_TEST_GATE_REV = '0000000000';
const GHOST_LAUNCHER_PID = 999999999;
const GHOST_GATEWAY_PID = 999999998;

S.test('pre-commit rejects a staged snapshot predating the broker protocol', (t) => {
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-precommit-fallback-fixture-'));
  // The fixture's own dir goes when the case ends, pass or fail.
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  const gitEnv = S.gitEnvFor(fixtureRoot);
  S.sh('git', ['init', '-q'], fixtureRoot, gitEnv);
  writeFixture.configureFixtureGit(fixtureRoot);

  fs.mkdirSync(path.join(fixtureRoot, REPO_BIN_DIR), { recursive: true });
  fs.copyFileSync(S.PRE_COMMIT_HOOK, path.join(fixtureRoot, REPO_BIN_DIR, 'pre-commit-hook.sh'));
  fs.chmodSync(path.join(fixtureRoot, REPO_BIN_DIR, 'pre-commit-hook.sh'), 0o755);
  fs.writeFileSync(path.join(fixtureRoot, REPO_BIN_DIR, 'check-isolated-commit.js'), '#!/usr/bin/env node\nprocess.exit(0);\n');
  // The hook refuses a tree without its privacy CLI (fail-closed); the scan is not what this
  // fixture covers, so a clean-scan stub stands in for it, like the isolated-commit stub above.
  fs.mkdirSync(path.join(fixtureRoot, REPO_BIN_DIR, 'privacy'), { recursive: true });
  fs.writeFileSync(path.join(fixtureRoot, REPO_BIN_DIR, 'privacy', 'cli.js'), '#!/usr/bin/env node\nprocess.exit(0);\n');

  // The STALE staged gate: a pre-broker gate that predates --commit entirely
  // (it contains no "MODE_COMMIT"). A tree that carries such a revision reads it;
  // a tree without one synthesizes an equivalent pre-broker gate instead of failing
  // the fixture.
  let staleGate = '#!/bin/bash\n# pre-broker test gate (fixture)\nset -uo pipefail\necho "[test-gate] legacy gate"\nexit 0\n';
  try {
    S.execFileSync('git', ['cat-file', '-e', `${OLD_TEST_GATE_REV}^{commit}`], { cwd: S.REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'ignore', 'ignore'] });
    staleGate = S.execFileSync('git', ['show', `${OLD_TEST_GATE_REV}:tools/test-gate.sh`], { cwd: S.REPO_ROOT, encoding: 'utf8' });
  } catch { /* expected: a tree without that revision uses the synthesized gate above */ }
  assert.doesNotMatch(staleGate, /MODE_COMMIT/, 'fixture premise: the chosen revision must predate --commit');
  fs.writeFileSync(path.join(fixtureRoot, REPO_BIN_DIR, 'test-gate.sh'), staleGate);
  fs.chmodSync(path.join(fixtureRoot, REPO_BIN_DIR, 'test-gate.sh'), 0o755);

  fs.mkdirSync(path.join(fixtureRoot, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(fixtureRoot, 'tests', 'test-contracts.json'), JSON.stringify({ version: 1, contracts: [{ id: 'ctm-server', component: 'ctm', inputs: ['packages/ctm/server.js'], tests: ['packages/ctm/tests-integration/server.test.js'], lane: 'ctm-integration', command: 'fixed runner' }] }));
  fs.mkdirSync(path.join(fixtureRoot, CTM_DIR, 'tests-integration'), { recursive: true });
  fs.writeFileSync(path.join(fixtureRoot, CTM_DIR, 'tests-integration', 'server.test.js'), "require('../server');\n");
  fs.writeFileSync(path.join(fixtureRoot, CTM_DIR, 'server.js'), 'module.exports = {};\n');
  fs.mkdirSync(path.join(fixtureRoot, CTM_DIR), { recursive: true });
  writeFixture.linkDependencies(fixtureRoot, path.join(fixtureRoot, CTM_DIR, 'node_modules'));
  fs.writeFileSync(path.join(fixtureRoot, 'README.md'), 'baseline\n');
  S.sh('git', ['add', '-A'], fixtureRoot, gitEnv);
  S.sh('git', ['commit', '-q', '-m', 'seed'], fixtureRoot, gitEnv);
  // The current checker exists only in the working tree; the staged tree is old.
  for (const file of ['test-broker-context.js', 'test-broker-protocol.js']) {
    fs.copyFileSync(path.join(resolveBinDir(__dirname, { root: S.REPO_ROOT }), file), path.join(fixtureRoot, REPO_BIN_DIR, file));
  }

  const result = (() => {
    try {
      const out = S.execFileSync('bash', [path.join(fixtureRoot, REPO_BIN_DIR, 'pre-commit-hook.sh')], {
        cwd: fixtureRoot,
        env: { ...process.env, ...gitEnv },
        encoding: 'utf8',
      });
      return { status: 0, out };
    } catch (err) {
      return { status: err.status ?? 1, out: `${err.stdout || ''}${err.stderr || ''}` };
    }
  })();

  assert.notEqual(result.status, 0);
  assert.match(result.out, /CLIENT_PROTOCOL_OLD/);
  assert.match(result.out, /staged index is incompatible/);
  assert.doesNotMatch(result.out, /using main's gate against the snapshot/);
});

S.test('browser extra-case selection validates discovery and forwards execution failure', async (t) => {
  const { countCases, runSelectedBrowser, EXCLUDED_CASES } = require('../../../tools/test-browser-selection');
  const projectRoot = path.join(S.REPO_ROOT, CTM_DIR);
  const files = ['tests/rendering/scenarios/state-sync-typing-latency.spec.js'];
  const artifactParent = fs.mkdtempSync(path.join(os.tmpdir(), 'selected-browser-basic-'));
  t.after(() => fs.rmSync(artifactParent, { recursive: true, force: true }));
  assert.throws(() => countCases({}), /inventory/);
  assert.throws(() => countCases({ suites: [], errors: [{ message: 'load failure' }] }), /errors/);
  assert.throws(() => countCases({ suites: [{ specs: [{}] }] }), /inventory/);
  let ran = false;
  const empty = await runSelectedBrowser(files, { projectRoot, artifactParent,
    discover: () => JSON.stringify({ ...writeFixture.selectedDiscovery(projectRoot, files[0]), suites: [] }), execute: () => { ran = true; } });
  assert.equal(empty, 0); assert.equal(ran, false, 'already covered/opt-in cases need no duplicate execution');
  let discoveredArgs;
  const discovery = writeFixture.selectedDiscovery(projectRoot, files[0]);
  const failed = await runSelectedBrowser(files, { projectRoot, artifactParent,
    discover: (_cmd, args) => { discoveredArgs = args; return JSON.stringify(discovery); },
    execute: async (_cmd, args, options) => {
      assert.deepEqual(discoveredArgs.slice(0, -3), args);
      assert.equal(args[args.indexOf('--grep-invert') + 1], EXCLUDED_CASES);
      assert.equal(options.cwd, projectRoot);
      writeFixture.writeSelectedSummary(options, discovery, 'failed');
      return { code: 1, signal: null, error: null };
    },
  });
  assert.equal(failed, 1);
});

S.test('selected browser diagnostics survive later default-output cleanup in private per-run roots', async (t) => {
  const { runSelectedBrowser } = require('../../../tools/test-browser-selection');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'selected-browser-artifacts-'));
  const projectRoot = path.join(root, 'project');
  const artifactParent = path.join(root, 'artifacts');
  const selected = 'tests/rendering/sample.spec.js';
  fs.mkdirSync(path.join(projectRoot, 'tests', 'rendering'), { recursive: true });
  fs.mkdirSync(artifactParent, { mode: 0o700 });
  fs.writeFileSync(path.join(projectRoot, selected), '// selected fixture\n');
  // Real declared deps: the own workspace link under the scratch project, the hoisted one at the
  // scratch root, so Node's own ancestor walk resolves playwright exactly as it does in this tree.
  writeFixture.linkDependencies(root, path.join(projectRoot, 'node_modules'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const report = writeFixture.selectedDiscovery(projectRoot, selected);
  const discovery = JSON.stringify(report);
  const calls = [];
  const chosenOutputs = [];
  const execute = async (_command, args, options) => {
    calls.push({ args, options });
    const output = options.env?.CTM_RENDER_OUTPUT_DIR || path.join(projectRoot, 'test-results');
    chosenOutputs.push(output);
    fs.mkdirSync(output, { recursive: true });
    fs.writeFileSync(path.join(output, 'failure-trace.marker'), 'retained\n');
    writeFixture.writeSelectedSummary(options, report);
    return { code: 0, signal: null, error: null };
  };
  const first = await runSelectedBrowser([selected], { projectRoot, artifactParent, discover: (_command, _args, options) => {
    calls.push({ discovery: true, options });
    return discovery;
  }, execute });
  assert.equal(first, 0);
  const firstOutput = chosenOutputs[0];
  fs.rmSync(path.join(projectRoot, 'test-results'), { recursive: true, force: true });
  fs.mkdirSync(path.join(projectRoot, 'test-results')); fs.rmSync(path.join(projectRoot, 'test-results'), { recursive: true, force: true });
  assert.equal(fs.readFileSync(path.join(firstOutput, 'failure-trace.marker'), 'utf8'), 'retained\n', 'the selected output marker survives cleanup that erased the old default');
  const firstRoot = path.dirname(firstOutput);
  const second = await runSelectedBrowser([selected], { projectRoot, artifactParent, discover: () => discovery, execute });
  assert.equal(second, 0);
  const roots = calls.filter((call) => call.args).map((call) => path.dirname(call.options.env.CTM_RENDER_OUTPUT_DIR));
  assert.equal(new Set(roots).size, 2, 'each invocation owns a distinct artifact root');
  for (const artifactRoot of roots) {
    assert.equal(fs.statSync(artifactRoot).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(artifactRoot, 'playwright-output')).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(artifactRoot, 'discovery.json')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(artifactRoot, 'manifest.json')).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(path.join(artifactRoot, 'discovery.json'), 'utf8'), discovery);
    assert.equal(fs.readFileSync(path.join(artifactRoot, 'playwright-output', 'failure-trace.marker'), 'utf8'), 'retained\n');
  }
  assert.ok(roots.every((artifactRoot) => fs.existsSync(path.join(artifactRoot, 'playwright-output', 'failure-trace.marker'))), 'two later default-output cleanups cannot erase run-owned diagnostics');
  assert.equal(calls.filter((call) => call.discovery).length, 1);
  for (const call of calls.filter((call) => call.options)) {
    assert.ok(path.isAbsolute(call.options.env.CTM_RENDER_OUTPUT_DIR));
    assert.equal(call.options.env.CTM_RENDER_OUTPUT_DIR.includes('test-results'), false);
  }
});

S.test('selected browser artifacts describe empty, failed, and invalid-parent paths without executing a browser', async (t) => {
  const { runSelectedBrowser } = require('../../../tools/test-browser-selection');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'selected-browser-artifact-states-'));
  const projectRoot = path.join(root, 'project');
  const artifactParent = path.join(root, 'artifacts');
  const selected = 'tests/rendering/sample.spec.js';
  fs.mkdirSync(path.join(projectRoot, 'tests', 'rendering'), { recursive: true }); fs.mkdirSync(artifactParent, { mode: 0o700 });
  fs.writeFileSync(path.join(projectRoot, selected), '// selected fixture\n');
  // Real declared deps: the own workspace link under the scratch project, the hoisted one at the
  // scratch root, so Node's own ancestor walk resolves playwright exactly as it does in this tree.
  writeFixture.linkDependencies(root, path.join(projectRoot, 'node_modules'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const report = JSON.stringify(writeFixture.selectedDiscovery(projectRoot, selected));
  const roots = () => fs.readdirSync(artifactParent).map((name) => path.join(artifactParent, name)).sort();
  let executions = 0;
  assert.equal(await runSelectedBrowser([selected], { projectRoot, artifactParent,
    discover: () => JSON.stringify({ ...writeFixture.selectedDiscovery(projectRoot, selected), suites: [] }), execute: () => { executions += 1; } }), 0);
  assert.equal(executions, 0, 'empty discovery executes nothing');
  let emptyManifest = JSON.parse(fs.readFileSync(path.join(roots()[0], 'manifest.json'), 'utf8'));
  assert.equal(emptyManifest.state, 'empty-discovery'); assert.equal(emptyManifest.discoveredCount, 0); assert.equal(emptyManifest.execution, undefined);

  const beforeMalformed = new Set(roots());
  await assert.rejects(runSelectedBrowser([selected], { projectRoot, artifactParent, discover: () => '{broken', execute: () => { executions += 1; } }), /Unexpected token|JSON/);
  const malformedRoot = roots().find((candidate) => !beforeMalformed.has(candidate)); const malformedManifest = JSON.parse(fs.readFileSync(path.join(malformedRoot, 'manifest.json'), 'utf8'));
  assert.equal(malformedManifest.state, 'failed'); assert.equal(fs.readFileSync(path.join(malformedRoot, 'discovery.json'), 'utf8'), '{broken'); assert.equal(executions, 0);

  let beforeTerminal = new Set(roots());
  assert.equal(await runSelectedBrowser([selected], { projectRoot, artifactParent, discover: () => report, execute: async () => ({ code: 1, signal: null, error: null }) }), 3);
  const exitRoot = roots().find((candidate) => !beforeTerminal.has(candidate));
  const exitManifest = JSON.parse(fs.readFileSync(path.join(exitRoot, 'manifest.json'), 'utf8'));
  assert.deepEqual(exitManifest.execution, { code: 1, signal: null, error: null });
  assert.equal(exitManifest.shards[0].verdict, 'inconclusive');
  beforeTerminal = new Set(roots());
  assert.equal(await runSelectedBrowser([selected], { projectRoot, artifactParent, discover: () => report, execute: async () => ({ code: null, signal: 'SIGTERM', error: null }) }), 3);
  const signalRoot = roots().find((candidate) => !beforeTerminal.has(candidate));
  const signalManifest = JSON.parse(fs.readFileSync(path.join(signalRoot, 'manifest.json'), 'utf8'));
  assert.deepEqual(signalManifest.execution, { code: null, signal: 'SIGTERM', error: null });
  assert.equal(signalManifest.shards[0].verdict, 'inconclusive');
  await assert.rejects(runSelectedBrowser([selected], { projectRoot, artifactParent, discover: () => report, execute: async (_command, _args, options) => {
    fs.writeFileSync(path.join(path.dirname(options.env.CTM_RENDER_OUTPUT_DIR), 'manifest.json'), 'foreign\n');
    return { code: 0, signal: null, error: null };
  } }), /EEXIST/);

  let called = false;
  await assert.rejects(runSelectedBrowser([selected], { projectRoot, artifactParent: projectRoot, discover: () => { called = true; return report; }, execute: () => { called = true; } }), /outside the tested project/);
  assert.equal(called, false, 'an invalid artifact parent launches no child');
  const alias = path.join(root, 'alias-into-project'); fs.symlinkSync(projectRoot, alias);
  await assert.rejects(runSelectedBrowser([selected], { projectRoot, artifactParent: alias, discover: () => { called = true; return report; }, execute: () => { called = true; } }), /outside the tested project/);
  assert.equal(called, false, 'a physically aliased artifact parent launches no child');
});

S.test('selected browser diagnostics normalize terminal output and retain phase-specific process failures', async (t) => {
  const { runSelectedBrowser } = require('../../../tools/test-browser-selection');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'selected-browser-terminal-artifacts-'));
  const projectRoot = path.join(root, 'project');
  const artifactParent = path.join(root, 'artifacts');
  const selected = 'tests/rendering/sample.spec.js';
  fs.mkdirSync(path.join(projectRoot, 'tests', 'rendering'), { recursive: true });
  fs.mkdirSync(artifactParent, { mode: 0o700 });
  fs.writeFileSync(path.join(projectRoot, selected), '// selected fixture\n');
  // Real declared deps: the own workspace link under the scratch project, the hoisted one at the
  // scratch root, so Node's own ancestor walk resolves playwright exactly as it does in this tree.
  writeFixture.linkDependencies(root, path.join(projectRoot, 'node_modules'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const report = JSON.stringify(writeFixture.selectedDiscovery(projectRoot, selected));
  const roots = () => fs.readdirSync(artifactParent).map((name) => path.join(artifactParent, name)).sort();
  const nextRoot = (before) => roots().find((candidate) => !before.has(candidate));

  let before = new Set(roots());
  await assert.rejects(runSelectedBrowser([selected], { projectRoot, artifactParent, discover: () => report, execute: async (_command, _args, options) => {
    fs.chmodSync(options.env.CTM_RENDER_OUTPUT_DIR, 0o755);
    const error = new Error('execution callback failed after output'); error.code = 23; throw error;
  } }), /execution callback failed after output/);
  let artifactRoot = nextRoot(before); let manifest = JSON.parse(fs.readFileSync(path.join(artifactRoot, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.execution, { code: 23, signal: null, error: 'execution callback failed after output' });
  assert.equal(manifest.phase, 'execution');
  assert.equal(fs.statSync(path.join(artifactRoot, 'playwright-output')).mode & 0o777, 0o700);

  before = new Set(roots());
  assert.equal(await runSelectedBrowser([selected], { projectRoot, artifactParent, discover: () => report, execute: async (_command, _args, options) => {
    fs.rmSync(options.env.CTM_RENDER_OUTPUT_DIR, { recursive: true, force: true }); return { code: 0, signal: null, error: null };
  } }), 3);
  artifactRoot = nextRoot(before);
  const recreatedOutput = path.join(artifactRoot, 'playwright-output');
  const missingSummaryManifest = JSON.parse(fs.readFileSync(path.join(artifactRoot, 'manifest.json'), 'utf8'));
  assert.equal(missingSummaryManifest.shards[0].verdict, 'inconclusive', 'erased evidence cannot certify successful execution');
  assert.equal(fs.statSync(recreatedOutput).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(recreatedOutput), [], 'recreated output makes no trace claim');

  before = new Set(roots());
  const discoveryError = new Error('discovery child failed'); discoveryError.status = 17; discoveryError.stdout = Buffer.from('{raw discovery stdout}');
  await assert.rejects(runSelectedBrowser([selected], { projectRoot, artifactParent, discover: () => { throw discoveryError; }, execute: () => { throw new Error('must not execute'); } }), /discovery child failed/);
  artifactRoot = nextRoot(before); manifest = JSON.parse(fs.readFileSync(path.join(artifactRoot, 'manifest.json'), 'utf8'));
  assert.equal(manifest.phase, 'discovery-invocation');
  assert.deepEqual(manifest.discoveryFailure, { code: 17, signal: null, error: 'discovery child failed' });
  assert.deepEqual(fs.readFileSync(path.join(artifactRoot, 'discovery.json')), Buffer.from('{raw discovery stdout}'));

  before = new Set(roots());
  const foreignOutput = path.join(root, 'foreign-output'); fs.mkdirSync(foreignOutput, { mode: 0o755 }); fs.chmodSync(foreignOutput, 0o755);
  await assert.rejects(runSelectedBrowser([selected], { projectRoot, artifactParent, discover: () => report, execute: async (_command, _args, options) => {
    fs.rmSync(options.env.CTM_RENDER_OUTPUT_DIR, { recursive: true, force: true }); fs.symlinkSync(foreignOutput, options.env.CTM_RENDER_OUTPUT_DIR); return { code: 0, signal: null, error: null };
  } }), /not an owned directory/);
  artifactRoot = nextRoot(before); manifest = JSON.parse(fs.readFileSync(path.join(artifactRoot, 'manifest.json'), 'utf8'));
  assert.equal(manifest.phase, 'output-normalization');
  assert.equal(fs.statSync(foreignOutput).mode & 0o777, 0o755, 'foreign symlink target permissions remain untouched');

  before = new Set(roots());
  await assert.rejects(runSelectedBrowser([selected], { projectRoot, artifactParent, discover: () => report, execute: async (_command, _args, options) => {
    fs.writeFileSync(path.join(path.dirname(options.env.CTM_RENDER_OUTPUT_DIR), 'manifest.json'), 'foreign\n'); return { code: 0, signal: null, error: null };
  } }), /EEXIST/);
  artifactRoot = nextRoot(before);
  assert.equal(fs.readFileSync(path.join(artifactRoot, 'manifest.json'), 'utf8'), 'foreign\n');
});

S.test('selected browser diagnostics preserve a primary discovery failure when output normalization also fails', async (t) => {
  const { runSelectedBrowser } = require('../../../tools/test-browser-selection');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'selected-browser-combined-failure-'));
  const projectRoot = path.join(root, 'project');
  const artifactParent = path.join(root, 'artifacts');
  const selected = 'tests/rendering/sample.spec.js';
  fs.mkdirSync(path.join(projectRoot, 'tests', 'rendering'), { recursive: true });
  fs.mkdirSync(artifactParent, { mode: 0o700 });
  fs.writeFileSync(path.join(projectRoot, selected), '// selected fixture\n');
  // Real declared deps: the own workspace link under the scratch project, the hoisted one at the
  // scratch root, so Node's own ancestor walk resolves playwright exactly as it does in this tree.
  writeFixture.linkDependencies(root, path.join(projectRoot, 'node_modules'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const roots = () => fs.readdirSync(artifactParent).map((name) => path.join(artifactParent, name));
  const before = new Set(roots());
  const foreignOutput = path.join(root, 'foreign-output'); fs.mkdirSync(foreignOutput, { mode: 0o755 }); fs.chmodSync(foreignOutput, 0o755);
  await assert.rejects(runSelectedBrowser([selected], { projectRoot, artifactParent, discover: (_command, _args, options) => {
    fs.rmSync(options.env.CTM_RENDER_OUTPUT_DIR, { recursive: true, force: true });
    fs.symlinkSync(foreignOutput, options.env.CTM_RENDER_OUTPUT_DIR);
    return '{malformed';
  } }), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.match(error.errors[0].message, /Unexpected token|JSON/);
    assert.match(error.errors[1].message, /not an owned directory/);
    return true;
  });
  const artifactRoot = roots().find((candidate) => !before.has(candidate));
  const manifest = JSON.parse(fs.readFileSync(path.join(artifactRoot, 'manifest.json'), 'utf8'));
  assert.equal(manifest.phase, 'discovery-parse');
  assert.match(manifest.error, /Unexpected token|JSON/);
  assert.deepEqual(manifest.artifactFailures, [{ phase: 'output-normalization', error: 'selected browser output is not an owned directory' }]);
  assert.equal(fs.statSync(foreignOutput).mode & 0o777, 0o755);
});

S.test('planner keeps rendering Node helpers on CTM while browser selection receives only specs', (t) => {
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  writeFixture.commitChange(fixtureRoot, gitEnv, {
    'tests/dynamic-requires.json': JSON.stringify({ version: 1, sites: [] }),
    'packages/ctm/tests/rendering/helpers/render-helper.js': 'module.exports = 1;\n',
    'packages/ctm/tests/rendering/helpers/orphan-reaper.test.js': "module.exports = require(process.env.NODE_HELPER);\n",
    'packages/ctm/tests/rendering/helpers/static-node-helper.test.js': "require('./render-helper');\n",
    'packages/ctm/tests/rendering/shell.spec.js': "require('./helpers/render-helper');\n",
  });

  const { buildPlan, inventory } = require('../../../tools/test-plan');
  const { selectUncuratedBrowserFiles } = require('../../../tools/curated-browser-membership');
  const helper = path.join(fixtureRoot, 'packages/ctm/tests/rendering/helpers/render-helper.js');
  const dynamicNode = 'packages/ctm/tests/rendering/helpers/orphan-reaper.test.js';
  const staticNode = 'packages/ctm/tests/rendering/helpers/static-node-helper.test.js';
  const browserSpec = 'packages/ctm/tests/rendering/shell.spec.js';
  const selectedEntry = (plan, file) => plan.dispositions.find((entry) => entry.file === file);

  fs.writeFileSync(helper, 'module.exports = 2;\n');
  let plan = buildPlan({ root: fixtureRoot, base: 'HEAD', mode: 'worktree' });
  assert.equal(selectedEntry(plan, dynamicNode).disposition, 'run', 'an ordinary unregistered Node dynamic helper self-selects for a pure rendering-helper edit');
  assert.equal(selectedEntry(plan, dynamicNode).project, 'ctm');
  assert.ok(selectedEntry(plan, dynamicNode).reasons.some((reason) => reason.selfDynamic === true));
  assert.equal(selectedEntry(plan, staticNode).disposition, 'run', 'the static Node helper remains selected through its helper edge');
  assert.equal(selectedEntry(plan, staticNode).project, 'ctm');
  assert.equal(selectedEntry(plan, browserSpec).disposition, 'run', 'the browser spec remains selected through its helper edge');
  assert.equal(selectedEntry(plan, browserSpec).project, 'browser');
  assert.deepEqual(selectUncuratedBrowserFiles(plan.dispositions, { component: true }), [browserSpec]);
  assert.ok(inventory(fixtureRoot).includes('packages/ctm/tests/rendering/helpers/orphan-reaper.test.js'), 'the Node helper test remains in runnable inventory');

  fs.writeFileSync(path.join(fixtureRoot, 'tests/dynamic-requires.json'), JSON.stringify({ version: 1, sites: [
    { file: dynamicNode, line: 0, kind: 'argument' },
  ] }));
  plan = buildPlan({ root: fixtureRoot, base: 'HEAD', mode: 'worktree' });
  assert.equal(selectedEntry(plan, dynamicNode).disposition, 'run', 'a declared argument Node helper keeps its raw-count self-selection');
  assert.ok(selectedEntry(plan, dynamicNode).reasons.some((reason) => reason.selfDynamic === true));

  fs.writeFileSync(helper, "module.exports = require(process.env.RENDER_HELPER);\n");
  plan = buildPlan({ root: fixtureRoot, base: 'HEAD', mode: 'worktree' });
  assert.ok(plan.uncertainty.some((entry) => entry.file.endsWith('render-helper.js') && entry.fallback === 'component' && entry.component === 'browser'), 'reachable dynamic rendering helpers retain browser component fallback');

  fs.writeFileSync(helper, 'module.exports = ;\n');
  plan = buildPlan({ root: fixtureRoot, base: 'HEAD', mode: 'worktree' });
  assert.ok(plan.uncertainty.some((entry) => entry.file.endsWith('render-helper.js') && entry.reason.startsWith('scan-error:') && entry.fallback === 'component' && entry.component === 'browser'), 'reachable rendering scan errors retain browser component fallback');
});

S.test('planner JSON preserves mixed rendering-helper and production causes for one browser spec', (t) => {
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  const helper = 'packages/ctm/tests/rendering/helpers/render-helper.js';
  const production = 'packages/ctm/lib/render-production.js';
  const browserSpec = 'packages/ctm/tests/rendering/provenance.spec.js';
  writeFixture.commitChange(fixtureRoot, gitEnv, {
    [production]: 'module.exports = 1;\n',
    [helper]: "module.exports = require('../../../lib/render-production.js');\n",
    [browserSpec]: "require('./helpers/render-helper.js');\n",
  });
  fs.writeFileSync(path.join(fixtureRoot, production), 'module.exports = 2;\n');
  fs.writeFileSync(path.join(fixtureRoot, helper), "module.exports = require('../../../lib/render-production.js');\n// changed\n");

  const raw = S.execFileSync(process.execPath, [path.join(fixtureRoot, REPO_BIN_DIR, 'test-plan.js'), '--root', fixtureRoot, '--base', 'HEAD', '--mode', 'worktree', '--json'], {
    cwd: fixtureRoot,
    env: { ...process.env, ...gitEnv },
    encoding: 'utf8',
  });
  const plan = JSON.parse(raw);
  const entry = plan.dispositions.find((disposition) => disposition.file === browserSpec);

  assert.equal(entry.disposition, 'run', 'selection membership remains unchanged');
  assert.equal(entry.project, 'browser', 'the browser runner retains ownership');
  assert.deepEqual([...entry.reasons].sort((a, b) => a.via.localeCompare(b.via)), [
    { via: helper, depth: 1 },
    { via: production, depth: 2 },
  ].sort((a, b) => a.via.localeCompare(b.via)));
  assert.deepEqual(plan.uncertainty, [], 'provenance retention does not add uncertainty');
});

S.test('curated full-file browser ownership is identical in Playwright and gate subtraction', () => {
  const expected = [
    'scenarios/cell-validation.spec.js',
    'scenarios/column-reflow.spec.js',
    'scenarios/scroll-sanctity.spec.js',
    'scenarios/models-gateways.spec.js',
    'scenarios/resume-narration.spec.js',
    'scenarios/terminal-scroll-native-first.spec.js',
    'scenarios/terminal-scrollback-never-wiped.spec.js',
    'scenarios/terminal-history-top-edge-seam.spec.js',
    'scenarios/conversation-view-no-phantom-space.spec.js',
    'scenarios/conversation-scroll-to-beginning.spec.js',
    'scenarios/sidebar-worker-nesting.spec.js',
    'scenarios/routed-worker-off-pick-chip.spec.js',
    'scenarios/active-computer-filter.spec.js',
    'scenarios/coding-agents-delegated-workers.spec.js',
    'scenarios/review-hub-tree.spec.js',
    'scenarios/review-doc-annotate.spec.js',
    'scenarios/mobile-status-parity.spec.js',
    'scenarios/mobile-scroll-nav.spec.js',
    // phone landscape: the reading anchor across
    // portrait<->landscape, the keyboard and a burst of interleaved resizes.
    'scenarios/mobile-landscape.spec.js',
    // phone landscape: the side-panel tests moved to mobile-landscape-panel.spec.js (1500-line cap);
    // same lane, pinned here in the membership's own order.
    'scenarios/mobile-landscape-panel.spec.js',
    // phone scroll navigation: mobile-scroll-nav.spec.js was split in two (the Prev/Next steps + sticky
    // Show less moved to mobile-scroll-nav-steps.spec.js) to keep both under the 1500-line cap; both stay
    // in the curated lane, pinned here in the membership's own order.
    'scenarios/mobile-scroll-nav-steps.spec.js',
    'scenarios/mobile-home-layout.spec.js',
    'scenarios/mobile-owner-ask-relay.spec.js',
    // Added this member to tools/curated-browser-membership.js but not
    // to this pinned mirror.
    'scenarios/mobile-memda-layout.spec.js',
    'scenarios/mobile-ergonomics.spec.js',
    // Added this member to
    // tools/curated-browser-membership.js but not to this pinned mirror, so this test was RED on
    // HEAD before the entry above touched the same array; restored here to the membership's
    // own order.
    'scenarios/mobile-program-em-door.spec.js',
    'scenarios/mobile-update-notice.spec.js',
    'scenarios/lead-picker-brain-outage.spec.js',
    'scenarios/memda-website.spec.js',
    'scenarios/memda-blog.spec.js', 'scenarios/mobile-cross-box-review.spec.js',
    'scenarios/mobile-unreachable.spec.js',
    'scenarios/setup-plugin-access.spec.js',
    'scenarios/recent-open-reveal.spec.js',
    'scenarios/session-cleanup-search.spec.js', 'scenarios/worktree-delete-progress.spec.js',
    'scenarios/project-name-escape.spec.js',
    'scenarios/turn-activity-strip.spec.js',
    'scenarios/memda-session-activity-panel.spec.js',
    'scenarios/unified-history-seam-select.spec.js',
    'scenarios/conversation-ux-turns.spec.js',
    'scenarios/conversation-ux-scroll.spec.js',
    'scenarios/phone-composer-image-inline.spec.js',
  ];
  const { CURATED_FULL_FILE_MEMBERS, CURATED_PLAYWRIGHT_TEST_MATCH, selectUncuratedBrowserFiles } = require('../../../tools/curated-browser-membership');
  // A curated member is a member of THIS tree only when the tree carries its spec: the site specs live in
  // a tools-only destination, so a tree that is not
  // tools -- the OSS export, and the destination a sync writes -- carries neither spec, and its curated list is
  // free to drop them. Both declared lists are therefore compared over the members the running tree actually
  // carries, which stays exact in both directions for every member it does carry: a member either list adds or
  // drops, or a Playwright project that disagrees, still fails here. The spec directory is resolved through the
  // project-directory helper (packages/ctm/ moves to packages/ctm/ in the export), never a literal, and
  // the pinned list above stays the full tools-layout expectation.
  const renderingDir = path.join(require('../../../tools/lib-repo-layout').projectDirs(S.REPO_ROOT).ctm, 'tests', 'rendering');
  const carried = (list) => list.filter((spec) => fs.existsSync(path.join(S.REPO_ROOT, renderingDir, spec)));
  assert.deepEqual(carried(CURATED_PLAYWRIGHT_TEST_MATCH), carried(expected));
  const config = require('../../../packages/ctm/tests/rendering/playwright.config.js');
  const curated = config.projects.find((project) => project.name === 'curated');
  assert.deepEqual(carried(curated?.testMatch || []), carried(expected));

  const gate = fs.readFileSync(S.GATE, 'utf8');
  const start = gate.indexOf('planned_browser_command() {');
  const end = gate.indexOf('\n}\n\n# G2', start);
  assert.ok(start >= 0 && end > start, 'planned browser projector must exist');
  const projector = gate.slice(start, end);
  assert.match(projector, /curated-browser-membership[.]js/);
  assert.match(projector, /selectUncuratedBrowserFiles/);
  assert.deepEqual(selectUncuratedBrowserFiles([
    ...CURATED_FULL_FILE_MEMBERS.map((file) => ({ project: 'browser', disposition: 'run', file })),
    { project: 'browser', disposition: 'run', file: 'packages/ctm/tests/rendering/scenarios/state-sync-typing-latency.spec.js' },
    { project: 'browser', disposition: 'run', file: 'packages/ctm/tests/rendering/scenarios/unknown-browser-contract.spec.js' },
    { project: 'browser', disposition: 'skip', file: 'packages/ctm/tests/rendering/scenarios/unselected.spec.js' },
  ]), [
    'packages/ctm/tests/rendering/scenarios/state-sync-typing-latency.spec.js',
    'packages/ctm/tests/rendering/scenarios/unknown-browser-contract.spec.js',
  ], 'partial cat and unknown full files remain eligible; only exact curated full files are subtracted');

  const packageJson = JSON.parse(fs.readFileSync(path.join(S.REPO_ROOT, 'packages/ctm/package.json'), 'utf8'));
  assert.doesNotMatch(packageJson.scripts['test:render:smoke:curated'], /curated-paused-indexer/);
  assert.equal(fs.existsSync(path.join(S.REPO_ROOT, 'packages/ctm/tests/rendering/scenarios/terminal-history-v3-lifecycle.spec.js')), false);
  assert.doesNotMatch(fs.readFileSync(path.join(S.REPO_ROOT, 'packages/ctm/tests/rendering/playwright.config.js'), 'utf8'), /name: 'curated-paused-indexer'/);
});

S.test('planned browser projector subtracts only curated full files', (t) => {
  const { CURATED_FULL_FILE_MEMBERS } = require('../../../tools/curated-browser-membership');
  const gate = fs.readFileSync(S.GATE, 'utf8');
  const start = gate.indexOf('planned_browser_command() {');
  const end = gate.indexOf('\n}\n\n# G2', start);
  assert.ok(start >= 0 && end > start, 'planned browser projector must exist');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'curated-browser-projector-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scriptRoot = path.join(root, 'script-root');
  const gateTmp = path.join(root, 'gate-tmp');
  fs.mkdirSync(path.join(scriptRoot, REPO_BIN_DIR), { recursive: true });
  fs.mkdirSync(gateTmp, { recursive: true });
  fs.copyFileSync(binScript('curated-browser-membership.js', __dirname, { root: S.REPO_ROOT }), path.join(scriptRoot, REPO_BIN_DIR, 'curated-browser-membership.js'));
  const scriptPath = path.join(root, 'projector.sh');
  fs.writeFileSync(scriptPath, gate.slice(start, end + 2) + '\n');

  const cat = 'packages/ctm/tests/rendering/scenarios/state-sync-typing-latency.spec.js';
  const unknown = 'packages/ctm/tests/rendering/scenarios/unknown-browser-contract.spec.js';
  const unselected = 'packages/ctm/tests/rendering/scenarios/unselected.spec.js';
  const planPath = path.join(root, 'plan.json');
  const dispositions = [
    ...CURATED_FULL_FILE_MEMBERS.map((file) => ({ project: 'browser', disposition: 'run', file })),
    { project: 'browser', disposition: 'run', file: cat },
    { project: 'browser', disposition: 'run', file: unknown },
    { project: 'browser', disposition: 'skip', file: unselected },
  ];

  function project(component = false) {
    fs.writeFileSync(planPath, JSON.stringify({
      dispositions,
      uncertainty: component ? [{ fallback: 'component', component: 'browser' }] : [],
    }));
    return S.execFileSync('bash', ['-c', 'source "$1"; planned_browser_command', 'bash', scriptPath], {
      cwd: root,
      env: { ...process.env, ROOT: root, SCRIPT_ROOT: scriptRoot, GATE_TMP: gateTmp, PLAN_FILE: planPath },
      encoding: 'utf8', timeout: 10_000,
    });
  }

  const normal = project();
  assert.match(normal, /state-sync-typing-latency\.spec\.js/);
  assert.match(normal, /unknown-browser-contract\.spec\.js/);
  assert.doesNotMatch(normal, /unselected\.spec\.js/);
  for (const file of CURATED_FULL_FILE_MEMBERS) {
    assert.doesNotMatch(normal, new RegExp(file.replace('packages/ctm/tests/rendering/', '').replace(/[.]/g, '\\.')));
  }

  const component = project(true);
  assert.match(component, /state-sync-typing-latency\.spec\.js/);
  assert.match(component, /unknown-browser-contract\.spec\.js/);
  assert.match(component, /unselected\.spec\.js/,
    'browser component fallback retains a non-impacted non-curated file');
  for (const file of CURATED_FULL_FILE_MEMBERS) {
    assert.doesNotMatch(component, new RegExp(file.replace('packages/ctm/tests/rendering/', '').replace(/[.]/g, '\\.')));
  }
});


S.test('broad infrastructure gate still runs selected root tests outside its curated substrate', (t) => {
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  writeFixture.commitChange(fixtureRoot, gitEnv, { 'tests/new-root-regression.test.js': "require('node:test')('regression', () => {});\n" });
  const phases = writeFixture.writePhasesFile(fixtureRoot, { ...S.FAST_STUBS, 'root-selected': 'echo MARK_ROOTEXTRA; exit 7' });
  const result = writeFixture.runGate(fixtureRoot, gitEnv, ['--commit', '--staged-snapshot', '--phases-file', phases]);
  assert.equal(result.status, 1);
  assert.match(result.out, /MARK_TESTSUBSTRATE/);
  assert.match(result.out, /MARK_ROOTEXTRA/);
  assert.match(result.out, /VERDICT: FAIL/);
});


S.test('fast changed routing builds and executes a plan outside commit mode', (t) => {
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  S.sh('git', ['branch', '-M', 'main'], fixtureRoot, gitEnv);
  S.sh('git', ['checkout', '-qb', 'subject'], fixtureRoot, gitEnv);
  writeFixture.commitChange(fixtureRoot, gitEnv, { 'packages/ctm/tests/pure.test.js': "require('node:test')('pure', () => {});\n" });
  const phases = writeFixture.writePhasesFile(fixtureRoot, S.FAST_STUBS);
  const result = writeFixture.runGate(fixtureRoot, gitEnv, ['--fast', '--changed', '--phases-file', phases]);
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /MARK_CTMSELECTED/);
  assert.doesNotMatch(result.out, /MARK_CTMUNIT|MARK_CTMCHANGED/);
  assert.match(result.out, /MARK_CTMRENDERCURATED/);
  assert.match(result.out, /VERDICT: PASS/);
});


S.test('lint configuration alone retains its lint obligation without inventing a broad test sweep', (t) => {
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  writeFixture.commitChange(fixtureRoot, gitEnv, { 'packages/ctm/lint/example-baseline.json': '{}\n' });
  const phases = writeFixture.writePhasesFile(fixtureRoot, S.FAST_STUBS);
  const result = writeFixture.runGate(fixtureRoot, gitEnv, ['--commit', '--staged-snapshot', '--phases-file', phases]);
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /MARK_CTMLINT/);
  assert.doesNotMatch(result.out, /MARK_CTMUNIT|MARK_CTMCHANGED|MARK_MEMDAUNIT|planner fallback: broad/);
  writeFixture.assertSyntheticCoverage(result, fixtureRoot, ['packages/ctm/tests-integration/server.test.js'], 'ctm-selected');
});

// The planner banner must separate the DIRECT impact rows from
// the canonical REQUIRED Node file contracts the runner actually executes. The two
// differ here: a real source test is reached directly, while an unknown metadata input
// widens the whole ctm component. The count is read from the SAME consumer
// (tools/test-plan-consumer.js#requiredPlanFiles) the runner uses -- never a duplicate
// predicate -- and the retired pre-push ownership wording is gone.
S.test('planner banner separates direct-impact contracts from canonical required Node file contracts', (t) => {
  const { requiredPlanFiles } = require('../../../tools/test-plan-consumer');
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  writeFixture.commitChange(fixtureRoot, gitEnv, {
    'packages/ctm/lib/producer.js': 'module.exports = 1;\n',
    'packages/ctm/tests/dependent.test.js': "require('../lib/producer');\n",
    'packages/ctm/lint/unknown-metadata.json': '{}\n',
  });
  const phases = writeFixture.writePhasesFile(fixtureRoot, S.FAST_STUBS);
  const result = writeFixture.runGate(fixtureRoot, gitEnv, ['--commit', '--staged-snapshot', '--phases-file', phases]);
  assert.equal(result.status, 0, result.out);
  const banner = result.out.match(/\[test-gate\] planner: (\d+) direct-impact contracts; (\d+) required Node file contracts \(browser lanes reported separately\)/);
  assert.ok(banner, `expected the planner banner to distinguish direct impact from required contracts:\n${result.out}`);
  const directCount = Number(banner[1]);
  const requiredCount = Number(banner[2]);
  assert.ok(requiredCount > directCount, 'unknown metadata widens the required Node file set beyond the direct-impact rows');

  const resultsDir = path.join(fixtureRoot, 'tests', '.results');
  const planFiles = fs.readdirSync(resultsDir).filter((file) => file.startsWith('plan-') && file.endsWith('.json'));
  assert.equal(planFiles.length, 1, `expected exactly one plan-*.json, found: ${planFiles.join(', ')}`);
  const plan = JSON.parse(fs.readFileSync(path.join(resultsDir, planFiles[0]), 'utf8'));
  assert.equal(directCount, plan.dispositions.filter((row) => row.disposition === 'run').length);
  const canonical = requiredPlanFiles(plan);
  assert.equal(requiredCount, canonical.length, 'the banner count is the canonical required-set size the runner uses');
  assert.ok(canonical.includes('packages/ctm/tests/dependent.test.js'), 'the direct real dependency stays required');
  assert.ok(canonical.includes('packages/ctm/tests-integration/server.test.js'), 'the component fallback widens to the fixture ctm inventory');
  assert.doesNotMatch(result.out, /pre-push/, 'the retired pre-push ownership wording is removed');
});


S.test('fast changed infrastructure retains broad project lanes even when the graph maps its only direct dependent', (t) => {
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  writeFixture.commitChange(fixtureRoot, gitEnv, {
    [`${REPO_BIN_DIR}/test-local-policy.js`]: 'module.exports = 1;\n',
    'tests/local-policy.test.js': `require('../${REPO_BIN_DIR}/test-local-policy');\n`,
  });
  S.sh('git', ['branch', '-M', 'main'], fixtureRoot, gitEnv);
  S.sh('git', ['checkout', '-qb', 'subject'], fixtureRoot, gitEnv);
  writeFixture.commitChange(fixtureRoot, gitEnv, { [`${REPO_BIN_DIR}/test-local-policy.js`]: 'module.exports = 2;\n' });
  const phases = writeFixture.writePhasesFile(fixtureRoot, { ...S.FAST_STUBS, 'root-selected': 'echo MARK_ROOTEXTRA' });
  const result = writeFixture.runGate(fixtureRoot, gitEnv, ['--fast', '--changed', '--phases-file', phases]);
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /shell fallback: broad/);
  assert.doesNotMatch(result.out, /planner fallback: broad/);
  assert.match(result.out, /MARK_CTMUNIT/);
  assert.match(result.out, /MARK_MEMDAUNIT/);
  assert.match(result.out, /MARK_ROOTEXTRA/);
  const report = writeFixture.assertSyntheticCoverage(result, fixtureRoot, ['tests/local-policy.test.js'], 'root-selected');
  const plan = JSON.parse(fs.readFileSync(report.planPath, 'utf8'));
  assert.deepEqual(plan.uncertainty, [], 'class-only shell widening does not invent planner uncertainty');
});

S.test('every GATE_INFRASTRUCTURE_PATHS entry exists in the repo tree', () => {
  const { GATE_INFRASTRUCTURE_PATHS } = require('../../../tools/test-plan');
  for (const entry of GATE_INFRASTRUCTURE_PATHS) assert.ok(fs.existsSync(path.join(S.REPO_ROOT, entry)), `${entry} is listed as gate infrastructure but does not exist`);
});




// ---------------------------------------------------------------------------
// Plan
// persistence, the honest per-project summary line, and the single-diff gate.
// This file is the nearest existing REAL-bin/test-gate.sh fixture-driven
// meta-test (makeGateFixture/runGate), so these live here instead of in a new
// file (file-count ceiling, tools/test-file-count-lint.js).
// ---------------------------------------------------------------------------

// The full CTM/memda runner trees (bin/run-test-suite.js and its own
// dependency graph) are deliberately NOT copied into makeGateFixture()'s
// throwaway repo (only test-gate.sh + its libs + the planner), so a lane
// cannot really execute run-test-suite.js here. --plan's threading into a REAL
// receipt's planPath is proven end to end, against the real project trees, by
// packages/ctm/tests-integration/run-test-suite-args.test.js and
// packages/agent/tests-integration/run-hermetic-quarantine.test.js. This test proves
// the gate-owned half: exactly one persisted plan with the right shape, and
// (at the source level) that plan_phase_command threads --plan into both
// project lanes' real generated command.
S.test('a --commit run persists exactly one plan-*.json under tests/.results/ with the honest-summary fields', () => {
  writeFixture.cleanLockDir();
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  writeFixture.commitChange(fixtureRoot, gitEnv, {
    'packages/ctm/tests/leaf.test.js': "require('node:test')('leaf', () => {});\n",
  });
  const phasesFile = writeFixture.writePhasesFile(fixtureRoot, S.FAST_STUBS);

  const result = writeFixture.runGate(fixtureRoot, gitEnv, ['--commit', '--staged-snapshot', '--phases-file', phasesFile]);

  assert.strictEqual(result.status, 0, `expected PASS; output:\n${result.out}`);
  assert.doesNotMatch(result.out, /SyntaxError/);
  assert.doesNotMatch(result.out, /browser contracts deferred to pre-push lane:\s*selected\s*(?:\r?\n|$)/,
    'an empty or malformed browser count must not be reported as selected');
  const resultsDir = path.join(fixtureRoot, 'tests', '.results');
  const planFiles = fs.readdirSync(resultsDir).filter((f) => f.startsWith('plan-') && f.endsWith('.json'));
  assert.equal(planFiles.length, 1, `expected exactly one plan-*.json, found: ${planFiles.join(', ')}`);
  const plan = JSON.parse(fs.readFileSync(path.join(resultsDir, planFiles[0]), 'utf8'));
  assert.equal(plan.version, 1);
  assert.ok(Array.isArray(plan.classes));
  assert.ok(plan.selectedByProject && typeof plan.selectedByProject === 'object');
  assert.ok(plan.inventorySizes && typeof plan.inventorySizes === 'object');
  assert.equal(typeof plan.plannerMs, 'number');
  assert.ok(plan.graph && typeof plan.graph.cacheHit === 'boolean');
});

S.test('browser-count projection validates its actual expression, exit status and nonempty numeric output', (t) => {
  const { fixtureRoot } = writeFixture.makeGateFixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  const planPath = path.join(fixtureRoot, '.git', 'browser-count-plan.json');
  fs.writeFileSync(planPath, JSON.stringify({ uncertainty: [], dispositions: [
    { project: 'browser', disposition: 'run' },
    { project: 'browser', disposition: 'run' },
    { project: 'ctm', disposition: 'run' },
    { project: 'browser', disposition: 'not-impacted' },
  ] }));
  const source = fs.readFileSync(S.GATE, 'utf8');
  const anchor = source.indexOf('# Browser selection is downstream');
  const start = source.indexOf('\nBROWSER_CMD=""', anchor);
  const end = source.indexOf('\nif [ "$MODE_COMMIT" -eq 1 ]', start);
  assert.ok(anchor >= 0 && start > anchor && end > start, 'exercise the actual parent projection block');
  const projection = source.slice(start, end);
  const scenarios = [
    { name: 'real expression', node: '', expected: '2 0' },
    { name: 'empty successful output', node: 'node() { return 0; }', expected: '0 1' },
    { name: 'nonzero command', node: 'node() { return 7; }', expected: '0 1' },
    { name: 'numeric output with nonzero exit', node: 'node() { printf 2; return 7; }', expected: '0 1' },
    { name: 'malformed successful output', node: 'node() { printf invalid; }', expected: '0 1' },
    { name: 'known zero', node: 'node() { printf 0; }', expected: '0 0' },
  ];
  for (const scenario of scenarios) {
    const output = S.execFileSync('bash', ['-c', [
      'set -u', 'PLAN_BUILT=1', 'PLAN_FILE="$1"', 'GATE_TMP="$2"', scenario.node,
      projection, 'printf "%s %s\\n" "$PLAN_BROWSER_COUNT" "$BROWSER_PROJECTION_FAILED"',
    ].join('\n'), 'browser-count-control', planPath, path.join(fixtureRoot, '.git')], {
      encoding: 'utf8', env: { PATH: process.env.PATH },
    });
    assert.equal(output.trim(), scenario.expected, scenario.name);
  }
});

S.test('prepared CTM and Memda commands receive the exact persisted plan and invocation', (t) => {
  writeFixture.cleanLockDir();
  const { fixtureRoot, gitEnv } = writeFixture.makeForwardingGateFixture(t);
  const capture = path.join(fixtureRoot, '.git', 'argv.jsonl');
  S.sh('git', ['branch', '-M', 'main'], fixtureRoot, gitEnv);
  const contractsPath = path.join(fixtureRoot, 'tests', 'test-contracts.json');
  const contracts = JSON.parse(fs.readFileSync(contractsPath, 'utf8'));
  contracts.contracts.push({
    id: 'memda-forwarding-owner',
    component: 'memda',
    inputs: ['packages/agent/server.js'],
    tests: ['packages/agent/tests-integration/forwarding-bridge.test.js'],
    lane: 'memda-integration',
    command: 'fixed runner metadata; never executed',
  });
  writeFixture.commitChange(fixtureRoot, gitEnv, {
    'tests/test-contracts.json': JSON.stringify(contracts),
    'packages/agent/server.js': 'module.exports = {};\n',
    'packages/agent/tests-integration/forwarding-bridge.test.js': "require('../server');\nrequire('node:test')('selected bridge integration', () => {});\n",
  });
  S.sh('git', ['checkout', '-qb', 'subject'], fixtureRoot, gitEnv);
  writeFixture.commitChange(fixtureRoot, gitEnv, {
    'packages/ctm/server.js': 'module.exports = { changed: true };\n',
    'packages/agent/server.js': 'module.exports = { changed: true };\n',
  });
  const phasesFile = writeFixture.writePhasesFile(fixtureRoot, {
    'doc-lint': 'true', 'ctm-lint': 'true', 'memda-lint': 'true',
    'ctm-render-smoke-image': 'true', 'ctm-render-smoke-curated': 'true',
  });
  const result = writeFixture.runGate(fixtureRoot, gitEnv, ['--fast', '--changed', '--no-cache', '--phases-file', phasesFile], {
    GATE_ARGV_CAPTURE: capture,
  });
  assert.equal(result.status, 0, result.out);

  const planFiles = fs.readdirSync(path.join(fixtureRoot, 'tests', '.results'))
    .filter((name) => name.startsWith('plan-') && name.endsWith('.json'));
  assert.equal(planFiles.length, 1, `expected one persisted plan, found ${planFiles.length}`);
  const planPath = fs.realpathSync(path.join(fixtureRoot, 'tests', '.results', planFiles[0]));
  assert.ok(path.isAbsolute(planPath));
  const calls = writeFixture.readArgvCapture(capture);
  const selectedCommands = [
    { kind: 'ctm-runner', phase: 'ctm-selected', file: 'packages/ctm/tests-integration/server.test.js' },
    { kind: 'memda-hermetic', phase: 'memda-selected', file: 'packages/agent/tests-integration/forwarding-bridge.test.js' },
  ];
  for (const { kind, phase, file } of selectedCommands) {
    const selectedCalls = calls.filter((entry) => {
      if (entry.kind !== kind) return false;
      const index = entry.args.indexOf('--gate-invocation');
      if (index < 0 || typeof entry.args[index + 1] !== 'string') return false;
      const requestPath = path.join(entry.args[index + 1], 'request.json');
      return fs.existsSync(requestPath) && JSON.parse(fs.readFileSync(requestPath, 'utf8')).phase === phase;
    });
    assert.equal(selectedCalls.length, 1, `expected one actual ${phase} command: ${JSON.stringify(calls)}`);
    const [call] = selectedCalls;
    const planIndexes = call.args.flatMap((arg, index) => arg === '--plan' ? [index] : []);
    const invocationIndexes = call.args.flatMap((arg, index) => arg === '--gate-invocation' ? [index] : []);
    assert.equal(planIndexes.length, 1, `${phase} forwards exactly one plan: ${call.args}`);
    assert.equal(invocationIndexes.length, 1, `${phase} forwards exactly one invocation: ${call.args}`);
    assert.equal(call.args[planIndexes[0] + 1], planPath, `${phase} receives the exact absolute persisted plan`);
    const invocationPath = call.args[invocationIndexes[0] + 1];
    assert.ok(typeof invocationPath === 'string' && invocationPath.length > 0, `${phase} invocation path is nonempty`);
    const request = JSON.parse(fs.readFileSync(path.join(invocationPath, 'request.json'), 'utf8'));
    const started = JSON.parse(fs.readFileSync(path.join(invocationPath, 'started.json'), 'utf8'));
    assert.equal(request.phase, phase);
    assert.equal(request.planPath, planPath, `${phase} invocation binds the same persisted plan`);
    assert.equal(started.invocationId, request.invocationId, `${phase} start record belongs to the prepared invocation`);
    assert.ok(started.requestedFiles.includes(file), `${phase} start record contains the intended project-relative owner`);
    // Strip the workspace directory (the layout's own answer, not a literal first segment):
    // the layout table owns the spelling (tools/lib-repo-layout.js), never a literal.
    const { owningDirectory, layoutFor } = require('../../../tools/lib-repo-layout');
    const owning = owningDirectory(file, layoutFor(S.REPO_ROOT));
    const projectFile = owning === null ? file : file.slice(owning.length + 1);
    assert.ok(call.args.includes(projectFile), `${phase} argv names the intended project-relative owner`);
  }
});

S.test('the summary prints one "[test-gate] plan <project>: N of M selected (reasons: ...) fallback: ..." line per project with a nonzero inventory', () => {
  writeFixture.cleanLockDir();
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  writeFixture.commitChange(fixtureRoot, gitEnv, {
    'packages/ctm/server.js': 'module.exports = { changed: true };\n',
  });
  const phasesFile = writeFixture.writePhasesFile(fixtureRoot, S.FAST_STUBS);

  const result = writeFixture.runGate(fixtureRoot, gitEnv, ['--commit', '--staged-snapshot', '--phases-file', phasesFile]);

  assert.strictEqual(result.status, 0, `expected PASS; output:\n${result.out}`);
  assert.match(result.out, /\[test-gate\] plan ctm: \d+ of \d+ selected \(reasons: reach \d+, contract \d+, self \d+\) fallback: (none|component|broad)/);
  // One graph reparse/cache line per run, not per project.
  assert.match(result.out, /\[test-gate\] graph: reparsed \d+ \/ cached \d+/);
  const graphLineCount = (result.out.match(/\[test-gate\] graph: reparsed \d+ \/ cached \d+/g) || []).length;
  assert.equal(graphLineCount, 1, 'the graph reparse/cache line prints exactly once per run, never once per project');
});

S.test('--commit --no-lock issues exactly one `git diff` invocation for the whole gate', () => {
  writeFixture.cleanLockDir();
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  writeFixture.commitChange(fixtureRoot, gitEnv, {
    'packages/ctm/tests/leaf.test.js': "require('node:test')('leaf', () => {});\n",
  });
  const phasesFile = writeFixture.writePhasesFile(fixtureRoot, S.FAST_STUBS);

  const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-git-diff-shim-'));
  const logFile = path.join(shimDir, 'diff-calls.log');
  const realGit = S.execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(shimDir, 'git'), `#!/bin/bash\nif [ "$1" = "diff" ]; then echo "diff $*" >> "${logFile}"; fi\nexec "${realGit}" "$@"\n`);
  fs.chmodSync(path.join(shimDir, 'git'), 0o755);

  const result = writeFixture.runGate(fixtureRoot, gitEnv, ['--commit', '--staged-snapshot', '--phases-file', phasesFile, '--no-lock'], {
    PATH: `${shimDir}:${process.env.PATH}`,
  });

  assert.strictEqual(result.status, 0, `expected PASS; output:\n${result.out}`);
  const calls = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean) : [];
  fs.rmSync(shimDir, { recursive: true, force: true });
  assert.equal(calls.length, 1, `expected exactly one git diff invocation, got:\n${calls.join('\n')}`);
});

S.test('plain --commit (no --staged-snapshot, uncommitted worktree delta) also issues exactly one `git diff`', () => {
  writeFixture.cleanLockDir();
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  // Uncommitted (not committed) change -- this is the base=HEAD, mode=worktree
  // path where the planner's own three-dot diff (`HEAD...HEAD`, always empty)
  // is skipped entirely, so only its `git diff HEAD` call remains.
  // The uncommitted change sits inside the CTM project, whose directory name the layout table owns
  // (from the layout table -- never a literal).
  writeFixture.writeFixtureFile(fixtureRoot,
    `${require('../../../tools/lib-repo-layout').projectDirs(S.REPO_ROOT).ctm}/tests/uncommitted.test.js`,
    "require('node:test')('uncommitted', () => {});\n");
  const phasesFile = writeFixture.writePhasesFile(fixtureRoot, S.FAST_STUBS);

  const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-git-diff-shim-worktree-'));
  const logFile = path.join(shimDir, 'diff-calls.log');
  const realGit = S.execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(shimDir, 'git'), `#!/bin/bash\nif [ "$1" = "diff" ]; then echo "diff $*" >> "${logFile}"; fi\nexec "${realGit}" "$@"\n`);
  fs.chmodSync(path.join(shimDir, 'git'), 0o755);

  const result = writeFixture.runGate(fixtureRoot, gitEnv, ['--commit', '--phases-file', phasesFile, '--no-lock'], {
    PATH: `${shimDir}:${process.env.PATH}`,
  });

  assert.strictEqual(result.status, 0, `expected PASS; output:\n${result.out}`);
  const calls = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean) : [];
  fs.rmSync(shimDir, { recursive: true, force: true });
  assert.equal(calls.length, 1, `expected exactly one git diff invocation, got:\n${calls.join('\n')}`);
});

// ---------------------------------------------------------------------------
// blog demo teardown (tools/blog-demo/stop.sh)
//
// A COPY of stop.sh runs in a throwaway tree under os.tmpdir() with a stubbed
// node-bin.sh, sandbox.js --inspect, ps, lsof, kill and sleep, so the script's
// own decisions are observable as call logs and no real process, listener,
// port or path is ever touched. `kill` is a bash builtin, so the stub is
// reached through BASH_ENV -- the startup file of the very shell that runs
// stop.sh -- and the pids the fixture reports cannot exist on any host, so even
// a stray real `kill` would signal nothing.
// ---------------------------------------------------------------------------

S.BLOG_DEMO_STOP = path.join(S.REPO_ROOT, 'scripts', 'blog-demo', 'stop.sh');
// The blog-demo rig is SITE-ONLY: the export routes tools/ -> tools/ but does not carry the
// blog-demo tree, so the four stop.sh worlds below have no script to copy there.
const HAS_BLOG_DEMO_STOP = fs.existsSync(S.BLOG_DEMO_STOP);



S.test('blog demo stop.sh: a gone, recycled or unverifiable launcher runs no port cleanup and signals nothing', (t) => {
  if (!HAS_BLOG_DEMO_STOP) { t.skip('blog-demo rig not in this tree'); return; }
  const violations = [];
  for (const verdict of ['gone', 'mismatch', 'unknown']) {
    const world = writeFixture.makeBlogDemoStopWorld(t, { launcherVerdict: verdict });
    const result = writeFixture.runBlogDemoStop(world);
    const cleanup = writeFixture.readCallLog(world.calls);
    const signals = writeFixture.readCallLog(world.kills);
    if (cleanup.length) violations.push(`${verdict}: ctm-dev-cleanup ran with ${JSON.stringify(cleanup)}`);
    if (signals.length) violations.push(`${verdict}: signalled ${JSON.stringify(signals)}`);
    if (verdict === 'unknown') {
      // An unreadable identity is the fail-closed case: it stops before any teardown step.
      if (!/identity could not be verified/.test(result.out)) violations.push(`${verdict}: no fail-closed message in ${JSON.stringify(result.out)}`);
      if (result.status !== 2) violations.push(`${verdict}: exit ${result.status}, expected 2`);
    } else {
      if (!/not running port-based dev cleanup/.test(result.out)) violations.push(`${verdict}: no not-verified notice in ${JSON.stringify(result.out)}`);
      if (result.status !== 0) violations.push(`${verdict}: exit ${result.status}, expected 0`);
    }
  }
  assert.deepEqual(violations, []);
});

S.test('blog demo stop.sh: a matching identity whose command or environment is not this run is refused without cleanup', (t) => {
  if (!HAS_BLOG_DEMO_STOP) { t.skip('blog-demo rig not in this tree'); return; }
  const foreign = writeFixture.makeBlogDemoStopWorld(t, { launcherVerdict: 'matches' });
  // Same pid, same start time, but the command is not this checkout's launcher at all.
  writeFixture.writeProcessCommand(foreign, GHOST_LAUNCHER_PID, `/bin/bash /somewhere/else/launch.sh MEMDA_DEV_DIR=${path.join(foreign.world, 'other-dev')}`);
  const foreignRun = writeFixture.runBlogDemoStop(foreign);
  assert.match(foreignRun.out, /is not this checkout's dev launcher/, foreignRun.out);
  assert.deepEqual(writeFixture.readCallLog(foreign.calls), [], 'a foreign launcher must not authorize a port-based cleanup');
  assert.deepEqual(writeFixture.readCallLog(foreign.kills), [], 'a foreign launcher must not be signalled');

  const otherInstance = writeFixture.makeBlogDemoStopWorld(t, { launcherVerdict: 'matches' });
  writeFixture.writeProcessCommand(otherInstance, GHOST_LAUNCHER_PID, `/bin/bash ${otherInstance.root}/bin/dev.sh MEMDA_DEV_DIR=${path.join(otherInstance.world, 'elsewhere-dev')}`);
  const otherRun = writeFixture.runBlogDemoStop(otherInstance);
  assert.match(otherRun.out, /belongs to another dev instance/, otherRun.out);
  assert.deepEqual(writeFixture.readCallLog(otherInstance.calls), [], 'another dev instance must not authorize a port-based cleanup');
  assert.deepEqual(writeFixture.readCallLog(otherInstance.kills), [], 'another dev instance must not be signalled');
});

S.test('blog demo stop.sh: a verified launcher owns teardown and its identified gateway is waited on', (t) => {
  if (!HAS_BLOG_DEMO_STOP) { t.skip('blog-demo rig not in this tree'); return; }
  const world = writeFixture.makeBlogDemoStopWorld(t, { launcherVerdict: 'matches' });
  writeFixture.writeProcessCommand(world, GHOST_LAUNCHER_PID, `/bin/bash ${world.root}/bin/dev.sh MEMDA_DEV_DIR=${world.dirs.devDir}`);
  writeFixture.writeProcessCommand(world, GHOST_GATEWAY_PID,
    `${process.execPath} ${world.root}/memda/workers/mcp-gateway-process.js MEMDA_MCP_GATEWAY_PORT=${world.ports.gateway} HOME=${world.dirs.home}`);
  writeFixture.writeListeners(world, { [world.ports.gateway]: [GHOST_GATEWAY_PID] });

  const result = writeFixture.runBlogDemoStop(world);
  assert.equal(result.status, 0, result.out);
  assert.match(result.out, /stopped run fixture-run/, result.out);
  assert.deepEqual(writeFixture.readCallLog(world.calls), [],
    'the launcher owns teardown; no second port-based cleanup can target a newly reused port');
  const kills = writeFixture.readCallLog(world.kills);
  assert.ok(kills.includes(`-INT ${GHOST_LAUNCHER_PID}`), kills.join(' | '));
  const terms = kills.filter((line) => line.startsWith('-TERM '));
  assert.deepEqual(terms, [`-TERM ${GHOST_GATEWAY_PID}`], 'only the identified gateway is signalled');
});

S.test('blog demo stop.sh: a gateway that ignores SIGTERM is reported, never hidden by the listener readback', (t) => {
  if (!HAS_BLOG_DEMO_STOP) { t.skip('blog-demo rig not in this tree'); return; }
  const world = writeFixture.makeBlogDemoStopWorld(t, { launcherVerdict: 'gone', stillAlive: true, persistListener: true });
  writeFixture.writeProcessCommand(world, GHOST_GATEWAY_PID,
    `${process.execPath} ${world.root}/memda/workers/mcp-gateway-process.js MEMDA_MCP_GATEWAY_PORT=${world.ports.gateway} HOME=${world.dirs.home}`);
  writeFixture.writeListeners(world, { [world.ports.gateway]: [GHOST_GATEWAY_PID] });

  const result = writeFixture.runBlogDemoStop(world);
  assert.match(result.out, /still running after SIGTERM/, result.out);
  assert.match(result.out, new RegExp(`:${world.ports.gateway} still has a listener`), result.out);
  assert.notEqual(result.status, 0, result.out);
  assert.deepEqual(writeFixture.readCallLog(world.calls), [], 'an unverified launcher still runs no port cleanup');
  const polls = writeFixture.readCallLog(world.kills).filter((line) => line === `-0 ${GHOST_GATEWAY_PID}`);
  assert.ok(polls.length > 1, `the wait must poll the identified pid, got: ${JSON.stringify(polls)}`);
});


S.test('blog demo inspector preserves the verified launcher pid needed by stop.sh', async (t) => {
  let launcherIdentity = null, processStartIdentity = null; try { ({ launcherIdentity, processStartIdentity } = require('../../../tools/blog-demo/sandbox')); } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; } if (!launcherIdentity) { t.skip('blog-demo rig not in this tree'); return; } // export: optional (the blog-demo rig is site-only)
  const start = processStartIdentity(process.pid);
  assert.ok(start, 'brokered process inspection must provide the current process start identity');
  const inspected = launcherIdentity({ pid: process.pid, start });
  assert.equal(inspected.verdict, 'matches');
  assert.equal(inspected.pid, process.pid, 'the real inspector contract must carry the verified pid to the stop wrapper');
});


// Real shell selection with scoped synthetic Node producers; no native-suite credit.
S.test('retry-helper copy edits select the shared-copy parity phase', async (t) => {
  // The two copy paths are written out literally so the OSS export path-maps each of them. The
  // export keeps ONE copy (packages/shared/; the packages/agent/shared/ duplicate is never exported),
  // so in that layout there is no copy pair whose parity the gate could
  // select: the pair either collapses to one path or names a copy this tree does not carry.
  const retryCopies = ['packages/shared/sqlite-write-retry.js', 'packages/agent/shared/sqlite-write-retry.js'];
  if (retryCopies[0] === retryCopies[1] || retryCopies.some((copy) => !fs.existsSync(path.join(S.REPO_ROOT, copy)))) {
    t.skip('one module copy in this layout'); return;
  }
  const { fixtureRoot, gitEnv } = writeFixture.makeGateFixture();
  t.after(() => fs.rmSync(fixtureRoot, { recursive: true, force: true }));
  // Both helper inputs reach the fixture's existing server contract. A nonempty
  // source change with zero planned contracts is correctly refused by the gate.
  writeFixture.commitChange(fixtureRoot, gitEnv, {
    'packages/shared/sqlite-write-retry.js': 'module.exports = 0;',
    'packages/agent/shared/sqlite-write-retry.js': 'module.exports = 0;',
    'packages/ctm/server.js': "require('../shared/sqlite-write-retry'); require('../memda/shared/sqlite-write-retry');",
  });
  for (const [index, copy] of retryCopies.entries()) {
    await t.test(copy, () => {
      writeFixture.commitChange(fixtureRoot, gitEnv, { [copy]: 'module.exports = {};' });
      const witness = path.join(fixtureRoot, '.git', 'parity-witness-' + index);
      const phasesFile = writeFixture.writePhasesFile(fixtureRoot, {
        ...S.FAST_STUBS,
        'shared-copy-parity-lint': 'echo parity >> ' + writeFixture.shellQuote(witness),
      });
      const result = writeFixture.runGate(fixtureRoot, gitEnv, ['--commit', '--staged-snapshot', '--phases-file', phasesFile]);
      assert.equal(result.status, 0, result.out);
      assert.equal(result.out.includes('[test-gate] >>> shared-copy-parity-lint'), true, result.out);
      assert.equal(fs.readFileSync(witness, 'utf8').trim(), 'parity', 'the selected parity command executes once');
    });
  }
  await t.test('unrelated documentation keeps the docs-only phase contract', () => {
    writeFixture.commitChange(fixtureRoot, gitEnv, { 'README.md': 'updated documentation' });
    const witness = path.join(fixtureRoot, '.git', 'parity-witness-unrelated');
    const phasesFile = writeFixture.writePhasesFile(fixtureRoot, {
      ...S.FAST_STUBS,
      'shared-copy-parity-lint': 'echo parity >> ' + writeFixture.shellQuote(witness),
    });
    const result = writeFixture.runGate(fixtureRoot, gitEnv, ['--commit', '--staged-snapshot', '--phases-file', phasesFile]);
    assert.equal(result.status, 0, result.out);
    assert.equal(result.out.includes('staged classes: docs (1 file) → phases: doc-lint'), true, result.out);
    assert.equal(result.out.includes('[test-gate] >>> shared-copy-parity-lint'), false);
    assert.equal(fs.existsSync(witness), false);
  });
});

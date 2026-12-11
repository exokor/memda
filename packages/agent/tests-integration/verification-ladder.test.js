'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { resolveVerificationLadder } = require('../coding/verification-ladder');
const { InstructionService } = require('../coding/instruction-service');
const { planVerification, VerificationPlanReason } = require('../coding/goal/verification-planner');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const MODULE_PATH = path.resolve(__dirname, '..', 'coding', 'verification-ladder.js');

function mkFixture() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memda-verification-ladder-'));
}

// Real repo, changed file under packages/agent/, declaration in root CLAUDE.md.
test('declared rung from THIS repo CLAUDE.md for a changed file under packages/agent/', () => {
  const service = new InstructionService({ logger: null });
  const result = resolveVerificationLadder({
    root: REPO_ROOT,
    changedFiles: ['packages/agent/coding/verification-ladder.js'],
    instructionService: service,
    config: {},
  });
  assert.equal(result.resolvedFrom, 'declared');
  const r0 = result.rungs.find((r) => r.rung === 'R0' && r.command === 'cd packages/agent && npm test');
  assert.ok(r0, `expected an R0 rung for "cd packages/agent && npm test", got: ${JSON.stringify(result.rungs)}`);
  assert.equal(r0.tier, 'declared');
  const declaredLine = fs.readFileSync(path.join(REPO_ROOT, 'CLAUDE.md'), 'utf8').split('\n').findIndex((l) => l.includes('`cd packages/agent && npm test`')) + 1;
  assert.ok(declaredLine > 0, 'root CLAUDE.md declares the agent package test command');
  assert.equal(r0.source, `CLAUDE.md:${declaredLine}`);
  assert.equal(r0.cwd, path.join(REPO_ROOT, 'packages/agent'));
});

// Declaration removed (fixture instructions dir, not the real file):
// resolvedFrom === 'inferred', the inferred rung carries the nearest package.json script.
test('with no declaration, falls through to inferred R1 from nearest package.json', () => {
  const root = mkFixture();
  try {
    fs.mkdirSync(path.join(root, 'pkg', 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root', scripts: {} }), 'utf8');
    fs.writeFileSync(
      path.join(root, 'pkg', 'package.json'),
      JSON.stringify({ name: 'pkg', scripts: { test: 'node --test' } }),
      'utf8',
    );
    const changedFile = path.join(root, 'pkg', 'src', 'foo.js');
    fs.writeFileSync(changedFile, 'module.exports = {};\n', 'utf8');

    const service = new InstructionService({ logger: null });
    const result = resolveVerificationLadder({
      root,
      changedFiles: [changedFile],
      instructionService: service,
      config: {},
    });
    assert.equal(result.resolvedFrom, 'inferred');
    const r1 = result.rungs.find((r) => r.rung === 'R1');
    assert.ok(r1, `expected an R1 rung, got: ${JSON.stringify(result.rungs)}`);
    assert.equal(r1.tier, 'inferred');
    assert.equal(r1.command, 'npm run --silent test');
    assert.equal(r1.cwd, fs.realpathSync(path.join(root, 'pkg')));
    assert.equal(r1.source, 'package.json');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Nearest manifest is ABOVE root: bounded walk never sees it, no rung.
test('a changed file whose nearest manifest is above root yields no rung', () => {
  const outer = mkFixture();
  try {
    fs.writeFileSync(path.join(outer, 'package.json'), JSON.stringify({ name: 'outer', scripts: { test: 'echo outer' } }), 'utf8');
    const root = path.join(outer, 'inner-root');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    const changedFile = path.join(root, 'src', 'foo.js');
    fs.writeFileSync(changedFile, 'module.exports = {};\n', 'utf8');

    const service = new InstructionService({ logger: null });
    const result = resolveVerificationLadder({
      root,
      changedFiles: [changedFile],
      instructionService: service,
      config: {},
    });
    assert.equal(result.resolvedFrom, 'none');
    assert.deepEqual(result.rungs, []);
  } finally {
    fs.rmSync(outer, { recursive: true, force: true });
  }
});

// A symlinked manifest pointing outside root throws.
test('a symlinked manifest outside root throws via the contained-file check', () => {
  const root = mkFixture();
  const outside = mkFixture();
  try {
    fs.writeFileSync(path.join(outside, 'package.json'), JSON.stringify({ name: 'outside', scripts: { test: 'echo outside' } }), 'utf8');
    fs.mkdirSync(path.join(root, 'pkg'), { recursive: true });
    fs.symlinkSync(path.join(outside, 'package.json'), path.join(root, 'pkg', 'package.json'));
    const changedFile = path.join(root, 'pkg', 'foo.js');
    fs.writeFileSync(changedFile, 'module.exports = {};\n', 'utf8');

    const service = new InstructionService({ logger: null });
    assert.throws(() => {
      resolveVerificationLadder({
        root,
        changedFiles: [changedFile],
        instructionService: service,
        config: {},
      });
    }, /escapes verification root/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

// No execution-capable reference anywhere in the module source.
test('verification-ladder.js contains no execFile/spawn/exec(/child_process/runCommand reference', () => {
  const source = fs.readFileSync(MODULE_PATH, 'utf8');
  const forbidden = /execFile|spawn\(|exec\(|child_process|runCommand/i;
  const match = source.match(forbidden);
  assert.equal(match, null, `found forbidden execution-capable reference: ${match && match[0]}`);
});

// Pinning — repositoryPolicyHooks' `hook.source !== 'package.json'` filter
// (coding/goal/verification-planner.js:512-516) must keep excluding inferred
// hooks so the durable-goal path never auto-runs them. This test proves
// planVerification's behaviour for a fixture is identical whether or not the
// ladder module is required alongside it — i.e. adding verification-ladder.js
// does not change verification-planner.js's resolved plan.
test('verification-planner plans are unchanged by the ladder module existing', () => {
  const root = mkFixture();
  try {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'root', scripts: { test: 'node --test' } }), 'utf8');
    fs.writeFileSync(path.join(root, 'index.js'), 'module.exports = {};\n', 'utf8');
    const contract = {
      contractVersion: 1,
      objectiveText: 'Fix the incident',
      mode: 'mutation',
      requirements: [{
        requirementId: 'req_fix',
        text: 'Fix the incident',
        source: 'user',
        sourceSpan: { start: 0, end: 16 },
        kind: 'behavior',
        proofPolicy: 'runtime_check',
        status: 'current',
        supersededBy: null,
      }],
      residualText: [],
      explicitVerificationCommands: [],
      createdFrom: { sessionId: 'session_1', runtimeTurnId: 'turn_1', inputId: 'input_1' },
    };
    const planArgs = { cwd: root, contract, changedFiles: ['index.js'], workspaceRevision: 0, config: {} };

    // Baseline: verification-planner used without the ladder module ever
    // being required in this process.
    delete require.cache[require.resolve('../coding/goal/verification-planner')];
    delete require.cache[require.resolve('../coding/verification-ladder')];
    const before = require('../coding/goal/verification-planner').planVerification(planArgs);

    // Require the ladder module (as another site in the codebase now does),
    // then re-resolve the plan from a fresh copy of verification-planner.
    require('../coding/verification-ladder');
    delete require.cache[require.resolve('../coding/goal/verification-planner')];
    const after = require('../coding/goal/verification-planner').planVerification(planArgs);

    assert.deepEqual(before, after);
    // And the filter's actual effect is preserved: the root package.json's
    // useful `test` script must NOT resolve as a REPOSITORY_POLICY rung —
    // it falls through to SAFE_DEFAULT instead. If the
    // `hook.source !== 'package.json'` filter were ever removed, this would
    // become REPOSITORY_POLICY (same command, different — and dangerous —
    // reason/tier for the durable-goal auto-run path).
    assert.equal(before.reason, VerificationPlanReason.SAFE_DEFAULT);
    assert.notEqual(before.reason, VerificationPlanReason.REPOSITORY_POLICY);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Sanity: resolveExplicitRungs also honours config.explicitVerificationCommands directly.
test('R0 explicit: config.explicitVerificationCommands resolves as tier explicit', () => {
  const root = mkFixture();
  try {
    const service = new InstructionService({ logger: null });
    const result = resolveVerificationLadder({
      root,
      changedFiles: [],
      instructionService: service,
      config: { explicitVerificationCommands: ['npm test'] },
    });
    const rung = result.rungs.find((r) => r.command === 'npm test');
    assert.ok(rung);
    assert.equal(rung.rung, 'R0');
    assert.equal(rung.tier, 'explicit');
    assert.equal(rung.cwd, fs.realpathSync(root));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

module.exports = { mkFixture };

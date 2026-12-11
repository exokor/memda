'use strict';
// `lib/landing/lint-cache.js`: the TREE-KEYED LINT CACHE, on real scratch
// repositories.
//
// The cache's whole claim is that a lint verdict is a function of (tree, chain material) and of nothing
// else — so the cases here build a real repository with a real chain config listing a real script, and
// assert that the digest is stable while nothing changes and different as soon as anything the chain
// runs does. The second half is the ROUND TRIP: a stored phase must classify exactly as the live run
// did (the cache is allowed to save a process, never to change a verdict), and a run that reached no
// verdict — timed out or errored — must not be stored at all (the rule, at the level it lives).

const { test, describe, after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const lintCache = require('../lib/landing/lint-cache');
const triage = require('../lib/landing/triage');
const { projectDirs } = require('../../../tools/lib-repo-layout');
const { createWorldRegistry } = require('./helpers/landing-world');

const CTM = projectDirs().ctm;

const { mkTmp, initRepo, runOk, cleanup, killChildren } = createWorldRegistry();

afterEach(async () => {
  await killChildren();
});

after(async () => {
  await cleanup();
});

// The switch is read from the environment on every call, so a case saves and restores it itself.
function withEnv(name, value, fn) {
  const saved = Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null;
  if (value === null) delete process.env[name]; else process.env[name] = value;
  try {
    return fn();
  } finally {
    if (saved === null) delete process.env[name]; else process.env[name] = saved;
  }
}

const SCRIPT = `${CTM}/toy-lint.js`;
const CHAIN = `${CTM}/lint/lint-chain.json`;

function write(repo, files) {
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), content);
  }
}

// A repository whose `<ctm>/lint/lint-chain.json` lists ONE script (`toy-lint.js`, relative to the
// project directory — the spelling the real chain uses for `../../tools/lint-parallel.js`).
function chainWorld({ script = "'use strict';\nprocess.exit(0);\n", unrelated = null } = {}) {
  const repo = mkTmp('landing-lint-cache-');
  initRepo(repo);
  write(repo, {
    [`${CTM}/lint/lint-chain.json`]: `${JSON.stringify({ scripts: [['node', 'toy-lint.js']] }, null, 2)}\n`,
    [SCRIPT]: script,
    ...(unrelated ? { [`${CTM}/unrelated.txt`]: unrelated } : {}),
    'README.md': 'base\n',
  });
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', 'base']);
  return repo;
}

function chainFor(repo) {
  return [{ phase: 'ctm-lint', dir: CTM, cmd: 'node toy-lint.js --config lint/lint-chain.json' }];
}

function commit(repo, message) {
  runOk(repo, ['add', '-A']);
  runOk(repo, ['commit', '-qm', message]);
  return runOk(repo, ['rev-parse', 'HEAD']).trim();
}

// `  - <file>: <text>` is the violation-row shape `failure-identity.violationLines` reads, so a phase
// record built from a live run and one read back out of the cache are comparable on the spot.
function run(status, lines = []) {
  return { status, timedOut: false, error: null, output: lines.map((line) => `  - ${line}\n`).join('') };
}

function lintIdentity(cmd = 'node toy-lint.js --config lint/lint-chain.json') {
  return { kind: 'lint', phase: 'ctm-lint', project: CTM, key: cmd, detail: ['a.js: 12 exceeds ceiling 10'] };
}

// ================================================================================================
// The digest IS the chain: config bytes plus the blob ids of every script it lists
// ================================================================================================

describe('chainDigest keys a verdict by the chain’s own material', () => {
  test('stable while nothing the chain runs changes, and it is a sha256', async () => {
    const repo = chainWorld();
    const first = await lintCache.chainDigest(repo, chainFor(repo));
    const second = await lintCache.chainDigest(repo, chainFor(repo));
    assert.match(first, /^[0-9a-f]{64}$/);
    assert.strictEqual(first, second, 'the same chain over the same bytes is the same digest');
    // A file the chain does NOT name is not part of the key — the cache is about the lint, not the repo.
    write(repo, { [`${CTM}/unrelated.txt`]: 'not a lint script\n' });
    commit(repo, 'an unrelated file');
    assert.strictEqual(await lintCache.chainDigest(repo, chainFor(repo)), first, 'an unrelated edit does not invalidate');
  });

  test('changing ONE lint script’s bytes changes the digest', async () => {
    const repo = chainWorld();
    const before = await lintCache.chainDigest(repo, chainFor(repo));
    write(repo, { [SCRIPT]: "'use strict';\nprocess.stdout.write('now red\\n');\nprocess.exit(1);\n" });
    commit(repo, 'the lint script changes');
    const after = await lintCache.chainDigest(repo, chainFor(repo));
    assert.notStrictEqual(after, before, 'a changed script is a different chain');
    assert.match(after, /^[0-9a-f]{64}$/);
  });

  test('changing the chain CONFIG changes the digest, as does the command or the phase', async () => {
    const repo = chainWorld();
    const before = await lintCache.chainDigest(repo, chainFor(repo));
    write(repo, { [CHAIN]: `${JSON.stringify({ scripts: [['node', 'toy-lint.js'], ['node', 'toy-lint.js', '--strict']] }, null, 2)}\n` });
    commit(repo, 'the chain config changes');
    const configured = await lintCache.chainDigest(repo, chainFor(repo));
    assert.notStrictEqual(configured, before, 'the config’s own bytes are hashed');
    const renamed = chainFor(repo).map((entry) => ({ ...entry, cmd: 'node other.js' }));
    assert.notStrictEqual(await lintCache.chainDigest(repo, renamed), configured, 'the command is part of the key');
    const rephased = chainFor(repo).map((entry) => ({ ...entry, phase: 'memda-lint' }));
    assert.notStrictEqual(await lintCache.chainDigest(repo, rephased), configured, 'so is the phase');
  });

  test('a script paths list is read out of the config, and a config that cannot be parsed lists none', () => {
    assert.deepStrictEqual(lintCache.scriptPaths('{"scripts":[["node","../bin/x-lint.js","--config","c.json"]]}'), ['../bin/x-lint.js']);
    assert.deepStrictEqual(lintCache.scriptPaths('{"scripts":["plain.js"]}'), ['plain.js']);
    assert.deepStrictEqual(lintCache.scriptPaths('not json'), []);
    assert.deepStrictEqual(lintCache.scriptPaths('{}'), []);
  });
});

// ================================================================================================
// The record: what is stored, what is NOT, and the round trip back into a verdict
// ================================================================================================

describe('the stored record and the round trip into a verdict', () => {
  function rootOf() {
    return mkTmp('landing-lint-cache-root-');
  }

  test('a written phase reads back, and a record is merged rather than replaced', () => {
    const root = rootOf();
    assert.strictEqual(lintCache.readLintCache(root, 'T', 'D'), null, 'nothing stored yet');
    lintCache.writeLintCache(root, 'T', 'D', { phases: { 'ctm-lint': { status: 1, identities: ['a.js: 1 exceeds 0'] } } });
    const stored = lintCache.readLintCache(root, 'T', 'D');
    assert.deepStrictEqual(stored.phases['ctm-lint'], { status: 1, identities: ['a.js: 1 exceeds 0'] });
    // A second, PARTIAL write (what a culprit probe does: one phase) must not erase the first.
    lintCache.writeLintCache(root, 'T', 'D', { phases: { 'memda-lint': { status: 0, identities: [] } } });
    const merged = lintCache.readLintCache(root, 'T', 'D');
    assert.deepStrictEqual(Object.keys(merged.phases).sort(), ['ctm-lint', 'memda-lint']);
    // …and a different tree or digest is a different record, never a hit.
    assert.strictEqual(lintCache.readLintCache(root, 'T2', 'D'), null);
    assert.strictEqual(lintCache.readLintCache(root, 'T', 'D2'), null);
    assert.match(lintCache.cacheFile(root, 'T', 'D'), new RegExp(`/lint-cache/T-D\\.json$`));
  });

  test('a run that reached NO verdict is not stored, so a "we do not know" is never served as green', () => {
    const root = rootOf();
    assert.strictEqual(lintCache.phaseOfRun({ status: null, output: '' }), null, 'no numeric status');
    assert.deepStrictEqual(lintCache.phaseOfRun({ status: 0, output: '' }), { status: 0, identities: [] }, 'a completed green run IS a verdict');
    assert.strictEqual(lintCache.phaseOfRun({ status: 0, output: '' }).status, 0);
    assert.strictEqual(lintCache.phaseOfRun({ status: null, timedOut: true, output: '' }), null);
    assert.strictEqual(lintCache.phaseOfRun({ status: 1, error: new Error('boom') }), null);
    assert.strictEqual(lintCache.phaseOfRun(undefined), null);
    const pairs = [
      { phase: 'ctm-lint', run: { status: null, timedOut: true, output: '' } },
      { phase: 'memda-lint', run: run(0) },
    ];
    lintCache.storePhases(root, 'T', 'D', pairs);
    const stored = lintCache.readLintCache(root, 'T', 'D');
    assert.deepStrictEqual(Object.keys(stored.phases), ['memda-lint'], 'only the phase that finished is a verdict');
    assert.strictEqual(lintCache.cachedPhase(root, 'T', 'D', 'ctm-lint'), null, 'the timed-out phase is a MISS');
    assert.strictEqual(lintCache.cachedPhase(root, 'T', 'D', 'memda-lint').status, 0);
    // Nothing at all stored is no file rather than an empty record.
    lintCache.storePhases(root, 'T3', 'D', [{ phase: 'ctm-lint', run: { status: null, timedOut: true } }]);
    assert.strictEqual(lintCache.readLintCache(root, 'T3', 'D'), null);
  });

  test('coversChain needs EVERY phase, so a partial record never stands in for the whole chain', () => {
    const chain = [{ phase: 'ctm-lint', dir: CTM, cmd: 'a' }, { phase: 'memda-lint', dir: projectDirs().memda, cmd: 'b' }];
    assert.strictEqual(lintCache.coversChain(chain, null), false);
    assert.strictEqual(lintCache.coversChain(chain, { phases: { 'ctm-lint': { status: 0, identities: [] } } }), false);
    assert.strictEqual(lintCache.coversChain(chain, {
      phases: { 'ctm-lint': { status: 0, identities: [] }, 'memda-lint': { status: 0, identities: [] } },
    }), true);
    // A single-phase question is answered by the single phase it carries.
    assert.strictEqual(lintCache.coversChain([{ phase: 'ctm-lint', cmd: 'a' }], { phases: { 'ctm-lint': { status: 1 } } }), true);
  });

  // The gate's exit 3 is INCONCLUSIVE —
  // a host/infrastructure abort (an admission slot wait that expired) that judged NO test. It is never a
  // phase verdict, so it must never be stored, and a record that somehow carries one (a legacy file
  // written before this rule) must read as absent so the chain runs again.
  test('the INCONCLUSIVE exit code is never stored, and a stored one does not cover the chain', () => {
    const root = rootOf();
    assert.strictEqual(lintCache.phaseOfRun(run(3, ['[lint-parallel] admission expired after 120s: usedCpu 19/15, rows 21'])), null,
      'a run that exited 3 reached no verdict about the tree');
    assert.strictEqual(lintCache.phaseOfRun({ status: 3, timedOut: false, error: null, output: '' }), null);
    // It never reaches a stored record through the writers either.
    lintCache.storePhases(root, 'T', 'D', [{ phase: 'ctm-lint', run: run(3, ['admission expired']) }]);
    assert.strictEqual(lintCache.readLintCache(root, 'T', 'D'), null, 'nothing is written for a status-3 phase');
    // A LEGACY record (written before the rule) is refused rather than replayed.
    const chain = [{ phase: 'ctm-lint', dir: CTM, cmd: 'a' }, { phase: 'memda-lint', dir: projectDirs().memda, cmd: 'b' }];
    lintCache.writeLintCache(root, 'T2', 'D', { phases: { 'ctm-lint': { status: 3, identities: [] }, 'memda-lint': { status: 0, identities: [] } } });
    const stored = lintCache.readLintCache(root, 'T2', 'D');
    assert.strictEqual(lintCache.coversChain(chain, stored), false, 'a status-3 phase does not cover the chain, so it re-runs');
    assert.strictEqual(lintCache.cachedPhase(root, 'T2', 'D', 'ctm-lint'), null, 'and it is a MISS for a single-phase probe');
    assert.strictEqual(lintCache.cachedPhase(root, 'T2', 'D', 'memda-lint').status, 0, 'the phase that DID reach a verdict still reads');
  });

  test('splitChainRuns reads the exit code once — 3 is inconclusive, 1 is a failure, 0 and no run are neither', () => {
    const entries = [{ phase: 'ctm-lint' }, { phase: 'memda-lint' }, { phase: 'oss-lint' }];
    const runs = new Map([
      ['ctm-lint', run(3, ['[lint-parallel] admission expired after 120s'])],
      ['memda-lint', run(1, ['a.js: 12 exceeds ceiling 10'])],
    ]);
    const split = lintCache.splitChainRuns(entries, (entry) => runs.get(entry.phase));
    assert.deepStrictEqual(split.inconclusive, ['ctm-lint']);
    assert.strictEqual(split.failures.length, 1);
    assert.strictEqual(split.failures[0].entry.phase, 'memda-lint');
    assert.strictEqual(split.failures[0].run.status, 1);
  });

  test('a cached phase classifies exactly as the live run did — red base, green base', () => {
    const root = rootOf();
    const identity = lintIdentity();
    // RED: the run printed the very violation line the train printed, so the base check reads it as base-red.
    lintCache.storePhases(root, 'T', 'D', [{ phase: 'ctm-lint', run: run(1, ['a.js: 12 exceeds ceiling 10']) }]);
    const red = lintCache.cachedPhase(root, 'T', 'D', 'ctm-lint');
    assert.strictEqual(triage.lintClassification(identity, lintCache.runFromPhase(red)), 'baseRed');
    // GREEN: no lines at all, so nothing the train printed is reproduced.
    lintCache.storePhases(root, 'T2', 'D', [{ phase: 'ctm-lint', run: run(0) }]);
    const green = lintCache.cachedPhase(root, 'T2', 'D', 'ctm-lint');
    assert.strictEqual(triage.lintClassification(identity, lintCache.runFromPhase(green)), 'new');
  });

  test('`timeoutIs: \'inconclusive\'` is what the admission caller reads, and the default is not', () => {
    const identity = lintIdentity();
    const timedOut = { status: null, timedOut: true, error: null, output: '' };
    const crashed = { status: null, timedOut: false, error: new Error('spawn failed'), output: '' };
    assert.strictEqual(triage.lintClassification(identity, timedOut), 'new', 'the batch reading: no run, no evidence');
    assert.strictEqual(triage.lintClassification(identity, crashed), 'new');
    assert.strictEqual(triage.lintClassification(identity, timedOut, { timeoutIs: 'inconclusive' }), 'inconclusive');
    assert.strictEqual(triage.lintClassification(identity, crashed, { timeoutIs: 'inconclusive' }), 'inconclusive');
    // An empty timeoutIs option object is the default reading, so nothing else moved.
    assert.strictEqual(triage.lintClassification(identity, timedOut, {}), 'new');
    assert.strictEqual(triage.lintClassification(identity, null, { timeoutIs: 'inconclusive' }), 'new',
      'a run that never started is still not a verdict about a host’s load');
  });

  test('LAND_LINT_CACHE=0 turns both the read and the write off, and restores the environment', () => {
    const root = rootOf();
    lintCache.writeLintCache(root, 'T', 'D', { phases: { 'ctm-lint': { status: 1, identities: [] } } });
    assert.ok(lintCache.readLintCache(root, 'T', 'D'), 'on by default');
    withEnv('LAND_LINT_CACHE', '0', () => {
      assert.strictEqual(lintCache.cacheEnabled(), false);
      assert.strictEqual(lintCache.readLintCache(root, 'T', 'D'), null, 'the cache is not consulted');
      assert.strictEqual(lintCache.writeLintCache(root, 'T2', 'D', { phases: { 'ctm-lint': { status: 1, identities: [] } } }), null);
    });
    assert.strictEqual(lintCache.cacheEnabled(), true);
    assert.strictEqual(process.env.LAND_LINT_CACHE, undefined, 'and the flag is not left set');
    // The record written while the cache was off never appeared, and the one from before is still there.
    assert.strictEqual(lintCache.readLintCache(root, 'T2', 'D'), null);
    assert.ok(lintCache.readLintCache(root, 'T', 'D'));
  });

  test('treeOf names the tree of a commit, and null when git cannot', () => {
    const repo = chainWorld();
    const head = runOk(repo, ['rev-parse', 'HEAD']).trim();
    assert.strictEqual(lintCache.treeOf(repo, head), runOk(repo, ['rev-parse', `${head}^{tree}`]).trim());
    assert.strictEqual(lintCache.treeOf(repo, 'not-a-commit'), null);
    assert.strictEqual(lintCache.treeOf(repo, null), null);
  });
});

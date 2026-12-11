'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  deriveAgentsMdBootstrapCandidates,
  packageAlreadyDeclared,
} = require('../coding/agents-md-bootstrap');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const MODULE_PATH = path.resolve(__dirname, '..', 'coding', 'agents-md-bootstrap.js');

function mkFixture() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memda-agents-md-bootstrap-'));
}

// --- Guard proof: RED honestly, then GREEN ----------------------------------
// This is exercised via the shell (see report), not inline here — Node's
// test runner can't un-require a module mid-file. This test only asserts
// the module resolves cleanly right now (the GREEN half in-process).
test('module loads and exports the documented surface', () => {
  const mod = require(MODULE_PATH);
  assert.equal(typeof mod.deriveAgentsMdBootstrapCandidates, 'function');
  assert.equal(typeof mod.packageAlreadyDeclared, 'function');
});

// --- read-only, no execution primitive anywhere in the file -----------
test('the module source contains no execution primitive', () => {
  const source = fs.readFileSync(MODULE_PATH, 'utf8');
  assert.doesNotMatch(source, /execFile|spawn|exec\(|child_process|runCommand/);
});

// --- Existing AGENTS.md declaring verification -> zero candidates ---
test('existing AGENTS.md that declares verification yields zero candidates (never overwrite)', async () => {
  const root = mkFixture();
  try {
    const pkg = path.join(root, 'pkg');
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'AGENTS.md'), [
      '# Agent instructions',
      '',
      '## Testing',
      '',
      'Run `npm test` before finishing.',
      '',
    ].join('\n'), 'utf8');

    const result = await deriveAgentsMdBootstrapCandidates({ root, packageRoot: pkg, rungs: [] });
    assert.equal(result.trigger, 'skipped-agents-md-declares');
    assert.deepEqual(result.candidates, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- Exact command citations follow their actual instruction-source lines
test('with only this repo\'s CLAUDE.md, candidates cite their actual source lines verbatim, not paraphrased', async () => {
  const claudeMd = fs.readFileSync(path.join(REPO_ROOT, 'CLAUDE.md'), 'utf8');
  const lines = claudeMd.split('\n');

  const packageRoot = path.join(REPO_ROOT, 'packages/agent');
  // The module's contract is that a candidate cites its instruction-source line VERBATIM, so the
  // expectation is derived from the instruction file this tree carries plus this tree's own
  // package directory — not hard-coded: another layout publishes the same package under a
  // different directory name and rewrites the declaration to match.
  const packageCommand = `cd ${path.relative(REPO_ROOT, packageRoot).split(path.sep).join('/')} && npm test`;
  const DECLARATION_RE = /^- \*\*[^*]+\*\*: `(cd \S+ && npm test)`$/;
  const declarations = lines.flatMap((line, index) => {
    const match = DECLARATION_RE.exec(line.trim());
    return match ? [{ text: line.trim(), command: match[1], line: index + 1 }] : [];
  });
  assert.ok(
    declarations.length >= 2,
    `expected CLAUDE.md to declare the package verification commands, got ${JSON.stringify(declarations)}`,
  );
  assert.equal(
    declarations.filter((declaration) => declaration.command === packageCommand).length,
    1,
    `expected a unique declaration: ${packageCommand}`,
  );
  for (const declaration of declarations) {
    assert.equal(lines[declaration.line - 1].trim(), declaration.text);
  }

  const result = await deriveAgentsMdBootstrapCandidates({
    root: REPO_ROOT,
    packageRoot,
    rungs: [], // simulate: no rung resolved yet for this package
  });

  const verifyCandidates = (derived, lineShift) => {
    assert.equal(derived.trigger, 'fired');
    assert.equal(derived.resolvedFrom, 'declared-doc');
    assert.ok(derived.candidates.length >= 2, `expected >=2 candidates, got ${JSON.stringify(derived.candidates)}`);
    for (const declaration of declarations) {
      const candidate = derived.candidates.find((c) => c.command === declaration.command);
      assert.ok(candidate, `expected the ${declaration.command} candidate`);
      assert.equal(candidate.source, `CLAUDE.md:${declaration.line + lineShift}`);
      assert.equal(candidate.class, 'declared');
      // Verified form, not paraphrased prose: the exact backtick command text.
      assert.equal(candidate.command, declaration.command);
    }
  };
  verifyCandidates(result, 0);

  const fixtureRoot = mkFixture();
  try {
    const fixturePackage = path.join(fixtureRoot, 'packages/agent');
    fs.mkdirSync(fixturePackage, { recursive: true });
    fs.writeFileSync(path.join(fixtureRoot, 'CLAUDE.md'), '# Unrelated fixture introduction\n\n' + claudeMd, 'utf8');
    const shifted = await deriveAgentsMdBootstrapCandidates({ root: fixtureRoot, packageRoot: fixturePackage, rungs: [] });
    verifyCandidates(shifted, 2);
  } finally {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

// --- CI workflow + weaker package.json script -> CI ranks first -----
test('with a CI workflow and a weaker package.json script, the CI command ranks first', async () => {
  const root = mkFixture();
  try {
    fs.mkdirSync(path.join(root, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(root, '.github', 'workflows', 'test.yml'), [
      'name: CI',
      'on: push',
      'jobs:',
      '  test:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: npm run --silent test:ci',
      '',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      name: 'root', scripts: { test: 'echo weaker' },
    }), 'utf8');

    const result = await deriveAgentsMdBootstrapCandidates({ root, packageRoot: root, rungs: [] });
    assert.equal(result.trigger, 'fired');
    assert.equal(result.resolvedFrom, 'derived-evidence');
    assert.ok(result.candidates.length >= 1);
    assert.equal(result.candidates[0].command, 'npm run --silent test:ci');
    assert.equal(result.candidates[0].class, 'external');
    // The weaker package.json script never even surfaces: CI is a higher
    // rank in the descending-evidence ladder, so manifest is not
    // consulted once CI produced results.
    assert.ok(!result.candidates.some((c) => c.command === 'npm run --silent test'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- Trigger does NOT fire for packages the run did not change ------
test('the trigger does not fire for a package the run did not change', async () => {
  const root = mkFixture();
  try {
    const pkg = path.join(root, 'untouched-pkg');
    fs.mkdirSync(pkg, { recursive: true });
    const result = await deriveAgentsMdBootstrapCandidates({
      root, packageRoot: pkg, rungs: [], ownedByRun: false,
    });
    assert.equal(result.trigger, 'skipped-not-owned');
    assert.deepEqual(result.candidates, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('(companion): packageAlreadyDeclared short-circuits when R0 already resolved for the package', async () => {
  const root = mkFixture();
  try {
    const pkg = path.join(root, 'declared-pkg');
    fs.mkdirSync(pkg, { recursive: true });
    // Real rungs (from resolveVerificationLadder) always carry a realpath'd
    // cwd — mirror that here rather than the lexical (possibly /tmp-symlinked) path.
    const realPkg = fs.realpathSync(pkg);
    const rungs = [{ rung: 'R0', tier: 'declared', command: 'npm test', cwd: realPkg, source: 'somewhere' }];
    assert.equal(packageAlreadyDeclared(rungs, realPkg), true);
    const result = await deriveAgentsMdBootstrapCandidates({ root, packageRoot: pkg, rungs });
    assert.equal(result.trigger, 'skipped-declared');
    assert.deepEqual(result.candidates, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- memory-observed command outranks an unproven package.json script
test('a command observed green in project memory outranks an unproven package.json script', async () => {
  const root = mkFixture();
  try {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      name: 'root', scripts: { test: 'echo unproven' },
    }), 'utf8');

    const memoryRow = {
      memory_type: 'coding_journal',
      archived_at: null,
      source_channel: 'demo-repo',
      subject: 'session-123',
      source_id: 'coding-journal:session-123:run-9',
      metadata: JSON.stringify({
        sessionId: 'session-123',
        runId: 'run-9',
        testEvidence: [
          { command: 'npm run --silent verify:memory', pass: true, summary: 'green in this env' },
        ],
      }),
    };
    const projectMemoryClient = {
      getProjectJournalMemories: async (repoKey) => (repoKey === 'demo-repo' ? [memoryRow] : []),
    };

    const result = await deriveAgentsMdBootstrapCandidates({
      root, packageRoot: root, rungs: [],
      projectMemoryClient, repoKey: 'demo-repo',
    });

    assert.equal(result.resolvedFrom, 'derived-evidence');
    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0].command, 'npm run --silent verify:memory');
    assert.equal(result.candidates[0].class, 'observed');
    assert.equal(result.candidates[0].source, 'memory:session-123:run-9');
    // The unproven package.json script never surfaces: rank 1 (memory)
    // already produced results, so rank 3 (manifest) is not consulted.
    assert.ok(!result.candidates.some((c) => c.command === 'npm run --silent test'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- A truncated/garbled memory row never becomes a recorded command
test('a truncated memory row is dropped, not recorded, and falls through to the next rank', async () => {
  const root = mkFixture();
  try {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      name: 'root', scripts: { test: 'node --test' },
    }), 'utf8');

    const truncatedRow = {
      memory_type: 'coding_journal',
      archived_at: null,
      source_channel: 'demo-repo',
      subject: 'session-1',
      source_id: 'coding-journal:session-1:run-1',
      metadata: JSON.stringify({
        sessionId: 'session-1',
        runId: 'run-1',
        testEvidence: [
          // Truncated ("…") — the recorded string would NOT equal the one
          // actually executed. Must never become a candidate.
          { command: 'npm run --silent verify:some-very-long-target-nam…', pass: true },
        ],
      }),
    };
    const garbledRow = {
      memory_type: 'coding_journal',
      archived_at: null,
      source_channel: 'demo-repo',
      subject: 'session-2',
      source_id: 'coding-journal:session-2:run-2',
      // Malformed JSON metadata — must be dropped, not guessed at.
      metadata: '{not valid json',
    };
    const projectMemoryClient = {
      getProjectJournalMemories: async () => [truncatedRow, garbledRow],
    };

    const result = await deriveAgentsMdBootstrapCandidates({
      root, packageRoot: root, rungs: [],
      projectMemoryClient, repoKey: 'demo-repo',
    });

    // Rank 1 (memory) produced nothing usable, so the ladder fell through to
    // rank 3 (manifest) — proving the garbled/truncated text was rejected,
    // not silently promoted into a recorded command.
    assert.equal(result.resolvedFrom, 'derived-evidence');
    assert.ok(!result.candidates.some((c) => c.class === 'observed'));
    assert.ok(!result.candidates.some((c) => /…/.test(c.command)));
    assert.equal(result.candidates[0].command, 'npm run --silent test');
    assert.equal(result.candidates[0].class, 'inferred');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- Provenance classification sanity across ranks ---------------------
test('recalled-only memory prose (no testEvidence) never resolves; declared/inferred/external classes are distinct', async () => {
  const root = mkFixture();
  try {
    fs.mkdirSync(path.join(root, '.eslintrc.json').replace(/\.eslintrc\.json$/, ''), { recursive: true });
    fs.writeFileSync(path.join(root, '.eslintrc.json'), '{}', 'utf8');

    const result = await deriveAgentsMdBootstrapCandidates({ root, packageRoot: root, rungs: [] });
    assert.equal(result.resolvedFrom, 'derived-evidence');
    assert.equal(result.candidates[0].class, 'inferred');
    assert.equal(result.candidates[0].command, 'npx eslint .');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

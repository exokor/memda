'use strict';

// The landing-verifier layout defect (a layout-verifier fix request).
//
// Primary CTM now runs FROM the OSS export (`packages/ctm`, `packages/agent`) but VERIFIES the
// tools checkout (the older single-package layout, the old agent dir). A site that names a path INSIDE THE VERIFIED repo
// must therefore resolve its project directories from the verified root the caller already holds (the
// verifier worktree / job checkout), NEVER from this code's own `__dirname`. When it read its own tree
// the auto-quarantine writer landed the tools red at `packages/ctm/tests/quarantine.json` and
// stream-red printed `unit=packages/ctm/tests-e2e/terminal-clean-copy.test.js` --
// paths that exist in neither tree.
//
// These tests pin all three fixed sites against BOTH layouts, with the root supplied as a parameter
// and a per-root cache (never one module-level table): tools root -> the tools checkout's spelling,
// export root -> `packages/ctm/...`. Layout names are read from the exported candidate lists so this file
// spells none of them literally (bin/layout-literal-lint.js) and both trees' spellings are exercised.

// Point MEMDA_LEGACY_BRAND_FILE at the made-up test brand BEFORE any product module loads: it is what
// makes AGENT_DIR_CANDIDATES carry both the tools spelling and the export spelling.
require('./helpers/legacy-brand-fixture');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { CTM_DIR_CANDIDATES, AGENT_DIR_CANDIDATES } = require('@memda/shared/repo-root.js');

// [0] is the tools spelling, [1] the OSS export spelling -- the same order the shared resolvers probe.
const CTM_TOOLS = CTM_DIR_CANDIDATES[0];
const CTM_EXPORT = CTM_DIR_CANDIDATES[1];
const AGENT_TOOLS = AGENT_DIR_CANDIDATES[0];
const AGENT_EXPORT = AGENT_DIR_CANDIDATES[1];

const autoQuarantine = require('../lib/landing/auto-quarantine');
const trainLogParser = require('../lib/landing/train-log-parser');
const failureAttribution = require('../lib/landing/failure-attribution');
const streamRed = require('../lib/landing/stream-red');
const verifierUnmeasured = require('../lib/landing/verifier-unmeasured');
const { makeGitRepo } = require('./helpers/git-repo-fixture');

// Every fixture lives under os.tmpdir(), never in the tree; cleanup in test.after.
const WORKDIRS = [];

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  WORKDIRS.push(dir);
  return dir;
}

// A temp repository shaped like the TOOLS checkout: the two project directories carry a manifest, so
// the layout table classifies them by DIRECTORY NAME (bin/lib-repo-layout.js#resolveLayout). The
// manifest NAME is deliberately not this repository's own package name -- the directory-name branch
// never reads it, and spelling it here would trip bin/layout-literal-lint.js.
function writeToolsLayout(root) {
  for (const [dir, name] of [[CTM_TOOLS, 'fixture-ctm'], [AGENT_TOOLS, 'fixture-agent']]) {
    fs.mkdirSync(path.join(root, dir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(root, dir, 'package.json'), JSON.stringify({ name }));
  }
  return root;
}

// A temp repository shaped like the OSS EXPORT: the root manifest DECLARES its workspaces, so the
// layout table reads each package's manifest NAME (@memda/ctm -> ctm, @memda/agent -> the old agent dir).
function writeExportLayout(root) {
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'memda', private: true, workspaces: ['packages/*'] }),
  );
  for (const [dir, name] of [[CTM_EXPORT, '@memda/ctm'], [AGENT_EXPORT, '@memda/agent']]) {
    fs.mkdirSync(path.join(root, dir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(root, dir, 'package.json'), JSON.stringify({ name }));
  }
  return root;
}

test.after(() => {
  for (const dir of WORKDIRS) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* REPORT: best-effort temp cleanup; a leftover fixture under os.tmpdir() never affects the repo */
    }
  }
  WORKDIRS.length = 0;
});

// ── T1: auto-quarantine's ledger resolution AND writer ──────────────────────────────────────────────

test('T1: auto-quarantine resolves the ledger from the verified root, not its own tree', () => {
  const tools = writeToolsLayout(tempDir('landing-root-tools-'));
  const exp = writeExportLayout(tempDir('landing-root-export-'));

  const toolsRow = autoQuarantine.ledgerFor(`${CTM_TOOLS}/tests-e2e/x.test.js`, { root: tools });
  assert.equal(toolsRow.project, 'ctm');
  assert.equal(toolsRow.ledger, `${CTM_TOOLS}/tests/quarantine.json`);
  assert.equal(toolsRow.file, 'tests-e2e/x.test.js');

  const exportRow = autoQuarantine.ledgerFor(`${CTM_EXPORT}/tests-e2e/x.test.js`, { root: exp });
  assert.equal(exportRow.project, 'ctm');
  assert.equal(exportRow.ledger, `${CTM_EXPORT}/tests/quarantine.json`);
  assert.equal(exportRow.file, 'tests-e2e/x.test.js');

  // A root that does not carry the path places it in the ROOT ledger -- proof the root (never the
  // code's tree) decided the answer, in both directions.
  assert.equal(autoQuarantine.ledgerFor(`${CTM_EXPORT}/tests-e2e/x.test.js`, { root: tools }).project, 'root');
  assert.equal(autoQuarantine.ledgerFor(`${CTM_TOOLS}/tests-e2e/x.test.js`, { root: exp }).project, 'root');

  // Per-root cache, never one module-level table: interleaving the two roots must not contaminate.
  assert.equal(autoQuarantine.ledgerFor(`${CTM_TOOLS}/tests-e2e/y.test.js`, { root: tools }).project, 'ctm');
  assert.equal(autoQuarantine.ledgerFor(`${CTM_EXPORT}/tests-e2e/y.test.js`, { root: exp }).project, 'ctm');
  assert.equal(autoQuarantine.ledgerFor(`${CTM_TOOLS}/tests-e2e/y.test.js`, { root: tools }).ledger, `${CTM_TOOLS}/tests/quarantine.json`);
});

test('T1: the quarantine writer commits the row into the verified root ledger, creating no cross-layout dir', async () => {
  const repo = makeGitRepo();
  writeToolsLayout(repo.dir);
  repo.git('add', '-A');
  repo.git('commit', '-q', '-m', 'tools layout');
  const tip = repo.git('rev-parse', 'HEAD').trim();

  const file = `${CTM_TOOLS}/tests-e2e/writer.test.js`;
  const { ledger } = autoQuarantine.ledgerFor(file, { root: repo.dir });
  assert.equal(ledger, `${CTM_TOOLS}/tests/quarantine.json`);

  const entries = autoQuarantine.entriesFor({
    decision: { entries: [{ file, test: 'writer', evidenceHint: 'boom' }] },
    verifierTip: tip,
    fixRequestId: 'abc123',
    today: '2026-12-05',
    root: repo.dir,
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].file, 'tests-e2e/writer.test.js');

  const result = await autoQuarantine.buildQuarantineCommit(repo.dir, {
    tip, ledger, entries, fixRequestId: 'abc123', root: repo.dir,
  });
  assert.ok(result.commit, `writer refused the row: ${JSON.stringify(result)}`);

  // The row lands at `<fixture>/<tools ctm dir>/tests/quarantine.json` in the commit's tree.
  const committed = JSON.parse(repo.git('show', `${result.commit}:${ledger}`));
  assert.equal(committed.entries.length, 1);
  assert.equal(committed.entries[0].file, 'tests-e2e/writer.test.js');

  // ...and the same commit carries NOTHING at the export spelling.
  assert.throws(() => repo.git('show', `${result.commit}:${CTM_EXPORT}/tests/quarantine.json`));

  // The writer is blob/tree only, so the fixture worktree gained no cross-layout directory either.
  assert.equal(fs.existsSync(path.join(repo.dir, CTM_EXPORT)), false);
  assert.equal(fs.existsSync(path.join(repo.dir, CTM_TOOLS, 'tests', 'quarantine.json')), false);
});

// ── T2: train-log-parser's stream-red unit path ─────────────────────────────────────────────────────

test('T2: train-log-parser bases the ctm-selected unit path on the verified root', () => {
  const tools = writeToolsLayout(tempDir('landing-parser-tools-'));
  const exp = writeExportLayout(tempDir('landing-parser-export-'));

  // The gate transcript stream-red reads: a phase header, then one `- <file>.test.js` row (the row is
  // LAUNCHER-relative, which is exactly why the phase's launcher directory must be the verified one).
  const log = [
    '[test-gate] >>> ctm-selected',
    '[test-suite] FAILED (1 file(s)):',
    '  - tests-e2e/x.test.js: boom',
    '',
  ].join('\n');

  const toolsParsed = trainLogParser.parseLogFailures(log, { root: tools });
  assert.deepEqual(toolsParsed.tests, [`${CTM_TOOLS}/tests-e2e/x.test.js`]);
  assert.deepEqual(toolsParsed.testPhases, ['ctm-selected']);

  const exportParsed = trainLogParser.parseLogFailures(log, { root: exp });
  assert.deepEqual(exportParsed.tests, [`${CTM_EXPORT}/tests-e2e/x.test.js`]);

  // Interleaved again: the per-root table must not be a single shared cache.
  assert.deepEqual(trainLogParser.parseLogFailures(log, { root: tools }).tests, [`${CTM_TOOLS}/tests-e2e/x.test.js`]);

  // The exported seam, called directly, answers the same way.
  assert.equal(
    trainLogParser.normalizeTestPath('tests-e2e/x.test.js', 'test-suite', 'ctm-selected', { root: exp }),
    `${CTM_EXPORT}/tests-e2e/x.test.js`,
  );
  assert.equal(
    trainLogParser.failedFilesFromLog(log, { root: tools }).tests[0],
    `${CTM_TOOLS}/tests-e2e/x.test.js`,
  );

  // No root supplied keeps the pre-existing own-tree answer: THIS checkout is the OSS export
  // layout (`packages/ctm`), so the default table spells the CTM project the export way.
  assert.equal(
    trainLogParser.normalizeTestPath('tests-e2e/x.test.js', 'test-suite', 'ctm-selected'),
    `${CTM_EXPORT}/tests-e2e/x.test.js`,
  );
});

// ── T3: failure-attribution's doc-lint absolute-path suffix ─────────────────────────────────────────

test('T3: failure-attribution makes a doc-lint absolute path repo-relative against the verified root', () => {
  const tools = writeToolsLayout(tempDir('landing-attrib-tools-'));
  const exp = writeExportLayout(tempDir('landing-attrib-export-'));

  const toolsAbs = path.join(tools, CTM_TOOLS, 'docs', 'index.html');
  const exportAbs = path.join(exp, CTM_EXPORT, 'docs', 'index.html');

  const toolsSection = `[generate-doc-index] FAIL: ${toolsAbs} is stale\n`;
  const exportSection = `[generate-doc-index] FAIL: ${exportAbs} is stale\n`;

  assert.deepEqual(
    failureAttribution.docIndexPaths(toolsSection, tools),
    [`${CTM_TOOLS}/docs/index.html`],
  );
  assert.deepEqual(
    failureAttribution.docIndexPaths(exportSection, exp),
    [`${CTM_EXPORT}/docs/index.html`],
  );

  // A path under the WRONG layout root cannot be placed: the resolver never guesses a spelling.
  assert.deepEqual(failureAttribution.docIndexPaths(exportSection, tools), []);
  assert.deepEqual(failureAttribution.docIndexPaths(toolsSection, exp), []);

  // Interleaved: per-root memoization, not one shared table.
  assert.deepEqual(failureAttribution.docIndexPaths(toolsSection, tools), [`${CTM_TOOLS}/docs/index.html`]);
});

// ── T4: stream-red's own unit computation (the `unit=` the runner logs) ─────────────────────────────
//
// The confirmed production symptom: a verify run that gated the TOOLS checkout logged
// `phase=ctm-selected unit=packages/ctm/tests-e2e/terminal-clean-copy.test.js` — an export path for a
// file only the tools tree carries — because `unitsForText` read the phase table from the CODE's tree.
// `unitsForText(text, repoRoot)` is the fix; this pins both directions through the SAME seam the runner
// uses, and proves the `repoRoot` argument (not this code's tree) decides the spelling.

test('T4: stream-red computes the ctm-selected unit against the VERIFIED root', () => {
  const tools = writeToolsLayout(tempDir('landing-streamred-tools-'));
  const exp = writeExportLayout(tempDir('landing-streamred-export-'));

  // A gate transcript with ONE ctm-selected section: the `>>> ctm-selected` header (which sets the phase
  // the parser folds the row by), then the runner's terminal failure list, then the phase's FAIL row.
  const log = [
    '[test-gate] >>> ctm-selected',
    '[test-suite] FAILED (1 file(s)):',
    '  - tests-e2e/x.test.js: boom',
    '[test-gate] FAIL  ctm-selected (exit 1, 1s wall)',
    '',
  ].join('\n');

  const toolsUnits = streamRed.unitsForText(log, tools);
  assert.deepEqual(toolsUnits.map((unit) => unit.file), [`${CTM_TOOLS}/tests-e2e/x.test.js`]);
  assert.equal(toolsUnits[0].kind, 'test');
  assert.equal(toolsUnits[0].phase, 'ctm-selected');

  const exportUnits = streamRed.unitsForText(log, exp);
  assert.deepEqual(exportUnits.map((unit) => unit.file), [`${CTM_EXPORT}/tests-e2e/x.test.js`]);

  // Interleaved: the unit computation is per-root, never one shared table.
  assert.deepEqual(streamRed.unitsForText(log, tools).map((unit) => unit.file), [`${CTM_TOOLS}/tests-e2e/x.test.js`]);

  // No repoRoot keeps the pre-existing own-tree answer: THIS checkout is the OSS export layout
  // (`packages/ctm`) — proof the ARGUMENT is what changes the spelling, not some incidental state.
  assert.deepEqual(streamRed.unitsForText(log).map((unit) => unit.file), [`${CTM_EXPORT}/tests-e2e/x.test.js`]);
});

// ── T5: the streamed unit lands in the VERIFIED root's ctm project ledger, never the root ledger ─────
//
// The other half of the production symptom: the auto-quarantine row landed in the
// ROOT ledger with a tools-layout path, because attribution produced export-layout paths.
// Feeding the SAME root into `unitsForText` and `ledgerFor` must route the row to the ctm project ledger.

test('T5: the streamed unit routes to the ctm project ledger of the same verified root', () => {
  const tools = writeToolsLayout(tempDir('landing-ledger-tools-'));
  const exp = writeExportLayout(tempDir('landing-ledger-export-'));

  const log = [
    '[test-gate] >>> ctm-selected',
    '[test-suite] FAILED (1 file(s)):',
    '  - tests-e2e/x.test.js: boom',
    '[test-gate] FAIL  ctm-selected (exit 1, 1s wall)',
    '',
  ].join('\n');

  const toolsUnit = streamRed.unitsForText(log, tools)[0];
  const toolsRow = autoQuarantine.ledgerFor(toolsUnit.file, { phase: toolsUnit.phase, root: tools });
  assert.equal(toolsRow.project, 'ctm');
  assert.equal(toolsRow.ledger, `${CTM_TOOLS}/tests/quarantine.json`);
  assert.equal(toolsRow.file, 'tests-e2e/x.test.js');

  const exportUnit = streamRed.unitsForText(log, exp)[0];
  const exportRow = autoQuarantine.ledgerFor(exportUnit.file, { phase: exportUnit.phase, root: exp });
  assert.equal(exportRow.project, 'ctm');
  assert.equal(exportRow.ledger, `${CTM_EXPORT}/tests/quarantine.json`);
  assert.equal(exportRow.file, 'tests-e2e/x.test.js');

  // The root ledger is NEVER the answer for a path a project directory owns — the defect's exact shape.
  assert.notEqual(toolsRow.ledger, 'tests/quarantine.json');
  assert.notEqual(exportRow.ledger, 'tests/quarantine.json');

  // The whole row, end to end: the entries the writer would commit carry the project-relative file.
  const entries = autoQuarantine.entriesFor({
    decision: { entries: [{ file: toolsUnit.file, phase: toolsUnit.phase, evidenceHint: 'boom' }] },
    verifierTip: '0'.repeat(40),
    fixRequestId: 'abc123',
    today: '2026-12-05',
    root: tools,
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].file, 'tests-e2e/x.test.js');
});

// ── T6: verifier-unmeasured's INCONCLUSIVE verdict names its files against the VERIFIED root ─────────
//
// The last producer on the verifier path (`verifier-unmeasured.js#verdictForRun`): a gate run
// that judged no test is INCONCLUSIVE and is retried — UNLESS this run's own log named its failures the
// way the runner does, in which case it is a FAIL on exactly those files. It reads them through the ONE
// shared helper `triage.failingFilesFromLog(logText, root)`, so a file must be spelled in the VERIFIED
// tree (the tools checkout's spelling vs export `packages/ctm/…`), never in the tree this code runs
// from. The `identities` it returns feed the fence's hold list and the quarantine-first path, so a wrong
// spelling writes a quarantine row for a path no tree carries.

test('T6: verifier-unmeasured names the INCONCLUSIVE run files against the VERIFIED root', () => {
  const tools = writeToolsLayout(tempDir('landing-verdict-tools-'));
  const exp = writeExportLayout(tempDir('landing-verdict-export-'));

  // The runner's terminal list, under the gate phase that ran it (the phase folds the launcher-relative
  // row to repo-root-relative). This is the same evidence `triage.failingFilesFromLog` reads.
  const log = [
    '[test-gate] >>> ctm-selected',
    '[test-suite] FAILED (1 file(s)):',
    '  - tests-e2e/x.test.js: boom',
    '',
  ].join('\n');

  // The exit-3 shape: `reason: 'gate_inconclusive'` with a non-null verdict. It NAMED its files, so it is
  // a FAIL on exactly those files — spelled against the verified root.
  const toolsVerdict = verifierUnmeasured.verdictForRun(
    { verdict: 'FAIL', reason: verifierUnmeasured.GATE_INCONCLUSIVE_REASON }, log, tools,
  );
  assert.equal(toolsVerdict.verdict, 'FAIL');
  assert.deepEqual(toolsVerdict.identities.map((identity) => identity.key), [`${CTM_TOOLS}/tests-e2e/x.test.js`]);
  assert.equal(toolsVerdict.identities[0].kind, 'test');

  const exportVerdict = verifierUnmeasured.verdictForRun(
    { verdict: 'FAIL', reason: verifierUnmeasured.GATE_INCONCLUSIVE_REASON }, log, exp,
  );
  assert.equal(exportVerdict.verdict, 'FAIL');
  assert.deepEqual(exportVerdict.identities.map((identity) => identity.key), [`${CTM_EXPORT}/tests-e2e/x.test.js`]);

  // The unmeasured shape (`verdict: null`) reads the same evidence the same way — per-root, never shared.
  assert.deepEqual(
    verifierUnmeasured.verdictForRun({ verdict: null }, log, tools).identities.map((i) => i.key),
    [`${CTM_TOOLS}/tests-e2e/x.test.js`],
  );
  assert.deepEqual(
    verifierUnmeasured.verdictForRun({ verdict: null }, log, exp).identities.map((i) => i.key),
    [`${CTM_EXPORT}/tests-e2e/x.test.js`],
  );

  // A run that named NO file stays INCONCLUSIVE, whatever root — the retry bound re-runs it rather than
  // FAILing main on evidence nothing can act on.
  assert.equal(verifierUnmeasured.verdictForRun({ verdict: null }, 'no failure rows here\n', tools).verdict, 'INCONCLUSIVE');
  // ...and an absent root keeps this code's own-tree spelling: THIS checkout is the OSS export
  // layout (`packages/ctm`), proof the ARGUMENT decides — not incidental state.
  assert.deepEqual(
    verifierUnmeasured.verdictForRun({ verdict: null }, log).identities.map((i) => i.key),
    [`${CTM_EXPORT}/tests-e2e/x.test.js`],
  );
});

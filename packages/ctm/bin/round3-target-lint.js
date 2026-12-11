#!/usr/bin/env node
'use strict';

// round3-target-lint.js — reads
// lint/round3-targets.json (a manifest of {id, metric, ceiling, target, wp} rows,
// one per burn-down target spanning both CTM and Memda) and recomputes
// each row's measured value using the SAME reader the existing sibling lint uses
// for that metric (file-size-lint's brace-matched function measurer, the checked-in
// ws-golden/route-golden JSON, occluding-dom-writer-lint's per-file counter,
// dependency-lint's Tarjan SCC, and the silent-catch-lint CLI's own totals line).
//
// FAILS if any recomputed value exceeds the manifest's recorded `ceiling` (a
// regression since the manifest was last updated) or if a reader itself throws
// (a broken reader is a loud failure, never a silent skip — empty-tier
// semantics). Never touches the `target` column; that is the declared
// terminal state, not something this lint enforces move-toward.
//
// This manifest is NOT a mutable snapshot and has no --update-baseline mode.
// `ceiling` is an explicit no-regression boundary; `target` is the terminal
// architecture objective. An implementer may deliberately lower a ceiling in
// the same commit as the measured reduction, but must never relabel the measured
// value as a vague or mutable "current".

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { inspectReleaseSource } = require('../../../tools/test-browser-release.js');
// The nightly release machinery is tools-only, so this reader is optional:
// without it checkNightlyRun() reports the nightly line unavailable and still exits with the lint's
// own verdict (a warning, never a failure).
let resolveNightlyPaths = null;
let validateNightlyReceipt = null;
try { ({ resolveNightlyPaths, validateNightlyReceipt } = require('../../../tools/nightly-receipt.js')); } // export: optional (nightly-receipt is tools-only)
catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
const { measureFunction } = require('../../../tools/file-size-lint.js');
const dependencyLint = require('../../../tools/dependency-lint.js');
const {
  collectFiles: occludingCollectFiles,
  countsForConfig: occludingCountsForConfig,
} = require('./occluding-dom-writer-lint.js');
// A span row (handle-create-span) measures a declaration the split moved out of
// server.js into server/parts/*. readSplitSource() returns the whole split source for a loader, so
// measureFunction() still finds the declaration's start line and brace-matched span; a file that is
// not a loader (every memda row, and every a4-virtual entry) reads through readLintSource
// unchanged.
const { readLintSource } = require('../../../tools/lib/a4-virtual');
const { readSplitSource, isSplitLoader } = require('../lib/split-logical-source');

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function lineCount(file) {
  const source = fs.readFileSync(file, 'utf8');
  const trimmed = source.endsWith('\n') ? source.slice(0, -1) : source;
  if (trimmed === '') return source === '' ? 0 : 1;
  return trimmed.split('\n').length;
}

// The measured span is a LINE COUNT (file-size-lint's measurer returns startLine/endLine/length),
// so a declaration that sits verbatim inside one emitted part measures exactly as it did before the
// split. Only the file's text is read through the split-source helper; the reader itself is
// unchanged, and it reports no location for this metric, so there is no `// @@part` file to name.
function frozenFunctionSpan(repoRoot, relFile, startPattern) {
  const full = path.join(repoRoot, relFile);
  const source = isSplitLoader(fs.readFileSync(full, 'utf8')) ? readSplitSource(full) : readLintSource(full);
  return measureFunction(source, startPattern).length;
}

function goldenArrayLength(repoRoot, relFile, key) {
  const golden = readJson(path.join(repoRoot, relFile));
  const value = golden[key];
  if (!Array.isArray(value)) {
    throw new Error(`${relFile}: expected array at key "${key}"`);
  }
  return value.length;
}

function occludingDomWriterCount(repoRoot, configRel, fileKey) {
  const configPath = path.join(repoRoot, configRel);
  const config = readJson(configPath);
  // Realpath-resolved: collectFiles() canonicalizes internally (fs.realpathSync)
  // for its containment check, but countsFor()'s path.relative() uses whatever
  // projectRoot the caller passed — on macOS /tmp is a symlink to /private/tmp,
  // so a non-canonical projectRoot here would make every relative path wrong.
  const projectRoot = fs.realpathSync(path.resolve(path.dirname(configPath), config.projectRoot || '..'));
  const files = occludingCountsForConfig(projectRoot, config);
  if (Object.prototype.hasOwnProperty.call(files, fileKey)) return Number(files[fileKey]);
  // countsForConfig's result map is sparse — a file with ZERO occluding-writer sites is
  // omitted from it exactly like a file the reader never scanned at all, so `files[fileKey]`
  // alone cannot tell "genuinely clean" from "broken reader". Disambiguate against the same
  // collectFiles() walk the reader itself uses: 0 is only a real answer when fileKey was
  // actually among the scanned files.
  const scanned = new Set(occludingCollectFiles(projectRoot, config.roots, config.exclude));
  const candidate = path.resolve(projectRoot, fileKey);
  // fileKey may not even exist on disk (a typo'd manifest path) -- that is exactly the
  // "reader may be broken" case this guard exists for, so a missing file must fall through
  // to the throw below rather than let realpathSync's ENOENT stand in for it.
  let resolved = null;
  try {
    resolved = fs.realpathSync(candidate);
  } catch { /* expected: fileKey does not exist -- resolved stays null, never scanned */ }
  if (!resolved || !scanned.has(resolved)) {
    throw new Error(`occluding-dom-writer: ${fileKey} was never scanned (reader may be broken — check config.roots/exclude)`);
  }
  return 0;
}

// Runs dependency-lint's own Tarjan-SCC cycle detection and returns the size of
// the cycle (strongly-connected component) that contains `containsFile`. Throws
// (never silently returns 0) if no such cycle exists any more — that is itself
// interesting news (the SCC was cut) and must not be swallowed as "current: 0"
// without a human updating the manifest row on purpose.
function sccSizeContaining(repoRoot, configRel, containsFile) {
  const configPath = path.join(repoRoot, configRel);
  const config = readJson(configPath);
  const projectRoot = fs.realpathSync(path.resolve(path.dirname(configPath), config.projectRoot || '..'));
  const result = dependencyLint.run({ config, projectRoot });
  const scc = result.cycles.find(c => c.some(f => f.endsWith(containsFile)));
  if (!scc) {
    throw new Error(`dependency-lint: no cycle found containing ${containsFile} (reader may be broken, or the SCC was actually cut — update the manifest deliberately if so)`);
  }
  return scc.length;
}

// Largest SCC anywhere in the graph (see the memda-scc-size row comment below): unlike
// sccSizeContaining this cannot throw on a fully-cut file, but it still fails loudly if the
// dependency lint reports no cycle data at all while cycles are expected by the manifest row.
function largestSccSize(repoRoot, configRel) {
  const configPath = path.join(repoRoot, configRel);
  const config = readJson(configPath);
  const projectRoot = fs.realpathSync(path.resolve(path.dirname(configPath), config.projectRoot || '..'));
  const result = dependencyLint.run({ config, projectRoot });
  if (!Array.isArray(result.cycles)) throw new Error('dependency-lint: no cycles array (reader broken)');
  return result.cycles.reduce((m, c) => Math.max(m, c.length), 0);
}

// Shells out to the existing silent-catch-lint CLI (same binary the lint chain
// runs) and parses its own "empty-catch: N" / "comment-catch: N" /
// "noop-promise-catch: N" inventory lines out of --report's stdout. This
// deliberately reuses the CLI's own scan+report rather than re-implementing
// catch-site detection a second time.
function silentCatchTotal(repoRoot, configRel) {
  const configPath = path.join(repoRoot, configRel);
  const cwd = path.dirname(path.dirname(configPath)); // the project dir the config's own paths are relative to
  // The lint binary itself is not fixture data — always the real implementation
  // file next to this script's own repo, regardless of ROUND3_TARGET_LINT_ROOT.
  const binPath = require('@memda/shared/repo-root').binScript('silent-catch-lint.js', __dirname);
  const stdout = execFileSync(process.execPath, [binPath, '--config', path.relative(cwd, configPath), '--report'], {
    encoding: 'utf8',
    cwd,
  });
  const pick = (label) => {
    const match = stdout.match(new RegExp(`^\\s*${label}:\\s*(\\d+)\\s*$`, 'm'));
    if (!match) throw new Error(`silent-catch-lint --report: could not find "${label}:" line in output`);
    return Number(match[1]);
  };
  return pick('empty-catch') + pick('comment-catch') + pick('noop-promise-catch');
}

// One reader per manifest row id. Each returns a plain number or throws.
const READERS = {
  'ws-golden-switch-types': (root) => goldenArrayLength(root, 'packages/ctm/lint/ws-golden.json', 'switch'),
  'route-golden-chain-routes': (root) => goldenArrayLength(root, 'packages/ctm/lint/route-golden.json', 'chain'),
  'occluding-dom-writers-index-html': (root) => occludingDomWriterCount(root, 'packages/ctm/lint/occluding-dom-writer.config.json', 'public/index.html'),
  'handle-create-span': (root) => frozenFunctionSpan(root, 'packages/ctm/server.js', '^(?:async )?function handleCreate\\('),
  'handle-memda-api-span': (root) => frozenFunctionSpan(root, 'packages/agent/api-memda.js', '^function handleMemdaApi\\('),
  'run-agent-loop-internal-span': (root) => frozenFunctionSpan(root, 'packages/agent/coding-orchestrator.js', '^async function runAgentLoopInternal\\('),
  'chat-span': (root) => frozenFunctionSpan(root, 'packages/agent/chat.js', '^async function chat\\('),
  // The brain.js SCC was cut — brain.js is now in ZERO cycles, so
  // the contains-brain.js reader threw by design. The metric is deliberately redefined to the
  // LARGEST remaining SCC in the memda graph (the llm/skills/tools/coding cluster;
  // T2/T3 scope), same target (≤10).
  'memda-scc-size': (root) => largestSccSize(root, 'packages/agent/lint/dependency-rules.json'),
  'server-js-lines': (root) => lineCount(path.join(root, 'packages/ctm/server.js')),
  'index-html-lines': (root) => lineCount(path.join(root, 'packages/ctm/public/index.html')),
  'ctm-silent-catches': (root) => silentCatchTotal(root, 'packages/ctm/lint/silent-catch.config.json'),
  'memda-silent-catches': (root) => silentCatchTotal(root, 'packages/agent/lint/silent-catch.config.json'),
};

function loadConfig(args) {
  const requested = option(args, '--config');
  if (!requested) throw new Error('usage: round3-target-lint.js --config <path> [--report]');
  const configPath = path.resolve(requested);
  const config = readJson(configPath);
  if (!Array.isArray(config.rows) || !config.rows.length) {
    throw new Error(`invalid round3-targets manifest: ${configPath} (missing non-empty "rows")`);
  }
  const configDir = path.dirname(configPath);
  const rootOverride = process.env.ROUND3_TARGET_LINT_ROOT;
  const repoRoot = rootOverride
    ? path.resolve(rootOverride)
    : path.resolve(configDir, config.repoRoot || '../..');
  return { config, configPath, repoRoot };
}

function measureAll(config, repoRoot) {
  const measured = [];
  for (const row of config.rows) {
    if (Object.prototype.hasOwnProperty.call(row, 'current')) {
      throw new Error(
        `round3-targets row uses deprecated "current" field; rename it to "ceiling": ${JSON.stringify(row)}`,
      );
    }
    for (const field of ['id', 'metric', 'ceiling', 'target', 'wp']) {
      if (!(field in row)) throw new Error(`round3-targets row missing "${field}": ${JSON.stringify(row)}`);
    }
    if (!Number.isFinite(row.ceiling) || !Number.isFinite(row.target)) {
      throw new Error(`round3-targets row requires finite numeric ceiling and target: ${JSON.stringify(row)}`);
    }
    const reader = READERS[row.id];
    if (typeof reader !== 'function') {
      throw new Error(`round3-target-lint: no reader registered for row id "${row.id}" (${row.metric}) — never silently skipped`);
    }
    let value;
    try {
      value = reader(repoRoot);
    } catch (error) {
      throw new Error(`round3-target-lint: reader for "${row.id}" (${row.metric}) failed: ${error.message}`);
    }
    if (!Number.isFinite(value)) {
      throw new Error(`round3-target-lint: reader for "${row.id}" (${row.metric}) returned a non-numeric value: ${value}`);
    }
    measured.push({ ...row, measured: value });
  }
  return measured;
}

function printTable(rows) {
  process.stdout.write('[round3-target-lint] metric | measured | ceiling | target | distance | wp\n');
  for (const row of rows) {
    const distance = Math.max(0, row.measured - row.target);
    process.stdout.write(
      `  ${row.metric}: measured=${row.measured} ceiling=${row.ceiling} ` +
      `target=${row.target} distance=${distance} [${row.wp}]\n`,
    );
  }
}

function checkNightlyRun(repoRoot) {
  // Degraded (OSS): the nightly receipt reader is absent, so the report-only nightly line is
  // omitted as "unavailable" -- the same warning shape the catch below produces for a missing or
  // invalid receipt; the lint's own ceiling verdict is unaffected.
  if (!validateNightlyReceipt) {
    return { warning: '[round3-target-lint] WARNING: nightly evidence unavailable owner=unassigned reference=none reasons=tools/nightly-receipt.js is not in this tree (tools-only)', failure: null };
  }
  try {
    const source = inspectReleaseSource({ repoRoot });
    const result = validateNightlyReceipt({ paths: resolveNightlyPaths({ repoRoot }), expectedHeadOid: source.headOid, expectedSourceTree: source.sourceTree, expectedToolchain: source });
    if (result.ok) return { warning: null, failure: null };
    const receipt = result.receipt || {}; const failures = Array.isArray(receipt.failures) && receipt.failures.length ? receipt.failures.join(', ') : 'none';
    return { warning: `[round3-target-lint] WARNING: nightly evidence verdict=${receipt.verdict || 'missing'} source=${source.headOid} evidence=${result.receiptPath || 'missing'} failures=${failures} owner=unassigned reference=none reasons=${result.errors.join('; ')}`, failure: null };
  } catch (error) { return { warning: `[round3-target-lint] WARNING: nightly evidence unavailable owner=unassigned reference=none reasons=${error.message}`, failure: null }; }
}

function main() {
  const args = process.argv.slice(2);
  const { config, repoRoot } = loadConfig(args);
  const rows = measureAll(config, repoRoot);
  const nightly = checkNightlyRun(repoRoot);

  if (nightly.warning) process.stderr.write(`${nightly.warning}\n`);

  if (args.includes('--report')) {
    printTable(rows);
    return;
  }

  const regressions = rows.filter(row => row.measured > row.ceiling);
  if (regressions.length) {
    process.stderr.write('[round3-target-lint] failed\n');
    for (const row of regressions) {
      process.stderr.write(
        `  - ${row.id} (${row.metric}): measured ${row.measured} exceeds recorded ceiling ` +
        `${row.ceiling} (delta +${row.measured - row.ceiling})\n`,
      );
    }
    process.exitCode = 1;
    return;
  }

  process.stdout.write(`[round3-target-lint] ok (${rows.length} rows, no regressions)\n`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[round3-target-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  READERS,
  measureAll,
  loadConfig,
  checkNightlyRun,
  occludingDomWriterCount,
};

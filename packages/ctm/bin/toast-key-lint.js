#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { maskNonCode } = require('../../../tools/lib/lint-mask');
const { applyRelocation } = require('../lib/baseline-relocation');

const SOURCE_EXTENSIONS = new Set(['.html', '.js', '.cjs', '.mjs']);

function matchingParen(source, openIndex) {
  let depth = 0;
  for (let cursor = openIndex; cursor < source.length; cursor += 1) {
    if (source[cursor] === '(') depth += 1;
    if (source[cursor] === ')' && --depth === 0) return cursor;
  }
  return -1;
}

function lineNumber(source, index) {
  let line = 1;
  for (let cursor = 0; cursor < index; cursor += 1) {
    if (source.charCodeAt(cursor) === 10) line += 1;
  }
  return line;
}

function scanSource(source) {
  const masked = maskNonCode(source);
  const callPattern = /\b(toast|showToast)\s*\(/g;
  const matches = [];
  let match;
  while ((match = callPattern.exec(masked))) {
    const openIndex = masked.indexOf('(', match.index);
    const closeIndex = matchingParen(masked, openIndex);
    if (closeIndex < 0) break;
    const args = source.slice(openIndex + 1, closeIndex);
    const errorTyped = match[1] === 'toast'
      ? /\btype\s*:\s*['"](?:error|warning)['"]/.test(args)
      : /['"][^'"]*(?:--red|--yellow|#e5484d)[^'"]*['"]/.test(args);
    if (errorTyped && !/\bkey\s*:/.test(args)) {
      matches.push({ line: lineNumber(source, match.index), callee: match[1] });
    }
    callPattern.lastIndex = closeIndex + 1;
  }
  return matches;
}

function walk(root, current = root, files = []) {
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) walk(root, full, files);
    else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) files.push(full);
  }
  return files;
}

function collectFiles(projectRoot, roots) {
  const canonicalRoot = fs.realpathSync(projectRoot);
  const files = [];
  for (const relativeRoot of roots || []) {
    const candidate = path.resolve(projectRoot, relativeRoot);
    const canonical = fs.realpathSync(candidate);
    if (canonical !== canonicalRoot && !canonical.startsWith(canonicalRoot + path.sep)) {
      throw new Error(`toast lint root escapes project: ${relativeRoot}`);
    }
    const stat = fs.statSync(canonical);
    if (stat.isDirectory()) files.push(...walk(canonicalRoot, canonical));
    else if (stat.isFile()) files.push(canonical);
  }
  return [...new Set(files)].sort();
}

function countsFor(projectRoot, roots) {
  const result = {};
  for (const file of collectFiles(projectRoot, roots)) {
    const matches = scanSource(fs.readFileSync(file, 'utf8'));
    if (!matches.length) continue;
    const relative = path.relative(projectRoot, file).replace(/\\/g, '/');
    result[relative] = matches.length;
  }
  return result;
}

function parseRelocation(specification) {
  const separator = String(specification || '').indexOf('=');
  if (separator <= 0) throw new Error('toast-key relocation requires <source=destination,...>');
  const source = specification.slice(0, separator).trim().replace(/\/$/, '');
  const destinations = specification.slice(separator + 1).split(',')
    .map(value => value.trim().replace(/\/$/, ''))
    .filter(Boolean);
  if (!source || !destinations.length) throw new Error('toast-key relocation requires <source=destination,...>');
  return { source, destinations };
}

function inRelocation(relocation, file) {
  return file === relocation.source
    || relocation.destinations.some(prefix => file === prefix || file.startsWith(`${prefix}/`));
}

// `--relocate-baseline <source=destination,...>` goes through the shared module
// (packages/ctm/lib/baseline-relocation.js). This lint's own baseline spelling is `{ files: { rel: count } }`
// and its relocation rows keep `ceiling` / `destinationCounts`, so the shared row is translated
// back rather than changing this ledger's schema under the pre-existing tests.
function runRelocation({ baseline, files, specification }) {
  const toTable = (table, countsOf) => Object.fromEntries(Object.entries(table || {})
    .map(([rel, counts]) => [rel, countsOf(counts)]));
  const result = applyRelocation(baseline, specification, {
    files: (document) => toTable(document.files, (count) => ({ toast: Number(count) || 0 })),
    setFiles: (document, table) => ({
      ...document,
      files: toTable(table, (counts) => Number(counts.toast) || 0),
    }),
    relocations: (document) => (document.relocations || [])
      .map((row) => ({ source: row.source, destinations: row.destinations, ceilings: { toast: Number(row.ceiling) || 0 } })),
    scanTable: toTable(files, (count) => ({ toast: Number(count) || 0 })),
  });
  if (result.failures.length) throw new Error(result.failures.join('\n'));
  const nextFiles = result.baseline.files || {};
  const rows = (result.baseline.relocations || []).map((row) => ({
    source: row.source,
    destinations: row.destinations,
    ceiling: Number(row.ceilings?.toast) || 0,
    destinationCounts: toTable(
      Object.fromEntries(Object.entries(nextFiles).filter(([file]) => inRelocation(row, file) && file !== row.source)),
      (count) => count,
    ),
  }));
  const next = { ...result.baseline };
  if (rows.length) next.relocations = rows; else delete next.relocations;
  return { baseline: next };
}

function run({ projectRoot, configPath, writeBaseline = false, prepareRelocation = '', finalizeRelocation = '', relocateBaseline = '' }) {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const baselinePath = path.resolve(projectRoot, config.baselinePath);
  const files = countsFor(projectRoot, config.roots);
  if (writeBaseline) {
    fs.writeFileSync(baselinePath, JSON.stringify({ files }, null, 2) + '\n');
    return { ok: true, output: `wrote ${path.relative(projectRoot, baselinePath)}`, files };
  }
  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  if (relocateBaseline) {
    const relocation = runRelocation({ baseline, files, specification: relocateBaseline });
    fs.writeFileSync(baselinePath, JSON.stringify(relocation.baseline, null, 2) + '\n');
    return {
      ok: true,
      output: `toast-key: relocated ${parseRelocation(relocateBaseline).source} into ${parseRelocation(relocateBaseline).destinations.join(', ')} in ${path.relative(projectRoot, baselinePath)}`,
      files,
    };
  }
  if (prepareRelocation) {
    const relocation = parseRelocation(prepareRelocation);
    if ((baseline.relocations || []).some(row => row.source === relocation.source)) {
      throw new Error(`toast-key relocation already prepared: ${relocation.source}`);
    }
    if (!Number(baseline.files?.[relocation.source])) {
      throw new Error(`toast-key relocation source absent from baseline: ${relocation.source}`);
    }
    const ceiling = Object.entries(baseline.files || {})
      .filter(([file]) => inRelocation(relocation, file))
      .reduce((sum, [, count]) => sum + Number(count || 0), 0);
    const actual = Object.entries(files)
      .filter(([file]) => inRelocation(relocation, file))
      .reduce((sum, [, count]) => sum + Number(count || 0), 0);
    if (actual !== ceiling) throw new Error(`toast-key relocation total ${actual} does not equal ceiling ${ceiling}`);
    const destinationCounts = Object.fromEntries(Object.entries(files)
      .filter(([file]) => file !== relocation.source
        && relocation.destinations.some(prefix => file === prefix || file.startsWith(`${prefix}/`)))
      .sort(([a], [b]) => a.localeCompare(b)));
    const next = {
      ...baseline,
      relocations: [...(baseline.relocations || []), { ...relocation, ceiling, destinationCounts }]
        .sort((a, b) => a.source.localeCompare(b.source)),
    };
    fs.writeFileSync(baselinePath, JSON.stringify(next, null, 2) + '\n');
    return { ok: true, output: `prepared toast-key relocation in ${path.relative(projectRoot, baselinePath)}`, files };
  }
  if (finalizeRelocation) {
    const expectedRelocation = parseRelocation(finalizeRelocation);
    const relocation = (baseline.relocations || []).find(row => row.source === expectedRelocation.source
      && JSON.stringify(row.destinations) === JSON.stringify(expectedRelocation.destinations));
    if (!relocation) throw new Error(`toast-key relocation is not prepared: ${expectedRelocation.source}`);
    const nextFiles = { ...(baseline.files || {}) };
    for (const file of Object.keys(nextFiles)) if (inRelocation(relocation, file)) delete nextFiles[file];
    for (const [file, count] of Object.entries(files)) if (inRelocation(relocation, file)) nextFiles[file] = count;
    const relocations = (baseline.relocations || []).filter(row => row !== relocation);
    const next = { ...baseline, files: Object.fromEntries(Object.entries(nextFiles).sort(([a], [b]) => a.localeCompare(b))) };
    if (relocations.length) next.relocations = relocations;
    else delete next.relocations;
    fs.writeFileSync(baselinePath, JSON.stringify(next, null, 2) + '\n');
    return { ok: true, output: `finalized toast-key relocation in ${path.relative(projectRoot, baselinePath)}`, files };
  }
  const expected = { ...(baseline.files || {}) };
  const relocationDifferences = [];
  for (const relocation of baseline.relocations || []) {
    Object.assign(expected, relocation.destinationCounts || {});
    const destinationTotal = Object.values(relocation.destinationCounts || {})
      .reduce((sum, count) => sum + Number(count || 0), 0);
    expected[relocation.source] = Number(relocation.ceiling || 0) - destinationTotal;
    const total = Object.entries(files)
      .filter(([file]) => inRelocation(relocation, file))
      .reduce((sum, [, count]) => sum + Number(count || 0), 0);
    if (total !== Number(relocation.ceiling || 0)) {
      relocationDifferences.push(`relocation ${relocation.source}: expected total ${Number(relocation.ceiling || 0)}, found ${total}`);
    }
  }
  const paths = [...new Set([...Object.keys(expected), ...Object.keys(files)])].sort();
  // A ratchet exists to prevent REGRESSIONS, not to block improvements -- the repo's own
  // silent-catch count-ceiling lint already treats a decrease as free and only a rise
  // above the recorded ceiling as a failure; this brings toast-key-lint in line. A
  // per-file count strictly BELOW its baseline (real toast() calls deleted, e.g. because
  // the whole function they lived in was removed) is no longer a `differences` entry --
  // only a rise ABOVE the baseline (a new unkeyed error/warning toast(), or a nonzero
  // count in a file absent from the baseline) still fails. Requiring an exact match in
  // both directions forced a ratchet-touching commit to be bundled with the very
  // deletion it describes, which the isolated-commit check (tools/check-isolated-commit.js)
  // forbids landing in a single commit -- an irreducible conflict for a pure decrease
  // (proved: neither commit ordering can satisfy both an isolated ratchet file and an
  // exact-match ratchet at every commit boundary).
  //
  // This does NOT weaken the relocation guarantee above: `relocationDifferences` (the
  // `total !== ceiling` check) stays an EXACT equality regardless of direction, so a
  // genuine MOVE (a source's count dropping while some file gains matching new calls)
  // still fails outright unless the move is bracketed by a prepared/finalized
  // relocation -- only a file that loses calls with nothing else gaining any is treated
  // as a safe decrease.
  const decreasedFiles = [];
  const differences = paths
    .filter(file => {
      const exp = Number(expected[file] || 0);
      const found = Number(files[file] || 0);
      if (found > exp) return true;
      if (found < exp) decreasedFiles.push(file);
      return false;
    })
    .map(file => `${file}: expected ${Number(expected[file] || 0)}, found ${Number(files[file] || 0)}`);
  differences.push(...relocationDifferences);
  const ok = differences.length === 0;
  let output;
  if (!ok) {
    output = differences.join('\n');
  } else if (decreasedFiles.length) {
    output = [
      'toast-key lint passed',
      `toast-key: ${decreasedFiles.length} file(s) dropped below their ratchet baseline -- `
        + `resync with \`node bin/toast-key-lint.js --config ${path.relative(projectRoot, configPath)} --write-baseline\` `
        + `in its own isolated commit: ${decreasedFiles.join(', ')}`,
    ].join('\n');
  } else {
    output = 'toast-key lint passed';
  }
  return { ok, output, files };
}

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

if (require.main === module) {
  const projectRoot = process.cwd();
  const configPath = path.resolve(projectRoot, option(process.argv.slice(2), '--config') || 'lint/toast-key.config.json');
  const result = run({
    projectRoot,
    configPath,
    writeBaseline: process.argv.includes('--write-baseline'),
    prepareRelocation: option(process.argv.slice(2), '--prepare-relocation') || '',
    finalizeRelocation: option(process.argv.slice(2), '--finalize-relocation') || '',
    relocateBaseline: option(process.argv.slice(2), '--relocate-baseline') || '',
  });
  const writer = result.ok ? console.log : console.error;
  writer(result.output);
  if (!result.ok) process.exitCode = 1;
}

module.exports = {
  countsFor,
  parseRelocation,
  run,
  runRelocation,
  scanSource,
};

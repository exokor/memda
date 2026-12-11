#!/usr/bin/env node
'use strict';

// occluding-dom-writer-lint.js —
// ratchet lint for the presentation-arbiter migration (public/js/presentation-arbiter.js).
//
// Counts, per file, textual sites OUTSIDE public/js/presentation-arbiter.js that toggle a
// known occluding cover/overlay/banner/modal CSS class, or `.hidden`/`style.display` on an
// element matching a known cover selector token (config: knownTokens). Three subsystems are
// expected to remain legitimate direct DOM owners after the remaining migration families land (target
// <=4 total remaining writers): the modal system, the boot-error trap, and
// safe-mode-recovery-core — those files are NOT exempted from the count (they still show up
// in the report), they are simply the ones this lint expects to still be nonzero.
//
// Ceiling ratchet: baseline is a per-file MAXIMUM. A file may count fewer sites than its
// baseline entry (that's the whole point — strangler-fig routing lowers it over time) but
// never more. `--write-baseline` lowers every baseline entry to the current count (never
// raises one) and adds new files at their current count — same "no override flag" ratchet
// contract as ../../../tools/file-size-lint.js and bin/session-access-lint.js.
//
// `--write-baseline --only <rel>[,<rel>...]` is the SCOPED writer: it rewrites just the
// named files' rows to `min(prior, measured)` (adding a row only when the file has sites,
// so a 0-site file is never added) and leaves EVERY other row, the key order, and the
// `relocations` metadata byte-for-byte intact. It refuses (throws -> non-zero exit) a
// `--only` path that is not a lintable file. This is the supported way to record a single
// destination-site delta without the unscoped writer dropping the rows the current scan
// no longer sees (the cohort arithmetic lives in lib/baseline-relocation.js).
//
// LIMITATION: textual/regex, not AST-aware. A comment or string containing one of the known
// tokens next to `classList.add(` on the same statement could false-positive; masking
// non-code (via tools/lib/lint-mask) mitigates comments/strings specifically.

const fs = require('node:fs');
const path = require('node:path');
const { maskNonCode } = require('../../../tools/lib/lint-mask');
const { parseRelocationSpecification, relocateCountBaseline } = require('../lib/baseline-relocation');

const SOURCE_EXTENSIONS = new Set(['.html', '.js']);

function walk(root, current = root, files = []) {
  for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) walk(root, full, files);
    else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name))) files.push(full);
  }
  return files;
}

function collectFiles(projectRoot, roots, exclude) {
  const canonicalRoot = fs.realpathSync(projectRoot);
  const excludeSet = new Set((exclude || []).map((e) => path.resolve(projectRoot, e)));
  const files = [];
  for (const relativeRoot of roots || []) {
    const candidate = path.resolve(projectRoot, relativeRoot);
    const canonical = fs.realpathSync(candidate);
    if (canonical !== canonicalRoot && !canonical.startsWith(canonicalRoot + path.sep)) {
      throw new Error(`occluding-dom-writer lint root escapes project: ${relativeRoot}`);
    }
    const stat = fs.statSync(canonical);
    if (stat.isDirectory()) files.push(...walk(canonicalRoot, canonical));
    else if (stat.isFile()) files.push(canonical);
  }
  return [...new Set(files)]
    .filter((f) => !excludeSet.has(path.resolve(f)))
    .sort();
}

function lineNumber(source, index) {
  let line = 1;
  for (let cursor = 0; cursor < index; cursor += 1) {
    if (source.charCodeAt(cursor) === 10) line += 1;
  }
  return line;
}

// A "writer site" is the DEFINITION of a function whose name declares itself as an owner of
// occluding DOM: a write-verb prefix (show/dismiss/render/set/clear/install/hide/mark/queue/
// force/release/ensure/arm/run/schedule) combined with a cover-surface noun (Overlay/Cover/
// Banner/Modal/Backstop). This is the atomic unit the census counts: each
// such function is a place that independently decides to touch cover/overlay/banner DOM. It
// deliberately excludes read-only predicates (isXOverlayActive, xOverlaySuppressed, etc.) —
// those query state, they don't write it, so routing them through the arbiter isn't required.
function scanSource(source, verbs, nouns, registeredNames = new Set()) {
  const masked = maskNonCode(source);
  const verbAlt = verbs.join('|');
  const nounAlt = nouns.join('|');
  const pattern = new RegExp(`function\\s+(_?(?:${verbAlt})[A-Za-z0-9_]*(?:${nounAlt})[A-Za-z0-9_]*)\\s*\\(`, 'g');
  const matches = [];
  let m;
  while ((m = pattern.exec(masked))) {
    if (registeredNames.has(m[1])) continue;
    matches.push({ line: lineNumber(source, m.index), name: m[1] });
  }
  return matches;
}

function countsFor(projectRoot, roots, exclude, verbs, nouns, registeredNames = new Set()) {
  const result = {};
  const canonicalProjectRoot = fs.realpathSync(projectRoot);
  for (const file of collectFiles(projectRoot, roots, exclude)) {
    const matches = scanSource(fs.readFileSync(file, 'utf8'), verbs, nouns, registeredNames);
    if (!matches.length) continue;
    const relative = path.relative(canonicalProjectRoot, file).replace(/\\/g, '/');
    result[relative] = matches.length;
  }
  return result;
}

function loadProjectionRegistry(projectRoot, config = {}) {
  if (!config.projectionRegistry) return {};
  const registryPath = path.resolve(projectRoot, config.projectionRegistry);
  delete require.cache[registryPath];
  return require(registryPath);
}

function registeredProjectionWriters(projectRoot, config = {}) {
  const registry = loadProjectionRegistry(projectRoot, config);
  return new Set(registry.REGISTERED_PROJECTION_WRITERS || []);
}

// An unknown or renamed/deleted entry in NON_OCCLUDING_PRESENTATION_FUNCTIONS would
// silently exempt zero real writer sites forever (the name never matches scanSource's
// pattern either way) -- the ratchet would stay green while quietly losing coverage of
// whatever function used to carry that name. Confirm every classified name is still a real
// `function <name>(` definition somewhere the reader itself scans (config.roots/exclude),
// so a rename/delete without updating the registry fails the lint instead of going unnoticed.
function verifyNonOccludingFunctionsExist(projectRoot, config, nonOccluding) {
  const names = Object.keys(nonOccluding);
  if (!names.length) return;
  const sources = collectFiles(projectRoot, config.roots, config.exclude)
    .map((file) => maskNonCode(fs.readFileSync(file, 'utf8')));
  for (const name of names) {
    const pattern = new RegExp(`function\\s+${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\(`);
    if (!sources.some((source) => pattern.test(source))) {
      throw new TypeError(
        `NON_OCCLUDING_PRESENTATION_FUNCTIONS names "${name}", which is not defined as a `
        + 'function in any file config.roots scans -- update the registry (rename/remove it) '
        + 'or the classification is exempting nothing',
      );
    }
  }
}

function classifiedPresentationFunctions(projectRoot, config = {}) {
  const registry = loadProjectionRegistry(projectRoot, config);
  const classified = new Set(registry.REGISTERED_PROJECTION_WRITERS || []);
  const nonOccluding = registry.NON_OCCLUDING_PRESENTATION_FUNCTIONS || {};
  if (!nonOccluding || typeof nonOccluding !== 'object' || Array.isArray(nonOccluding)) {
    throw new TypeError('NON_OCCLUDING_PRESENTATION_FUNCTIONS must be an object');
  }
  for (const [name, reason] of Object.entries(nonOccluding)) {
    if (!name || typeof reason !== 'string' || reason.trim().length < 8 || reason.length > 160) {
      throw new TypeError(`invalid non-occluding presentation classification: ${name || '(missing)'}`);
    }
    classified.add(name);
  }
  verifyNonOccludingFunctionsExist(projectRoot, config, nonOccluding);
  return classified;
}

function countsForConfig(projectRoot, config = {}) {
  return countsFor(
    projectRoot,
    config.roots,
    config.exclude,
    config.writeVerbs,
    config.coverNouns,
    classifiedPresentationFunctions(projectRoot, config),
  );
}

// The set of project-relative paths this lint is willing to count at all: everything
// collectFiles() yields under config.roots minus config.exclude (so a path outside the
// roots, an excluded file, a non-.html/.js file, or a path that does not exist is NOT
// lintable). `--only` accepts exactly these spellings.
function lintableRelativeFiles(projectRoot, config = {}) {
  const canonicalProjectRoot = fs.realpathSync(projectRoot);
  const lintable = new Set();
  for (const file of collectFiles(projectRoot, config.roots, config.exclude)) {
    lintable.add(path.relative(canonicalProjectRoot, file).replace(/\\/g, '/'));
  }
  return lintable;
}

// Parse the `--only` flag values (each may be a comma-separated list) into unique,
// trimmed, order-preserving project-relative paths.
function parseOnlyValues(values) {
  const seen = [];
  for (const value of values || []) {
    for (const part of String(value).split(',')) {
      const rel = part.trim();
      if (rel && !seen.includes(rel)) seen.push(rel);
    }
  }
  return seen;
}

// Scoped `--write-baseline --only`: touch ONLY the named rows, preserving every other row,
// the existing key order, and the rest of the document (relocations, version, ...).
// Existing rows are inserted among the retained rows in sorted position (the writer's own
// key-order convention), so a pristine sorted baseline gains exactly one line.
function scopedWriteFiles(baseline, files, lintable, only) {
  for (const rel of only) {
    if (!lintable.has(rel)) {
      throw new Error(`--only names a path that is not a lintable file: ${rel}`);
    }
  }
  const priorFiles = (baseline && baseline.files) || {};
  const counts = new Map();
  for (const rel of only) {
    const prior = Number(priorFiles[rel]);
    const count = Number(files[rel] || 0);
    // Never add a row for a file with 0 sites; never raise a ceiling above the measured count.
    if (!(rel in priorFiles) && count === 0) continue;
    counts.set(rel, Number.isFinite(prior) ? Math.min(prior, count) : count);
  }
  const additions = [...counts.keys()].filter((rel) => !(rel in priorFiles)).sort();
  const nextFiles = {};
  for (const key of Object.keys(priorFiles)) {
    while (additions.length && additions[0] < key) {
      const add = additions.shift();
      nextFiles[add] = counts.get(add);
    }
    nextFiles[key] = counts.has(key) ? counts.get(key) : priorFiles[key];
  }
  while (additions.length) {
    const add = additions.shift();
    nextFiles[add] = counts.get(add);
  }
  return nextFiles;
}

function run({
  projectRoot, configPath, writeBaseline = false, expandBaseline = false,
  additionalNouns = [], relocateBaseline = '', only = [],
}) {
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const baselinePath = path.resolve(path.dirname(configPath), config.baselinePath);
  const nouns = [...new Set([...(config.coverNouns || []), ...(additionalNouns || [])])];
  const scopedOnly = parseOnlyValues(only);
  if (scopedOnly.length && !writeBaseline) {
    throw new Error('--only requires --write-baseline');
  }
  if (scopedOnly.length && (expandBaseline || relocateBaseline)) {
    throw new Error('--only cannot be combined with --expand-baseline or --relocate-baseline');
  }
  const files = countsForConfig(projectRoot, { ...config, coverNouns: nouns });
  const total = Object.values(files).reduce((a, b) => a + b, 0);

  if (expandBaseline) {
    fs.writeFileSync(baselinePath, JSON.stringify({ files }, null, 2) + '\n');
    return {
      ok: true,
      output: `expanded ${path.relative(projectRoot, baselinePath)} for nouns [${nouns.join(', ')}] (total ${total})`,
      files,
      total,
    };
  }

  if (writeBaseline) {
    const baseline = fs.existsSync(baselinePath) ? JSON.parse(fs.readFileSync(baselinePath, 'utf8')) : { files: {} };
    if (scopedOnly.length) {
      const next = scopedWriteFiles(baseline, files, lintableRelativeFiles(projectRoot, config), scopedOnly);
      fs.writeFileSync(baselinePath, JSON.stringify({ ...baseline, files: next }, null, 2) + '\n');
      return {
        ok: true,
        output: `wrote ${path.relative(projectRoot, baselinePath)} (scoped to ${scopedOnly.join(', ')})`,
        files,
        total,
      };
    }
    const nextFiles = {};
    for (const [file, count] of Object.entries(files)) {
      const prior = Number(baseline.files?.[file]);
      nextFiles[file] = Number.isFinite(prior) ? Math.min(prior, count) : count;
    }
    fs.writeFileSync(baselinePath, JSON.stringify({ files: nextFiles }, null, 2) + '\n');
    return { ok: true, output: `wrote ${path.relative(projectRoot, baselinePath)} (total ${Object.values(nextFiles).reduce((a, b) => a + b, 0)})`, files, total };
  }

  const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  // The shared `--relocate-baseline <source=destination,...>` cohort arithmetic.
  if (relocateBaseline) {
    const next = relocateCountBaseline(baseline, files, relocateBaseline);
    fs.writeFileSync(baselinePath, JSON.stringify(next, null, 2) + '\n');
    return {
      ok: true,
      output: `relocated ${parseRelocationSpecification(relocateBaseline).source} into `
        + `${parseRelocationSpecification(relocateBaseline).destinations.join(', ')} in ${path.relative(projectRoot, baselinePath)}`,
      files,
      total,
    };
  }
  const expected = baseline.files || {};
  const paths = [...new Set([...Object.keys(expected), ...Object.keys(files)])].sort();
  const overages = paths
    .filter((file) => Number(files[file] || 0) > Number(expected[file] || 0))
    .map((file) => `${file}: found ${files[file] || 0}, ceiling ${expected[file] || 0}`);
  const baselineTotal = Object.values(expected).reduce((a, b) => a + b, 0);
  const summary = `occluding-dom-writer sites: ${total} (baseline ceiling ${baselineTotal})`;
  return {
    ok: overages.length === 0,
    output: overages.length ? [summary, ...overages].join('\n') : `${summary} — within ceiling`,
    files,
    total,
  };
}

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function options(args, name) {
  const values = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === name && args[index + 1]) values.push(args[index + 1]);
  }
  return values;
}

if (require.main === module) {
  // Resolve the config path and its projectRoot relative to __dirname (this file's own
  // directory), not process.cwd() -- otherwise `node bin/occluding-dom-writer-lint.js --config
  // …` crashes the moment it is invoked from any cwd other than packages/ctm/ itself
  // (config.projectionRegistry/roots all resolve against the wrong base).
  const configArg = option(process.argv.slice(2), '--config') || 'lint/occluding-dom-writer.config.json';
  const configPath = path.isAbsolute(configArg) ? configArg : path.resolve(__dirname, '..', configArg);
  const configForRoot = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const projectRoot = fs.realpathSync(path.resolve(path.dirname(configPath), configForRoot.projectRoot || '..'));
  const result = run({
    projectRoot,
    configPath,
    writeBaseline: process.argv.includes('--write-baseline'),
    expandBaseline: process.argv.includes('--expand-baseline'),
    additionalNouns: options(process.argv.slice(2), '--noun'),
    relocateBaseline: option(process.argv.slice(2), '--relocate-baseline') || '',
    only: options(process.argv.slice(2), '--only'),
  });
  const writer = result.ok ? console.log : console.error;
  writer(result.output);
  if (!result.ok) process.exitCode = 1;
}

module.exports = {
  classifiedPresentationFunctions,
  collectFiles,
  countsFor,
  countsForConfig,
  lintableRelativeFiles,
  parseOnlyValues,
  registeredProjectionWriters,
  run,
  scanSource,
  scopedWriteFiles,
  verifyNonOccludingFunctionsExist,
};

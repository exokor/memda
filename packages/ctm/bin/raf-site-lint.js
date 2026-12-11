#!/usr/bin/env node
'use strict';

// Every first-party
// `requestAnimationFrame` call in CTM's client code must be either (a) inside the coalescing primitive
// `requestOwnerFrame` (public/js/core/frame-slot.js), or (b) listed in lint/raf-site-baseline.json with
// a reason naming why it cannot accumulate frames while the page is hidden:
//
//   G  gesture-only   — reachable only from a user gesture (pointer/wheel/key/drag/focus)
//   F  frame-only     — the call runs inside another rAF callback (the 2nd frame of a pair)
//   B  boot/once      — runs once per load / wake / attach, or is driven by visibility
//   S1 own slot       — a real per-owner slot: skipped while pending, cleared in the callback
//
// This replaces the count pin in tests/raf-census-reproduction.test.js: a count says nothing
// about WHY a site is bare, and it drifts on every unrelated edit. The baseline is an isolated-commit artifact —
// it only changes in an isolated commit (tools/check-isolated-commit.js matches `lint/**/*baseline*.json`).
//
// Usage: node bin/raf-site-lint.js --baseline lint/raf-site-baseline.json [--report] [--json]

const fs = require('node:fs');
const path = require('node:path');
const { censusRequestAnimationFrameSites } = require('./lib/raf-census');

const REASONS = ['G', 'F', 'B', 'S1'];
const VENDOR_SEGMENT = '/public/js/vendor/';
const DEFAULT_BASELINE = 'lint/raf-site-baseline.json';
const CLI_BASELINE_LABEL = 'lint/raf-site-baseline.json';

// `<name>[<NodeType>]` -> `<name>`; the census's enclosing entries always carry the type suffix.
function entryName(entry) {
  const index = entry.lastIndexOf('[');
  return index > 0 ? entry.slice(0, index) : entry;
}

// The innermost NAMED frame of the census enclosing chain: anonymous callbacks resolve to their
// nearest named ancestor (`cb(arg of setTimeout) < _scheduleX` -> `_scheduleX`).
function enclosingFn(site) {
  for (const entry of site.enclosing || []) {
    const name = entryName(entry);
    if (name !== '(anon)' && !name.startsWith('cb(arg of')) return name;
  }
  return '<top-level>';
}

function siteKey(file, fn, ordinal) {
  return `${file}\u0000${fn}\u0000${ordinal}`;
}

// Every first-party site with its `(file, fn, ordinal)`: fn is the innermost named enclosing frame and
// ordinal is the 1-based index of this site among the sites of the same (file, fn) in source order.
function firstPartySiteRows(census) {
  const sites = census.sites
    .filter((site) => !site.file.includes(VENDOR_SEGMENT))
    .map((site) => ({ file: site.file, line: site.line, column: site.column, fn: enclosingFn(site), shape: site.shape }));
  const byFn = new Map();
  for (const site of sites) {
    const key = `${site.file}\u0000${site.fn}`;
    if (!byFn.has(key)) byFn.set(key, []);
    byFn.get(key).push(site);
  }
  for (const group of byFn.values()) {
    group.sort((a, b) => (a.line - b.line) || (a.column - b.column));
    group.forEach((site, index) => { site.ordinal = index + 1; });
  }
  sites.sort((a, b) => (a.file.localeCompare(b.file)) || (a.line - b.line) || (a.column - b.column));
  return sites;
}

function unlistedMessage(site) {
  return `${site.file}:${site.line} requestAnimationFrame in ${site.fn}#${site.ordinal} is neither inside `
    + `requestOwnerFrame nor in the baseline (add it through requestOwnerFrame, or list it with reason `
    + `G|F|B|S1 in ${CLI_BASELINE_LABEL} — in an isolated commit)`;
}

function isPrimitiveSite(site, primitiveFile) {
  return site.fn === 'requestOwnerFrame' && site.file === primitiveFile;
}

function validateBaseline(baseline) {
  const errors = [];
  if (!baseline || typeof baseline !== 'object') {
    return { errors: [`baseline is not an object`], primitiveFile: null, rows: [] };
  }
  if (baseline.version !== 1) {
    errors.push(`baseline version must be 1, saw ${JSON.stringify(baseline.version)}`);
  }
  const primitiveFile = typeof baseline.primitiveFile === 'string' ? baseline.primitiveFile : null;
  if (!primitiveFile) errors.push('baseline is missing "primitiveFile"');
  const rows = Array.isArray(baseline.sites) ? baseline.sites : null;
  if (!rows) {
    errors.push('baseline is missing the "sites" array');
    return { errors, primitiveFile, rows: [] };
  }
  for (const row of rows) {
    const label = `${row && row.file} ${row && row.fn}#${row && row.ordinal}`;
    if (!row || typeof row !== 'object') {
      errors.push(`baseline row ${JSON.stringify(row)} is not an object`);
      continue;
    }
    if (typeof row.file !== 'string' || !row.file) errors.push(`baseline row ${label} has no "file"`);
    if (typeof row.fn !== 'string' || !row.fn) errors.push(`baseline row ${label} has no "fn"`);
    if (!Number.isInteger(row.ordinal) || row.ordinal < 1) errors.push(`baseline row ${label} has no 1-based "ordinal"`);
    if (!REASONS.includes(row.reason)) {
      errors.push(`baseline row ${label} has reason ${JSON.stringify(row.reason)}; expected one of ${REASONS.join(', ')}`);
    }
    if (row.reason === 'S1' && (typeof row.field !== 'string' || row.field.trim() === '')) {
      errors.push(`S1 row requires field: ${label} names no slot to check`);
    }
    if (typeof row.note !== 'string' || row.note.trim() === '') {
      errors.push(`baseline row ${label} has no "note" saying what drives it and why it is bounded`);
    }
  }
  return { errors, primitiveFile, rows };
}

function isValidRow(row) {
  if (!row || !REASONS.includes(row.reason)) return false;
  if (row.reason === 'S1' && (typeof row.field !== 'string' || row.field.trim() === '')) return false;
  return true;
}

function runRafSiteLint(options = {}) {
  const repoRoot = options.repoRoot || path.join(__dirname, '..', '..', '..');
  const baselinePath = options.baselinePath || path.join(__dirname, '..', DEFAULT_BASELINE);
  const errors = [];

  let baseline = null;
  try {
    baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
  } catch (error) {
    errors.push(`cannot read baseline ${baselinePath}: ${error.message}`);
  }

  const census = options.census || censusRequestAnimationFrameSites(repoRoot);
  for (const err of census.errs || []) errors.push(`census parse error: ${err}`);

  const sites = firstPartySiteRows(census);
  const { errors: baselineErrors, primitiveFile, rows } = validateBaseline(baseline);
  errors.push(...baselineErrors);

  const byKey = new Map();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const key = siteKey(row.file, row.fn, row.ordinal);
    if (byKey.has(key)) errors.push(`baseline lists ${row.file} ${row.fn}#${row.ordinal} twice`);
    byKey.set(key, row);
  }

  const siteKeys = new Set(sites.map((site) => siteKey(site.file, site.fn, site.ordinal)));
  const stale = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (!siteKeys.has(siteKey(row.file, row.fn, row.ordinal))) {
      stale.push(row);
      errors.push(`stale baseline row: ${row.file} ${row.fn}#${row.ordinal} matches no census site `
        + `(remove it in an isolated commit)`);
    }
  }

  const byReason = { G: 0, F: 0, B: 0, S1: 0 };
  let primitive = 0;
  let allowed = 0;
  const unlisted = [];
  for (const site of sites) {
    if (isPrimitiveSite(site, primitiveFile)) {
      primitive += 1;
      allowed += 1;
      continue;
    }
    const row = byKey.get(siteKey(site.file, site.fn, site.ordinal));
    // A row only covers its site when it is valid: an invalid row (bad reason, S1 without a field) is
    // already an error, and the site it names must still be reported as unlisted rather than silently
    // allowed by a row that says nothing checkable.
    if (isValidRow(row)) {
      site.reason = row.reason;
      byReason[row.reason] += 1;
      allowed += 1;
      continue;
    }
    unlisted.push({ file: site.file, line: site.line, fn: site.fn, ordinal: site.ordinal, shape: site.shape });
    errors.push(unlistedMessage(site));
  }

  const ok = errors.length === 0 && allowed === sites.length && stale.length === 0 && (census.errs || []).length === 0;
  return {
    ok,
    repoRoot,
    baselinePath,
    primitiveFile,
    sites: sites.length,
    allowed,
    primitive,
    baselineRows: rows.length,
    stale,
    unlisted,
    byReason,
    errors,
    siteRows: sites,
  };
}

function parseArgs(argv) {
  const options = { baselinePath: null, report: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--baseline') {
      options.baselinePath = argv[i + 1] || null;
      i += 1;
    } else if (arg === '--report') {
      options.report = true;
    } else if (arg === '--json') {
      options.json = true;
    } else {
      options.unknown = arg;
    }
  }
  return options;
}

function reportLines(result) {
  const reasons = REASONS.map((reason) => `${reason} ${result.byReason[reason] || 0}`).join('  ');
  return [
    `raf-site-lint: ${result.sites} first-party requestAnimationFrame site(s)`,
    `  allowed: ${result.allowed}/${result.sites}  (inside requestOwnerFrame: ${result.primitive}; baseline rows matched: ${result.allowed - result.primitive})`,
    `  reasons: ${reasons}`,
    `  baseline rows: ${result.baselineRows}  stale: ${result.stale.length}  unlisted: ${result.unlisted.length}`,
    `  ${result.ok ? 'OK' : 'FAIL'}`,
  ];
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.unknown) {
    process.stderr.write(`raf-site-lint: unknown argument ${args.unknown}\n`);
    process.exit(2);
  }
  // A relative --baseline is read from the PROJECT dir (where lint/ lives), not from cwd, so the
  // documented `node bin/raf-site-lint.js --baseline lint/raf-site-baseline.json` works from anywhere.
  const projectDir = path.join(__dirname, '..');
  const result = runRafSiteLint({
    baselinePath: args.baselinePath
      ? (path.isAbsolute(args.baselinePath) ? args.baselinePath : path.resolve(projectDir, args.baselinePath))
      : undefined,
  });
  if (args.json) {
    process.stdout.write(`${JSON.stringify({
      ok: result.ok,
      sites: result.sites,
      allowed: result.allowed,
      primitive: result.primitive,
      byReason: result.byReason,
      stale: result.stale,
      unlisted: result.unlisted,
      errors: result.errors,
    }, null, 2)}\n`);
  } else if (args.report) {
    process.stdout.write(`${reportLines(result).join('\n')}\n`);
  }
  for (const error of result.errors) process.stderr.write(`${error}\n`);
  process.exit(result.ok ? 0 : 1);
}

module.exports = { runRafSiteLint, firstPartySiteRows, enclosingFn, REASONS };

if (require.main === module) main();

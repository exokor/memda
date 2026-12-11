#!/usr/bin/env node
'use strict';

// Env-flag read-site ratchet lint. Companion to tools/silent-catch-lint.js and
// tools/file-size-lint.js — same config/baseline conventions, same CLI shape.
//
// Scans configured roots for `process.env.CTM_[A-Z0-9_]+` / `process.env.MEMDA_[A-Z0-9_]+`
// member reads OUTSIDE lib/env-flags.js (and outside tests/docs/node_modules). Every
// (file, flagName) pair not already present in the baseline fails — the intent is that
// new raw process.env reads of these flag families get routed through lib/env-flags.js
// instead of adding yet another ad hoc truthiness parser.
//
// --update-baseline may only REMOVE pairs (shrink), never add — same ratchet direction
// as the other two lints. --init-baseline is a one-time bootstrap: writes the FULL
// current inventory (used once, at landing, to seed both projects' baselines).

const fs = require('node:fs');
const { readLintSource } = require('./lib/a4-virtual');
const path = require('node:path');
const { maskNonCode } = require('./lib/lint-mask');
const { applyRelocation } = require('../packages/ctm/lib/baseline-relocation');

const DEFAULT_EXTENSIONS = new Set(['.js', '.cjs', '.mjs']);
const DEFAULT_PATTERNS = ['CTM', 'MEMDA'];
const OWNER_BASENAME = 'env-flags.js';

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : null;
}

function globRegex(glob) {
  const clean = String(glob).replace(/\\/g, '/');
  let pattern = '';
  for (let index = 0; index < clean.length; index += 1) {
    const char = clean[index];
    if (char === '*' && clean[index + 1] === '*') {
      if (clean[index + 2] === '/') {
        pattern += '(?:.*/)?';
        index += 2;
      } else {
        pattern += '.*';
        index += 1;
      }
    } else if (char === '*') {
      pattern += '[^/]*';
    } else if (char === '?') {
      pattern += '[^/]';
    } else {
      pattern += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${pattern}$`);
}

function matchesPath(rel, pattern) {
  const clean = String(pattern || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
  if (!clean) return false;
  if (/[*?]/.test(clean)) return globRegex(clean).test(rel);
  return rel === clean || rel.startsWith(`${clean}/`);
}

// A test running CONCURRENTLY with lint (tools/lint-then-test.js, ) may create and
// remove transient dirs inside the tree (e.g. packages/agent/tests/internal-skill-isolation
// drops a bundle under skills/_bundled/); an entry that vanishes between readdir and
// stat is skipped, never fatal.
function isVanished(error) {
  return error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

function walk(root, current = root, files = []) {
  let entries;
  try {
    entries = fs.readdirSync(current, { withFileTypes: true });
  } catch (error) {
    if (isVanished(error)) return files;
    throw error;
  }
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(current, entry.name);
    if (entry.isDirectory()) walk(root, full, files);
    else if (entry.isFile() && DEFAULT_EXTENSIONS.has(path.extname(entry.name))) files.push(full);
  }
  return files;
}

function isContained(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function canonicalTarget(candidate, depth = 0) {
  if (depth > 32) throw new Error(`too many symlinks resolving baseline: ${candidate}`);
  let current = path.resolve(candidate);
  const missing = [];
  let stat = null;
  while (!stat) {
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (stat) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    missing.unshift(path.basename(current));
    current = parent;
  }
  let canonicalParent;
  try {
    canonicalParent = fs.realpathSync(current);
  } catch (error) {
    if (!stat?.isSymbolicLink()) throw error;
    const target = path.resolve(path.dirname(current), fs.readlinkSync(current));
    return canonicalTarget(path.join(target, ...missing), depth + 1);
  }
  return path.join(canonicalParent, ...missing);
}

function assertMutableBaselineContained({ projectRoot, baselinePath }) {
  const canonicalRoot = fs.realpathSync(projectRoot);
  const canonicalBaseline = canonicalTarget(baselinePath);
  if (!isContained(canonicalRoot, canonicalBaseline)) {
    throw new Error(`baseline escapes project root: ${baselinePath}`);
  }
}

function collectFiles(projectRoot, roots) {
  const canonicalRoot = fs.realpathSync(projectRoot);
  const files = new Map();
  const addFile = (file) => {
    const canonical = fs.realpathSync(file);
    if (!isContained(canonicalRoot, canonical)) {
      throw new Error(`root escapes project root: ${path.relative(projectRoot, file) || file}`);
    }
    if (!files.has(canonical)) files.set(canonical, file);
  };
  for (const rootPattern of roots) {
    const clean = String(rootPattern || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!/[*?]/.test(clean)) {
      const full = path.join(projectRoot, clean || '.');
      let canonical;
      let stat;
      try {
        canonical = fs.realpathSync(full);
        stat = fs.statSync(full);
      } catch (error) {
        if (isVanished(error)) continue;
        throw error;
      }
      if (!isContained(canonicalRoot, canonical)) {
        throw new Error(`root escapes project root: ${clean}`);
      }
      if (stat.isDirectory()) {
        for (const file of walk(projectRoot, full)) addFile(file);
      } else if (stat.isFile() && DEFAULT_EXTENSIONS.has(path.extname(full))) {
        addFile(full);
      }
      continue;
    }

    const wildcard = clean.search(/[*?]/);
    const prefix = clean.slice(0, wildcard);
    const slash = prefix.lastIndexOf('/');
    const baseRel = slash >= 0 ? prefix.slice(0, slash) : '';
    const base = path.join(projectRoot, baseRel);
    if (!fs.existsSync(base)) continue;
    const canonicalBase = fs.realpathSync(base);
    if (!isContained(canonicalRoot, canonicalBase)) {
      throw new Error(`root escapes project root: ${clean}`);
    }
    const candidates = slash < 0 && !clean.includes('/')
      ? fs.readdirSync(base, { withFileTypes: true })
        .filter(entry => entry.isFile() && DEFAULT_EXTENSIONS.has(path.extname(entry.name)))
        .map(entry => path.join(base, entry.name))
      : walk(projectRoot, base);
    for (const file of candidates) {
      const rel = path.relative(projectRoot, file).replace(/\\/g, '/');
      if (matchesPath(rel, clean)) addFile(file);
    }
  }
  return [...files.values()];
}

// Find every `process.env.<PREFIX>_...` member-read in a masked (comment/string-safe)
// copy of the source, returning the distinct flag names referenced.
function scanFlagReadOccurrences(source, { prefixes = DEFAULT_PATTERNS } = {}) {
  const masked = maskNonCode(source);
  const alternation = prefixes.map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const pattern = new RegExp(`process\\.env\\.((?:${alternation})[A-Z0-9_]*)`, 'g');
  const occurrences = [];
  let match;
  while ((match = pattern.exec(masked))) occurrences.push({ name: match[1], start: match.index, end: match.index + match[0].length });
  return occurrences;
}

function scanFlagReads(source, options = {}) {
  return [...new Set(scanFlagReadOccurrences(source, options).map(site => site.name))].sort();
}

function loadConfig(args) {
  const requested = option(args, '--config');
  if (!requested) throw new Error('usage: flag-lint.js --config <path> [--update-baseline|--init-baseline|--prune-unexportable|--report]');
  const configPath = path.resolve(requested);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const configDir = path.dirname(configPath);
  const rootOverride = process.env.CTM_FLAG_LINT_ROOT || process.env.FLAG_LINT_ROOT;
  const projectRoot = rootOverride
    ? path.resolve(rootOverride)
    : path.resolve(configDir, config.projectRoot || '..');
  const baselinePath = path.resolve(configDir, config.baselinePath || 'flag-read-baseline.json');
  return { config, configPath, projectRoot, baselinePath };
}

function scanProject({ config, projectRoot }) {
  const roots = Array.isArray(config.roots) && config.roots.length ? config.roots : ['.'];
  const excludes = Array.isArray(config.exclude) && config.exclude.length
    ? config.exclude
    : ['tests', 'docs', 'node_modules'];
  const prefixes = Array.isArray(config.prefixes) && config.prefixes.length ? config.prefixes : DEFAULT_PATTERNS;
  const results = {};
  for (const file of collectFiles(projectRoot, roots)) {
    const rel = path.relative(projectRoot, file).replace(/\\/g, '/');
    if (excludes.some(exclude => matchesPath(rel, exclude))) continue;
    if (path.basename(rel) === OWNER_BASENAME) continue;
    const names = scanFlagReads(readLintSource(file), { prefixes });
    if (names.length) results[rel] = names;
  }
  return results;
}

function readBaseline(file) {
  if (!fs.existsSync(file)) return null;
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (parsed?.version !== 1 || typeof parsed.files !== 'object') {
    throw new Error(`invalid flag-read baseline: ${file}`);
  }
  return parsed;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

// --- OSS residue guard (design rule) -------------------------------------------
// A baseline is exported, so no KEY may carry a personal home path or a deny term
// (the export routing registry `denyTerms`). Keys come from the filesystem scan, so this only
// fires for a path that legally cannot be exported at all (a company-named file/dir): the
// write modes fail closed instead of emitting it. Kept in step with the identical guard in
// tools/silent-catch-lint.js and tools/platform-skips-lib.js (neither may require the others).
const HOME_PATH_RE = /(?:\/Users\/|\/home\/)[A-Za-z0-9_.-]+|[A-Za-z]:\\Users\\/;

function residueReason(value) {
  if (typeof value !== 'string') return null;
  if (HOME_PATH_RE.test(value)) return 'a personal home path';
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'export', 'routing.json'), 'utf8'));
  } catch {
    /* expected: no routing.json beside this lint (a bare fixture checkout) -- the
       home-path rule above still applies; an unresolvable term list is not a failure. */
    return null;
  }
  for (const [kind, list] of Object.entries(cfg.denyTerms || {})) {
    if (kind.startsWith('_') || !Array.isArray(list)) continue;
    for (const term of list) if (new RegExp(term.re, 'i').test(value)) return `the deny term ${kind}:${term.name}`;
  }
  return null;
}

function assertExportableKeys(files, label) {
  for (const rel of Object.keys(files)) {
    const reason = residueReason(rel);
    if (reason) throw new Error(`${label}: baseline key ${JSON.stringify(rel)} carries ${reason}; the path itself is not exportable`);
  }
}

// The narrow regeneration for an existing baseline: drop ONLY the keys that are not
// exportable (a company-named path), leaving every other entry byte-identical. The full
// --update-baseline/--init-baseline modes rebuild from the scan, which would fold an
// unrelated ratchet normalization into the same diff; this one is the residue-removal
// change on its own. Returns the pruned baseline (the caller writes it).
function pruneUnexportableKeys(baseline) {
  const files = {};
  const dropped = [];
  for (const [rel, names] of Object.entries(baseline.files || {})) {
    if (residueReason(rel)) { dropped.push(rel); continue; }
    files[rel] = names;
  }
  return { baseline: { ...baseline, files }, dropped };
}

function baselineFromScan(scan) {
  const files = {};
  for (const rel of Object.keys(scan).sort()) files[rel] = [...scan[rel]].sort();
  return { version: 1, files };
}

// (design ): `--relocate-baseline <source=destination,...>` through the shared module.
// This lint's rows are SETS of flag names, so the shared counts table maps name -> 1; the cohort
// arithmetic then reads "how many of the cohort's baselined names does each file still carry".
function nameSetViews() {
  return {
    files: (document) => Object.fromEntries(Object.entries(document.files || {})
      .map(([rel, names]) => [rel, Object.fromEntries([...names].map((name) => [name, 1]))])),
    setFiles: (document, table) => ({
      ...document,
      files: Object.fromEntries(Object.entries(table).map(([rel, counts]) => [rel, Object.keys(counts).sort()])),
    }),
  };
}

function relocateFlagBaseline(baseline, scan, specification) {
  const result = applyRelocation(baseline, specification, {
    ...nameSetViews(),
    scanTable: nameSetViews().files({ files: scan }),
  });
  if (result.failures.length) throw new Error(result.failures.join('\n'));
  return result.baseline;
}

function violations(scan, baseline) {
  const failures = [];
  for (const [rel, names] of Object.entries(scan)) {
    const allowed = new Set(baseline.files[rel] || []);
    for (const name of names) {
      if (!allowed.has(name)) failures.push(`${rel}: unregistered raw read of process.env.${name} (not in baseline; route through lib/env-flags.js or add to baseline)`);
    }
  }
  return failures;
}

function report(scan) {
  process.stdout.write('[flag-lint] inventory\n');
  let total = 0;
  for (const [rel, names] of Object.entries(scan).sort(([a], [b]) => a.localeCompare(b))) {
    total += names.length;
    process.stdout.write(`  ${rel}: ${names.join(', ')}\n`);
  }
  process.stdout.write(`  total (file,flag) pairs: ${total}\n`);
}

function main() {
  const args = process.argv.slice(2);
  const modes = ['--update-baseline', '--init-baseline', '--report', '--relocate-baseline'].filter(mode => args.includes(mode));
  if (modes.length > 1) {
    throw new Error(`only one mode may be used at a time: ${modes.join(', ')}`);
  }
  const context = loadConfig(args);
  const { projectRoot, baselinePath } = context;

  if (args.includes('--update-baseline') || args.includes('--init-baseline')) {
    assertMutableBaselineContained(context);
  }

  const scan = scanProject(context);

  if (args.includes('--report')) {
    report(scan);
    return;
  }

  if (args.includes('--init-baseline')) {
    if (fs.existsSync(baselinePath)) {
      throw new Error(`--init-baseline refuses to overwrite an existing baseline: ${path.relative(projectRoot, baselinePath)} (use --update-baseline to shrink it instead)`);
    }
    const initial = baselineFromScan(scan);
    assertExportableKeys(initial.files, 'flag-read baseline');
    writeJson(baselinePath, initial);
    process.stdout.write(`[flag-lint] wrote initial baseline ${path.relative(projectRoot, baselinePath)}\n`);
    return;
  }

  if (args.includes('--update-baseline')) {
    const existing = readBaseline(baselinePath) || { version: 1, files: {} };
    const next = baselineFromScan(scan);
    assertExportableKeys(next.files, 'flag-read baseline');
    const growthErrors = [];
    for (const [rel, names] of Object.entries(next.files)) {
      const priorSet = new Set(existing.files[rel] || []);
      const added = names.filter(name => !priorSet.has(name));
      if (added.length) growthErrors.push(`${rel}: would ADD ${added.join(', ')} (--update-baseline only removes entries; route new reads through lib/env-flags.js)`);
    }
    if (growthErrors.length) {
      throw new Error(`baseline update aborted; would grow (baseline unchanged):\n  - ${growthErrors.join('\n  - ')}`);
    }
    writeJson(baselinePath, next);
    process.stdout.write(`[flag-lint] shrank baseline ${path.relative(projectRoot, baselinePath)}\n`);
    return;
  }

  const baseline = readBaseline(baselinePath);
  if (!baseline) {
    throw new Error(`no baseline at ${path.relative(projectRoot, baselinePath)}; run --init-baseline once to bootstrap`);
  }
  if (args.includes('--prune-unexportable')) {
    const { baseline: pruned, dropped } = pruneUnexportableKeys(baseline);
    writeJson(baselinePath, pruned);
    process.stdout.write(`[flag-lint] pruned ${dropped.length} non-exportable key(s) from ${path.relative(projectRoot, baselinePath)}\n`);
    for (const rel of dropped) process.stdout.write(`  - ${rel}\n`);
    return;
  }
  if (args.includes('--relocate-baseline')) {
    writeJson(baselinePath, relocateFlagBaseline(baseline, scan, option(args, '--relocate-baseline')));
    process.stdout.write(`[flag-lint] relocated baseline ${path.relative(projectRoot, baselinePath)}\n`);
    return;
  }
  const failures = violations(scan, baseline);
  if (failures.length) {
    process.stderr.write(`[flag-lint] failed\n  - ${failures.join('\n  - ')}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`[flag-lint] ok (${Object.keys(scan).length} files with baselined raw reads)\n`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[flag-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  scanFlagReads,
  scanFlagReadOccurrences,
  matchesPath,
  collectFiles,
  loadConfig,
  scanProject,
  relocateFlagBaseline,
  residueReason,
  assertExportableKeys,
  pruneUnexportableKeys,
};

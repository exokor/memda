#!/usr/bin/env node
'use strict';

// Raw session-Map-access ratchet lint. Companion to ../../../tools/file-size-lint.js
// and ../../../tools/silent-catch-lint.js — same config/baseline/ratchet
// conventions.
//
// Counts textual occurrences of `sessions.get(`, `sessions.has(`,
// `sessions.delete(`, `sessions.set(` per file (comments/strings masked),
// across server.js/lib/workers/api-prompts.js. The intent is to stop the
// raw-read count from GROWING while server-state.js's getSession/
// requireSession accessor is adopted incrementally; it does not (yet)
// require every existing site to convert.
//
// LIMITATION: this is a textual count, not a type-aware one. Any file that
// declares its OWN local variable/property named `sessions` with .get/.has/
// .delete/.set calls is counted identically to a real server-state.js Map
// read — lib/scrollback-archive-store.js has such an unrelated `sessions`
// Map. The lint can't tell them apart; it simply freezes that file's
// (unrelated) count too. This is a known, accepted limitation, not a bug —
// removing genuine server-state reads from that file would need a
// file-local exemption, which is out of scope here.
//
// --update-baseline rewrites baseline entries DOWNWARD only (or bootstraps
// missing entries at maxNewFileOccurrences or their current count,
// whichever is smaller) — same "no override flag" ratchet contract as
// file-size-lint.js. There is no separate --init-baseline flag; running
// --update-baseline against a missing baseline file creates one.

const fs = require('node:fs');
const path = require('node:path');
const { maskNonCode } = require('../../../tools/lib/lint-mask');
const { applyRelocation, countTable, fromCountTable } = require('../lib/baseline-relocation');

const SOURCE_EXTENSIONS = new Set(['.js']);
const RAW_METHODS = ['get', 'has', 'delete', 'set'];
const DEFAULT_MAX_NEW_FILE_OCCURRENCES = 0;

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

function matchesGlobPath(rel, pattern) {
  const clean = String(pattern || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '');
  if (!clean) return false;
  if (/[*?]/.test(clean)) return globRegex(clean).test(rel);
  return rel === clean || rel.startsWith(`${clean}/`);
}

function matchesInclude(rel, pattern) {
  const clean = String(pattern || '').trim();
  if (!clean) return false;
  if (clean.startsWith('*.')) return rel.endsWith(clean.slice(1));
  const cleanPath = clean.replace(/\\/g, '/').replace(/^\.\//, '');
  return rel === cleanPath || rel.endsWith(`/${cleanPath}`);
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

function isContained(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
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
      if (!fs.existsSync(full)) continue;
      const stat = fs.statSync(full);
      if (stat.isDirectory()) {
        for (const file of walk(projectRoot, full)) addFile(file);
      } else if (stat.isFile() && SOURCE_EXTENSIONS.has(path.extname(full))) {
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
    const candidates = walk(projectRoot, base);
    for (const file of candidates) {
      const rel = path.relative(projectRoot, file).replace(/\\/g, '/');
      if (matchesGlobPath(rel, clean)) addFile(file);
    }
  }
  return [...files.values()];
}

// Counts `sessions.<method>(` occurrences in a comment/string-masked copy of
// the source. See the file-header LIMITATION note re: files with their own
// unrelated `sessions` identifier.
function countRawSessionAccess(source) {
  const masked = maskNonCode(source);
  let count = 0;
  for (const method of RAW_METHODS) {
    const pattern = new RegExp(`\\bsessions\\.${method}\\s*\\(`, 'g');
    const matches = masked.match(pattern);
    if (matches) count += matches.length;
  }
  return count;
}

// Client-side private session fields are part of the same mutable-session ownership
// problem as raw server Map access. Keep their syntax recognition here so callers
// (notably the repository stabilization boundary) do not grow a second parser.
// The caller scopes this scan to public client files; names are returned without
// line numbers so adding whitespace does not churn ownership fingerprints.
function scanClientSessionFields(source) {
  const masked = maskNonCode(source);
  const names = new Set();
  const pattern = /\b(?:s|session)\.(_[A-Za-z$][\w$]*)/g;
  let match;
  while ((match = pattern.exec(masked))) names.add(match[1]);
  return [...names].sort();
}

function loadConfig(args) {
  const requested = option(args, '--config');
  if (!requested) throw new Error('usage: session-access-lint.js --config <path> [--update-baseline|--report]');
  const configPath = path.resolve(requested);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const configDir = path.dirname(configPath);
  const rootOverride = process.env.CTM_SESSION_ACCESS_LINT_ROOT || process.env.SESSION_ACCESS_LINT_ROOT;
  const projectRoot = rootOverride
    ? path.resolve(rootOverride)
    : path.resolve(configDir, config.projectRoot || '..');
  const baselinePath = path.resolve(configDir, config.baselinePath || 'session-access-baseline.json');
  const maxNewFileOccurrences = Number.isFinite(config.maxNewFileOccurrences)
    ? config.maxNewFileOccurrences
    : DEFAULT_MAX_NEW_FILE_OCCURRENCES;
  return { config, configPath, projectRoot, baselinePath, maxNewFileOccurrences };
}

function scanFiles({ config, projectRoot }) {
  const roots = Array.isArray(config.roots) && config.roots.length ? config.roots : ['.'];
  const excludes = Array.isArray(config.exclude) ? config.exclude : [];
  const includes = Array.isArray(config.include) && config.include.length ? config.include : ['*.js'];
  const results = {};
  for (const file of collectFiles(projectRoot, roots)) {
    const rel = path.relative(projectRoot, file).replace(/\\/g, '/');
    if (excludes.some(exclude => matchesGlobPath(rel, exclude))) continue;
    if (!includes.some(include => matchesInclude(rel, include))) continue;
    const count = countRawSessionAccess(fs.readFileSync(file, 'utf8'));
    if (count > 0) results[rel] = count;
  }
  return results;
}

function readBaseline(file) {
  if (!fs.existsSync(file)) return null;
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (parsed?.version !== 1 || typeof parsed.counts !== 'object') {
    throw new Error(`invalid session-access baseline: ${file}`);
  }
  return parsed;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

// The `--relocate-baseline <source=destination,...>` flag goes through the shared module.
// Baseline shape stays `{ version, counts: { rel: n } }`; the cohort row is the shared
// `relocations: [{ source, destinations, ceilings }]`, replayed by checkViolations' caller.
function relocateSessionAccessBaseline(baseline, counts, specification) {
  const result = applyRelocation(baseline, specification, {
    files: (document) => countTable(document.counts || {}),
    setFiles: (document, table) => ({ ...document, counts: fromCountTable(table) }),
    scanTable: countTable(counts),
  });
  if (result.failures.length) throw new Error(result.failures.join('\n'));
  return result.baseline;
}

function checkViolations({ counts, baseline, maxNewFileOccurrences }) {
  const failures = [];
  const baselineCounts = baseline?.counts || {};
  for (const [rel, count] of Object.entries(counts).sort(([a], [b]) => a.localeCompare(b))) {
    if (Object.prototype.hasOwnProperty.call(baselineCounts, rel)) {
      const ceiling = Number(baselineCounts[rel]);
      if (count > ceiling) {
        failures.push(`${rel}: ${count} raw session-map accesses exceeds baseline ceiling ${ceiling} (delta +${count - ceiling})`);
      }
    } else if (count > maxNewFileOccurrences) {
      failures.push(`${rel}: ${count} raw session-map accesses exceeds maxNewFileOccurrences ${maxNewFileOccurrences} (not baselined; use getSession/requireSession or run --update-baseline)`);
    }
  }
  return failures;
}

function report({ counts, baseline, maxNewFileOccurrences }) {
  process.stdout.write('[session-access-lint] inventory\n');
  process.stdout.write(`  maxNewFileOccurrences: ${maxNewFileOccurrences}\n`);
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  process.stdout.write(`  total raw accesses: ${total}\n`);
  for (const [rel, count] of Object.entries(counts).sort(([a], [b]) => a.localeCompare(b))) {
    const ceiling = baseline?.counts?.[rel];
    const ceilingLabel = Number.isFinite(ceiling) ? ceiling : '-';
    process.stdout.write(`    ${rel}: ${count} (baseline ${ceilingLabel})\n`);
  }
}

function updateBaseline({ counts, baseline, baselinePath, maxNewFileOccurrences }) {
  const nextCounts = { ...(baseline?.counts || {}) };
  const growthErrors = [];
  for (const [rel, count] of Object.entries(counts)) {
    const existing = nextCounts[rel];
    if (existing === undefined) {
      if (count > maxNewFileOccurrences) nextCounts[rel] = count;
      continue;
    }
    if (count > existing) {
      growthErrors.push(`${rel}: current ${count} exceeds baseline ${existing}; --update-baseline only lowers entries`);
      continue;
    }
    nextCounts[rel] = count;
  }
  // Files that dropped to zero (or were removed) drop out of `counts`
  // entirely — remove their now-stale baseline entry so a shrink lowers
  // the baseline instead of leaving a dead ceiling behind.
  for (const rel of Object.keys(nextCounts)) {
    if (!Object.prototype.hasOwnProperty.call(counts, rel)) delete nextCounts[rel];
  }
  if (growthErrors.length) {
    throw new Error(`baseline update aborted; some entries grew (baseline unchanged):\n  - ${growthErrors.join('\n  - ')}`);
  }
  writeJson(baselinePath, { version: 1, counts: nextCounts });
  return { counts: nextCounts };
}

function main() {
  const args = process.argv.slice(2);
  const modes = ['--update-baseline', '--report', '--relocate-baseline'].filter(mode => args.includes(mode));
  if (modes.length > 1) {
    throw new Error(`only one mode may be used at a time: ${modes.join(', ')}`);
  }
  const { config, projectRoot, baselinePath, maxNewFileOccurrences } = loadConfig(args);
  const counts = scanFiles({ config, projectRoot });
  const baseline = readBaseline(baselinePath);

  if (args.includes('--report')) {
    report({ counts, baseline, maxNewFileOccurrences });
    return;
  }

  if (args.includes('--relocate-baseline')) {
    const next = relocateSessionAccessBaseline(baseline, counts, option(args, '--relocate-baseline'));
    writeJson(baselinePath, next);
    process.stdout.write(`[session-access-lint] relocated baseline ${path.relative(projectRoot, baselinePath)}\n`);
    return;
  }

  if (args.includes('--update-baseline')) {
    const next = updateBaseline({ counts, baseline, baselinePath, maxNewFileOccurrences });
    process.stdout.write(`[session-access-lint] wrote baseline ${path.relative(projectRoot, baselinePath)} (${Object.keys(next.counts).length} files)\n`);
    return;
  }

  const failures = checkViolations({ counts, baseline, maxNewFileOccurrences });
  if (failures.length) {
    process.stderr.write(`[session-access-lint] failed\n  - ${failures.join('\n  - ')}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`[session-access-lint] ok (${Object.keys(counts).length} files with raw session-map access)\n`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[session-access-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  countRawSessionAccess,
  scanClientSessionFields,
  matchesInclude,
  matchesGlobPath,
  scanFiles,
  checkViolations,
  updateBaseline,
  readBaseline,
  relocateSessionAccessBaseline,
};

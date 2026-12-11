#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { maskNonCode, stripComments } = require('./lib/lint-mask');
const { readLintSource, isLinkSectionFile } = require('./lib/a4-virtual');
// The reviewed-data manifest reader is optional, and each tree keeps it where the module's own
// directory resolves it: `./lib/reviewed-evaluation-assets` (this module's directory is `tools/`
// in the export, which carries the reader there) and `../packages/installer/lib/reviewed-evaluation-assets`
// (this checkout's copy; create-memda is not exported, its installer ships as packages/installer,
// which does not carry the reader). Without either, the reviewed-asset exclusion list cannot be
// validated and is skipped (see reviewedDataPaths), which is the earlier treatment exactly.
let loadReviewedEvaluationAssets = null;
try { ({ loadReviewedEvaluationAssets } = require('./lib/reviewed-evaluation-assets')); } // export: optional (absent here, present in the export)
catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
try { ({ loadReviewedEvaluationAssets } = require('../packages/installer/lib/reviewed-evaluation-assets')); } // export: optional (create-memda is not exported)
catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
const {
  MISSING_SOURCE,
  parseRelocationSpecification,
  relocationContains,
  relocationTotals: relocationTableTotals,
  relocationViolations: genericRelocationViolations,
  applyRelocation,
} = require('../packages/ctm/lib/baseline-relocation');

const RULES = ['empty-catch', 'comment-catch', 'noop-promise-catch'];
const SOURCE_EXTENSIONS = new Set(['.js', '.cjs', '.mjs', '.html']);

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
      const full = path.join(projectRoot, clean);
      if (!fs.existsSync(full)) continue;
      const canonical = fs.realpathSync(full);
      if (!isContained(canonicalRoot, canonical)) {
        throw new Error(`root escapes project root: ${clean}`);
      }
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
    const canonicalBase = fs.realpathSync(base);
    if (!isContained(canonicalRoot, canonicalBase)) {
      throw new Error(`root escapes project root: ${clean}`);
    }
    const candidates = slash < 0 && !clean.includes('/')
      ? fs.readdirSync(base, { withFileTypes: true })
        .filter(entry => entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name)))
        .map(entry => path.join(base, entry.name))
      : walk(projectRoot, base);
    for (const file of candidates) {
      const rel = path.relative(projectRoot, file).replace(/\\/g, '/');
      if (matchesPath(rel, clean)) addFile(file);
    }
  }
  return [...files.values()];
}

function lineStarts(source) {
  const starts = [0];
  for (let index = 0; index < source.length; index += 1) {
    if (source.charCodeAt(index) === 10) starts.push(index + 1);
  }
  return starts;
}

function lineNumber(starts, index) {
  let low = 0;
  let high = starts.length;
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2);
    if (starts[middle] <= index) low = middle;
    else high = middle;
  }
  return low + 1;
}

function matchingBrace(source, openIndex) {
  return matchingDelimiter(source, openIndex, '{', '}');
}

function matchingDelimiter(source, openIndex, openChar, closeChar) {
  let depth = 0;
  for (let index = openIndex; index < source.length; index += 1) {
    if (source[index] === openChar) depth += 1;
    else if (source[index] === closeChar) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function expectedReason(body) {
  const match = String(body).match(/\bexpected:\s*([^*\r\n/][^*\r\n]*|[^*\r\n/])/i);
  return String(match?.[1] || '').trim();
}

function emptyCounts() {
  return Object.fromEntries(RULES.map(rule => [rule, 0]));
}

function sinkCallPrefix(source, cursor, identifiers) {
  const tail = source.slice(cursor);
  for (const identifier of identifiers) {
    const clean = String(identifier || '').trim();
    if (!clean) continue;
    const escaped = clean
      .replace(/\($/, '')
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const suffix = clean.endsWith('.')
      ? '[A-Za-z_$][\\w$]*\\s*\\('
      : '\\s*\\(';
    const match = tail.match(new RegExp(`^${escaped}${suffix}`));
    if (match) return cursor + match[0].lastIndexOf('(');
  }
  return -1;
}

function isSinkOnly(body, identifiers) {
  const code = stripComments(body);
  const masked = maskNonCode(code);
  let cursor = 0;
  let calls = 0;
  while (cursor < code.length) {
    while (cursor < code.length && /[\s;]/.test(code[cursor])) cursor += 1;
    if (cursor >= code.length) break;
    const openIndex = sinkCallPrefix(masked, cursor, identifiers);
    if (openIndex < 0) return false;
    const closeIndex = matchingDelimiter(masked, openIndex, '(', ')');
    if (closeIndex < 0) return false;
    calls += 1;
    cursor = closeIndex + 1;
  }
  return calls > 0;
}

function skipWhitespace(source, start) {
  let cursor = start;
  while (cursor < source.length && /\s/.test(source[cursor])) cursor += 1;
  return cursor;
}

function scanSource(source, { recognizedSinks = [] } = {}) {
  const masked = maskNonCode(source);
  const starts = lineStarts(source);
  const matches = Object.fromEntries(RULES.map(rule => [rule, []]));
  const expected = [];
  const sinkHandled = [];
  const tryPattern = /\btry\s*\{/g;
  let tryMatch;

  while ((tryMatch = tryPattern.exec(masked))) {
    const tryOpen = masked.indexOf('{', tryMatch.index);
    const tryClose = matchingBrace(masked, tryOpen);
    if (tryClose < 0) continue;
    let cursor = skipWhitespace(masked, tryClose + 1);
    if (masked.slice(cursor, cursor + 5) !== 'catch' || /[\w$]/.test(masked[cursor + 5] || '')) continue;
    const catchIndex = cursor;
    cursor = skipWhitespace(masked, cursor + 5);
    if (masked[cursor] === '(') {
      const bindingClose = matchingDelimiter(masked, cursor, '(', ')');
      if (bindingClose < 0) continue;
      cursor = skipWhitespace(masked, bindingClose + 1);
    }
    if (masked[cursor] !== '{') continue;
    const closeIndex = matchingBrace(masked, cursor);
    if (closeIndex < 0) continue;
    const rawBody = source.slice(cursor + 1, closeIndex);
    const codeBody = stripComments(rawBody).trim();
    const line = lineNumber(starts, catchIndex);
    const reason = expectedReason(rawBody);

    if (!codeBody) {
      if (reason) expected.push({ line, reason });
      else if (!rawBody.trim()) matches['empty-catch'].push(line);
      else matches['comment-catch'].push(line);
    } else if (isSinkOnly(rawBody, recognizedSinks)) {
      sinkHandled.push({ line });
    }
  }

  const noOpPatterns = [
    /\.catch\s*\(\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*(?:\{\s*\}|(?:null|false)\b)\s*\)/g,
    /\.catch\s*\(\s*(?:async\s+)?function(?:\s+[A-Za-z_$][\w$]*)?\s*\([^)]*\)\s*\{\s*\}\s*\)/g,
  ];
  for (const pattern of noOpPatterns) {
    let match;
    while ((match = pattern.exec(masked))) {
      const line = lineNumber(starts, match.index);
      const reason = expectedReason(source.slice(match.index, pattern.lastIndex));
      if (reason) expected.push({ line, reason });
      else matches['noop-promise-catch'].push(line);
    }
  }

  for (const lines of Object.values(matches)) lines.sort((a, b) => a - b);
  return { matches, expected, sinkHandled };
}

function loadConfig(args) {
  const requested = option(args, '--config');
  if (!requested) throw new Error('usage: silent-catch-lint.js --config <path> [--write-baseline|--ratchet [<path> [<path>...]]|--prune-unexportable|--prepare-relocation <source=destination,...>|--finalize-relocation <source=destination,...>|--relocate-baseline <source=destination,...>|--relocate-baselines <json-array>|--report]');
  const configPath = path.resolve(requested);
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const configDir = path.dirname(configPath);
  const rootOverride = process.env.CTM_SILENT_CATCH_LINT_ROOT
    || process.env.SILENT_CATCH_LINT_ROOT;
  const projectRoot = rootOverride
    ? path.resolve(rootOverride)
    : path.resolve(configDir, config.projectRoot || '..');
  const baselinePath = path.resolve(configDir, config.baselinePath || 'silent-catch-baseline.json');
  return {
    config,
    configPath,
    projectRoot,
    baselinePath,
  };
}

// Reviewed-data classification.
//
// The canonical public evaluation fixtures (`packages/agent/runtime/fixtures/**`) are benchmark DATA, not
// production source: the reviewed manifest deliberately carries intentionally buggy routes, an XSS
// fixture and one cleanup catch that must stay byte-identical because its bytes ARE the benchmark.
// Classification is exact membership in the validated manifest - never a `packages/agent/runtime` prefix
// ignore. An unlisted file gets normal treatment, an unreviewed addition to the fixture root fails
// the manifest closed, and `runtime/evaluation` production modules stay scanned.
//
// A config that omits `reviewedEvaluationAssets` keeps the earlier behavior exactly.
function reviewedDataPaths(config, projectRoot) {
  if (config.reviewedEvaluationAssets === undefined) return new Set();
  // Degraded (OSS): the manifest reader is absent, so no reviewed-asset exclusion is applied --
  // every file gets normal treatment and a fixture marked "reviewed" is scanned like any other.
  if (!loadReviewedEvaluationAssets) return new Set();
  const assets = loadReviewedEvaluationAssets({
    repoRoot: projectRoot,
    manifestPath: config.reviewedEvaluationAssets,
    verifyFiles: true,
  });
  return assets.fixturePaths;
}

function scanProject({ config, projectRoot }) {
  const roots = Array.isArray(config.roots) && config.roots.length ? config.roots : ['.'];
  const excludes = Array.isArray(config.exclude) ? config.exclude : [];
  const reviewedData = reviewedDataPaths(config, projectRoot);
  const results = {};
  for (const file of collectFiles(projectRoot, roots)) {
    const rel = path.relative(projectRoot, file).replace(/\\/g, '/');
    if (excludes.some(exclude => matchesPath(rel, exclude))) continue;
    if (reviewedData.has(rel)) continue;
    if (isLinkSectionFile(file)) continue; // scanned through its entry's link-virtual text
    const scan = scanSource(readLintSource(file), {
      recognizedSinks: Array.isArray(config.recognizedSinks) ? config.recognizedSinks : [],
    });
    const counts = emptyCounts();
    for (const rule of RULES) counts[rule] = scan.matches[rule].length;
    results[rel] = { counts, ...scan };
  }
  return results;
}

// Per-directory ceilings — a coarser cap alongside the
// existing per-file baseline, so a directory's TOTAL silent-catch count (empty-catch +
// comment-catch + noop-promise-catch, summed across every file whose path starts with the
// directory prefix) can't grow even if no single file's own baseline entry moves. `config.
// directoryCeilings` maps a project-relative prefix (a directory like "packages/agent/lib", or a single
// file like "packages/agent/telemetry.js") to its ceiling. Longest-prefix-match: a file counts toward the
// most specific configured prefix that contains it, never double-counted into a shorter one.
function directoryTotals(scan, directoryCeilings) {
  const prefixes = Object.keys(directoryCeilings || {}).sort((a, b) => b.length - a.length);
  const totals = Object.fromEntries(prefixes.map(prefix => [prefix, 0]));
  for (const [rel, entry] of Object.entries(scan)) {
    const silentTotal = RULES.reduce((sum, rule) => sum + (entry.counts[rule] || 0), 0);
    if (!silentTotal) continue;
    const prefix = prefixes.find(p => rel === p || rel.startsWith(`${p}/`));
    if (prefix) totals[prefix] += silentTotal;
  }
  return totals;
}

function directoryCeilingViolations(scan, directoryCeilings) {
  if (!directoryCeilings || typeof directoryCeilings !== 'object') return [];
  const totals = directoryTotals(scan, directoryCeilings);
  const failures = [];
  for (const [prefix, ceiling] of Object.entries(directoryCeilings)) {
    const count = totals[prefix] || 0;
    const allowed = Number(ceiling) || 0;
    if (count > allowed) {
      failures.push(`directory ${prefix}: count ${count} exceeds ceiling ${allowed} (delta +${count - allowed})`);
    }
  }
  return failures;
}

function baselineFromScan(scan) {
  const files = {};
  for (const rel of Object.keys(scan).sort()) files[rel] = scan[rel].counts;
  return { version: 1, files };
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

// --- OSS residue guard (design rule) -------------------------------------------
// A baseline is exported, so no KEY may carry a personal home path or a deny term
// (the export routing registry `denyTerms`). Keys come from the filesystem scan, so this only
// fires for a path that legally cannot be exported at all (a company-named file/dir): the
// write mode fails closed instead of emitting it. Kept in step with the identical guard in
// tools/flag-lint.js and tools/platform-skips-lib.js (neither may require the others).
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
// --write-baseline/--ratchet modes rebuild from the scan, which would fold an unrelated
// ratchet normalization into the same diff; this one is the residue-removal change on its
// own. Returns the pruned baseline (the caller writes it).
function pruneUnexportableKeys(baseline) {
  const files = {};
  const dropped = [];
  for (const [rel, counts] of Object.entries(baseline.files || {})) {
    if (residueReason(rel)) { dropped.push(rel); continue; }
    files[rel] = counts;
  }
  return { baseline: { ...baseline, files }, dropped };
}

// The argv contract, walked once with an explicit arity table.
//
// `--ratchet` is VARIADIC: every consecutive following token that does not start with `-` is one of
// its paths, so `--ratchet a b` scopes over both. Repeating the flag is equivalent to listing the
// paths once (`--ratchet a --ratchet b` == `--ratchet a b`). Zero such tokens anywhere (e.g.
// `--ratchet` last, or `--ratchet --config x`) is the historical whole-repo form; a bare `--ratchet`
// mixed with a valued one in the same invocation is ambiguous and refused.
//
// Everything else is consumed by the table below and anything left over is REFUSED -- a silently
// ignored positional would let a typo (or a mistyped path) escape the outside-roots refusal while
// the user believes a row was lowered.
const SINGLE_VALUE_OPTIONS = new Set(['--config', '--prepare-relocation', '--finalize-relocation', '--relocate-baseline', '--relocate-baselines']);
const BOOLEAN_OPTIONS = new Set(['--write-baseline', '--prune-unexportable', '--report']);

function parseArguments(args) {
  const ratchetPaths = [];
  let bareRatchet = 0;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === '--ratchet') {
      let consumed = 0;
      while (index + 1 < args.length && !args[index + 1].startsWith('-')) {
        ratchetPaths.push(args[index + 1]);
        index += 1;
        consumed += 1;
      }
      if (!consumed) bareRatchet += 1;
      continue;
    }
    if (SINGLE_VALUE_OPTIONS.has(token)) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith('-')) throw new Error(`${token} requires a value`);
      index += 1;
      continue;
    }
    if (BOOLEAN_OPTIONS.has(token)) continue;
    if (token.startsWith('-')) throw new Error(`unknown option: ${token}`);
    throw new Error(`unexpected positional argument: ${token}`);
  }
  if (bareRatchet && ratchetPaths.length) {
    throw new Error('--ratchet mixes a bare form with path arguments: use either `--ratchet` (whole repo) or `--ratchet <path>...` (scoped), not both');
  }
  return ratchetPaths;
}

// Normalize one `--ratchet <path>` value to a project-relative key: tolerate a leading `./`, `\`
// separators and a trailing `/`; refuse an absolute path or any `..` segment outright. Whether the
// result is actually part of the scan (inside the configured roots, not excluded, a real source
// file) is the caller's check -- keying off the live scan, which carries a row for every collected
// file, folds nonexistent paths, non-source extensions and excluded directories into one refusal.
function normalizeRatchetPath(raw) {
  const text = String(raw);
  if (path.isAbsolute(text) || /^[A-Za-z]:[\\/]/.test(text) || text.startsWith('\\\\')) {
    throw new Error(`--ratchet refuses ${text}: a project-relative path is required`);
  }
  const rel = text.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!rel || rel.split('/').includes('..')) {
    throw new Error(`--ratchet refuses ${text}: a project-relative path without '..' segments is required`);
  }
  return rel;
}

// The SCOPED ratchet: lower ONLY the named files' rows to their live counts. Every other byte of
// the baseline -- key order, `version`, other `files` rows, the top-level `relocations` array, any
// other top-level key, 2-space indentation, the trailing newline -- is left byte-identical, which
// the whole-repo `baselineFromScan` rebuild cannot promise. The per-file growth guard reuses the
// tool's own spelling; the global violations() gate above has already run, so it is an extra,
// precisely-worded check rather than the primary one.
//
// A named file is only written when at least one of its rules actually moves (an absent row counts
// as all-zero). The real baseline carries rows for a SUBSET of scanned files, so an unconditional
// write would add a brand-new all-zero row for a named file that has none -- a new line in the
// diff, the opposite of this mode's purpose. A file with no row and no live findings is therefore a
// NO-OP: the baseline stays byte-identical and the summary reports 0 rows ratcheted.
function scopedRatchet(scan, baseline, paths) {
  const rels = paths.map((raw) => {
    const rel = normalizeRatchetPath(raw);
    if (!Object.hasOwn(scan, rel)) {
      throw new Error(`--ratchet refuses ${rel}: not covered by the configured roots`);
    }
    return rel;
  });
  const named = new Set(rels);
  const growth = violations(scan, baseline)
    .filter((failure) => named.has(failure.split(':', 1)[0]));
  if (growth.length) throw new Error(`--ratchet refuses growth:\n  - ${growth.join('\n  - ')}`);

  const next = structuredClone(baseline);
  const lowered = [];
  for (const rel of rels) {
    const previous = next.files[rel] || {};
    const counts = { ...scan[rel].counts };
    const before = Object.fromEntries(RULES.map(rule => [rule, Number(previous[rule]) || 0]));
    if (!RULES.some(rule => (Number(counts[rule]) || 0) !== before[rule])) continue; // no row to write
    for (const rule of RULES) {
      const to = Number(counts[rule]) || 0;
      if (to < before[rule]) lowered.push({ rel, rule, from: before[rule], to });
    }
    // Write the three rule values INTO the existing row rather than replacing the object, so a row
    // carrying an extra key or a different key order stays byte-identical too. (The `if` is
    // defensive: an absent row can only reach here with all-zero counts, which the `continue` above
    // already skips.)
    if (!next.files[rel]) next.files[rel] = {};
    for (const rule of RULES) next.files[rel][rule] = counts[rule];
  }
  return { baseline: next, lowered };
}

function readBaseline(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (parsed?.version !== 1 || !parsed.files || typeof parsed.files !== 'object') {
    throw new Error(`invalid silent-catch baseline: ${file}`);
  }
  return parsed;
}

function violations(scan, baseline) {
  const failures = [];
  for (const [rel, entry] of Object.entries(scan)) {
    const ceiling = baseline.files[rel] || {};
    for (const rule of RULES) {
      const count = entry.counts[rule] || 0;
      const allowed = Number(ceiling[rule]) || 0;
      if (count <= allowed) continue;
      const lines = entry.matches[rule].join(', ');
      failures.push(`${rel}: ${rule} count ${count} exceeds ceiling ${allowed} (delta +${count - allowed}); lines ${lines}`);
    }
  }
  return failures;
}

// The relocation arithmetic itself is shared with every other count-keyed
// ratchet lint — see packages/ctm/lib/baseline-relocation.js. This file keeps only the silent-catch
// spelling of it: the scan's per-file shape is `{ counts: {rule: n} }`, and a cohort row is
// `{ source, destinations, ceilings }`.
function countsTable(scan) {
  const table = {};
  for (const [rel, entry] of Object.entries(scan || {})) table[rel] = { ...(entry.counts || {}) };
  return table;
}

function relocationTotals(scan, relocation) {
  const totals = emptyCounts();
  const generic = relocationTableTotals(countsTable(scan), relocation);
  for (const rule of RULES) totals[rule] = Number(generic[rule]) || 0;
  return totals;
}

function relocationViolations(scan, baseline) {
  return genericRelocationViolations(countsTable(scan), baseline.relocations || []);
}

function prepareRelocation(scan, baseline, specification) {
  const relocation = parseRelocationSpecification(specification);
  if (!baseline.files[relocation.source]) {
    throw new Error(`relocation source is absent from baseline: ${relocation.source}`);
  }
  if ((baseline.relocations || []).some(row => row.source === relocation.source)) {
    throw new Error(`relocation is already prepared: ${relocation.source}`);
  }
  const outsideFailures = violations(scan, baseline)
    .filter(failure => !relocationContains(relocation, failure.split(':', 1)[0]));
  if (outsideFailures.length) {
    throw new Error(`relocation refuses unrelated growth:\n  - ${outsideFailures.join('\n  - ')}`);
  }
  const ceilings = emptyCounts();
  for (const [rel, counts] of Object.entries(baseline.files)) {
    if (!relocationContains(relocation, rel)) continue;
    for (const rule of RULES) ceilings[rule] += Number(counts?.[rule]) || 0;
  }
  const current = relocationTotals(scan, relocation);
  for (const rule of RULES) {
    if (current[rule] > ceilings[rule]) {
      throw new Error(`relocation would grow ${rule}: cohort count ${current[rule]} exceeds ceiling ${ceilings[rule]}`);
    }
  }
  const next = structuredClone(baseline);
  for (const rel of Object.keys(scan).sort()) {
    if (rel === relocation.source || !relocation.destinations.some(prefix => rel === prefix || rel.startsWith(`${prefix}/`))) continue;
    const counts = scan[rel].counts;
    if (RULES.some(rule => counts[rule] > 0)) next.files[rel] = counts;
  }
  next.relocations = [...(next.relocations || []), { ...relocation, ceilings }]
    .sort((a, b) => a.source.localeCompare(b.source));
  return next;
}

function relocateBaseline(scan, baseline, specification) {
  if (Array.isArray(specification)) return relocateBaselinesAtomically(scan, baseline, specification);
  const { source } = parseRelocationSpecification(specification);
  if (!baseline.files[source]) {
    throw new Error(`--relocate-baseline source is absent from baseline: ${source}`);
  }
  const relocation = parseRelocationSpecification(specification);
  const outsideFailures = violations(scan, baseline)
    .filter(failure => !relocationContains(relocation, failure.split(':', 1)[0]));
  if (outsideFailures.length) {
    throw new Error(`--relocate-baseline refuses unrelated growth:\n  - ${outsideFailures.join('\n  - ')}`);
  }
  const { baseline: next, failures } = applyRelocation(baseline, specification, {
    scanTable: countsTable(scan),
  });
  if (failures.length) throw new Error(failures.join('\n'));
  return next;
}

// The ATOMIC batch form.
//
// A serial split batch emits every peer module before any ledger moves, so the single-source
// unrelated-growth guard sees the peers' already-emitted fragments as unregistered growth and refuses
// the FIRST cohort even though every peer is independently proven. The batch form keeps the same
// arithmetic -- one ceiling per source, never pooled -- but checks growth against the UNION of the
// explicitly requested cohorts and publishes the ledger only after every cohort passes.

function pathContains(prefix, rel) {
  return rel === prefix || rel.startsWith(`${prefix}/`);
}

// Two cohorts overlap when any source/destination prefix of one contains, or is contained by, any prefix
// of the other: a nested destination would let one cohort's ceiling cover the other cohort's files.
function relocationsOverlap(left, right) {
  const first = [left.source, ...left.destinations];
  const second = [right.source, ...right.destinations];
  return first.some((a) => second.some((b) => pathContains(a, b) || pathContains(b, a)));
}

function normalizeRelocationBatch(specifications) {
  if (!specifications.length) {
    throw new Error('--relocate-baselines requires at least one <source=destination,...> specification');
  }
  const relocations = specifications.map((specification, index) => {
    if (typeof specification !== 'string') {
      throw new Error(`--relocate-baselines specification ${index + 1} is not a string`);
    }
    return parseRelocationSpecification(specification);
  });
  for (let index = 0; index < relocations.length; index += 1) {
    for (let peer = index + 1; peer < relocations.length; peer += 1) {
      if (relocationsOverlap(relocations[index], relocations[peer])) {
        throw new Error(`--relocate-baselines rejects duplicate or overlapping cohorts: ${relocations[index].source} and ${relocations[peer].source}`);
      }
    }
  }
  return relocations;
}

function sameDestinations(left, right) {
  return JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
}

// A prepared relocation records its original ceiling before adding destination rows. Summing those
// rows with the retained source would count the same allowance twice; give the shared arithmetic
// exactly the recorded budget while preserving all files outside this cohort.
function preparedCohortBaseline(baseline, relocation, recorded) {
  const files = Object.fromEntries(Object.entries(baseline.files || {})
    .filter(([file]) => !relocationContains(relocation, file)));
  files[relocation.source] = { ...recorded.ceilings };
  return { ...baseline, files };
}

function relocateBaselinesAtomically(scan, baseline, specifications) {
  const relocations = normalizeRelocationBatch(specifications);
  const scanTable = countsTable(scan);
  const outsideFailures = violations(scan, baseline)
    .filter((failure) => !relocations.some((relocation) => relocationContains(relocation, failure.split(':', 1)[0])));
  if (outsideFailures.length) {
    throw new Error(`--relocate-baseline refuses unrelated growth:\n  - ${outsideFailures.join('\n  - ')}`);
  }
  const failures = [];
  let next = baseline;
  let moved = 0;
  for (const relocation of relocations) {
    const records = (next.relocations || []).filter(row => row.source === relocation.source);
    const recorded = records[0];
    if (records.length > 1 || (recorded && !sameDestinations(recorded.destinations || [], relocation.destinations))) {
      failures.push(`--relocate-baselines recorded destinations differ for ${relocation.source}`);
      continue;
    }
    if (Object.hasOwn(next.files || {}, relocation.source)) {
      // The EXISTING per-cohort arithmetic, on this source's OWN ceiling. Cohorts are disjoint, so the
      // order they are applied in cannot pool one file's allowance into another's.
      const input = recorded ? preparedCohortBaseline(next, relocation, recorded) : next;
      const applied = applyRelocation(input, relocation, { scanTable });
      if (applied.failures.length) {
        failures.push(...applied.failures);
        continue;
      }
      next = applied.baseline;
      moved += 1;
      continue;
    }
    // The source row is gone: either this batch already ran (idempotence -- its recorded ceiling is
    // still the guard) or the peer never had a ceiling at all. Neither may hide newly introduced
    // destination counts, so a cohort with no recorded ceiling has an allowance of zero.
    const ceilings = recorded ? recorded.ceilings || {} : {};
    const totals = relocationTotals(scan, relocation);
    for (const rule of RULES) {
      const allowed = Number(ceilings[rule]) || 0;
      const current = Number(totals[rule]) || 0;
      if (current > allowed) {
        failures.push(`--relocate-baseline would grow ${rule}: cohort count ${current} exceeds ceiling ${allowed}`);
      }
    }
  }
  if (failures.length) throw new Error(failures.join('\n'));
  return moved ? next : baseline;
}

function finalizeRelocation(scan, baseline, specification) {
  const expected = parseRelocationSpecification(specification);
  const prepared = (baseline.relocations || []).find(row => (
    row.source === expected.source
    && JSON.stringify(row.destinations) === JSON.stringify(expected.destinations)
  ));
  if (!prepared) throw new Error(`relocation is not prepared: ${expected.source}`);
  const failures = relocationViolations(scan, baseline);
  if (failures.length) throw new Error(failures.join('\n'));
  const next = relocateBaseline(scan, baseline, specification);
  next.relocations = (baseline.relocations || []).filter(row => row !== prepared);
  if (!next.relocations.length) delete next.relocations;
  return next;
}

function report(scan) {
  const totals = emptyCounts();
  const expectedReasons = new Map();
  const fileRows = [];
  let expectedTotal = 0;
  let sinkHandledTotal = 0;
  for (const [rel, entry] of Object.entries(scan)) {
    for (const rule of RULES) totals[rule] += entry.counts[rule];
    sinkHandledTotal += entry.sinkHandled.length;
    const silentTotal = RULES.reduce((sum, rule) => sum + entry.counts[rule], 0);
    fileRows.push({
      rel,
      counts: entry.counts,
      expected: entry.expected.length,
      sinkHandled: entry.sinkHandled.length,
      total: silentTotal,
    });
    for (const annotation of entry.expected) {
      expectedTotal += 1;
      const key = annotation.reason;
      if (!expectedReasons.has(key)) expectedReasons.set(key, []);
      expectedReasons.get(key).push(`${rel}:${annotation.line}`);
    }
  }
  process.stdout.write('[silent-catch-lint] inventory\n');
  for (const rule of RULES) process.stdout.write(`  ${rule}: ${totals[rule]}\n`);
  process.stdout.write(`  expected annotations: ${expectedTotal}\n`);
  process.stdout.write(`  recognized sink catches: ${sinkHandledTotal}\n`);
  process.stdout.write('  files:\n');
  for (const row of fileRows.sort((a, b) => a.rel.localeCompare(b.rel))) {
    process.stdout.write(`    ${row.rel} empty-catch=${row.counts['empty-catch']} comment-catch=${row.counts['comment-catch']} noop-promise-catch=${row.counts['noop-promise-catch']} expected=${row.expected} sink=${row.sinkHandled}\n`);
  }
  process.stdout.write('  top files:\n');
  for (const row of [...fileRows].sort((a, b) => b.total - a.total || a.rel.localeCompare(b.rel)).slice(0, 20)) {
    process.stdout.write(`    ${row.total} ${row.rel}\n`);
  }
  process.stdout.write('  expected reasons:\n');
  for (const [reason, sites] of [...expectedReasons.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    process.stdout.write(`    ${reason}: ${sites.length} (${sites.slice(0, 5).join(', ')})\n`);
  }
}

// The `--relocate-baselines` argv value is ONE literal JSON array of specification strings; the CLI never
// shell-encodes or interpolates it, and nothing is parsed or written until the whole array validates.
function parseRelocationBatch(value) {
  const usage = '--relocate-baselines requires a JSON array of <source=destination,...> specification strings';
  if (typeof value !== 'string' || !value.trim()) throw new Error(usage);
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new Error(`${usage}: ${error.message}`);
  }
  if (!Array.isArray(parsed)) throw new Error(usage);
  return parsed;
}

function main() {
  const args = process.argv.slice(2);
  const modes = ['--write-baseline', '--ratchet', '--prune-unexportable', '--prepare-relocation', '--finalize-relocation', '--relocate-baseline', '--relocate-baselines', '--report'].filter(mode => args.includes(mode));
  if (modes.length > 1) {
    throw new Error(`only one mode may be used at a time: ${modes.join(', ')}`);
  }
  // Walk argv up front with the arity table: it returns the variadic `--ratchet` paths and refuses a
  // bare/valued mix, an unknown option, a value flag with no value, or a stray positional -- all
  // before any scan or write.
  const ratchetPaths = parseArguments(args);
  const context = loadConfig(args);
  if (args.includes('--write-baseline') || args.includes('--ratchet') || args.includes('--prune-unexportable') || args.includes('--prepare-relocation') || args.includes('--finalize-relocation') || args.includes('--relocate-baseline') || args.includes('--relocate-baselines')) {
    assertMutableBaselineContained(context);
  }
  const scan = scanProject(context);

  if (args.includes('--report')) {
    report(scan);
    return;
  }

  if (args.includes('--write-baseline')) {
    const next = baselineFromScan(scan);
    assertExportableKeys(next.files, 'silent-catch baseline');
    writeJson(context.baselinePath, next);
    process.stdout.write(`[silent-catch-lint] wrote baseline ${path.relative(context.projectRoot, context.baselinePath)}\n`);
    return;
  }

  const baseline = readBaseline(context.baselinePath);
  if (args.includes('--prune-unexportable')) {
    const { baseline: pruned, dropped } = pruneUnexportableKeys(baseline);
    writeJson(context.baselinePath, pruned);
    process.stdout.write(`[silent-catch-lint] pruned ${dropped.length} non-exportable key(s) from ${path.relative(context.projectRoot, context.baselinePath)}\n`);
    for (const rel of dropped) process.stdout.write(`  - ${rel}\n`);
    return;
  }
  if (args.includes('--prepare-relocation')) {
    const next = prepareRelocation(scan, baseline, option(args, '--prepare-relocation'));
    writeJson(context.baselinePath, next);
    process.stdout.write(`[silent-catch-lint] prepared relocation in ${path.relative(context.projectRoot, context.baselinePath)}\n`);
    return;
  }
  if (args.includes('--finalize-relocation')) {
    const next = finalizeRelocation(scan, baseline, option(args, '--finalize-relocation'));
    writeJson(context.baselinePath, next);
    process.stdout.write(`[silent-catch-lint] finalized relocation in ${path.relative(context.projectRoot, context.baselinePath)}\n`);
    return;
  }
  if (args.includes('--relocate-baseline')) {
    const next = relocateBaseline(scan, baseline, option(args, '--relocate-baseline'));
    writeJson(context.baselinePath, next);
    process.stdout.write(`[silent-catch-lint] relocated baseline ${path.relative(context.projectRoot, context.baselinePath)}\n`);
    return;
  }
  if (args.includes('--relocate-baselines')) {
    const specifications = parseRelocationBatch(option(args, '--relocate-baselines'));
    const next = relocateBaseline(scan, baseline, specifications);
    // No active move remains: report the same MISSING_SOURCE signal the single-source form raises, so a
    // re-run of a completed batch stays a silent skip instead of rewriting an identical ledger.
    if (next === baseline) {
      throw new Error(`--relocate-baseline ${MISSING_SOURCE}: ${specifications.length} cohort specification(s)`);
    }
    writeJson(context.baselinePath, next);
    process.stdout.write(`[silent-catch-lint] relocated baseline ${path.relative(context.projectRoot, context.baselinePath)}\n`);
    return;
  }
  const failures = violations(scan, baseline);
  const relocationFailures = relocationViolations(scan, baseline);
  const dirFailures = directoryCeilingViolations(scan, context.config.directoryCeilings);
  if (failures.length || relocationFailures.length || dirFailures.length) {
    process.stderr.write(`[silent-catch-lint] failed\n  - ${[...failures, ...relocationFailures, ...dirFailures].join('\n  - ')}\n`);
    process.exitCode = 1;
    return;
  }

  for (const [rel, ceilings] of Object.entries(baseline.files)) {
    if (!scan[rel]) continue;
    const current = scan[rel]?.counts || emptyCounts();
    for (const rule of RULES) {
      const allowed = Number(ceilings[rule]) || 0;
      const count = current[rule] || 0;
      if (count < allowed) {
        process.stdout.write(`[silent-catch-lint] ${rel} ${rule} below ceiling: ${count} < ${allowed}\n`);
      }
    }
  }

  if (args.includes('--ratchet')) {
    if (!ratchetPaths.length) {
      writeJson(context.baselinePath, baselineFromScan(scan));
      process.stdout.write('[silent-catch-lint] ratcheted baseline downward\n');
    } else {
      const { baseline: next, lowered } = scopedRatchet(scan, baseline, ratchetPaths);
      writeJson(context.baselinePath, next);
      process.stdout.write(`[silent-catch-lint] ratcheted ${lowered.length} row(s) downward in ${path.relative(context.projectRoot, context.baselinePath)}\n`);
      for (const { rel, rule, from, to } of lowered) {
        process.stdout.write(`[silent-catch-lint] ${rel} ${rule}: ${from} -> ${to}\n`);
      }
    }
  } else {
    process.stdout.write(`[silent-catch-lint] ok (${Object.keys(scan).length} files with findings)\n`);
    if (context.config.directoryCeilings) {
      const totals = directoryTotals(scan, context.config.directoryCeilings);
      for (const [prefix, ceiling] of Object.entries(context.config.directoryCeilings)) {
        process.stdout.write(`[silent-catch-lint] directory ${prefix}: ${totals[prefix] || 0} / ${ceiling}\n`);
      }
    }
  }
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`[silent-catch-lint] ${error.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  scanSource,
  scanProject,
  finalizeRelocation,
  prepareRelocation,
  relocateBaseline,
  relocationViolations,
  residueReason,
  assertExportableKeys,
  pruneUnexportableKeys,
};
